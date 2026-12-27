"""Qwen annotation format. No transport and no game write capability."""

import json
from copy import deepcopy

FORBIDDEN = {
    "seed",
    "map_seed",
    "save",
    "save_id",
    "outcome",
    "victory_type",
    "terminal",
    "result",
    "reward",
    "score",
    "logp",
    "teacher",
    "episode_id",
    "future",
    "decision",
    "label",
    "answer",
    "chosen_key",
}


def validate_input(inp):
    if set(inp) != {"state", "memory", "actions"}:
        raise ValueError("unexpected input section")

    def inspect(x):
        if isinstance(x, dict):
            if set(x) & FORBIDDEN:
                raise ValueError("leaked field")
            for v in x.values():
                inspect(v)
        elif isinstance(x, list):
            for v in x:
                inspect(v)

    inspect(inp)
    json.dumps(inp, allow_nan=False)
    s, a, m = inp["state"], inp["actions"], inp["memory"]
    if (
        s["obs_id"] != a["obs_id"]
        or not s["obs_id"]
        or a["complete"] is not True
        or s["active"] is not True
    ):
        raise ValueError("stale or incomplete")
    if any(e["visible"] is not True or e["as_of"] > s["turn"] for e in s["entities"]):
        raise ValueError("hidden or future state")
    if any(e["step"] > m["through_step"] or e["turn"] > s["turn"] for e in m["events"]):
        raise ValueError("future memory")
    historic = list(m.get("milestones", [])) + list(m.get("pending", {}).values())
    if m.get("plan"):
        historic.append(m["plan"])
    if any(
        h.get("turn", s["turn"]) > s["turn"]
        or h.get("step", m["through_step"]) > m["through_step"]
        for h in historic
    ):
        raise ValueError("future memory")
    keys = set()
    for item in a["items"]:
        if not item["key"] or item["key"] in keys or type(item["legal"]) != bool:
            raise ValueError("duplicate or invalid action")
        keys.add(item["key"])


def packet(inp):
    validate_input(inp)
    view = deepcopy(inp)
    view["memory"].pop("seen", None)
    view["actions"]["items"] = [a for a in view["actions"]["items"] if a["legal"]]
    if not view["actions"]["items"]:
        raise ValueError("empty action set")
    return dict(
        protocol="xw.coach.v1",
        input=view,
        prompt="只根据当前可见局面，从合法项中选择一个完整动作。返回 JSON，包含 key、plan、expectation 和 condition。",
    )


def feedback(inp, answer, *, source, after=False):
    if source not in ("teacher", "human"):
        raise ValueError("invalid source")
    if after:
        return dict(kind="hypothesis", source=source, note=deepcopy(answer))
    allowed = packet(inp)["input"]["actions"]["items"]
    if answer.get("key") not in {a["key"] for a in allowed}:
        raise ValueError("illegal recommendation")
    if source == "teacher" and not all(
        k in answer for k in ("plan", "condition", "expectation")
    ):
        raise ValueError("missing teacher fields")
    return dict(
        kind="proposal",
        source=source,
        obs_id=inp["state"]["obs_id"],
        logp=None,
        value=None,
        **{
            k: deepcopy(answer.get(k))
            for k in ("key", "plan", "condition", "expectation")
        }
    )
