from numbers import Real
import math
import torch
from torch.nn import functional as F


def require(test, message):
    if not test:
        raise ValueError(message)


def advantages(rows: list[dict]) -> list[float]:
    """One episode. Time advances in game turns rather than UI clicks."""
    require(rows, "empty trajectory")
    first = rows[0]
    result = [0.0] * len(rows)
    carry = 0.0
    for i in reversed(range(len(rows))):
        r = rows[i]
        last = i == len(rows) - 1
        require(
            r["episode_id"] == first["episode_id"] and r["step"] == first["step"] + i,
            "discontinuous episode",
        )
        require(r["done"] is last, "episode boundary")
        dt = r["delta_turns"]
        require(type(dt) == int and dt >= 0, "bad turn delta")
        for f in ("value", "next_value"):
            require(isinstance(r[f], Real) and 0 <= r[f] <= 1, "invalid value")
        if last:
            require(
                r["next_value"] == 0 and r["outcome"] in (0.0, 1.0), "invalid terminal"
            )
        else:
            require(
                math.isclose(r["next_value"], rows[i + 1]["value"], abs_tol=1.0e-6),
                "value mismatch",
            )
        delta = (r["outcome"] if last else 0.0) + r["next_value"] - r["value"]
        carry = delta + 0.97**dt * carry
        result[i] = carry
    return result


def checked_logp(outputs, mask):
    raw = outputs["logits"].float()
    require(
        raw.ndim == 2 and mask.dtype == torch.bool and mask.shape == raw.shape,
        "mask shape",
    )
    require(len(raw) > 0 and mask.any(1).all(), "empty legal set")
    require(torch.isfinite(raw[mask]).all(), "nonfinite legal scores")
    return raw.masked_fill(~mask, -torch.inf).log_softmax(-1)


def selected(lp, valid, index):
    require(index.shape == (len(lp),) and index.dtype == torch.long, "index shape")
    require(((index >= 0) & (index < lp.size(1))).all(), "index range")
    col = index[:, None]
    require(valid.gather(1, col).all(), "illegal selection")
    return lp.gather(1, col).squeeze(-1)


def losses(outputs: dict, targets: dict, *, objective: str) -> dict:
    legal = targets["legal"]
    lp = checked_logp(outputs, legal)
    chosen = selected(lp, legal, targets["chosen_index"])
    metrics = {"objective": objective, "valid": len(lp)}

    def get(name, default=None):
        t = targets.get(name, default)
        require(
            isinstance(t, torch.Tensor)
            and t.shape == chosen.shape
            and torch.isfinite(t).all(),
            "bad " + name,
        )
        return t.float()

    w = get("weight", torch.ones_like(chosen))
    require((w > 0).all(), "nonpositive weight")
    w = w / w.sum()
    if objective == "bc":
        per = -chosen
    elif objective == "pair":
        other = selected(lp, legal, targets["other_index"])
        require(
            (targets["other_index"] != targets["chosen_index"]).all(),
            "identical alternatives",
        )
        per = F.softplus(other - chosen)
    elif objective in ("value", "ppo"):
        label = get("outcome")
        require(((label == 0) | (label == 1)).all(), "non-binary outcome")
        val = outputs["value_logits"].float()
        require(val.shape == label.shape, "value shape")
        value_loss = F.binary_cross_entropy_with_logits(val, label, reduction="none")
        metrics["brier"] = float((w * (val.detach().sigmoid() - label).square()).sum())
        per = value_loss
        if objective == "ppo":
            old = get("logp")
            adv = get("advantage")
            require((old <= 0).all(), "invalid behavior probability")
            ratio = (chosen - old).exp()
            policy = -torch.minimum(ratio * adv, ratio.clamp(0.9, 1.1) * adv)
            per = policy + 0.5 * value_loss
            metrics["ratio"] = float((w * ratio.detach()).sum())
            metrics["clip_fraction"] = float(
                ((ratio.detach() - 1).abs() > 0.1).float().mean()
            )
    else:
        raise ValueError("unknown objective")
    loss = (w * per).sum()
    if objective == "bc":
        for name, indices in targets.get("plan", {}).items():
            keep = indices != -1
            metrics["plan_" + name] = int(keep.sum())
            if keep.any():
                logits = outputs["plan"][name][keep]
                piece = F.cross_entropy(logits, indices[keep], reduction="none")
                loss = loss + (w[keep] * piece).sum() / w[keep].sum()
    if "aux" in targets:
        pred = outputs["aux"]
        valid = targets["aux_mask"]
        require(
            pred.shape == valid.shape == targets["aux"].shape
            and valid.dtype == torch.bool,
            "aux mask",
        )
        metrics["observations"] = int(valid.sum())
        if valid.any():
            loss = loss + F.smooth_l1_loss(pred[valid], targets["aux"][valid])
    require(torch.isfinite(loss), "nonfinite loss")
    metrics["loss"] = float(loss.detach())
    metrics["entropy"] = float(
        (w * (-lp.exp() * lp.masked_fill(~legal, 0)).sum(1)).detach().sum()
    )
    return dict(loss=loss, metrics=metrics)
