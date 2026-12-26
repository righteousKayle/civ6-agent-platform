import unittest
from unittest.mock import Mock, patch

from civ6_advisor.actions.catalog import ACTIONS, validate
from civ6_advisor.actions.lifecycle import operate, script_for
from civ6_advisor.actions.service import game_script
from civ6_advisor.actions.tuner import Tuner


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

    def test_congress_vote_guards_non_table_resolution_entries(self):
        action = ACTIONS["congress_vote"]
        args = {"resolution": -1027166762, "option": 1, "target_index": 0, "votes": 1}
        validate(action, args)
        script = game_script(action, args, {"turn": 121, "player": 0, "control_token": "test"}, "test", True)
        self.assertIn('type(entry) == "table"', script)
        self.assertIn('type(targets) == "table"', script)

    def test_inspect_parses_fractional_unit_movement(self):
        from civ6_advisor.actions.service import ActionService
        tuner = Mock()
        core = [
            "true", "NO_ENDTURN_BLOCKING", "true", "false", "", "",
            "", "",
            "589824,UNIT_WARRIOR,35,13,0.25,0,-1;131073,UNIT_ARCHER,42,12,2.0,0,-1",
            "", "-,-", "", "", "", "", "", "observed", "", "",
        ]
        tuner.run.return_value = "observed|" + "|".join(core)
        service = ActionService(tuner, lambda: {})
        inspected = service.inspect({"player": 0, "turn": 182, "control_token": "t"})
        self.assertEqual(inspected["units"]["589824"]["moves"], 0.25)
        self.assertEqual(inspected["units"]["131073"]["moves"], 2)

    def test_open_load_resume_enable_autostart_and_open_clears_gamemodes(self):
        setup = dict(op="open", difficulty="DIFFICULTY_PRINCE", leader="LEADER_QIN",
                     speed="GAMESPEED_ONLINE", map="Continents.lua", size="MAPSIZE_DUEL", seed=42)
        open_script = script_for(setup)
        self.assertIn("Automation.SetAutoStartEnabled(true)", open_script)
        self.assertIn("GAMEMODE_%", open_script)
        self.assertIn("GameConfiguration.SetValue(row.ConfigurationId, false)", open_script)
        slot = "XW_" + "b" * 24
        for op in ("load", "resume"):
            script = script_for(dict(op=op, slot=slot))
            self.assertIn("Automation.SetAutoStartEnabled(true)", script)
        menu_script = script_for(dict(op="menu", identity="aaaa-bbbb-cccc-dddd", turn=83))
        self.assertIn("UI.ReleasePauseEvent", menu_script)
        self.assertIn("Events.ExitToMainMenu()", menu_script)

    def test_operate_closes_tuner_only_on_scene_transitions(self):
        slot = "XW_" + "c" * 24
        setup = dict(op="open", difficulty="DIFFICULTY_PRINCE", leader="LEADER_QIN",
                     speed="GAMESPEED_ONLINE", map="Continents.lua", size="MAPSIZE_DUEL", seed=42)
        for req in (
            setup,
            dict(op="load", slot=slot),
            dict(op="resume", slot=slot),
            dict(op="menu", identity="aaaa-bbbb-cccc-dddd", turn=261),
        ):
            tuner = Mock()
            tuner._ensure_connection.return_value = Mock()
            tuner._run_index.return_value = "requested"
            ctx = {"InGame": 2} if req["op"] == "menu" else {"MainMenu": 1}
            with patch("civ6_advisor.actions.lifecycle.windows", return_value=""), \
                    patch("civ6_advisor.actions.lifecycle.slot_size", return_value=1024), \
                    patch("civ6_advisor.actions.lifecycle.contexts", return_value=ctx):
                self.assertEqual(operate(req, tuner), "requested")
            tuner.close.assert_called_once()

        # In-place activate and save keep the persistent FireTuner tunnel open.
        tuner = Mock()
        tuner._ensure_connection.return_value = Mock()
        tuner._run_index.return_value = "ready"
        with patch("civ6_advisor.actions.lifecycle.contexts", return_value={"LoadScreen": 3}):
            self.assertEqual(operate(dict(op="activate"), tuner), "ready")
        tuner.close.assert_not_called()

        tuner = Mock()
        tuner._ensure_connection.return_value = Mock()
        tuner._run_index.return_value = "requested"
        tuner.dismiss_info_popups.return_value = []
        with patch("civ6_advisor.actions.lifecycle.slot_size", side_effect=[-1, 100, 100]), \
                patch("civ6_advisor.actions.lifecycle.time.sleep"), \
                patch("civ6_advisor.actions.lifecycle.contexts", return_value={"InGame": 2}):
            self.assertEqual(operate(dict(op="save", identity="aaaa-bbbb-cccc-dddd", turn=10, slot=slot), tuner), "saved")
        tuner.close.assert_not_called()

    def test_operate_save_dismisses_info_popups_before_saving(self):
        slot = "XW_" + "d" * 24
        tuner = Mock()
        tuner._ensure_connection.return_value = Mock()
        tuner._run_index.return_value = "requested"
        tuner.dismiss_info_popups.return_value = ["WonderBuiltPopup"]
        with patch("civ6_advisor.actions.lifecycle.slot_size", side_effect=[-1, 100, 100]), \
                patch("civ6_advisor.actions.lifecycle.time.sleep"), \
                patch("civ6_advisor.actions.lifecycle.contexts", return_value={"InGame": 2}):
            self.assertEqual(operate(dict(op="save", identity="aaaa-bbbb-cccc-dddd", turn=128, slot=slot), tuner), "saved")
        tuner.dismiss_info_popups.assert_called_once_with()
        tuner._run_index.assert_called_once()
        tuner.close.assert_not_called()

    def test_inspect_lua_expands_move_options_to_ring_3_when_ring_1_empty(self):
        from pathlib import Path
        inspect_lua = Path("civ6_advisor/actions/inspect.lua").read_text(encoding="utf-8")
        self.assertIn("for radius = 1, 3 do", inspect_lua)
        self.assertIn("if #available > 0 then break end", inspect_lua)

    def test_inspect_parses_completed_district_sites(self):
        from pathlib import Path
        from civ6_advisor.actions.service import ActionService
        inspect_lua = Path("civ6_advisor/actions/inspect.lua").read_text(encoding="utf-8")
        self.assertIn("completedDistrictSitesList", inspect_lua)
        tuner = Mock()
        core = [
            "true", "NO_ENDTURN_BLOCKING", "true", "false", "", "",
            "", "", "", "", "-,-", "", "", "", "", "", "observed", "", "",
        ]
        # extra[0..40] are 41 slots; extra[41] is completed_district_sites.
        extra = [""] * 41 + ["65536:DISTRICT_CAMPUS:10:5;131073:DISTRICT_THEATER:12:8"]
        extra[15] = "0"
        tuner.run.return_value = "observed|" + "|".join(core + extra)
        service = ActionService(tuner, lambda: {})
        inspected = service.inspect({"player": 0, "turn": 100, "control_token": "t"})
        self.assertEqual(inspected["completed_district_sites"], [
            {"city_id": 65536, "item": "DISTRICT_CAMPUS", "x": 10, "y": 5},
            {"city_id": 131073, "item": "DISTRICT_THEATER", "x": 12, "y": 8},
        ])

    def test_connection_contexts_drains_all_frames_when_include_all(self):
        from civ6_advisor.actions.tuner import Connection
        proc = Mock()
        proc.stdin.fileno.return_value = 10
        with patch("civ6_advisor.actions.tuner.os.set_blocking"):
            conn = Connection(proc)
        with patch.object(conn, "send"), \
                patch.object(conn, "receive", side_effect=["LS:1:InGame", "LS:9:NaturalDisasterPopup", TimeoutError()]):
            partial = conn.contexts(include_all=False)
        self.assertEqual(partial, {"InGame": 1})

        with patch.object(conn, "send"), \
                patch.object(conn, "receive", side_effect=["LS:1:InGame", "LS:9:NaturalDisasterPopup", TimeoutError()]):
            full = conn.contexts(include_all=True)
        self.assertEqual(full, {"InGame": 1, "NaturalDisasterPopup": 9})

    def test_dismiss_info_popups_uses_turn_end_fallback_for_locked_cinematic_popups(self):
        from civ6_advisor.actions.tuner import DISMISS_LOCKED_POPUP_LUA, DISMISS_POPUP_LUA
        tuner = Tuner("win-host")
        conn = Mock()
        calls = []

        def fake_run_index(connection, index, lua, timeout=5.0):
            self.assertIs(connection, conn)
            calls.append((index, lua))
            return "closed|1" if index == 9 else "closed|0"

        ctx_map = {
            "InGame": 1,
            "NaturalDisasterPopup": 9,
            "NaturalWonderPopup": 10,
            "WonderBuiltPopup": 11,
        }
        with patch.object(tuner, "_contexts_with_reconnect", return_value=(conn, ctx_map)), \
                patch.object(tuner, "_run_index", side_effect=fake_run_index):
            closed = tuner.dismiss_info_popups()

        self.assertEqual(closed, ["NaturalDisasterPopup"])
        by_index = dict(calls)
        self.assertEqual(set(by_index), {9, 10, 11})
        self.assertEqual(by_index[9], DISMISS_LOCKED_POPUP_LUA)
        self.assertIn("OnLocalPlayerTurnEnd", by_index[9])
        self.assertEqual(by_index[10], DISMISS_LOCKED_POPUP_LUA)
        self.assertIn("OnLocalPlayerTurnEnd", by_index[10])
        self.assertEqual(by_index[11], DISMISS_POPUP_LUA)
        self.assertNotIn("OnLocalPlayerTurnEnd", by_index[11])
        self.assertIn("IsInPopupQueue", DISMISS_POPUP_LUA)
        self.assertIn("IsInPopupQueue", DISMISS_LOCKED_POPUP_LUA)

    def test_execute_dismisses_blocking_info_popup_before_submitting_action(self):
        from civ6_advisor.actions.service import ActionService
        tuner = Mock()
        tuner.run.side_effect = ["popup_active|cinematic", "submitted"]
        tuner.dismiss_info_popups.return_value = ["WonderBuiltPopup"]
        state = {"connection": "connected", "game": {"session": "15:1", "turn": 128, "player": 0, "control_token": "tok"}}
        service = ActionService(tuner, lambda: state)
        with patch("civ6_advisor.actions.service.time.sleep"):
            result = service.execute("research", {"item": "TECH_BRONZE_WORKING"}, "15:1", 128, "req-1", False)
        self.assertEqual(result, {"status": "submitted", "detail": None, "request_id": "req-1"})
        tuner.dismiss_info_popups.assert_called_once_with()
        self.assertEqual(tuner.run.call_count, 2)
        first_script = tuner.run.call_args_list[0].args[0]
        second_script = tuner.run.call_args_list[1].args[0]
        self.assertIn('["check_popup"]=true', first_script)
        self.assertIn('"WonderBuiltPopup"', first_script)
        self.assertNotIn('["check_popup"]=true', second_script)

        # check_only must not enable check_popup or dismiss popups.
        tuner.reset_mock()
        tuner.run.side_effect = ["ready"]
        preview = service.execute("research", {"item": "TECH_BRONZE_WORKING"}, "15:1", 128, "req-2", True)
        self.assertEqual(preview, {"status": "ready", "detail": None, "request_id": "req-2"})
        tuner.dismiss_info_popups.assert_not_called()
        self.assertNotIn('["check_popup"]=true', tuner.run.call_args.args[0])


class TestTunerReconnect(unittest.TestCase):
    def test_ensure_connection_respawns_when_tunnel_exited(self):
        tuner = Tuner("win-host")
        dead_proc = Mock()
        dead_proc.poll.return_value = 0
        dead_conn = Mock(process=dead_proc)
        tuner.connection = dead_conn

        fresh_proc = Mock()
        fresh_proc.poll.return_value = None
        fresh_proc.stdin.fileno.return_value = 10
        with patch("civ6_advisor.actions.tuner.subprocess.Popen", return_value=fresh_proc) as popen, \
                patch("civ6_advisor.actions.tuner.os.set_blocking"):
            conn = tuner._ensure_connection()

        self.assertIsNot(conn, dead_conn)
        self.assertIs(conn.process, fresh_proc)
        dead_proc.stdin.close.assert_called_once()
        popen.assert_called_once()

    def test_run_reconnects_once_on_context_lookup_oserror(self):
        tuner = Tuner("win-host")
        first = Mock()
        first.game_context.side_effect = BrokenPipeError("stale tunnel")
        second = Mock()
        second.game_context.return_value = 42
        with patch.object(tuner, "_ensure_connection", side_effect=[first, second]) as ensure, \
                patch.object(tuner, "close") as close, \
                patch.object(tuner, "_run_index", return_value="ready") as run_index:
            result = tuner.run('respond("ready")')

        self.assertEqual(result, "ready")
        self.assertEqual(ensure.call_count, 2)
        close.assert_called_once()
        run_index.assert_called_once_with(second, 42, 'respond("ready")', timeout=5.0)

    def test_run_never_retries_command_after_oserror(self):
        tuner = Tuner("win-host")
        conn = Mock()
        conn.game_context.return_value = 7
        with patch.object(tuner, "_ensure_connection", return_value=conn), \
                patch.object(tuner, "close") as close, \
                patch.object(tuner, "_run_index", side_effect=BrokenPipeError("during write")) as run_index:
            with self.assertRaises(BrokenPipeError):
                tuner.run('respond("write")')

        run_index.assert_called_once()
        close.assert_called_once()
