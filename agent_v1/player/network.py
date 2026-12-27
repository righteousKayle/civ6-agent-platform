import torch
from torch import nn

OPS = ("keep", "create", "revise", "cancel")
METRICS = (
    "production_finished",
    "population",
    "science",
    "culture",
    "faith",
    "gold",
    "tourism",
    "milestone",
)
WINDOWS = (1, 4, 8, 16)
SCHEMA = "xw.agent.v1.0"


def grouped_logprob(scores, group, valid, size=None):
    """Normalize over children of each parent in O(number of nodes) space."""
    masked = scores.float().masked_fill(~valid, -torch.inf)
    groups = masked.new_zeros((len(scores), size or scores.shape[1]))
    maxima = torch.full_like(groups, -torch.inf).scatter_reduce(
        1, group, masked, "amax"
    )
    shifted = masked - maxima.gather(1, group).masked_fill(~valid, 0).detach()
    denom = groups.scatter_add(1, group, shifted.exp())
    return shifted - denom.gather(1, group).clamp_min(1.0e-30).log()


class Player(nn.Module):
    def __init__(self, width=320, heads=8, layers=6, ff=1280, plan=True, memory=True):
        super().__init__()
        self.config = dict(
            width=width, heads=heads, layers=layers, ff=ff, plan=plan, memory=memory
        )
        self.state = nn.Linear(96, width)
        self.encoder = nn.TransformerEncoder(
            nn.TransformerEncoderLayer(
                width,
                heads,
                ff,
                dropout=0.0,
                batch_first=True,
                activation="gelu",
                norm_first=True,
            ),
            layers,
            norm=nn.LayerNorm(width),
            enable_nested_tensor=False,
        )
        self.operation = nn.Linear(width, len(OPS))
        self.metric = nn.Linear(width, len(METRICS))
        self.window = nn.Linear(width, len(WINDOWS))
        self.target = nn.Linear(width, width)
        self.plan = nn.Linear(width + len(OPS) + len(METRICS) + len(WINDOWS), width)
        self.actor = nn.Linear(width, width)
        self.verb = nn.Embedding(128, width)
        self.action = nn.Sequential(
            nn.Linear(64, width), nn.GELU(), nn.Linear(width, width)
        )
        self.value = nn.Linear(width, 1)
        self.future = nn.Linear(width, 3 * 6)

    def forward(self, batch):
        b = batch
        mask = b["state_mask"]
        features = b["states"]
        if not self.config["memory"]:
            mask = mask & ~b["memory_mask"]
            # Relation bits are also derived from memory.
            features = features.clone()
            features[:, :, -2:] = 0
        states = self.encoder(self.state(features), src_key_padding_mask=~mask)
        context = states[:, 0]
        scale = context.size(-1) ** -0.5
        scores = (self.target(context)[:, None] * states).sum(-1) * scale
        scores = scores.masked_fill(~(b["target_mask"] & mask), -torch.inf)
        parts = [head(context) for head in (self.operation, self.metric, self.window)]
        if self.config["memory"]:
            # Cannot keep a plan referring to a vanished entity.
            parts[0] = parts[0].masked_fill(
                b["invalid_keep"][:, None]
                & (torch.arange(4, device=context.device) == 0),
                -torch.inf,
            )
        if self.config["plan"]:
            selected = (scores.softmax(-1).unsqueeze(-1) * states).sum(1)
            latent = self.plan(
                torch.cat([selected] + [x.softmax(-1) for x in parts], -1)
            )
            context = context + latent
        actor_score = (self.actor(context)[:, None] * states).sum(-1) * scale
        actor_logp = (
            actor_score.float()
            .masked_fill(~b["has_action"], -torch.inf)
            .log_softmax(-1)
        )
        # Each (actor,verb) occurs once here regardless of how many arguments it has.
        bi = torch.arange(len(context), device=context.device)[:, None]
        parent = b["node_actor"]
        verb_features = self.verb(b["node_verb"])
        verb_scores = ((context[:, None] + states[bi, parent]) * verb_features).sum(
            -1
        ) * scale
        verb_logp = grouped_logprob(verb_scores, parent, b["node_mask"], states.size(1))
        leaves = b["leaf_node"]
        args = self.action(b["actions"])
        query = (
            context[:, None] + states[bi, b["actor_index"]] + verb_features[bi, leaves]
        )
        param_logp = grouped_logprob((query * args).sum(-1) * scale, leaves, b["legal"])
        logits = (
            actor_logp.gather(1, b["actor_index"])
            + verb_logp.gather(1, leaves)
            + param_logp
        )
        return dict(
            logits=logits.masked_fill(~b["legal"], -torch.inf),
            value_logits=self.value(context).squeeze(-1),
            plan=dict(zip(("op", "metric", "window", "target"), parts + [scores])),
            aux=self.future(context).reshape(-1, 3, 6),
        )
