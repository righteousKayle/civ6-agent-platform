import json
import re
import sqlite3
import unittest
from pathlib import Path

from civ6_advisor.state.store import MARKER, SCHEMA, ingest, load_checkpoint, load_sync_status


ROOT = Path(__file__).resolve().parents[1]
LUA_PROBE = ROOT / "mod" / "Civ6AdvisorProbe" / "Civ6AdvisorProbe.lua"
MODINFO = ROOT / "mod" / "Civ6AdvisorProbe" / "Civ6AdvisorProbe.modinfo"


def log_line(event, **fields):
    payload = {"event": event, "player": 0, "turn": 25, **fields}
    return MARKER + json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\r\n"


def _strip_lua_strings_and_comments(source):
    """Strip Lua line/block comments and quoted strings for structural validation."""
    out = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "-" and i + 1 < n and source[i + 1] == "-":
            if source[i + 2:i + 4] == "[[":
                end = source.find("]]", i + 4)
                i = n if end < 0 else end + 2
            else:
                end = source.find("\n", i + 2)
                i = n if end < 0 else end
        elif ch in ('"', "'"):
            quote = ch
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                elif source[i] == quote:
                    i += 1
                    break
                else:
                    i += 1
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


class LuaProbeStaticTest(unittest.TestCase):
    def test_lua_probe_syntax_structure_and_module1_coverage(self):
        source = LUA_PROBE.read_text(encoding="utf-8")
        cleaned = _strip_lua_strings_and_comments(source)

        self.assertEqual(cleaned.count("("), cleaned.count(")"))
        self.assertEqual(cleaned.count("{"), cleaned.count("}"))
        self.assertEqual(cleaned.count("["), cleaned.count("]"))

        tokens = re.findall(r"\b[A-Za-z_][A-Za-z0-9_]*\b", cleaned)
        openers = sum(1 for tok in tokens if tok in ("function", "if", "for", "while"))
        closers = sum(1 for tok in tokens if tok == "end")
        self.assertEqual(openers, closers, f"Unbalanced Lua blocks: openers={openers}, closers={closers}")

        self.assertNotIn("table.unpack", cleaned)
        self.assertNotIn("//", cleaned)
        self.assertIsNone(re.search(r":(number|string|table|boolean)\b", cleaned))

        required_symbols = [
            "CollectGameVersion",
            "BuildUnitsAndUpgrades",
            "BuildCitiesData",
            "BuildGoldData",
            "BuildStrategicResourcesData",
            "BuildTechData",
            "BuildCivicData",
            "BuildEnvoysData",
            "BuildVisibilityData",
            "InspectWorkingDeal",
            "Civ6AdvisorRequestSnapshot",
            "Events.LoadGameViewStateDone",
            "Events.LocalPlayerTurnBegin",
            "Events.UnitMoveComplete",
            "Events.UnitUpgraded",
            "Events.UnitAddedToMap",
            "Events.UnitRemovedFromMap",
            "Events.CityProductionChanged",
            "Events.TreasuryChanged",
            "Events.PlayerResourceChanged",
            "Events.ResearchChanged",
            "Events.ResearchCompleted",
            "Events.CivicChanged",
            "Events.CivicCompleted",
            "Events.GovernmentPolicyChanged",
            "Events.InfluenceGiven",
            "Events.DiplomacyStatement",
            "Events.DiplomacyDealEnacted",
            "Events.DiplomacySessionClosed",
            "JSON_NULL",
        ]
        for sym in required_symbols:
            self.assertIn(sym, source, f"Missing expected symbol in Civ6AdvisorProbe.lua: {sym}")

        modinfo = MODINFO.read_text(encoding="utf-8")
        self.assertIn('version="5"', modinfo)
        self.assertIn('<AddGameplayScripts', modinfo)
        self.assertIn('Civ6AdvisorSaveIdentity.lua', modinfo)
        self.assertIn("Civ6AdvisorProbe.lua", modinfo)
        self.assertIn("Civ6AdvisorProbe.xml", modinfo)


class ProbeStateIngestionTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def feed(self, *lines):
        state = None
        for line in lines:
            cp = load_checkpoint(self.db, "civ6-windows")
            state = ingest(
                self.db,
                "civ6-windows",
                cp,
                {
                    "identity": "lua-log",
                    "offset": cp["offset"] if cp else 0,
                    "reset": cp is None,
                    "data": line,
                },
            )
        return state

    def test_save_identity_survives_turns_and_reload_without_leaking_to_a_new_game(self):
        snapshot = {"ruleset": "RULESET_EXPANSION_2", "units": []}
        original = self.feed(log_line("loaded", save_identity="a-b-c-d", **snapshot))
        next_turn = self.feed(log_line("turn", turn=26, **snapshot))
        reloaded = self.feed(log_line("loaded", save_identity="a-b-c-d", **snapshot))
        restarted = self.feed(log_line("loaded", save_identity="a-b-c-e", **snapshot))
        legacy = self.feed(log_line("loaded", **snapshot))

        self.assertEqual(next_turn["save_identity"], original["save_identity"])
        self.assertNotEqual(reloaded["session"], original["session"])
        self.assertEqual(reloaded["save_identity"], original["save_identity"])
        self.assertNotEqual(restarted["save_identity"], original["save_identity"])
        self.assertNotIn("save_identity", legacy)

    def test_spilled_snapshot_populates_all_extended_state_fields_without_gaps(self):
        state = self.feed(
            log_line(
                "loaded",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                game_version={"version": "1.0.12.9", "raw": "1.0.12.9 (564030)"},
                units=[
                    {
                        "id": 65536,
                        "type": "UNIT_WARRIOR",
                        "name": "勇士",
                        "x": 20,
                        "y": 31,
                        "hp": 100,
                        "moves": 2,
                        "in_territory": True,
                        "can_upgrade": True,
                    }
                ],
                cities=[
                    {
                        "id": 1,
                        "name": "西安",
                        "x": 20,
                        "y": 30,
                        "population": 4,
                        "production": {"hash": 101, "type": "BUILDING_MONUMENT", "name": "纪念碑", "turns_left": 3},
                    }
                ],
                gold={"treasury": 130, "per_turn": 9, "yield": 15, "maintenance": 6},
                strategic_resources={"RESOURCE_IRON": {"stockpile": 25, "per_turn": 2, "cap": 50}},
                control_token="probe:1",
            ),
            log_line(
                "resources_updated",
                seq=2,
                tech={"current": "TECH_MASONRY", "turns_left": 4, "science_per_turn": 12.5},
                civic={"current": "CIVIC_EARLY_EMPIRE", "turns_left": 5, "culture_per_turn": 8.2},
            ),
            log_line(
                "resources_updated",
                seq=3,
                envoys={"available": 1, "city_states": [{"player_id": 10, "name": "日内瓦"}]},
                unit_upgrades={"65536": {"from_type": "UNIT_WARRIOR", "to_type": "UNIT_SWORDSMAN", "gold": 55}},
            ),
            log_line(
                "resources_updated",
                seq=4,
                visibility={"revealed_plots": 142, "visible_plots": 38},
            ),
        )

        sync = load_sync_status(self.db, "civ6-windows")
        self.assertFalse(sync["needs_snapshot"])
        self.assertEqual(sync["gap_count"], 0)
        self.assertEqual(state["seq"], 4)
        self.assertEqual(state["game_version"]["version"], "1.0.12.9")
        self.assertEqual(state["gold"]["treasury"], 130)
        self.assertEqual(state["tech"]["current"], "TECH_MASONRY")
        self.assertEqual(state["civic"]["current"], "CIVIC_EARLY_EMPIRE")
        self.assertEqual(state["envoys"]["available"], 1)
        self.assertEqual(state["unit_upgrades"]["65536"]["to_type"], "UNIT_SWORDSMAN")
        self.assertEqual(state["visibility"]["revealed_plots"], 142)

    def test_unit_lifecycle_events_update_state_cleanly(self):
        self.feed(
            log_line(
                "loaded",
                seq=1,
                ruleset="RULESET_EXPANSION_2",
                units=[{"id": 10, "type": "UNIT_WARRIOR", "x": 5, "y": 5, "hp": 100, "moves": 2}],
                cities=[],
                control_token="probe:2",
            )
        )
        added = self.feed(
            log_line("unit_added", seq=2, unit={"id": 11, "type": "UNIT_BUILDER", "x": 6, "y": 5, "hp": 100, "moves": 2})
        )
        self.assertIn("11", added["units"])
        upgraded = self.feed(
            log_line("unit_upgraded", seq=3, unit={"id": 10, "type": "UNIT_SWORDSMAN", "x": 5, "y": 5, "hp": 100, "moves": 0})
        )
        self.assertEqual(upgraded["units"]["10"]["type"], "UNIT_SWORDSMAN")
        removed = self.feed(log_line("unit_removed", seq=4, unit_id=11))
        self.assertNotIn("11", removed["units"])
        self.assertFalse(load_sync_status(self.db, "civ6-windows")["needs_snapshot"])


if __name__ == "__main__":
    unittest.main()
