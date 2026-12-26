import unittest
from unittest.mock import patch

from civ6_advisor.actions.catalog import ACTIONS, validate
from civ6_advisor.actions.lifecycle import operate, script_for
from civ6_advisor.actions.service import game_script


class TestLifecycle(unittest.TestCase):
    def test_game_setup_is_bounded(self):
        setup = dict(op="open", difficulty="DIFFICULTY_DEITY", leader="LEADER_QIN",
                     speed="GAMESPEED_STANDARD", map="Continents.lua", size="MAPSIZE_STANDARD", seed=123)
        script = script_for(setup)
        self.assertIn("ServerType.SERVER_TYPE_NONE", script)
        self.assertIn("MAPSIZE_STANDARD", script)
        for key, value in (("seed", True), ("map", "../example.lua"), ("leader", '";print(123);'),
                           ("op", "custom"), ("difficulty", "DEITY")):
            with self.assertRaises(ValueError):
                script_for({**setup, key: value})

    def test_only_private_verified_slots(self):
        save = dict(op="save", identity="aaaa-bbbb-cccc-dddd", turn=5, slot="XW_" + "a" * 24)
        script = script_for(save)
        self.assertIn("Civ6Advisor_SaveIdentity", script)
        self.assertIn("GetCurrentGameTurn", script)
        self.assertIn("IsAnyMultiplayer", script)
        for operation in ("save", "resume", "load"):
            with self.assertRaises(ValueError):
                script_for({**save, "op": operation, "slot": "../manual"})
        with patch("civ6_advisor.actions.lifecycle.slot_size", return_value=1):
            with self.assertRaisesRegex(RuntimeError, "overwrite"):
                operate(save, None)
        with patch("civ6_advisor.actions.lifecycle.slot_size", return_value=-1):
            with self.assertRaisesRegex(RuntimeError, "Missing"):
                operate({**save, "op": "load"}, None)

    def test_mandatory_action_has_no_raze_choice(self):
        action = ACTIONS["resolve_mandatory"]
        with self.assertRaises(ValueError):
            validate(action, {"blocker": "RAZE"})
        args = {"blocker": "ENDTURN_BLOCKING_CONSIDER_RAZE_CITY"}
        validate(action, args)
        script = game_script(action, args, {"turn": 3, "player": 0, "control_token": "test"}, "test", True)
        self.assertIn("CityDestroyDirectives.KEEP", script)
        self.assertNotIn("CityDestroyDirectives.RAZE", script)
        self.assertIn("GetFirstEndTurnBlocking", script)

    def test_required_choices_are_bound_to_current_blocker(self):
        action = ACTIONS["resolve_mandatory"]
        for kind, token in (
            ("CONSIDER_DISLOYAL_CITY", "GetNextRebelledCity"),
            ("WORLD_CONGRESS_LOOK", "WORLD_CONGRESS_LOOKED_AT_AVAILABLE"),
            ("EMERGENCY_NEEDS_ATTENTION", "REJECT_EMERGENCY"),
        ):
            args = {"blocker": "ENDTURN_BLOCKING_" + kind}
            validate(action, args)
            script = game_script(action, args, {"turn": 2, "player": 0, "control_token": "test"}, "test", True)
            self.assertIn("GetFirstEndTurnBlocking(me) ~= blocker", script)
            self.assertIn(token, script)
            self.assertNotIn("ACCEPT_EMERGENCY", script)
        with self.assertRaises(ValueError):
            validate(action, {"blocker": "ENDTURN_BLOCKING_UNKNOWN"})
