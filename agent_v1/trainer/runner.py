"""One independent candidate per invocation. Parents are never mutated."""

import copy, hashlib, json
from pathlib import Path
import torch
from .api import require, checked_logp, selected, losses, advantages


def digest(model, *, weights_only=False):
    h = hashlib.sha256()
    h.update(
        json.dumps(
            {} if weights_only else getattr(model, "config", {}),
            sort_keys=True,
            allow_nan=False,
        ).encode()
    )
    for name, t in model.state_dict().items():
        h.update(json.dumps([name, list(t.shape), str(t.dtype)]).encode())
        h.update(
            t.detach()
            .cpu()
            .contiguous()
            .reshape(-1)
            .view(torch.uint8)
            .numpy()
            .tobytes()
        )
    return h.hexdigest()


def validate_rollout(rows, model_id, batch, targets):
    require(rows and len(rows) == len(batch["legal"]), "missing provenance")
    seen = set()
    groups = {}
    for i, r in enumerate(rows):
        require(
            r["source"] == "student"
            and r["model"] == model_id
            and r["mode"] == "rollout",
            "off-policy source",
        )
        require(not r.get("intervention") and not r.get("forced"), "forced decision")
        require(r["logp"] is not None and r["value"] is not None, "missing behavior")
        inp = r["input"]
        acts = inp["actions"]
        expected = [a["legal"] for a in acts["items"]]
        actual = batch["legal"][i].tolist()
        require(
            acts["complete"]
            and expected + [False] * (len(actual) - len(expected)) == actual,
            "changed mask",
        )
        j = int(targets["chosen_index"][i])
        require(
            0 <= j < len(expected) and acts["items"][j]["key"] == r["chosen_key"],
            "choice mismatch",
        )
        ep = r["episode_id"]
        if ep not in groups:
            groups[ep] = []
        require((ep, r["step"]) not in seen, "repeated decision")
        seen.add((ep, r["step"]))
        groups[ep].append((i, r))
    gae = [None] * len(rows)
    for group in groups.values():
        ep = [r for i, r in group]
        require(
            all(r["outcome"] == ep[-1]["outcome"] for r in ep), "inconsistent outcome"
        )
        for (i, _), a in zip(group, advantages(ep)):
            gae[i] = a
    ref = batch["legal"].device
    return dict(
        advantage=torch.tensor(gae, device=ref),
        **{
            name: torch.tensor([r[name] for r in rows], device=ref, dtype=torch.float32)
            for name in ("logp", "outcome", "weight", "value")
        }
    )


def update(
    parent,
    batch,
    targets,
    *,
    objective,
    model_id,
    rows,
    seed=1,
    epochs=1,
    lr=None,
    kl_limit=0.015
):
    """Small-batch offline step. A rejected candidate never leaves this call."""
    require(
        bool(model_id) and 1 <= epochs <= 2 and 0 <= kl_limit <= 0.015,
        "invalid update budget",
    )
    require(rows and len(rows) == len(batch["legal"]), "empty dataset")
    require(len({r["synthetic"] for r in rows}) == 1, "mixed sources")
    require(torch.equal(batch["legal"], targets["legal"]), "mask changed")
    targets = dict(targets)
    lr = lr if lr is not None else (3e-5 if objective == "ppo" else 1e-4)
    require(0 < lr < 1, "bad learning rate")
    info = dict(
        objective=objective,
        parent=model_id,
        parent_digest=digest(parent),
        seed=seed,
        synthetic=rows[0]["synthetic"],
        lr=lr,
        epochs=epochs,
        examples=len(rows),
        status="skipped",
        reports=[],
        kl_limit=kl_limit,
    )
    if objective == "ppo":
        targets.update(validate_rollout(rows, model_id, batch, targets))
        if targets["outcome"].unique().numel() < 2:
            return None, dict(info, reason="no_outcome_contrast")
    candidate = copy.deepcopy(parent).eval()
    mask = batch["legal"]
    with torch.no_grad():
        initial = candidate(batch)
        old = checked_logp(initial, mask)
        if objective == "ppo":
            original = selected(old, mask, targets["chosen_index"])
            require(
                torch.allclose(original, targets["logp"], rtol=1e-5, atol=1e-5),
                "probability changed",
            )
            require(
                torch.allclose(
                    initial["value_logits"].sigmoid(), targets["value"], atol=1e-5
                ),
                "value changed",
            )
    opt = torch.optim.AdamW(candidate.parameters(), lr=lr)
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(seed)
        for _ in range(epochs):
            opt.zero_grad(set_to_none=True)
            result = losses(candidate(batch), targets, objective=objective)
            result["loss"].backward()
            norm = torch.nn.utils.clip_grad_norm_(
                candidate.parameters(), 0.5, error_if_nonfinite=True
            )
            opt.step()
            with torch.no_grad():
                current = checked_logp(candidate(batch), mask)
                diff = old.masked_fill(~mask, 0) - current.masked_fill(~mask, 0)
                kl = float((old.exp() * diff).sum(1).mean().clamp_min(0))
                changed = float((old.argmax(1) != current.argmax(1)).float().mean())
                require(
                    all(torch.isfinite(p).all() for p in candidate.parameters()),
                    "nonfinite parameters",
                )
            info["reports"].append(
                dict(result["metrics"], kl=kl, grad_norm=float(norm), changed=changed)
            )
            if objective == "ppo" and kl > kl_limit:
                return None, dict(info, status="rolled_back", reason="kl_limit")
    info.update(status="candidate", candidate_digest=digest(candidate))
    return candidate, info


def export(candidate, info, directory):
    """Write once under a fresh candidate directory, never update a live pointer."""
    require(
        info["status"] == "candidate" and info["candidate_digest"] == digest(candidate),
        "not a candidate",
    )
    folder = Path(directory) / ("candidate-" + info["candidate_digest"][:16])
    folder.mkdir(parents=True, exist_ok=False)
    torch.save(
        dict(
            weights=candidate.state_dict(),
            config=getattr(candidate, "config", {}),
            schema="xw.agent.v1.0",
        ),
        folder / "model.pt",
    )
    (folder / "manifest.json").write_text(
        json.dumps(info, allow_nan=False, indent=2) + "\n"
    )
    return folder
