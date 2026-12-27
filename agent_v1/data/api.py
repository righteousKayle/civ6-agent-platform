"""Validated, split-preserving learning examples. All source events are retained."""

from collections import Counter, defaultdict
from copy import deepcopy
import math
from .teacher import validate_input

SPLITS = ("train", "dev", "compare", "exam")
OBJECTIVES = ("bc", "pair", "value", "ppo")
SOURCES = ("student", "teacher", "human", "branch", "rule")


def finite(x):
    return type(x) in (int, float) and math.isfinite(x)


def validate_event(event: dict) -> list[str]:
    errors = []
    try:
        meta, inp, d, r = [event[k] for k in ("meta", "input", "decision", "result")]
        if meta["schema"] != "xw.agent.v1.0" or type(meta["synthetic"]) != bool:
            errors.append("schema")
        if meta["split"] not in SPLITS or meta["mode"] not in (
            "demo",
            "rollout",
            "shadow",
            "branch",
            "compare",
            "exam",
        ):
            errors.append("mode")
        if not all(
            isinstance(meta[f], str) and meta[f]
            for f in ("map_family", "episode_id", "model", "environment")
        ):
            errors.append("identity")
        if (
            type(meta["step"]) != int
            or meta["step"] < 0
            or inp["memory"]["through_step"] >= meta["step"]
        ):
            errors.append("future_step")
        validate_input(inp)
        if not inp["state"]["obs_id"] == d["obs_id"] == r["obs_id"]:
            errors.append("obs_id")
        if d["key"] != r["key"] or d["key"] not in [
            a["key"] for a in inp["actions"]["items"] if a["legal"]
        ]:
            errors.append("illegal")
        if d["source"] not in SOURCES or not r["request_id"]:
            errors.append("provenance")
        if d["source"] != "student" and d["logp"] is not None:
            errors.append("invented_probability")
        if d["logp"] is not None and (not finite(d["logp"]) or d["logp"] > 0):
            errors.append("probability")
        if d["value"] is not None and (
            not finite(d["value"]) or not 0 <= d["value"] <= 1
        ):
            errors.append("value")
        if r["status"] not in (
            "confirmed",
            "queued",
            "unknown",
            "rejected",
            "interrupted",
        ):
            errors.append("status")
        if type(r["intervention"]) != bool or type(r["recovered"]) != bool:
            errors.append("intervention")
        term = r["terminal"]
        if term is not None and (
            term["outcome"] not in ("won", "lost")
            or not term["evidence_id"]
            or not term["victory_type"]
        ):
            errors.append("terminal")
    except (TypeError, KeyError, ValueError, AttributeError) as exc:
        errors.append(f"invalid:{exc}")
    return errors


def partition(events: list[dict]) -> dict:
    table = {k: [] for k in SPLITS}
    families = {}
    episodes = {}
    for e in events:
        m = e["meta"]
        split = m["split"]
        family = m["map_family"]
        if (
            split not in table
            or not family
            or families.setdefault(family, split) != split
        ):
            raise ValueError("cross-split map family")
        if episodes.setdefault(m["episode_id"], family) != family:
            raise ValueError("episode spans map families")
        table[split].append(e)
    return table


def _complete(episode):
    steps = [e["meta"]["step"] for e in episode]
    # Rollouts must prove where the recorded episode began. Development branches
    # may begin later, but the two arms must start at the identical save and step.
    first = episode[0]["meta"]
    if (
        first["mode"] == "rollout"
        and steps[0] != 0
        and first.get("episode_start") is not True
    ):
        return False
    if any(e["meta"].get("episode_start") is True for e in episode[1:]):
        return False
    if any(b != a + 1 for a, b in zip(steps, steps[1:])):
        return False
    turns = [e["input"]["state"]["turn"] for e in episode]
    if turns != sorted(turns):
        return False
    if any(e["result"]["terminal"] is not None for e in episode[:-1]):
        return False
    if any(
        e["result"]["status"] != "confirmed" or e["result"]["intervention"]
        for e in episode
    ):
        return False
    if len({(e["meta"]["environment"], e["meta"]["mode"]) for e in episode}) != 1:
        return False
    return episode[-1]["result"]["terminal"] is not None


def _win(e):
    return float(e["result"]["terminal"]["outcome"] == "won")


def _base(e):
    m = e["meta"]
    d = e["decision"]
    return dict(
        input=deepcopy(e["input"]),
        chosen_key=d["key"],
        source=d["source"],
        plan=deepcopy(d.get("plan")),
        logp=d["logp"],
        value=d["value"],
        weight=1.0,
        **{
            k: m[k]
            for k in (
                "map_family",
                "episode_id",
                "step",
                "model",
                "synthetic",
                "mode",
                "environment",
            )
        },
    )


def _pair(arms):
    if len(arms) != 2 or not all(_complete(ep) for ep in arms):
        return None, "incomplete_pair"
    left, right = arms
    a, b = left[0], right[0]
    ma, mb = a["meta"], b["meta"]
    if any(
        not ma.get(f) or ma[f] != mb.get(f)
        for f in (
            "pair_id",
            "save_id",
            "map_family",
            "environment",
            "continuation_model",
        )
    ):
        return None, "mismatched_pair"
    if (
        ma["step"] != mb["step"]
        or {ma.get("arm"), mb.get("arm")} != {"A", "B"}
        or a["input"] != b["input"]
    ):
        return None, "different_start"
    for ep in arms:
        if ep[0]["decision"]["source"] not in ("student", "branch"):
            return None, "forced_source"
        for i, e in enumerate(ep):
            m = e["meta"]
            if any(
                m.get(k) != ep[0]["meta"].get(k)
                for k in ("arm", "pair_id", "save_id", "continuation_model")
            ):
                return None, "changed_pair"
            if (
                m["mode"] != "branch"
                or e["result"]["recovered"]
                or (
                    i
                    and (
                        m["model"] != ma["continuation_model"]
                        or e["decision"]["source"] != "student"
                    )
                )
            ):
                return None, "changed_continuation"
    if (
        a["decision"]["key"] == b["decision"]["key"]
        or left[-1]["result"]["terminal"]["evidence_id"]
        == right[-1]["result"]["terminal"]["evidence_id"]
    ):
        return None, "no_contrast"
    if _win(left[-1]) == _win(right[-1]):
        return None, "same_outcome"
    win, lose = (a, b) if _win(left[-1]) else (b, a)
    return (
        dict(_base(win), other_key=lose["decision"]["key"], pair_id=ma["pair_id"]),
        "ok",
    )


def _select(events, objective, model, *, synthetic):
    if objective not in OBJECTIVES or not model:
        raise ValueError("bad objective or missing frozen model")
    events = list(events)
    parts = partition(events)
    if any(e["meta"].get("synthetic") is not synthetic for e in events):
        raise ValueError("wrong synthetic channel")
    data = parts["train"]
    groups = defaultdict(list)
    pairs = defaultdict(list)
    counts = Counter()
    excluded = Counter(non_train=len(events) - len(data))
    for e in data:
        groups[e["meta"]["episode_id"]].append(e)
        rid = e.get("result", {}).get("request_id")
        counts[rid] += 1
    rows = []
    for ep in groups.values():
        reasons = set()
        for e in ep:
            reasons.update(validate_event(e))
            if counts[e.get("result", {}).get("request_id")] > 1:
                reasons.add("duplicate_request")
        if reasons:
            for reason in reasons:
                excluded[reason] += len(ep)
            continue
        if objective == "bc":
            for e in ep:
                if (
                    e["meta"]["mode"] != "demo"
                    or e["decision"]["source"] not in ("teacher", "human")
                    or e["result"]["status"] != "confirmed"
                    or e["result"]["intervention"]
                    or e["meta"].get("hindsight", False)
                    or sum(i["legal"] for i in e["input"]["actions"]["items"]) < 2
                ):
                    excluded["not_demonstration"] += 1
                    continue
                rows.append(_base(e))
            continue
        if objective == "pair":
            pairs[ep[0]["meta"].get("pair_id")].append(ep)
            continue
        if not _complete(ep):
            excluded["incomplete_or_intervened"] += len(ep)
            continue
        if any(
            e["meta"]["model"] != model
            or e["meta"]["mode"] != "rollout"
            or e["decision"]["source"] != "student"
            or e["meta"].get("forced", False)
            or e["decision"].get("forced", False)
            or e["meta"].get("teacher_calls", 0)
            or e["meta"].get("rule_actions", 0)
            for e in ep
        ):
            excluded["not_current_student"] += len(ep)
            continue
        if objective == "ppo" and any(
            e["decision"]["logp"] is None or e["decision"]["value"] is None for e in ep
        ):
            excluded["missing_behavior"] += len(ep)
            continue
        for i, e in enumerate(ep):
            done = i == len(ep) - 1
            nxt = None if done else ep[i + 1]
            rows.append(
                dict(
                    _base(e),
                    done=done,
                    outcome=_win(ep[-1]),
                    next_value=0.0 if done else nxt["decision"]["value"],
                    delta_turns=(
                        0
                        if done
                        else nxt["input"]["state"]["turn"] - e["input"]["state"]["turn"]
                    ),
                )
            )
    for arms in pairs.values():
        row, reason = _pair(arms)
        if row is None:
            excluded[reason] += 1
        else:
            rows.append(row)
    by_episode = Counter(r["episode_id"] for r in rows)
    episodes_per_family = Counter(set((r["map_family"], r["episode_id"]) for r in rows))
    maps = Counter(family for family, episode in episodes_per_family)
    for r in rows:
        r["weight"] = 1.0 / (by_episode[r["episode_id"]] * maps[r["map_family"]])
    return rows, dict(
        objective=objective,
        synthetic=synthetic,
        selected=len(rows),
        excluded=dict(excluded),
        sources=dict(Counter(r["source"] for r in rows)),
        split_sizes={k: len(v) for k, v in parts.items()},
    )


def select(events, *, objective, model):
    return _select(events, objective, model, synthetic=False)


def examples(events: list[dict], *, objective: str, model: str) -> list[dict]:
    return select(events, objective=objective, model=model)[0]
