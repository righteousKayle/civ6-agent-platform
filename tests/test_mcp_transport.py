import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from civ6_advisor.actions.service import ActionService
from civ6_advisor.mcp.__main__ import Handler
from civ6_advisor.mcp.tools import GameTools
from civ6_advisor.state.store import SCHEMA


class McpTransportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        db = Path(self.temp.name) / "fixture.sqlite3"
        with closing(sqlite3.connect(db)) as connection, connection:
            connection.executescript(SCHEMA)
            connection.execute(
                "INSERT INTO event VALUES (?, ?, ?, ?)",
                (
                    "laptop",
                    1,
                    40,
                    json.dumps({
                        "event": "loaded",
                        "ruleset": "RULESET_EXPANSION_2",
                        "player": 0,
                        "turn": 1,
                        "units": [{"id": 5, "x": 1, "y": 2}],
                        "cities": [],
                    }),
                ),
            )
            connection.execute(
                "INSERT INTO event VALUES (?, ?, ?, ?)",
                (
                    "laptop",
                    2,
                    0,
                    json.dumps({
                        "event": "cities_updated",
                        "player": 0,
                        "turn": 1,
                        "cities": [],
                    }),
                ),
            )

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.game = {"player": 0, "turn": 1, "session": "2:0", "control_token": "abcd:1"}
        status_provider = lambda: {
            "host": "laptop",
            "connection": "connected",
            "game": self.game,
            "sync": {"needs_snapshot": False, "reason": None},
        }
        server.game_tools = GameTools(db, "laptop", status_provider=status_provider)
        self.tuner = Mock()
        self.tuner.run.return_value = "ready"
        server.game_tools.actions = ActionService(self.tuner, status_provider)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.base_url = f"http://127.0.0.1:{server.server_port}"
        self.url = f"{self.base_url}/mcp"

    def post(self, method, params=None, *, request_id=1, origin=None):
        message = {"jsonrpc": "2.0", "method": method, "params": params or {}}
        if request_id is not None:
            message["id"] = request_id
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if origin is not None:
            headers["Origin"] = origin
        request = Request(self.url, data=json.dumps(message).encode(), headers=headers)
        with urlopen(request, timeout=2) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None

    def call(self, _tool_name, **args):
        _, response = self.post("tools/call", {"name": _tool_name, "arguments": args})
        return response["result"]["structuredContent"]

    def test_local_session_operations_share_tuner_and_reject_browser_origins(self):
        url = self.base_url + "/autonomy/session"
        headers = {"Content-Type": "application/json"}
        self.tuner._ensure_connection.return_value.receive.return_value = "LS:7:InGame:8:LoadScreen"
        self.tuner._run_index.return_value = "ready"
        msg = json.dumps({"op": "activate"}).encode()
        with urlopen(Request(url, data=msg, headers=headers), timeout=2) as response:
            self.assertEqual(json.load(response), {"status": "ready"})
        self.assertEqual(self.tuner._run_index.call_args.args[1], 8)
        with self.assertRaises(HTTPError) as caught:
            urlopen(Request(url, data=msg, headers={**headers, "Origin": self.base_url}), timeout=2)
        self.assertEqual(caught.exception.code, 403)
        self.tuner._run_index.assert_called_once()

    def test_handshake_and_read_across_log_rotation(self):
        _, response = self.post("initialize", {"protocolVersion": "2025-11-25"})
        self.assertEqual(response["result"]["protocolVersion"], "2025-11-25")
        self.assertEqual(self.post("notifications/initialized", request_id=None), (202, None))
        _, response = self.post("tools/list")
        tool_names = {entry["name"] for entry in response["result"]["tools"]}
        self.assertEqual(
            tool_names,
            {
                "get_game_state",
                "list_game_events",
                "wait_for_game_event",
                "list_game_actions",
                "get_game_control_status",
                "inspect_game",
                "inspect_map",
                "request_game_snapshot",
                "execute_game_action",
            },
        )
        actions = self.call("list_game_actions")["actions"]
        self.assertTrue({"move_unit", "set_production", "end_turn", "respond_to_dialogue"} <= {entry["name"] for entry in actions})

        state = self.call("get_game_state")
        self.assertEqual(state["connection"], "connected")
        self.assertEqual(state["game"]["session"], "2:0")

        result = self.call("list_game_events", limit=1)
        self.assertEqual(result["next_cursor"], "2:0")
        found = self.call("wait_for_game_event", after="1:40", event_type="cities_updated", timeout_seconds=0)
        self.assertEqual(found["event"]["cursor"], "2:0")
        past_end = self.call("wait_for_game_event", after="2:0", timeout_seconds=0)
        self.assertTrue(past_end["timed_out"])

    def test_health_endpoint_and_mcp_get_method_not_allowed(self):
        with urlopen(f"{self.base_url}/health", timeout=2) as response:
            self.assertEqual(response.status, 200)
            payload = json.loads(response.read())
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["connection"], "connected")
        self.assertEqual(payload["turn"], 1)

        with self.assertRaises(HTTPError) as failure:
            urlopen(self.url, timeout=2)
        self.assertEqual(failure.exception.code, 405)

    def test_end_turn_settlement_closes_only_info_popups_after_live_guard(self):
        args = {"action": "end_turn", "parameters": {}, "session": "2:0", "turn": 1,
                "request_id": "end-turn-1", "settle_only": True}
        self.tuner.run.return_value = "blocked|End turn was not submitted with this request ID"
        blocked = self.call("execute_game_action", **args)
        self.assertEqual(blocked["status"], "blocked")
        self.tuner.dismiss_info_popups.assert_not_called()

        self.tuner.run.return_value = "ready"
        self.tuner.dismiss_info_popups.return_value = ["NaturalDisasterPopup"]
        settled = self.call("execute_game_action", **args)
        self.assertEqual(settled["status"], "settling")
        self.assertEqual(settled["dismissed_popups"], ["NaturalDisasterPopup"])
        script = self.tuner.run.call_args.args[0]
        self.assertIn('local requestId = "end-turn-1"', script)
        self.assertNotIn("ACTION_ENDTURN", script)
        self.tuner.dismiss_info_popups.assert_called_once_with()

    def test_rejects_nonlocal_origin(self):
        with self.assertRaises(HTTPError) as failure:
            self.post("ping", origin="https://example.com")
        self.assertEqual(failure.exception.code, 403)

    def test_action_preview_through_mcp(self):
        result = self.call(
            "execute_game_action",
            action="move_unit",
            parameters={"unit_id": 5, "x": 1, "y": 2},
            session="2:0",
            turn=1,
            request_id="preview",
            check_only=True,
        )
        self.assertEqual(result["status"], "ready")
        self.assertIn("local checkOnly = true", self.tuner.run.call_args.args[0])

    def test_request_game_snapshot_through_mcp(self):
        self.tuner.run.return_value = "requested|mod"
        result = self.call("request_game_snapshot", reason="sequence_gap")
        self.assertEqual(result, {"status": "requested", "detail": "mod", "reason": "sequence_gap"})
        self.assertIn("Civ6AdvisorRequestSnapshot", self.tuner.run.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
