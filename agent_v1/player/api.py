"""Collation, inference and portable checkpoints. No action execution."""

from pathlib import Path
import torch
from .network import Player, SCHEMA, OPS, WINDOWS, METRICS


def build_model(seed: int, **config):
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(seed)
        model = Player(**config)
        # TransformerEncoder clones the prototype. Start with independent layers.
        for layer in model.encoder.layers:
            for p in layer.parameters():
                if p.dim() > 1:
                    torch.nn.init.xavier_uniform_(p)
    return model.eval()


def collate(rows: list[dict]) -> dict:
    if not rows:
        raise ValueError("empty batch")
    n = len(rows)
    s = max(len(r["states"]) for r in rows)
    k = max(len(r["actions"]) for r in rows)

    def zeros(count, dtype=torch.bool):
        return torch.zeros(n, count, dtype=dtype)

    batch = dict(
        states=torch.zeros(n, s, 96),
        actions=torch.zeros(n, k, 64),
        state_mask=zeros(s),
        memory_mask=zeros(s),
        target_mask=zeros(s),
        has_action=zeros(s),
        invalid_keep=torch.zeros(n, dtype=torch.bool),
        legal=zeros(k),
        node_mask=zeros(k),
        **{
            name: zeros(k, torch.long)
            for name in (
                "leaf_node",
                "actor_index",
                "verb_index",
                "node_actor",
                "node_verb",
            )
        }
    )
    for i, r in enumerate(rows):
        m = len(r["states"])
        a = len(r["actions"])
        if (
            not m
            or not any(r["legal"])
            or len(set(r["action_keys"])) != a
            or len(r["action_keys"]) != a
        ):
            raise ValueError("empty or duplicate candidates")
        if len(r["entity_ids"]) != m or any(
            len(r[f]) != a for f in ("actor_index", "verb_index", "legal")
        ):
            raise ValueError("inconsistent shapes")
        for field, length in [
            ("states", m),
            ("actions", a),
            ("actor_index", a),
            ("verb_index", a),
            ("legal", a),
        ]:
            tensor = torch.as_tensor(r[field])
            if (
                tensor.shape != batch[field][i, :length].shape
                or not torch.isfinite(tensor).all()
            ):
                raise ValueError("invalid " + field)
            batch[field][i, :length] = tensor
        batch["state_mask"][i, :m] = True
        batch["memory_mask"][i, :m] = torch.tensor(r.get("memory_mask", [False] * m))
        batch["target_mask"][i, :m] = torch.tensor(
            [j == 0 or key is not None for j, key in enumerate(r["entity_ids"])]
        )
        batch["invalid_keep"][i] = r.get("plan_target_missing", False)
        nodes = {}
        for j, (actor, verb, valid) in enumerate(
            zip(r["actor_index"], r["verb_index"], r["legal"])
        ):
            if not 0 <= actor < m or not 0 <= verb < 128 or type(valid) != bool:
                raise ValueError("invalid indices or mask")
            if valid:
                node = nodes.setdefault((actor, verb), len(nodes))
                batch["has_action"][i, actor] = True
                batch["node_actor"][i, node] = actor
                batch["node_verb"][i, node] = verb
                batch["node_mask"][i, node] = True
                batch["leaf_node"][i, j] = node
    return batch


def save(model, path):
    torch.save(
        dict(schema=SCHEMA, config=model.config, weights=model.state_dict()), Path(path)
    )


def load(path):
    package = torch.load(Path(path), map_location="cpu", weights_only=True)
    if package["schema"] != SCHEMA:
        raise ValueError("checkpoint protocol mismatch")
    model = build_model(0, **package["config"])
    model.load_state_dict(package["weights"])
    return model.eval()


@torch.inference_mode()
def decide(model, encoded: dict, *, sample: bool, seed: int):
    if encoded.get("status") == "refresh":
        return dict(encoded)
    if not any(encoded["legal"]):
        return dict(status="refresh", reason="no_legal_action")
    batch = collate([encoded])
    device = next(model.parameters()).device
    out = model({k: v.to(device) for k, v in batch.items()})
    logp = out["logits"][0].float().cpu().log_softmax(-1)
    keys = encoded["action_keys"]
    if (
        not torch.isfinite(logp[batch["legal"][0]]).all()
        or not torch.isfinite(out["value_logits"]).all()
    ):
        raise ValueError("nonfinite prediction")
    if sample:
        index = int(
            torch.multinomial(
                logp.exp(), 1, generator=torch.Generator().manual_seed(seed)
            )
        )
    else:
        index = min(
            (i for i, legal in enumerate(encoded["legal"]) if legal),
            key=lambda i: (-float(logp[i]), keys[i]),
        )
    plan = None
    if model.config["plan"]:
        heads = out["plan"]
        op, metric, window, target = [
            int(heads[f][0].argmax()) for f in ("op", "metric", "window", "target")
        ]
        plan = dict(
            id="plan-" + str(encoded["obs_id"]),
            op=OPS[op],
            target=encoded["entity_ids"][target],
            metric=METRICS[metric],
            review_turn=encoded.get("turn", 0) + WINDOWS[window],
            confidence=float(heads["op"][0].softmax(-1)[op]),
        )
    return dict(
        obs_id=encoded["obs_id"],
        source="student",
        plan=plan,
        key=keys[index],
        logp=float(logp[index]) if sample else None,
        value=float(out["value_logits"][0].sigmoid()),
        query=encoded.get("query_mask", [False] * len(keys))[index],
        future=out["aux"][0].float().cpu().tolist(),
        calibrated=False,
    )
