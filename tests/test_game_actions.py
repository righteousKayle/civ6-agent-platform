import sys
import unittest
import ctypes
import ctypes.util
from pathlib import Path
from unittest.mock import Mock, patch

from civ6_advisor.actions.catalog import ACTIONS
from civ6_advisor.actions.service import ActionService, game_script
from civ6_advisor.actions.tuner import Connection, Tuner


GAME = {"session": "2:123", "turn": 1, "player": 0, "control_token": "beef:3"}


class GameActionsTest(unittest.TestCase):
    def test_first_meet_choices_for_existing_observer(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_openlibs.argtypes = [ctypes.c_void_p]
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_pcallk.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong, ctypes.c_void_p]
        lua.lua_pcallk.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        lua.luaL_openlibs(state)
        source = Path('civ6_advisor/actions/observe.lua').read_text()
        script = '''
ExposedMembers = {Civ6AdvisorControlToken = "token"}
DiplomacyManager = {IsSessionIDOpen = function(id) return id == 4 end}
Civ6AdvisorDialogueObserver = true
Civ6AdvisorDialogue = {id=4, token="token", kind="FIRST_MEET_NEAR_INITIATOR", subtype="NONE", choices=""}
''' + source + '''
assert(pendingDialogue(0).choices == "WELCOME,EXIT")
Civ6AdvisorDialogue.subtype = "POSITIVE"
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "DECLARE_FRIEND"
Civ6AdvisorDialogue.subtype = "AI_REFUSE_DEAL"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "DIPLOMATIC_KUDO"
Civ6AdvisorDialogue.subtype = "NONE"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "DIPLOMATIC_WARNING"
Civ6AdvisorDialogue.subtype = "NONE"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "DECLARE_SURPRISE_WAR"
Civ6AdvisorDialogue.subtype = "NONE"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "RESIDENT_EMBASSY"
Civ6AdvisorDialogue.subtype = "AI_ACCEPT_DEAL"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "EXIT")
Civ6AdvisorDialogue.kind = "UNKNOWN_DECISION"
Civ6AdvisorDialogue.subtype = "NONE"
Civ6AdvisorDialogue.choices = ""
assert(pendingDialogue(0).choices == "")
Civ6AdvisorDialogue.id = 5
assert(pendingDialogue(0) == nil)
'''
        self.assertEqual(lua.luaL_loadstring(state, script.encode()), 0)
        self.assertEqual(lua.lua_pcallk(state, 0, 0, 0, 0, None), 0)

    def setUp(self):
        self.tuner = Mock()
        self.tuner.run.return_value = "submitted"
        self.service = ActionService(self.tuner, lambda: {"connection": "connected", "game": GAME})

    def test_writes_are_bound_to_game_and_turn(self):
        wrong = self.service.execute("move_unit", {"unit_id": 8, "x": 4, "y": 3},
                                     "2:100", 1, "test", False)
        self.assertEqual(wrong["status"], "blocked")
        self.tuner.run.assert_not_called()
        actual = self.service.execute("move_unit", {"unit_id": 8, "x": 4, "y": 3},
                                      GAME["session"], 1, "test", False)
        self.assertEqual(actual["status"], "submitted")
        script = self.tuner.run.call_args.args[0]
        self.assertIn('local expectedToken = "beef:3"', script)
        self.assertIn('local requestId = "test"', script)

    def test_rejects_undeclared_and_unescaped_action_parameters(self):
        for params in ({"city_id": 1, "item": 'UNIT_SCOUT"; bad()'},
                       {"city_id": 1, "item": "UNIT_SCOUT", "x": 1}):
            with self.assertRaises(ValueError):
                self.service.execute("set_production", params, GAME["session"], 1, "test", False)
        self.tuner.run.assert_not_called()

    def test_preview_and_unknown_result(self):
        script = game_script(ACTIONS["end_turn"], {}, GAME, "test", True)
        self.assertIn("local checkOnly = true", script)
        self.tuner.run.side_effect = TimeoutError("reply lost")
        result = self.service.execute("end_turn", {}, GAME["session"], 1, "test", False)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["request_id"], "test")

    def test_windows_frames_and_persistent_connection(self):
        server = r'''
import re, struct, sys
while header := sys.stdin.buffer.read(8):
    length, tag = struct.unpack("<Ii", header)
    payload = sys.stdin.buffer.read(length).rstrip(b"\0")
    if payload == b"LSQ:":
        result = b"LSQ:4\0GameCore_Tuner\0" + b"15\0InGame"
    else:
        assert tag == 3 and payload.startswith(b"CMD:15:")
        token = re.search(rb'CIV6_CONTROL_[a-f0-9]+\|',payload)[0]
        result = b"O\0InGame: " + token + b"ready"
    response = result + b"\0"
    sys.stdout.buffer.write(struct.pack("<Ii",len(response),tag) + response)
    sys.stdout.buffer.flush()
'''
        tuner = Tuner("unused")
        tuner.command = [sys.executable, "-u", "-c", server]
        self.addCleanup(tuner.close)
        self.assertEqual(tuner.run('respond("ready")'), "ready")
        first = tuner.connection
        self.assertEqual(tuner.run('respond("ready")'), "ready")
        self.assertIs(tuner.connection, first)

    def test_stalled_windows_pipe_drops_the_connection(self):
        tuner = Tuner("unused")
        tuner.command = [sys.executable, "-c", "import time; time.sleep(30)"]
        self.addCleanup(tuner.close)
        with patch.object(Connection, "game_context", return_value=15):
            with self.assertRaisesRegex(ConnectionError, "did not accept the request"):
                tuner.run("--" + "x" * (1024 * 1024))
        self.assertIsNone(tuner.connection)

    def test_inspect_parses_builder_tasks(self):
        # 19 core fields + 6 extra fields (economy, city_states, met_civs, city_meta, avail_govs, builder_tasks)
        core = [
            "true", "NONE", "false", "false", "TECH_MINING", "CIVIC_CODE_OF_LAWS",
            "TECH_POTTERY", "CIVIC_CRAFTSMANSHIP",
            "196608,UNIT_BUILDER,56,14,2,0,-1",
            "65536,56,14,2,0,-",
            "-,-", "", "196608", "", "", "skip_unit",
            "observed", "", "",
        ]
        extra = [
            "50,5,3,2,0,0,0,0,0,0,0,酋邦,0",
            "", "", "", "",
            "196608,56,14,3,IMPROVEMENT_MINE,57:14:IMPROVEMENT_PASTURE:RESOURCE_CATTLE:牛:TERRAIN_GRASS::1/55:15:IMPROVEMENT_FARM:::TERRAIN_PLAINS::1",
        ]
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)
        self.assertEqual(len(inspected["builder_tasks"]), 1)
        bt = inspected["builder_tasks"][0]
        self.assertEqual(bt["unit_id"], 196608)
        self.assertEqual(bt["charges"], 3)
        self.assertEqual(bt["can_build_here"], ["IMPROVEMENT_MINE"])
        self.assertEqual(len(bt["nearby_targets"]), 2)
        self.assertEqual(bt["nearby_targets"][0]["improvement"], "IMPROVEMENT_PASTURE")
        self.assertEqual(bt["nearby_targets"][0]["resource_name"], "牛")
        self.assertEqual(bt["nearby_targets"][0]["distance"], 1)
        self.assertNotIn("priority", bt["nearby_targets"][0])

    def test_city_telemetry_and_victory_progress_are_optional(self):
        core = ["true", "NONE", "false", "false", "TECH_MINING", "CIVIC_CODE_OF_LAWS",
                "", "", "", "65536,56,14,3,0,-", "", "", "", "", "", "", "observed", "", ""]
        extra = [""] * 29
        extra[3] = "65536,首都,4,10,8,3,2,15,,4,1,2,4,,16,6,-1,2,-3"
        extra[15] = "0"
        extra[24] = "0,VICTORY_TECHNOLOGY,0;3,VICTORY_TECHNOLOGY,25"
        extra[25] = "32.5"
        extra[26] = "0,3,VICTORY_TECHNOLOGY,0"
        extra[27] = "12"
        extra[28] = "8"
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)
        city = inspected["cities"]["65536"]
        self.assertEqual(city["housing"], 4)
        self.assertEqual(city["amenities_needed"], 2)
        self.assertEqual(city["food_surplus"], 4)
        self.assertNotIn("food_stored", city)
        self.assertIsNone(city["loyalty"])
        self.assertEqual(city["loyalty_per_turn"], -3)
        self.assertEqual(inspected["victory_progress"]["3"]["VICTORY_TECHNOLOGY"], 25)
        self.assertEqual(inspected["military_strength"], 32.5)
        self.assertEqual(inspected["terminal"]["winner_team"], 3)
        self.assertEqual(inspected["tech_count"], 12)

    def test_inspect_parses_wonders_diplomacy_governors_gp_religion(self):
        core = [
            "true", "ENDTURN_BLOCKING_PRODUCTION", "false", "false",
            "TECH_MASONRY", "CIVIC_EARLY_EMPIRE",
            "TECH_IRON_WORKING,TECH_WRITING", "CIVIC_POLITICAL_PHILOSOPHY",
            "327682,UNIT_WARRIOR,20,31,2,0,-1",
            "65536,20,30,4,0,-",
            "-,-", "9,1,DELEGATION,FIRST_MEET,2,WELCOME,REFUSE,EXIT", "327682",
            "65536,UNIT_SCOUT,BUILDING_GRANARY", "", "skip_unit",
            "observed", "", "",
        ]
        extra = [
            "180,12.5,14.2,8.0,30,2.5,20,2,8,0,1,酋邦,24,31",
            "12,日内瓦,scientific,2,0,0,CIVILIZATION_GENEVA",
            "1,马其顿,亚历山大,0,-4,CIVILIZATION_MACEDON,LEADER_ALEXANDER",
            "65536,西安,0,8,10,6,5,26,100",
            "GOVERNMENT_CLASSICAL_REPUBLIC",
            "",
            # Extra[6]: placement_candidates
            "65536,BUILDING_PYRAMIDS:WONDER:14:21_30/22_30,DISTRICT_CAMPUS:DISTRICT:6:19_30",
            # Extra[7]: own_districts ~ built_wonders ~ natural_wonders
            "65536:DISTRICT_HOLY_SITE~BUILDING_STONEHENGE:1~FEATURE_PANTANAL:15:18",
            # Extra[8]: diplomacy_details ~ extra_luxuries ~ strategic_resources
            "1:CIVILIZATION_MACEDON:LEADER_ALEXANDER:DIPLOMATIC_DELEGATION/DECLARE_FRIEND/MAKE_DEAL:0:0:0:220:15.5:THEM=GOLD*95@0+ME=RESOURCE_IRON*18@0~RESOURCE_SILK=2~RESOURCE_IRON=20_2,RESOURCE_NITER=10_1",
            # Extra[9]: governors
            "1~GOVERNOR_THE_RESOURCE_MANAGER,GOVERNOR_THE_EDUCATOR~GOVERNOR_THE_DEFENDER:65536:1:GOVERNOR_PROMOTION_REDOUBT:GOVERNOR_PROMOTION_GARRISON_COMMANDER",
            # Extra[10]: great_people
            "42,GREAT_PERSON_INDIVIDUAL_HYPATIA,GREAT_PERSON_CLASS_SCIENTIST,1,1,1,600,1,400",
            # Extra[11]: religion ~ upgrades/promos ~ trade
            "1:BELIEF_RELIGIOUS_SETTLEMENTS/BELIEF_GOD_OF_THE_FORGE~327682:1:UNIT_SWORDSMAN:110:PROMOTION_BATTLECRY:15:15:0~0:1:65537_25_22_0",
        ]
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        self.assertEqual(inspected["economy"]["golden_age_threshold"], 31)
        self.assertEqual(inspected["economy"]["era_score"], 24)
        self.assertEqual(inspected["city_states"][0]["civ_type"], "CIVILIZATION_GENEVA")
        self.assertEqual(inspected["met_civs"][0]["leader_type"], "LEADER_ALEXANDER")

        self.assertEqual(len(inspected["placement_candidates"]), 1)
        items = inspected["placement_candidates"][0]["items"]
        self.assertEqual(items[0]["item"], "BUILDING_PYRAMIDS")
        self.assertEqual(items[0]["kind"], "WONDER")
        self.assertEqual(items[0]["valid_tiles"][0], {"x": 21, "y": 30})
        self.assertEqual(items[1]["item"], "DISTRICT_CAMPUS")

        self.assertEqual(inspected["city_districts"]["65536"], ["DISTRICT_HOLY_SITE"])
        self.assertEqual(inspected["built_wonders"], [{"wonder": "BUILDING_STONEHENGE", "owner_player": 1}])
        self.assertEqual(inspected["natural_wonders"], [{"feature": "FEATURE_PANTANAL", "x": 15, "y": 18}])

        dip = inspected["diplomacy_details"][0]
        self.assertEqual(dip["leader_type"], "LEADER_ALEXANDER")
        self.assertIn("DIPLOMATIC_DELEGATION", dip["available_actions"])
        self.assertEqual(dip["gold"], 220.0)
        self.assertIn("RESOURCE_IRON", dip["incoming_deal"])
        self.assertEqual(inspected["extra_luxuries"], {"RESOURCE_SILK": 2})
        self.assertEqual(inspected["strategic_resources"]["RESOURCE_NITER"]["amount"], 10)

        self.assertEqual(inspected["governors"]["points_available"], 1)
        self.assertIn("GOVERNOR_THE_RESOURCE_MANAGER", inspected["governors"]["available_to_appoint"])
        self.assertEqual(inspected["governors"]["appointed"][0]["governor_type"], "GOVERNOR_THE_DEFENDER")

        self.assertEqual(inspected["great_people"][0]["individual_type"], "GREAT_PERSON_INDIVIDUAL_HYPATIA")
        self.assertTrue(inspected["great_people"][0]["can_recruit"])

        self.assertTrue(inspected["religion"]["can_choose_pantheon"])
        self.assertIn("BELIEF_RELIGIOUS_SETTLEMENTS", inspected["religion"]["available_pantheons"])
        self.assertEqual(inspected["unit_upgrades"][0]["to_type"], "UNIT_SWORDSMAN")
        self.assertEqual(inspected["unit_promotions"][0]["available_promotions"], ["PROMOTION_BATTLECRY"])
        self.assertEqual(inspected["unit_experience"]["327682"], {"xp": 15, "next_level_xp": 15, "level": 0})
        self.assertEqual(inspected["trade"]["capacity"], 1)
        self.assertEqual(inspected["trade"]["targets"][0]["x"], 25)

    def test_inspect_parses_enriched_trade_targets(self):
        core = [
            "true", "ENDTURN_BLOCKING_UNITS", "true", "false", "", "CIVIC_CODE_OF_LAWS",
            "TECH_POTTERY", "CIVIC_CODE_OF_LAWS",
            "393216,UNIT_TRADER,38,16,2,0,-1", "", "-,-", "", "393216", "", "", "skip_unit,sleep_unit",
            "observed", "", "",
        ]
        extra = [
            "", "", "", "", "", "", "", "", "", "", "",
            "~~0:1:131073_33_17_0_393216_胶东_5_domestic_1_food=2&production=1__5_2_20/65536_35_6_4_393216_塔那那利佛_10_foreign_1_gold=3_gold=1&science=1_10_1_20",
        ]
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        self.assertEqual(inspected["trade"]["used"], 0)
        self.assertEqual(inspected["trade"]["capacity"], 1)
        self.assertEqual(inspected["trade"]["targets"], [
            {
                "city_id": 131073,
                "x": 33,
                "y": 17,
                "owner": 0,
                "unit_id": 393216,
                "name": "胶东",
                "distance": 5,
                "kind": "domestic",
                "legal": True,
                "yields": {"food": 2.0, "production": 1.0},
                "path_length": 5,
                "trips": 2,
                "turns": 20,
            },
            {
                "city_id": 65536,
                "x": 35,
                "y": 6,
                "owner": 4,
                "unit_id": 393216,
                "name": "塔那那利佛",
                "distance": 10,
                "kind": "foreign",
                "legal": True,
                "yields": {"gold": 3.0},
                "dest_yields": {"gold": 1.0, "science": 1.0},
                "path_length": 10,
                "trips": 1,
                "turns": 20,
            },
        ])

    def test_inspect_parses_adjacency_religion_spy_and_congress(self):
        core = [
            "true", "ENDTURN_BLOCKING_WORLD_CONGRESS", "true", "false", "", "CIVIC_CODE_OF_LAWS",
            "TECH_POTTERY", "CIVIC_CODE_OF_LAWS",
            "65536,UNIT_SPY,21,20,2,0,-1", "", "-,-", "", "65536", "", "", "skip_unit",
            "observed", "", "",
        ]
        extra = [""] * 36
        extra[6] = "65536,DISTRICT_CAMPUS:DISTRICT:6:37_15_4/36_16_2"
        extra[15] = "0"
        extra[33] = "1~RELIGION_CONFUCIANISM/RELIGION_BUDDHISM~BELIEF_CHORAL_MUSIC/BELIEF_WORK_ETHIC~458752_21_20_65536_1_雅典_3"
        extra[34] = "65536,21,20,UNITOPERATION_SPY_SIPHON_FUNDS/UNITOPERATION_SPY_GAIN_SOURCES,131073_33_17_0_胶东"
        extra[35] = "1~120~123456,WC_RES_TRADE_TREATY,贸易协定,2"
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        self.assertEqual(inspected["placement_candidates"][0]["items"][0]["valid_tiles"], [
            {"x": 37, "y": 15, "adjacency": 4.0},
            {"x": 36, "y": 16, "adjacency": 2.0},
        ])
        self.assertTrue(inspected["religion"]["can_found_religion"])
        self.assertEqual(inspected["religion"]["available_religions"], ["RELIGION_CONFUCIANISM", "RELIGION_BUDDHISM"])
        self.assertEqual(inspected["religion"]["available_beliefs"], ["BELIEF_CHORAL_MUSIC", "BELIEF_WORK_ETHIC"])
        self.assertEqual(inspected["religion"]["spread_targets"][0], {
            "unit_id": 458752, "x": 21, "y": 20, "city_id": 65536, "owner": 1, "name": "雅典", "charges": 3,
        })
        self.assertEqual(inspected["spy_tasks"][0]["missions"], [
            "UNITOPERATION_SPY_SIPHON_FUNDS", "UNITOPERATION_SPY_GAIN_SOURCES",
        ])
        self.assertEqual(inspected["spy_tasks"][0]["travel_targets"][0]["name"], "胶东")
        self.assertEqual(inspected["world_congress"], {
            "voting_open": True,
            "favor": 120,
            "resolutions": [{"hash": 123456, "type": "WC_RES_TRADE_TREATY", "name": "贸易协定", "options": 2}],
        })

    def test_inspect_parses_match_meta_and_game_modes(self):
        core = [
            "true", "ENDTURN_BLOCKING_UNITS", "true", "false", "", "CIVIC_CODE_OF_LAWS",
            "TECH_POTTERY", "CIVIC_CODE_OF_LAWS",
            "65536,UNIT_SETTLER,37,12,2,0,-1", "", "-,-", "", "65536", "", "", "found_city",
            "observed", "", "",
        ]
        extra = [
            "", "", "", "", "", "", "", "", "", "", "", "", "",
            "RULESET_EXPANSION_2~CIVILIZATION_CHINA~中国~LEADER_QIN~秦始皇（天命者）~DIFFICULTY_PRINCE~王子~GAMESPEED_STANDARD~标准~Continents.lua~大陆~MAPSIZE_DUEL~决斗~GAMEMODE_MONOPOLIES:垄断与公司模式;GAMEMODE_SECRETSOCIETIES:秘密结社模式",
        ]
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        self.assertEqual(inspected["ruleset"], "RULESET_EXPANSION_2")
        self.assertEqual(inspected["game_modes"], [
            {"id": "GAMEMODE_MONOPOLIES", "name": "垄断与公司模式"},
            {"id": "GAMEMODE_SECRETSOCIETIES", "name": "秘密结社模式"},
        ])
        meta = inspected["match_meta"]
        self.assertEqual(meta["civilization_name"], "中国")
        self.assertEqual(meta["leader_name"], "秦始皇（天命者）")
        self.assertEqual(meta["difficulty_name"], "王子")
        self.assertEqual(meta["game_speed_name"], "标准")
        self.assertEqual(meta["map_name"], "大陆")
        self.assertEqual(meta["map_size_name"], "决斗")

    def test_inspect_map_parses_strategic_snapshot(self):
        players = "0,me,me,,中国,秦始皇,#1A8738,#F5F5DC;63,barbarian,barbarian,,蛮族,,#8B0000,#111111"
        tiles = ";".join([
            "37,12,2,g,for,3,0,RESOURCE_WHEAT:B,IMPROVEMENT_FARM,DISTRICT_CITY_CENTER,,0,1,2.2.1.0.0.0",
            "38,12,1,ph,,0,,RESOURCE_IRON:S,IMPROVEMENT_MINE!,,, , ,1.3.0.0.0.0".replace(" ", ""),
        ])
        cities = "0,65536,西安,37,12,3,1,20,100,0"
        units = "0,131073,UNIT_WARRIOR,勇士,35,10,100,2,combat;63,999,UNIT_SCOUT,侦察兵,38,12,80,3,recon"
        self.tuner.run.return_value = "|".join(["map", "84", "54", "1", "0", players, tiles, cities, units])
        snap = self.service.inspect_map(GAME)

        self.assertEqual(snap["width"], 84)
        self.assertEqual(snap["height"], 54)
        self.assertTrue(snap["wrap_x"])
        self.assertEqual(len(snap["players"]), 2)
        self.assertEqual(snap["players"][0]["primary_color"], "#1A8738")
        self.assertEqual(len(snap["tiles"]), 2)
        self.assertEqual(snap["tiles"][0]["t"], "g")
        self.assertEqual(snap["tiles"][0]["f"], "for")
        self.assertEqual(snap["tiles"][0]["rv"], 3)
        self.assertEqual(snap["tiles"][0]["ow"], 0)
        self.assertEqual(snap["tiles"][0]["rs"], "RESOURCE_WHEAT")
        self.assertEqual(snap["tiles"][0]["rc"], "B")
        self.assertEqual(snap["tiles"][0]["di"], "DISTRICT_CITY_CENTER")
        self.assertEqual(snap["tiles"][0]["ylds"], [2, 2, 1, 0, 0, 0])
        self.assertTrue(snap["tiles"][0]["fw"])
        self.assertTrue(snap["tiles"][1]["ip"])
        self.assertEqual(snap["cities"][0]["name"], "西安")
        self.assertTrue(snap["cities"][0]["is_capital"])
        self.assertEqual(len(snap["units"]), 2)
        self.assertEqual(snap["units"][1]["owner"], 63)

    def test_inspect_parses_active_wonder_sites_and_map_info(self):
        core = [
            "true", "ENDTURN_BLOCKING_UNITS", "false", "false", "TECH_MINING", "CIVIC_CRAFTSMANSHIP",
            "TECH_POTTERY", "CIVIC_FOREIGN_TRADE",
            "196608,UNIT_BUILDER,1,16,2,0,-1",
            "65536,43,17,3,123,BUILDING_GREAT_BATH",
            "-,-", "", "196608", "", "", "skip_unit",
            "observed", "", "",
        ]
        extra = [""] * 15 + ["0"] + [""] * 5 + [
            "65536:BUILDING_GREAT_BATH:43:16",
            "44,26,1",
            "65536:DISTRICT_GOVERNMENT:12:6",
        ]
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)
        self.assertEqual(
            inspected["active_wonder_sites"],
            [{"city_id": 65536, "item": "BUILDING_GREAT_BATH", "x": 43, "y": 16}],
        )
        self.assertEqual(inspected["map_info"], {"width": 44, "height": 26, "wrap_x": True})
        self.assertEqual(
            inspected["active_district_sites"],
            [{"city_id": 65536, "item": "DISTRICT_GOVERNMENT", "x": 12, "y": 6}],
        )

    def test_inspect_parses_city_telemetry_victory_and_option_details(self):
        core = [
            "true", "ENDTURN_BLOCKING_UNITS", "false", "false", "TECH_MINING", "CIVIC_CRAFTSMANSHIP",
            "TECH_POTTERY", "CIVIC_FOREIGN_TRADE",
            "196608,UNIT_BUILDER,1,16,2,0,-1",
            "65536,43,17,3,123,BUILDING_GRANARY",
            "-,-", "", "196608", "65536:BUILDING_GRANARY,DISTRICT_CAMPUS", "", "skip_unit",
            "observed", "", "",
        ]
        # extra[0..30]: index 3 is cityMeta, 24..30 are victory/military/terminal/tech/civic/prod_opts/research_details
        extra = [""] * 31
        extra[3] = (
            "65536,西安,6,8,6,4.5,5,20,,5,2,1,2,10,22,6,-1,3,1.5,65,20,0,0,2.5,1"
        )
        extra[15] = "0"
        extra[24] = "0,enabled_VICTORY_TECHNOLOGY,1;0,science_points,2;0,science_needed,5;1,science_points,1;1,science_needed,5"
        extra[25] = "142"
        extra[26] = "0,0,VICTORY_TECHNOLOGY,0"
        extra[27] = "7"
        extra[28] = "5"
        extra[29] = "65536,BUILDING_GRANARY,6,65,20;65536,DISTRICT_CAMPUS,11,88,0"
        extra[30] = "TECH_POTTERY,12,25,1;CIVIC_FOREIGN_TRADE,10,40,0"
        extra.extend([
            "65536,1,0,8",
            "2,1,15",
        ])
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        city = inspected["cities"]["65536"]
        self.assertIsNone(city["loyalty"])
        self.assertEqual(city["housing"], 5.0)
        self.assertEqual(city["amenities"], 2.0)
        self.assertEqual(city["amenities_needed"], 1.0)
        self.assertEqual(city["food_surplus"], 2.0)
        self.assertEqual(city["food_stored"], 10.0)
        self.assertEqual(city["food_threshold"], 22.0)
        self.assertEqual(city["turns_until_growth"], 6.0)
        self.assertEqual(city["loyalty_per_turn"], 1.5)
        self.assertEqual(city["production_cost"], 65.0)
        self.assertEqual(city["production_progress"], 20.0)
        self.assertEqual(city["culture"], 2.5)
        self.assertEqual(city["faith"], 1.0)
        self.assertEqual(city["occupied"], 1)
        self.assertEqual(city["under_siege"], 0)
        self.assertEqual(city["turns_to_rebel"], 8.0)
        self.assertEqual(inspected["strategic_context"], {"current_era": 2.0, "climate_level": 1.0, "war_weariness": 15.0})
        self.assertEqual(inspected["victory_progress"]["0"]["science_points"], 2.0)
        self.assertEqual(inspected["military_strength"], 142.0)
        self.assertEqual(
            inspected["terminal"],
            {"own_team": 0, "winner_team": 0, "victory_type": "VICTORY_TECHNOLOGY", "eliminated": False},
        )
        self.assertEqual(inspected["tech_count"], 7)
        self.assertEqual(inspected["civic_count"], 5)
        self.assertEqual(
            inspected["production_options"]["65536"],
            [
                {"item": "BUILDING_GRANARY", "turns": 6.0, "cost": 65.0, "progress": 20.0},
                {"item": "DISTRICT_CAMPUS", "turns": 11.0, "cost": 88.0, "progress": 0.0},
            ],
        )
        self.assertEqual(
            inspected["research_details"],
            {
                "TECH_POTTERY": {"progress": 12.0, "cost": 25.0, "boosted": True},
                "CIVIC_FOREIGN_TRADE": {"progress": 10.0, "cost": 40.0, "boosted": False},
            },
        )

    def test_new_city_tile_and_builder_chop_actions_validate_and_compile(self):
        cases = [
            ("purchase_plot", {"city_id": 65536, "x": 21, "y": 30}, '"mode"]="purchase_plot"'),
            ("swap_tile", {"city_id": 65536, "x": 22, "y": 30}, '"mode"]="swap_tile"'),
            ("manage_citizen", {"city_id": 65536, "x": 21, "y": 31, "locked": True}, '"mode"]="manage_citizen"'),
            ("harvest_resource", {"unit_id": 196608}, '"operation"]="HARVEST_RESOURCE"'),
            ("remove_feature", {"unit_id": 196608}, '"operation"]="REMOVE_FEATURE"'),
        ]
        for name, params, marker in cases:
            self.assertIn(name, ACTIONS)
            res = self.service.execute(name, params, GAME["session"], 1, f"req_{name}", False)
            self.assertEqual(res["status"], "submitted")
            script = self.tuner.run.call_args.args[0]
            self.assertIn(marker, script)

        with self.assertRaises(ValueError):
            self.service.execute("manage_citizen", {"city_id": 65536, "x": 21, "y": 31}, GAME["session"], 1, "bad", False)
        with self.assertRaises(ValueError):
            self.service.execute("purchase_plot", {"city_id": 65536, "x": 21}, GAME["session"], 1, "bad2", False)

    def test_inspect_parses_city_tiles_and_builder_chops(self):
        core = [
            "true", "NONE", "false", "false", "TECH_MINING", "CIVIC_CODE_OF_LAWS",
            "", "", "196608,UNIT_BUILDER,56,14,2,0,-1", "65536,56,14,3,0,-",
            "", "", "196608", "", "", "skip_unit,remove_feature",
            "observed", "", "",
        ]
        extra = [""] * 38
        extra[5] = "196608,56,14,3,IMPROVEMENT_MINE,57:14:IMPROVEMENT_FARM:::TERRAIN_GRASS::1:0"
        extra[15] = "0"
        extra[36] = "65536~56_15_1/55_14_0~58_14_50/58_15_65~59_14_65537"
        extra[37] = "196608~1~0~FEATURE_FOREST~~57_14_FEATURE_FEATURE_FOREST_1_65537/56_13_RESOURCE_RESOURCE_STONE_1_65536"
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        ct = inspected["city_tiles"]["65536"]
        self.assertEqual(ct["worked_tiles"], [{"x": 56, "y": 15, "locked": True}, {"x": 55, "y": 14, "locked": False}])
        self.assertEqual(ct["purchasable_plots"], [{"x": 58, "y": 14, "cost": 50}, {"x": 58, "y": 15, "cost": 65}])
        self.assertEqual(ct["swappable_plots"], [{"x": 59, "y": 14, "owner_city_id": 65537}])

        bt = inspected["builder_tasks"][0]
        self.assertTrue(bt["can_remove_feature"])
        self.assertFalse(bt["can_harvest_resource"])
        self.assertEqual(bt["feature"], "FEATURE_FOREST")
        self.assertIsNone(bt["resource"])
        self.assertEqual(
            bt["nearby_chops"],
            [
                {"x": 57, "y": 14, "kind": "FEATURE", "code": "FEATURE_FOREST", "distance": 1, "owner_city_id": 65537},
                {"x": 56, "y": 13, "kind": "RESOURCE", "code": "RESOURCE_STONE", "distance": 1, "owner_city_id": 65536},
            ],
        )
        self.assertEqual(inspected["builder_chops"][0]["unit_id"], 196608)

    def test_inspect_parses_luxury_inventories_and_unit_move_options(self):
        core = [
            "true", "NONE", "false", "false", "TECH_MINING", "CIVIC_CODE_OF_LAWS",
            "", "", "196608,UNIT_BUILDER,56,14,1,0,-1;196609,UNIT_BUILDER,55,14,1,0,-1",
            "65536,56,14,3,0,-", "", "", "196608", "", "", "skip_unit", "observed", "", "",
        ]
        extra = [""] * 41
        extra[8] = ("1:CIVILIZATION_ROME:LEADER_TRAJAN:MAKE_DEAL:0:0:0:50:7:"
                    "~RESOURCE_SILK=2~~observed:RESOURCE_SILK=2,RESOURCE_COFFEE=1"
                    "~1:0:RESOURCE_WINE=2~1:RESOURCE_SILK,LUXURY,1,30:RESOURCE_WINE,LUXURY,1,30/RESOURCE_IRON,STRATEGIC,20,0")
        extra[15] = "0"
        extra[37] = "196608~1~0~FEATURE_FOREST~~57_14_FEATURE_FEATURE_FOREST_1_65536~3"
        extra[40] = "196608~55:14/56:13;196609~"
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)
        self.assertEqual(inspected["luxury_resources"], {"RESOURCE_SILK": 2, "RESOURCE_COFFEE": 1})
        self.assertEqual(inspected["diplomacy_details"][0]["luxury_resources"], {"RESOURCE_WINE": 2})
        self.assertFalse(inspected["diplomacy_details"][0]["pending_deal"])
        self.assertEqual(inspected["diplomacy_details"][0]["tradeable_resources"], [
            {"item": "RESOURCE_WINE", "kind": "LUXURY", "max_amount": 1, "duration": 30},
            {"item": "RESOURCE_IRON", "kind": "STRATEGIC", "max_amount": 20, "duration": 0},
        ])
        self.assertEqual(inspected["diplomacy_details"][0]["our_tradeable_resources"][0]["item"], "RESOURCE_SILK")
        self.assertEqual(inspected["unit_move_options"], {
            "196608": [{"x": 55, "y": 14}, {"x": 56, "y": 13}], "196609": [],
        })
        self.assertTrue(inspected["builder_tasks"][0]["can_remove_feature"])
        self.assertEqual(inspected["builder_tasks"][0]["charges"], 3)

    def test_native_luxury_exchange_uses_tradeable_inventory_and_validates_exact_deal(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_openlibs.argtypes = [ctypes.c_void_p]
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_pcallk.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong, ctypes.c_void_p]
        lua.lua_pcallk.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        lua.luaL_openlibs(state)
        trade = Path('civ6_advisor/actions/trade.lua').read_text()
        diplomacy = Path('civ6_advisor/actions/diplomacy.lua').read_text()
        harness = '''
local me = 0
local player = {GetDiplomacy=function() return {HasMet=function() return true end, IsAtWarWith=function() return false end} end,
    GetTreasury=function() return {GetGoldBalance=function() return 50 end} end}
Players = {[0]=player, [1]={}}
DealItemTypes = {GOLD=1, RESOURCES=2}
DealDirection = {OUTGOING=1}
DealProposalAction = {PROPOSED=1}
local wine = {ResourceType="RESOURCE_WINE", ResourceClassType="RESOURCECLASS_LUXURY", Index=10}
local diamonds = {ResourceType="RESOURCE_DIAMONDS", ResourceClassType="RESOURCECLASS_LUXURY", Index=11}
GameInfo = {Resources={[10]=wine, [11]=diamonds, RESOURCE_WINE=wine, RESOURCE_DIAMONDS=diamonds}}
local sent, cleared, valid = 0, 0, true
local rows = {}
local deal = {
    AddItemOfType=function(_, kind, source)
        local row = {kind=kind, source=source, SetValueType=function(self,v) self.value=v end,
            SetAmount=function(self,v) self.amount=v end, GetAmount=function(self) return self.amount end,
            SetDuration=function(self,v) self.duration=v end}
        table.insert(rows,row); return row
    end,
    Validate=function() end, IsValid=function() return valid end,
}
DealManager = {HasPendingDeal=function() return false end,
    GetPossibleDealItems=function(source,recipient,kind)
        if kind == 2 and source == 1 and recipient == 0 then
            return {{ForType=10, MaxAmount=3, IsValid=true, Duration=30}, {ForType=11, MaxAmount=2, IsValid=false, Duration=30}}
        end
        return {}
    end,
    ClearWorkingDeal=function() cleared=cleared+1; rows={} end,
    GetWorkingDeal=function() return deal end,
    SendWorkingDeal=function(action) assert(action==1); sent=sent+1; return true end}
DiplomacyManager = {RequestSession=function() end}
local checkOnly = true
local function submit(fn) if checkOnly then return "ready" end; return fn() == false and "rejected" or "submitted" end
local options = {mode="exchange"}
local args = {target_player=1, offer="GOLD", offer_amount=4, offer_duration=30, request="RESOURCE_WINE", request_amount=1, request_duration=30}
''' + trade + '\n' + diplomacy + '''
assert(action()=="ready" and sent==0 and cleared==0)
args.request="RESOURCE_DIAMONDS"
assert(action():match("^blocked|") and sent==0 and cleared==0)
args.request="RESOURCE_WINE"
checkOnly=false
assert(action()=="submitted" and sent==1)
assert(rows[1].source==0 and rows[1].amount==4 and rows[1].duration==30)
assert(rows[2].source==1 and rows[2].value==10 and rows[2].amount==1 and rows[2].duration==30)
args.request_amount=2
args.request_duration=20
assert(action()=="submitted" and sent==2)
assert(rows[2].amount==2 and rows[2].duration==20)
args.request_duration=nil
assert(action()=="submitted" and sent==3)
assert(rows[2].amount==2 and rows[2].duration==30)
valid=false
assert(action()=="rejected" and sent==3 and #rows==0)
'''
        self.assertEqual(lua.luaL_loadstring(state, harness.encode()), 0)
        self.assertEqual(lua.lua_pcallk(state, 0, 0, 0, 0, None), 0)

    def test_lua_city_and_unit_handlers_execute_cleanly(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_openlibs.argtypes = [ctypes.c_void_p]
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_pcallk.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong, ctypes.c_void_p]
        lua.lua_pcallk.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        lua.luaL_openlibs(state)

        city_lua = Path('civ6_advisor/actions/city.lua').read_text()
        unit_lua = Path('civ6_advisor/actions/unit.lua').read_text()
        script = f'''
local me = 0
local lastCmd, lastParams, lastOp, lastOpParams = nil, nil, nil, nil
local lockedMap = {{["21,31"] = true}}
local goldBal = 60
local plotData = {{
    ["20,30"] = {{x=20, y=30, idx=100, owner=0}},
    ["21,30"] = {{x=21, y=30, idx=101, owner=-1}},
    ["22,30"] = {{x=22, y=30, idx=102, owner=0}},
    ["21,31"] = {{x=21, y=31, idx=103, owner=0}},
    ["23,30"] = {{x=23, y=30, idx=104, owner=1}},
}}
local function mkPlot(p)
    return {{
        GetX = function() return p.x end,
        GetY = function() return p.y end,
        GetIndex = function() return p.idx end,
        GetOwner = function() return p.owner end,
    }}
end
local function plotAt(x, y)
    local p = plotData[x .. "," .. y]
    return p and mkPlot(p) or nil
end
local fakeCity = {{
    GetX = function() return 20 end,
    GetY = function() return 30 end,
    GetGold = function() return {{ GetPlotPurchaseCost = function(_, idx) return idx == 101 and 50 or 100 end }} end,
    GetCitizens = function() return {{
        IsPlotLocked = function(_, x, y) return lockedMap[x .. "," .. y] == true end,
    }} end,
}}
local function ownedCity(id) return id == 65536 and fakeCity or nil end
local function submit(fn)
    local ok = fn()
    return ok ~= false and "submitted" or "blocked|rejected"
end
CityCommandTypes = {{
    PURCHASE = 1, SWAP_TILE_OWNER = 2, MANAGE_CITIZENS = 3,
    PARAM_PLOT_PURCHASE = 10, PARAM_PLOT_ID = 11, PARAM_MANAGE_CITIZEN = 12,
    PARAM_X = 13, PARAM_Y = 14, RANGE_ATTACK = 4,
}}
CityManager = {{
    CanStartCommand = function(city, cmd, _, params, _)
        if cmd == 1 then return params[10] == true and params[13] == 21 and params[14] == 30 end
        if cmd == 2 then return params[11] == 102 end
        if cmd == 3 then return params[12] ~= nil and params[13] == 21 and params[14] == 31 end
        return false
    end,
    RequestCommand = function(city, cmd, params)
        lastCmd, lastParams = cmd, params
        return true
    end,
}}
local fakeUnit = {{ GetX = function() return 21 end, GetY = function() return 30 end }}
local player = {{
    GetTreasury = function() return {{ GetGoldBalance = function() return goldBal end }} end,
    GetUnits = function() return {{ FindID = function(_, id) return id == 196608 and fakeUnit or nil end }} end,
}}
UnitOperationTypes = {{ REMOVE_FEATURE = 20, HARVEST_RESOURCE = 21, PARAM_X = 30, PARAM_Y = 31 }}
UnitCommandTypes = {{}}
GameInfo = {{ UnitOperations = {{}}, UnitCommands = {{}}, Improvements = {{}}, UnitPromotions = {{}} }}
UnitManager = {{
    CanStartOperation = function(u, op, _, params)
        if op == 20 then return params[30] == 21 and params[31] == 30 end
        if op == 21 then return next(params) == nil end -- test fallback to empty table
        return false
    end,
    RequestOperation = function(u, op, params)
        lastOp, lastOpParams = op, params
        return true
    end,
}}

local function runCity(args, options)
    local env = setmetatable({{args=args, options=options}}, {{__index=_G}})
    -- test inline by defining globals for simplicity
    _G.args = args
    _G.options = options
{city_lua}
    return action()
end
local function runUnit(args, options)
    _G.args = args
    _G.options = options
{unit_lua}
    return action()
end

-- purchase_plot succeeds when affordable
assert(runCity({{city_id=65536, x=21, y=30}}, {{mode="purchase_plot"}}) == "submitted")
assert(lastCmd == 1 and lastParams[10] == true)
-- purchase_plot blocked when gold < cost
goldBal = 30
assert(runCity({{city_id=65536, x=21, y=30}}, {{mode="purchase_plot"}}):match("^blocked|Insufficient gold"))
goldBal = 60
-- swap_tile succeeds on owned plot and rejects foreign plot
assert(runCity({{city_id=65536, x=22, y=30}}, {{mode="swap_tile"}}) == "submitted")
assert(lastCmd == 2 and lastParams[11] == 102)
assert(runCity({{city_id=65536, x=23, y=30}}, {{mode="swap_tile"}}):match("^blocked|"))
-- manage_citizen refuses city center, is idempotent if already locked, sends unlock command when changing
assert(runCity({{city_id=65536, x=20, y=30, locked=true}}, {{mode="manage_citizen"}}):match("^blocked|"))
lastCmd = nil
assert(runCity({{city_id=65536, x=21, y=31, locked=true}}, {{mode="manage_citizen"}}) == "submitted")
assert(lastCmd == nil)
assert(runCity({{city_id=65536, x=21, y=31, locked=false}}, {{mode="manage_citizen"}}) == "submitted")
assert(lastCmd == 3 and lastParams[12] == 0)
-- remove_feature passes xy; harvest_resource falls back to empty table
assert(runUnit({{unit_id=196608}}, {{operation="REMOVE_FEATURE"}}) == "submitted")
assert(lastOp == 20 and lastOpParams[30] == 21)
assert(runUnit({{unit_id=196608}}, {{operation="HARVEST_RESOURCE"}}) == "submitted")
assert(lastOp == 21 and next(lastOpParams) == nil)
'''
        rc = lua.luaL_loadstring(state, script.encode())
        self.assertEqual(rc, 0, "Lua script failed to compile")
        rc = lua.lua_pcallk(state, 0, 0, 0, 0, None)
        self.assertEqual(rc, 0, "Lua handler assertions failed")

    def test_inspect_parses_enriched_settler_sites_and_revealed_resources(self):
        core = [
            "true", "NONE", "false", "false", "TECH_MINING", "CIVIC_CODE_OF_LAWS",
            "", "", "262144,UNIT_SETTLER,10,12,2,0,-1", "65536,10,10,3,0,-",
            "", "", "262144", "", "", "skip_unit",
            "observed", "", "",
        ]
        extra = [""] * 40
        extra[7] = "~~FEATURE_RORIMA:15:14,FEATURE_RORIMA:16:14"
        extra[12] = "262144,14,13,4,true;262144,11,15,3,false"
        extra[15] = "0"
        extra[38] = "262144~14~13~0~1~12~9~2~1~3~RESOURCE_SILK,RESOURCE_COFFEE~RESOURCE_IRON~RESOURCE_WHEAT~FEATURE_RORIMA~1~3;262144~11~15~1~0~8~6~0~0~1~~~~"
        extra[39] = "15~13~LUXURY~RESOURCE_SILK~-1;18~12~STRATEGIC~RESOURCE_HORSES~-1"
        self.tuner.run.return_value = "observed|" + "|".join(core + extra)
        inspected = self.service.inspect(GAME)

        self.assertEqual(len(inspected["natural_wonders"]), 2)
        self.assertEqual(inspected["natural_wonders"][1], {"feature": "FEATURE_RORIMA", "x": 16, "y": 14})

        s0 = inspected["settler_sites"][0]
        self.assertNotIn("score", s0)
        self.assertEqual(s0["distance"], 4)
        self.assertTrue(s0["fresh_water"])
        self.assertFalse(s0["coastal"])
        self.assertTrue(s0["plains_hill"])
        self.assertEqual(s0["ring1_food"], 12)
        self.assertEqual(s0["ring1_prod"], 9)
        self.assertEqual(s0["natural_wonder_tiles"], 2)
        self.assertEqual(s0["natural_wonder_ring1_tiles"], 1)
        self.assertEqual(s0["natural_wonder_ring2_tiles"], 1)
        self.assertEqual(s0["natural_wonder_ring3_tiles"], 3)
        self.assertNotIn("natural_wonder_ring1_tiles", inspected["settler_sites"][1])
        self.assertEqual(s0["adjacency_tiles"], 1)
        self.assertEqual(s0["chop_tiles"], 3)
        self.assertEqual(s0["luxuries"], ["RESOURCE_SILK", "RESOURCE_COFFEE"])
        self.assertEqual(s0["strategics"], ["RESOURCE_IRON"])
        self.assertEqual(s0["bonuses"], ["RESOURCE_WHEAT"])
        self.assertEqual(s0["natural_wonders"], ["FEATURE_RORIMA"])

        self.assertEqual(
            inspected["revealed_map_resources"],
            [
                {"x": 15, "y": 13, "kind": "LUXURY", "code": "RESOURCE_SILK", "owner": -1},
                {"x": 18, "y": 12, "kind": "STRATEGIC", "code": "RESOURCE_HORSES", "owner": -1},
            ],
        )

    def test_inspect_lua_syntax_valid(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        source = Path('civ6_advisor/actions/inspect.lua').read_text(encoding='utf-8')
        self.assertEqual(lua.luaL_loadstring(state, source.encode('utf-8')), 0, "inspect.lua failed to compile")

    def test_settler_sampling_covers_each_wonder_ring_despite_nearer_sites(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_openlibs.argtypes = [ctypes.c_void_p]
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_pcallk.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong, ctypes.c_void_p]
        lua.lua_pcallk.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        lua.luaL_openlibs(state)
        helper = Path('civ6_advisor/actions/inspect.lua').read_text(encoding='utf-8').split('local function inspect()', 1)[0]
        script = helper + '''
local candidates = {}
local function candidate(x, distance, ring1, inner, ring3)
    return { x=x, y=0, distance=distance, nwRing1=ring1, nwCount=inner, nwRing3=ring3,
        water=true, coastal=false, luxuries={"R"}, strategics={"S"}, plainsHill=true, adjCount=1 }
end
for i=1,30 do table.insert(candidates, candidate(i, 4, 0, 0, 1)) end
table.insert(candidates, candidate(31, 7, 1, 2, 0)) -- native precheck rejects this site
table.insert(candidates, candidate(32, 8, 1, 2, 0))
table.insert(candidates, candidate(33, 6, 0, 1, 1))
local checked, calls = {}, 0
local sites = sampleSettlerSites(candidates, 100, function(s)
    assert(not checked[s.x], "duplicate movement precheck")
    checked[s.x] = true
    calls = calls + 1
    return s.x ~= 31
end)
assert(#sites == 20 and calls <= 40)
local found = {}
local lastDistance = 0
for _, s in ipairs(sites) do
    assert(s.distance >= lastDistance)
    lastDistance = s.distance
    found[s.x] = true
end
assert(found[1] and found[32] and found[33] and not found[31])
'''
        self.assertEqual(lua.luaL_loadstring(state, script.encode()), 0)
        self.assertEqual(lua.lua_pcallk(state, 0, 0, 0, 0, None), 0)

    def test_unit_lua_blocks_impassable_and_unreachable_move_to(self):
        library = ctypes.util.find_library('lua5.3')
        if not library:
            self.skipTest('Lua 5.3 runtime unavailable')
        lua = ctypes.CDLL(library)
        lua.luaL_newstate.restype = ctypes.c_void_p
        lua.luaL_openlibs.argtypes = [ctypes.c_void_p]
        lua.luaL_loadstring.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lua.luaL_loadstring.restype = ctypes.c_int
        lua.lua_pcallk.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong, ctypes.c_void_p]
        lua.lua_pcallk.restype = ctypes.c_int
        lua.lua_close.argtypes = [ctypes.c_void_p]
        state = lua.luaL_newstate()
        self.addCleanup(lua.lua_close, state)
        lua.luaL_openlibs(state)
        unit_src = Path('civ6_advisor/actions/unit.lua').read_text(encoding='utf-8')
        harness = '''
local plots = {
  ["38,16"] = { idx = 100, x = 38, y = 16, mtn = false, imp = false, impr = -1 },
  ["38,18"] = { idx = 101, x = 38, y = 18, mtn = true,  imp = true,  impr = -1 },
  ["39,18"] = { idx = 102, x = 39, y = 18, mtn = true,  imp = true,  impr = 7 },
  ["40,18"] = { idx = 103, x = 40, y = 18, mtn = false, imp = false, impr = -1 },
  ["38,15"] = { idx = 104, x = 38, y = 15, mtn = false, imp = false, impr = -1 },
}
local function makePlot(p)
  return {
    GetIndex = function() return p.idx end,
    GetX = function() return p.x end,
    GetY = function() return p.y end,
    IsMountain = function() return p.mtn end,
    IsImpassable = function() return p.imp end,
    GetImprovementType = function() return p.impr end,
  }
end
plotAt = function(x, y)
  local p = plots[tostring(x) .. "," .. tostring(y)]
  return p and makePlot(p) or nil
end
GameInfo = {
  Units = { [1] = { UnitType = "UNIT_SETTLER", Domain = "DOMAIN_LAND" } },
  Improvements = { [7] = { ImprovementType = "IMPROVEMENT_MOUNTAIN_TUNNEL" } },
}
UnitOperationTypes = { MOVE_TO = 10, PARAM_X = 1, PARAM_Y = 2 }
UnitOperationMoveModifiers = { ATTACK = 99 }
local mockUnit = {
  GetX = function() return 38 end,
  GetY = function() return 16 end,
  GetType = function() return 1 end,
}
player = {
  GetUnits = function()
    return { FindID = function(_, id) return id == 262144 and mockUnit or nil end }
  end
}
local requested = 0
UnitManager = {
  GetMoveToPath = function(_, plotIdx)
    if plotIdx == 103 then return {} end
    return { 100, plotIdx }
  end,
  CanStartOperation = function() return true end,
  RequestOperation = function() requested = requested + 1; return true end,
}
submit = function(fn) fn(); return "submitted" end
options = { operation = "MOVE_TO" }
''' + unit_src + '''
args = { unit_id = 262144, x = 38, y = 16 }
assert(action() == "blocked|Unit is already on that tile")
args = { unit_id = 262144, x = 38, y = 18 }
assert(action() == "blocked|Target plot is impassable")
args = { unit_id = 262144, x = 40, y = 18 }
assert(action() == "blocked|No reachable path to target plot")
assert(requested == 0)
args = { unit_id = 262144, x = 39, y = 18 }
assert(action() == "submitted")
args = { unit_id = 262144, x = 38, y = 15 }
assert(action() == "submitted")
assert(requested == 2)
'''
        self.assertEqual(lua.luaL_loadstring(state, harness.encode('utf-8')), 0, "unit.lua harness failed to compile")
        self.assertEqual(lua.lua_pcallk(state, 0, 0, 0, 0, None), 0, "unit.lua assertions failed")
