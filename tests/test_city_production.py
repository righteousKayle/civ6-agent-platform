import json
import sqlite3
import unittest

from civ6_advisor.state.store import MARKER, SCHEMA, checkpoint_state, ingest, load_checkpoint, parse_event


def log_line(event, **fields):
    payload = {"event": event, "player": 0, "turn": 1, **fields}
    return MARKER + json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\r\n"


class CityProductionTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def append(self, line):
        checkpoint = load_checkpoint(self.db, "replay")
        return ingest(self.db, "replay", checkpoint, {
            "identity": "fixture",
            "offset": checkpoint["offset"] if checkpoint else 0,
            "reset": checkpoint is None,
            "data": line,
        })

    def test_same_turn_change_and_reload(self):
        city = {"id": 65536, "name": "新城", "production": {"hash": 42, "name": "斥候"}}
        before = self.append(log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[], cities=[city]))

        project = {"hash": -71, "name": "投石兵"}
        updated = self.append(log_line("cities_updated", cities=[{**city, "production": project}]))
        self.assertEqual(updated["cities"][0]["production"], project)
        self.assertEqual(updated["session"], before["session"])
        self.assertEqual(updated["turn"], before["turn"])

        old_turn = self.append(log_line("cities_updated", turn=0, cities=[]))
        self.assertEqual(old_turn["cities"], updated["cities"])
        reloaded = self.append(log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[], cities=[city]))
        self.assertNotEqual(reloaded["session"], updated["session"])
        self.assertEqual(reloaded["cities"][0], city)

    def test_legacy_snapshot_and_city_without_production(self):
        legacy = self.append(log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[]))
        self.assertIsNone(legacy["cities"])
        empty = self.append(log_line("cities_updated", cities=[]))
        self.assertEqual(empty["cities"], [])
        idle_city = {"id": 1, "name": '长安 "东"', "production": None}
        city = self.append(log_line("cities_updated", cities=[idle_city]))
        self.assertEqual(city["cities"][0], idle_city)
        self.assertIsNone(parse_event(log_line("cities_updated", cities=[{"id": 1}])))

    def test_control_token_recovered_from_snapshot_for_an_older_checkpoint(self):
        self.append(log_line("loaded", ruleset="RULESET_EXPANSION_2", units=[], control_token="abcd:1"))
        self.append(log_line("cities_updated", cities=[]))
        old_state = json.loads(load_checkpoint(self.db, "replay")["state"])
        del old_state["control_token"]
        self.db.execute("UPDATE checkpoint SET state = ?", (json.dumps(old_state),))
        state = checkpoint_state(self.db, load_checkpoint(self.db, "replay"))
        self.assertEqual(state["control_token"], "abcd:1")


if __name__ == "__main__":
    unittest.main()
