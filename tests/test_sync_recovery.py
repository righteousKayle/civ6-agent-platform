import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from civ6_advisor.collector.monitor import Monitor
from civ6_advisor.collector.recovery import request_snapshot
from civ6_advisor.state.store import (
    MARKER,
    PART,
    SCHEMA,
    checkpoint_state,
    ingest,
    load_checkpoint,
    load_sync_status,
    recover_checkpoint,
)


def log_line(event, **fields):
    payload = {"event": event, "player": 0, "turn": 1, **fields}
    return MARKER + json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\r\n"


class SnapshotRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def feed(self, data, *, reset=False, identity="fixture", chunk_size=262144):
        checkpoint = load_checkpoint(self.db, "host")
        offset = 0 if (reset or checkpoint is None) else checkpoint["offset"]
        return ingest(
            self.db,
            "host",
            checkpoint,
            {"identity": identity, "offset": offset, "reset": reset or checkpoint is None, "data": data},
            chunk_size=chunk_size,
        )

    def test_parts_across_reads_publish_only_complete_snapshot(self):
        raw = log_line("snapshot", seq=215, ruleset="R", units=[
            {"id": i, "x": i, "y": 2, "name": "勇士"} for i in range(100)
        ])[len(MARKER):-2]
        prefix = PART + f"215:{len(raw)}:".encode()
        start = 0
        while start < len(raw):
            chunk = raw[start:start+173]
            state = self.feed(prefix + str(start).encode() + b":" + chunk + b"\r\n")
            start += len(chunk)
            if start < len(raw):
                self.assertIsNone(state)
        self.assertEqual(len(state["units"]), 100)
        self.assertEqual(state["seq"], 215)
        self.assertEqual(load_checkpoint(self.db, "host")["offset"], sum(
            len(prefix) + len(str(i)) + 3 for i in range(0, len(raw), 173)) + len(raw))

    def test_lost_part_and_log_rotation(self):
        self.feed(PART + b"2:9:0:abc\n")
        self.assertIsNone(self.feed(PART + b"2:9:6:ghi\n"))
        self.assertTrue(load_sync_status(self.db, "host")["needs_snapshot"])
        self.feed(PART + b"3:9:0:abc\n")
        self.feed(b"other\n", reset=True)
        self.assertFalse(self.db.execute("SELECT * FROM pending_event").fetchall())

    def test_unfinished_event_expires(self):
        self.feed(PART + b"2:9:0:abc\n")
        self.db.execute("UPDATE pending_event SET updated=0")
        self.db.commit()
        self.feed(b"")
        self.assertEqual(load_sync_status(self.db, "host")["reason"], "incomplete_event")

    def test_pause_recovery_until_healthy(self):
        request = Mock(return_value={"status": "requested"})
        monitor = Monitor("host", ":memory:", None, request_snapshot=request, recovery_interval=0)
        gap = {"needs_snapshot": True, "reason": "turn_mismatch"}
        for _ in range(4):
            result = monitor._maybe_recover(gap)
        self.assertEqual(result["status"], "paused")
        self.assertEqual(request.call_count, 3)
        monitor._maybe_recover({"needs_snapshot": False})
        self.assertEqual(monitor._maybe_recover(gap)["status"], "requested")

    def test_delta_without_snapshot_and_recovery(self):
        state = self.feed(log_line("unit_moved", seq=2, unit={"id": 10, "x": 3, "y": 4}))
        self.assertIsNone(state)
        sync = load_sync_status(self.db, "host")
        self.assertTrue(sync["needs_snapshot"])
        self.assertEqual(sync["reason"], "delta_without_snapshot")
        self.assertEqual(sync["gap_count"], 1)

        recovered = self.feed(
            log_line(
                "snapshot",
                seq=3,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 10, "x": 3, "y": 4}],
                cities=[],
                control_token="tok:1",
                reason="recovery",
            )
        )
        self.assertEqual(recovered["units"]["10"], {"id": 10, "x": 3, "y": 4})
        sync = load_sync_status(self.db, "host")
        self.assertFalse(sync["needs_snapshot"])
        self.assertIsNone(sync["reason"])
        self.assertEqual(sync["recovery_count"], 1)
        self.assertEqual(sync["last_recovered_reason"], "delta_without_snapshot")

    def test_sequence_gap_and_same_session_snapshot_recovery(self):
        loaded = self.feed(
            log_line(
                "loaded",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 1, "x": 5, "y": 5}],
                cities=[],
                control_token="abcd:1",
            )
        )
        moved = self.feed(log_line("unit_moved", seq=4, unit={"id": 1, "x": 6, "y": 5}))
        self.assertEqual(moved["units"]["1"]["x"], 6)
        sync = load_sync_status(self.db, "host")
        self.assertTrue(sync["needs_snapshot"])
        self.assertEqual(sync["reason"], "sequence_gap")

        same_session = self.feed(
            log_line(
                "snapshot",
                seq=5,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 1, "x": 6, "y": 5}],
                cities=[],
                control_token="abcd:1",
            )
        )
        self.assertEqual(same_session["session"], loaded["session"])
        self.assertFalse(load_sync_status(self.db, "host")["needs_snapshot"])

        new_session = self.feed(
            log_line(
                "snapshot",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 1, "x": 5, "y": 5}],
                cities=[],
                control_token="ef01:2",
            )
        )
        self.assertNotEqual(new_session["session"], loaded["session"])

    def test_malformed_and_oversized_lines_do_not_wedge(self):
        self.feed(
            log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[{"id": 1, "x": 1, "y": 1}], cities=[]),
            chunk_size=256,
        )
        self.feed(MARKER + b'{"event": "unit_moved", broken\n', chunk_size=256)
        sync = load_sync_status(self.db, "host")
        self.assertTrue(sync["needs_snapshot"])
        self.assertEqual(sync["reason"], "malformed_event")
        self.assertEqual(sync["malformed_count"], 1)

        huge = MARKER + (b"x" * 600) + b"\n"
        recovery = log_line("snapshot", ruleset="RULESET_EXPANSION_2", units=[{"id": 1, "x": 2, "y": 2}], cities=[])
        stream = huge + recovery
        pos = 0
        while pos < len(stream):
            checkpoint = load_checkpoint(self.db, "host")
            base = checkpoint["offset"]
            if pos == 0:
                start_offset = base
            rel = base - start_offset
            chunk = stream[rel:rel + 256]
            if not chunk:
                break
            self.feed(chunk, chunk_size=256)
            new_rel = load_checkpoint(self.db, "host")["offset"] - start_offset
            self.assertGreater(new_rel, rel)
            pos = new_rel

        final_state = checkpoint_state(self.db, load_checkpoint(self.db, "host"))
        self.assertEqual(final_state["units"]["1"], {"id": 1, "x": 2, "y": 2})
        sync = load_sync_status(self.db, "host")
        self.assertFalse(sync["needs_snapshot"])
        self.assertFalse(sync["discarding_line"])
        self.assertEqual(sync["last_recovered_reason"], "oversized_line")

    def test_log_reset_without_snapshot_sets_needs_snapshot(self):
        self.feed(log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[], cities=[]))
        state = self.feed(b"unrelated startup line\n", reset=True, identity="rotated")
        self.assertIsNone(state)
        sync = load_sync_status(self.db, "host")
        self.assertTrue(sync["needs_snapshot"])
        self.assertEqual(sync["reason"], "log_reset")

    def test_corrupt_checkpoint_rebuilds_from_stored_events(self):
        loaded = self.feed(
            log_line(
                "loaded",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 7, "x": 10, "y": 10}],
                cities=[],
                control_token="beef:1",
            )
        )
        self.feed(log_line("unit_moved", seq=2, unit={"id": 7, "x": 11, "y": 10}))
        with self.db:
            self.db.execute("UPDATE checkpoint SET state = '{corrupt' WHERE host = 'host'")

        rebuilt = checkpoint_state(self.db, load_checkpoint(self.db, "host"))
        self.assertEqual(rebuilt["session"], loaded["session"])
        self.assertEqual(rebuilt["units"]["7"], {"id": 7, "x": 11, "y": 10})
        self.assertEqual(rebuilt["control_token"], "beef:1")

        persisted, sync = recover_checkpoint(self.db, "host")
        self.assertEqual(persisted["units"]["7"], {"id": 7, "x": 11, "y": 10})
        self.assertFalse(sync["needs_snapshot"])
        self.assertEqual(json.loads(load_checkpoint(self.db, "host")["state"])["units"]["7"]["x"], 11)

    def test_monitor_triggers_active_snapshot_recovery_when_configured(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "monitor.sqlite3"
            responses = [
                {
                    "identity": "log1",
                    "offset": 0,
                    "reset": True,
                    "data": log_line("unit_moved", seq=2, unit={"id": 1, "x": 2, "y": 3}),
                },
                {
                    "identity": "log1",
                    "offset": len(log_line("unit_moved", seq=2, unit={"id": 1, "x": 2, "y": 3})),
                    "reset": False,
                    "data": log_line("snapshot", seq=3, ruleset="RULESET_EXPANSION_2", units=[{"id": 1, "x": 2, "y": 3}], cities=[]),
                },
            ]
            index = {"i": 0}
            def request_snapshot(reason):
                self.assertTrue(monitor.status["sync"]["needs_snapshot"])
                self.assertEqual(monitor.status["sync"]["reason"], reason)
                return {"status": "requested", "detail": "mod", "reason": reason}

            requester = Mock(side_effect=request_snapshot)

            def reader(_cp):
                i = index["i"]
                index["i"] += 1
                if i < len(responses):
                    return responses[i]
                monitor.stop.set()
                return {"identity": "log1", "offset": _cp["offset"], "reset": False, "data": b""}

            monitor = Monitor("laptop", db_path, reader, request_snapshot=requester, recovery_interval=0)
            orig_wait = monitor.stop.wait
            monitor.stop.wait = lambda _timeout: orig_wait(0.01)
            monitor.run()

            requester.assert_called_once_with("delta_without_snapshot")
            self.assertEqual(monitor.status["game"]["units"]["1"], {"id": 1, "x": 2, "y": 3})
            self.assertFalse(monitor.status["sync"]["needs_snapshot"])
            self.assertEqual(monitor.status["sync"]["recovery_count"], 1)

    def test_turn_player_mismatch_and_unknown_unit_recover_on_snapshot(self):
        self.feed(
            log_line(
                "loaded",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 1, "x": 1, "y": 1}],
                cities=[],
                control_token="tok:1",
            )
        )
        state = self.feed(log_line("unit_moved", seq=2, turn=2, unit={"id": 1, "x": 2, "y": 1}))
        self.assertEqual(state["turn"], 1)
        self.assertEqual(state["units"]["1"]["x"], 1)
        self.assertEqual(load_sync_status(self.db, "host")["reason"], "turn_mismatch")

        self.feed(log_line("cities_updated", seq=2, player=1, cities=[]))
        self.assertEqual(load_sync_status(self.db, "host")["reason"], "player_mismatch")

        state = self.feed(log_line("unit_moved", seq=2, unit={"id": 99, "x": 4, "y": 5}))
        self.assertEqual(state["units"]["99"], {"id": 99, "x": 4, "y": 5})
        self.assertEqual(load_sync_status(self.db, "host")["reason"], "unknown_unit")

        healed = self.feed(
            log_line(
                "turn",
                seq=3,
                turn=2,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 1, "x": 2, "y": 1}, {"id": 99, "x": 4, "y": 5}],
                cities=[],
                control_token="tok:1",
            )
        )
        self.assertEqual(healed["turn"], 2)
        sync = load_sync_status(self.db, "host")
        self.assertFalse(sync["needs_snapshot"])
        self.assertEqual(sync["recovery_count"], 1)

    def test_truncated_optional_visibility_enrichment_does_not_loop_needs_snapshot(self):
        self.feed(
            log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[{"id": 1, "x": 1, "y": 1}], cities=[]),
            chunk_size=4096,
        )
        # Simulate Civ VI print() truncating a large visibility resources_updated line mid-JSON
        truncated = MARKER + b'{"event":"resources_updated","player":0,"seq":99,"turn":47,"visibility":{"visible_foreign_units":[{"id":19661\n'
        self.feed(truncated, chunk_size=4096)
        sync = load_sync_status(self.db, "host")
        self.assertFalse(sync["needs_snapshot"])
        self.assertEqual(sync["malformed_count"], 1)

    def test_request_snapshot_sanitizes_reason(self):
        tuner = Mock()
        tuner.run.return_value = "requested|fallback"
        result = request_snapshot(tuner, 'bad"; os.exit()')
        self.assertEqual(result["status"], "requested")
        self.assertEqual(result["detail"], "fallback")
        self.assertNotIn('"', result["reason"])
        self.assertIn(f'local reason = "{result["reason"]}"', tuner.run.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
