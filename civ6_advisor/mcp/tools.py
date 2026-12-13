"""Civ VI game bridge tools exposed through MCP (state, events, inspection, actions)."""

import json
import re
import sqlite3
import time
from contextlib import closing
from urllib.parse import urlparse
from urllib.request import ProxyHandler, build_opener, urlopen

from civ6_advisor.actions.catalog import ACTIONS, ID
from civ6_advisor.actions.service import ActionService
from civ6_advisor.actions.tuner import Tuner, TunerScriptError
from civ6_advisor.state.history import read_events
from civ6_advisor.state.store import (
    SCHEMA,
    checkpoint_state,
    load_checkpoint,
    load_sync_status,
)


CURSOR = {
    "type": "string",
    "pattern": "^[0-9]{1,19}:[0-9]{1,19}$",
    "description": "An event cursor returned by list_game_events.",
}
ANNOTATIONS = {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}


def describe(name, description, properties, required=(), *, writes=False):
    return {
        "name": name,
        "description": description,
        "annotations": ANNOTATIONS if not writes else {**ANNOTATIONS, "readOnlyHint": False, "destructiveHint": True},
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": list(required),
            "additionalProperties": False,
        },
    }


TOOLS = {
    tool["name"]: tool
    for tool in (
        describe(
            "get_game_state",
            "Read the collector connection and current game state synced from Windows Lua.log.",
            {},
        ),
        describe(
            "list_game_events",
            "Read the latest events, or list events after a cursor, in chronological order.",
            {"after": CURSOR, "limit": {"type": "integer", "minimum": 1, "maximum": 100}},
        ),
        describe(
            "wait_for_game_event",
            "Wait for the next event after a cursor. Get the cursor before the action under test.",
            {
                "after": CURSOR,
                "event_type": {"type": "string", "minLength": 1, "maxLength": 80},
                "timeout_seconds": {"type": "integer", "minimum": 0, "maximum": 20},
            },
            ("after",),
        ),
        describe(
            "list_game_actions",
            "List supported native game requests and their argument schemas.",
            {},
        ),
        describe(
            "get_game_control_status",
            "Check the Windows Tuner, loaded game and turn for control.",
            {},
        ),
        describe(
            "inspect_game",
            "Read live turn blockers, choices, builder tasks and owned objects for the current save.",
            {},
        ),
        describe(
            "inspect_map",
            "Read a compact 2D Strategic View snapshot of revealed tiles, rivers, borders, resources, cities and visible units.",
            {},
        ),
        describe(
            "request_game_snapshot",
            "Request a read-only recovery snapshot from the Windows game into Lua.log via FireTuner.",
            {"reason": {"type": "string", "minLength": 1, "maxLength": 64}},
        ),
        describe(
            "execute_game_action",
            "Submit one named action, or check its prerequisites with check_only. "
            "Use the current session and turn. Reuse the same request_id on retry. "
            "Use settle_only with a submitted end_turn request to close informational popups during settlement.",
            {
                "action": {"type": "string", "enum": list(ACTIONS)},
                "parameters": {"type": "object"},
                "session": CURSOR,
                "turn": ID,
                "request_id": {"type": "string", "pattern": "^[a-zA-Z0-9_-]{1,80}$"},
                "check_only": {"type": "boolean"},
                "settle_only": {"type": "boolean"},
            },
            ("action", "parameters", "session", "turn", "request_id"),
            writes=True,
        ),
    )
}


def validate_arguments(name, args):
    properties = TOOLS[name]["inputSchema"]["properties"]
    if not isinstance(args, dict) or args.keys() - properties.keys():
        raise ValueError("Unexpected tool arguments")
    if set(TOOLS[name]["inputSchema"]["required"]) - args.keys():
        raise ValueError("Missing required tool arguments")
    for key, value in args.items():
        spec = properties[key]
        kind = spec.get("type")
        if kind is None:
            valid = True
        elif kind == "integer":
            valid = type(value) is int and spec["minimum"] <= value <= spec["maximum"]
        elif kind == "number":
            valid = (
                not isinstance(value, bool)
                and isinstance(value, (int, float))
                and value >= spec.get("minimum", float("-inf"))
            )
        elif kind == "object":
            valid = isinstance(value, dict)
        elif kind == "array":
            valid = isinstance(value, list)
        elif kind == "boolean":
            valid = isinstance(value, bool)
        elif "enum" in spec:
            valid = value in spec["enum"]
        elif "pattern" in spec:
            valid = isinstance(value, str) and re.fullmatch(spec["pattern"], value)
        else:
            valid = isinstance(value, str) and spec["minLength"] <= len(value) <= spec["maxLength"]
        if not valid:
            raise ValueError(f"Invalid value for {key}")


def parse_cursor(cursor):
    if cursor is None:
        return None
    generation, offset = map(int, cursor.split(":"))
    if max(generation, offset) > 2**63 - 1:
        raise ValueError("Event cursor is out of range")
    return generation, offset


class GameTools:
    def __init__(self, database, host, status_url=None, *, status_provider=None, tuner=None):
        self.database = database
        self.host = host
        self.status_url = status_url or None
        self.status_provider = status_provider
        self.actions = ActionService(tuner or Tuner(host), self.get_state)

    def _state_from_db(self):
        with closing(sqlite3.connect(self.database, timeout=5)) as db:
            db.row_factory = sqlite3.Row
            db.executescript(SCHEMA)
            checkpoint = load_checkpoint(db, self.host)
            return {
                "host": self.host,
                "connection": "disconnected",
                "game": checkpoint_state(db, checkpoint),
                "sync": load_sync_status(db, self.host),
            }

    def get_state(self):
        if self.status_provider is not None:
            return self.status_provider()
        if self.status_url:
            parsed = urlparse(self.status_url)
            if (parsed.hostname or "").lower() in ("127.0.0.1", "localhost", "::1"):
                opener = build_opener(ProxyHandler({}))
                with opener.open(self.status_url, timeout=3) as response:
                    return json.load(response)
            with urlopen(self.status_url, timeout=3) as response:
                return json.load(response)
        return self._state_from_db()

    def call(self, name, args):
        validate_arguments(name, args)
        if name == "get_game_state":
            return self.get_state()
        if name == "list_game_actions":
            return {
                "actions": [
                    {
                        "name": key,
                        "family": entry.family,
                        "description": entry.description,
                        "parameters": entry.schema(),
                    }
                    for key, entry in ACTIONS.items()
                ]
            }
        if name == "get_game_control_status":
            return self.actions.status()
        if name == "inspect_game":
            status = self.get_state()
            game = status.get("game") or {}
            if status.get("connection") != "connected" or not game.get("control_token"):
                return {"error": "Waiting for a connected game snapshot"}
            try:
                observed = self.actions.inspect(game)
            except (OSError, TunerScriptError) as error:
                return {"error": str(error)}
            return {**observed, "session": game["session"], "turn": game["turn"]}
        if name == "inspect_map":
            status = self.get_state()
            game = status.get("game") or {}
            if status.get("connection") != "connected" or not game.get("control_token"):
                return {"error": "Waiting for a connected game snapshot"}
            try:
                observed = self.actions.inspect_map(game)
            except (OSError, TunerScriptError) as error:
                return {"error": str(error)}
            return {**observed, "session": game["session"], "turn": game["turn"]}
        if name == "request_game_snapshot":
            return self.actions.request_snapshot(args.get("reason", "mcp"))
        if name == "execute_game_action":
            return self.actions.execute(
                args["action"],
                args["parameters"],
                args["session"],
                args["turn"],
                args["request_id"],
                args.get("check_only", False),
                settle_only=args.get("settle_only", False),
            )
        cursor = args.get("after")
        after = parse_cursor(cursor)
        if name == "list_game_events":
            events = read_events(self.database, self.host, after=after, limit=args.get("limit", 10))
            return {"events": events, "next_cursor": events[-1]["cursor"] if events else (cursor or "0:0")}
        return self.wait_for_event(after, args.get("event_type"), args.get("timeout_seconds", 10))

    def wait_for_event(self, after, event_type, timeout):
        deadline = time.monotonic() + timeout
        while True:
            events = read_events(self.database, self.host, after=after, event_type=event_type, limit=1)
            if events:
                return {"timed_out": False, "event": events[0]}
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return {"timed_out": True, "event": None}
            time.sleep(min(remaining, 0.25))
