"""Immutable memory transitions. A save includes identity and pending requests."""

from copy import deepcopy


def empty_memory():
    return dict(
        through_step=-1, events=[], plan=None, pending={}, seen={}, milestones=[]
    )


def snapshot(memory, *, episode, save):
    return dict(episode=episode, save=save, memory=deepcopy(memory))


def restore(saved, *, episode, save):
    if (saved["episode"], saved["save"]) != (episode, save):
        raise ValueError("wrong save or episode")
    return deepcopy(saved["memory"])


def advance(memory: dict, event: dict) -> dict:
    result = event["result"]
    d = event["decision"]
    inp = event["input"]
    obs = inp["state"]["obs_id"]
    step = event["meta"]["step"]
    turn = inp["state"]["turn"]
    if not (
        obs == d["obs_id"] == result["obs_id"] == inp["actions"]["obs_id"]
        and d["key"] == result["key"]
    ):
        raise ValueError("receipt mismatch")
    req = result["request_id"]
    status = result["status"]
    if not req or status not in (
        "confirmed",
        "queued",
        "unknown",
        "rejected",
        "interrupted",
    ):
        raise ValueError("bad receipt")
    out = {**empty_memory(), **deepcopy(memory)}
    ident = [obs, d["key"], step]
    if req in out["seen"]:
        if out["seen"][req] != ident:
            raise ValueError("reused request")
        if req not in out["pending"]:
            return out
    elif step <= out["through_step"]:
        raise ValueError("out of order")
    selected = [
        a for a in inp["actions"]["items"] if a["key"] == d["key"] and a["legal"]
    ]
    if len(selected) != 1:
        raise ValueError("invalid choice")
    item = selected[0]
    out["through_step"] = max(step, out["through_step"])
    out["seen"][req] = ident
    if status in ("queued", "unknown", "interrupted"):
        out["pending"][req] = dict(
            turn=turn, actor=item["actor"], status=status, event=item["verb"]
        )
        return out
    out["pending"].pop(req, None)
    if status == "confirmed":
        entry = dict(
            step=step,
            turn=turn,
            event=item["verb"],
            subject=item["actor"],
            **{
                k: v
                for k, v in item["args"].items()
                if k in ("item", "x", "y", "cost", "target")
            }
        )
        out["events"].append(entry)
        if result.get("evidence", {}).get("milestone") is True:
            out["milestones"].append(deepcopy(entry))
        plan = d.get("plan")
        if plan and plan["op"] != "keep":
            out["plan"] = (
                None if plan["op"] == "cancel" else dict(deepcopy(plan), turn=turn)
            )
    latest = max([turn] + [e["turn"] for e in out["events"]])
    out["events"] = [e for e in out["events"] if latest - e["turn"] < 8]
    return out
