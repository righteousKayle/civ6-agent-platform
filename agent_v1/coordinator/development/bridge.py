"""Local MCP transport. Inspect only until an explicit teaching session is started."""

from .transport import Endpoint
from .adapter import observe, request, changed, digest


class Bridge:
    def __init__(self, url):
        self.endpoint = Endpoint(url, timeout=15)
        self.serial = 0

    def call(self, name, arguments=None):
        self.serial += 1
        reply = self.endpoint.request(
            "",
            dict(
                jsonrpc="2.0",
                id=self.serial,
                method="tools/call",
                params=dict(name=name, arguments=arguments or {}),
            ),
        )
        if (
            reply.get("id") != self.serial
            or reply.get("error")
            or reply["result"].get("isError")
        ):
            raise RuntimeError("MCP request failed")
        result = reply["result"]["structuredContent"]
        if result.get("error"):
            raise RuntimeError(result["error"])
        return result

    def inspect(self):
        return self.call("inspect_game")

    def snapshot(self, scope):
        snapshot = self.inspect()
        if scope == "unit":
            grid = self.call("inspect_map")
            if (snapshot["session"], snapshot["turn"]) != (
                grid["session"],
                grid["turn"],
            ):
                raise ValueError("map changed during inspection")
            snapshot["tiles"] = grid["tiles"]
        return snapshot

    def check(self, snapshot, item, request_id):
        payload = dict(
            **request(item),
            session=snapshot["session"],
            turn=snapshot["turn"],
            request_id=request_id,
            check_only=True
        )
        status = self.call("execute_game_action", payload)
        if status.get("request_id") != request_id or status.get("status") != "ready":
            raise ValueError("native preflight failed: " + str(status.get("status")))
        return payload

    def submit(self, payload):
        response = self.call("execute_game_action", dict(payload, check_only=False))
        if response.get("request_id") != payload["request_id"]:
            raise ValueError("request identity mismatch")
        return response["status"]


def capture(
    snapshot, scope, subject, *, family, split, environment, episode_id, memory=None
):
    if not snapshot.get("session"):
        raise ValueError("missing session")
    inp = observe(snapshot, scope, subject, memory=memory)
    return dict(
        synthetic=False,
        map_family=family,
        split=split,
        scope=scope,
        subject=subject,
        session=snapshot["session"],
        environment=environment,
        episode_id=episode_id,
        input=inp,
    )


def preflight(bridge, row, decision, request_id):
    snapshot = (
        bridge.snapshot(row["scope"]) if row["scope"] == "unit" else bridge.inspect()
    )
    inp = row["input"]
    if (
        snapshot["session"] != row["session"]
        or observe(snapshot, row["scope"], row["subject"], memory=inp["memory"]) != inp
    ):
        raise ValueError("stale observation")
    item = next(
        a for a in inp["actions"]["items"] if a["key"] == decision["key"] and a["legal"]
    )
    if changed(snapshot, item):
        raise ValueError("postcondition already satisfied before execution")
    payload = bridge.check(snapshot, item, request_id)
    latest = (
        bridge.snapshot(row["scope"]) if row["scope"] == "unit" else bridge.inspect()
    )
    if (
        latest["session"] != row["session"]
        or observe(latest, row["scope"], row["subject"], memory=inp["memory"]) != inp
    ):
        raise ValueError("observation changed during preflight")
    return payload


def confirm(snapshot, row, item):
    if (
        snapshot.get("session") != row["session"]
        or snapshot["turn"] != row["input"]["state"]["turn"]
    ):
        raise ValueError("different session or turn")
    if snapshot.get("active") is not True or snapshot.get("finished") is not False:
        raise ValueError("no active turn")
    if not changed(snapshot, item):
        return None
    return dict(
        after_obs_id=digest(
            {
                k: snapshot.get(k)
                for k in ("turn", "units", "cities", "research", "civic", "policies")
            }
        ),
        evidence=dict(action=request(item), observed=True),
    )
