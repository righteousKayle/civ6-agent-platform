"""Crash-recoverable offline execution tests. No game endpoint exists in this package."""

import fcntl
import json
import os
from pathlib import Path
from contextlib import contextmanager
from copy import deepcopy
from uuid import uuid4
from agent_v1.world.api import QueryCache, advance, encode, refresh
from agent_v1.player.api import decide


@contextmanager
def exclusive(directory, resource):
    if resource not in ("game", "gpu", "offline-test"):
        raise ValueError("unknown resource")
    folder = Path(directory)
    folder.mkdir(exist_ok=True, parents=True)
    with (folder / (resource + ".lock")).open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            fcntl.flock(file, fcntl.LOCK_UN)


def persist(path, payload):
    """Write-ahead boundary. Sync before the external effect and after its receipt."""
    path = Path(path)
    tmp = path.with_name(path.name + "." + uuid4().hex)
    with tmp.open("x") as f:
        json.dump(payload, f, sort_keys=True, allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class FakeGame:
    """In-memory test double. Scripted receipts, never a source of strategy."""

    def __init__(self, inp, status="confirmed", terminal=None):
        self.visible = deepcopy(inp)
        self.status = status
        self.terminal = terminal
        self.submissions = []
        self.reads = 0
        self.queries = 0
        self.fail_after = False

    def observe(self):
        return deepcopy(self.visible)

    def query(self, item):
        self.queries += 1
        return self.observe()

    def submit(self, event):
        self.submissions.append(event["result"]["request_id"])
        if self.fail_after:
            raise ConnectionError("connection lost after submit")
        return self.receipt(event)

    def receipt(self, event):
        self.reads += 1
        result = deepcopy(event["result"])
        result.update(status=self.status, terminal=deepcopy(self.terminal))
        if self.status == "confirmed":
            result.update(
                after_obs_id=result["obs_id"] + "-after",
                evidence={"confirmed_key": result["key"]},
            )
        return result


class Session:
    """A persisted synthetic session may have at most one unresolved request."""

    def __init__(self, path, *, meta, save, memory, budget=32):
        if meta.get("synthetic") is not True or meta["split"] not in ("train", "dev"):
            raise ValueError("offline synthetic sessions only")
        self.path = Path(path)
        self.cache = QueryCache()
        with exclusive(self.path.parent, "offline-test"):
            self._open(meta, save, memory, budget)

    def _open(self, meta, save, memory, budget):
        if self.path.exists():
            self.state = json.loads(self.path.read_text())
            s = self.state
            if s["save"] != save or s["meta"] != meta:
                raise ValueError("wrong checkpoint identity")
        else:
            self.state = dict(
                meta=deepcopy(meta),
                save=save,
                memory=deepcopy(memory),
                remaining=budget,
                last_confirmed=None,
                consumed_obs=None,
                pending=None,
                terminal=None,
                interrupted=False,
                step=meta["step"],
            )
            persist(self.path, self.state)

    def _receive(self, result):
        s = self.state
        event = deepcopy(s["pending"])
        original = event["result"]
        if any(result.get(k) != original[k] for k in ("request_id", "key", "obs_id")):
            raise ValueError("mismatched receipt")
        event["result"] = deepcopy(result)
        s["memory"] = advance(s["memory"], event)
        s["terminal"] = result["terminal"]
        if result["status"] in ("confirmed", "rejected"):
            if result["status"] == "confirmed":
                s["last_confirmed"] = result["request_id"]
            s["consumed_obs"] = result["obs_id"]
            s["step"] += 1
            s["pending"] = None
        else:
            s["pending"] = event
        persist(self.path, s)
        return event

    def tick(self, game, model, *, seed=1, sample=False, policy=decide):
        if not isinstance(game, FakeGame):
            raise ValueError("live transport disabled")
        with exclusive(self.path.parent, "offline-test"):
            if self.state != json.loads(self.path.read_text()):
                raise ValueError("stale session owner")
            return self._tick(game, model, seed, sample, policy)

    def _tick(self, game, model, seed, sample, policy):
        s = self.state
        if s["terminal"] is not None:
            return dict(status="terminal", terminal=s["terminal"])
        if s["remaining"] <= 0:
            s["interrupted"] = True
            persist(self.path, s)
            return dict(status="interrupted", reason="budget_exhausted")
        s["remaining"] -= 1
        persist(self.path, s)
        if s["pending"]:
            return self._receive(game.receipt(s["pending"]))
        inp = game.observe()
        if inp["state"]["obs_id"] == s.get("consumed_obs"):
            return refresh("already_processed")
        inp["memory"] = deepcopy(s["memory"])
        enc = encode(inp)
        if enc.get("status") == "refresh":
            return enc
        decision = policy(model, enc, sample=sample, seed=seed)
        if decision.get("status") == "refresh":
            return decision
        if decision.get("source") != "student":
            raise ValueError("student-only mode")
        latest = game.observe()
        if (
            latest["state"] != inp["state"]
            or latest["actions"] != inp["actions"]
            or decision["obs_id"] != enc["obs_id"]
        ):
            return refresh("stale_observation")
        selected = [
            a
            for a in latest["actions"]["items"]
            if a["key"] == decision["key"] and a["legal"]
        ]
        if len(selected) != 1:
            raise ValueError("illegal submission")
        if selected[0]["verb"] == "query":
            data = self.cache.read(enc["obs_id"], selected[0], game.query)
            return dict(status="query", decision=decision, observation=data)
        req = uuid4().hex
        result = dict(
            obs_id=decision["obs_id"],
            key=decision["key"],
            request_id=req,
            status="unknown",
            after_obs_id=None,
            evidence={},
            terminal=None,
            intervention=False,
            recovered=False,
        )
        s["pending"] = dict(
            meta=dict(s["meta"], step=s["step"]),
            input=inp,
            decision=decision,
            result=result,
        )
        persist(self.path, s)
        return self._receive(game.submit(deepcopy(s["pending"])))
