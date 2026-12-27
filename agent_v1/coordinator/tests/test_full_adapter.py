from copy import deepcopy
import importlib.util
from pathlib import Path
import unittest

from agent_v1.coordinator.development.full_adapter import (
    MANDATORY_BLOCKERS,
    MAX_VISIBLE_TILES,
    extract_terminal,
    handle_query,
    observe_turn,
    turn_options,
    turn_request,
    verify_receipt,
)
from agent_v1.player.api import build_model, decide
from agent_v1.world.api import QueryCache, VERBS, encode
from agent_v1.world.coverage import audit


def _load_catalog():
    catalog_path = Path("/home/guanxuxu/workspace/civ6-ai/civ6_advisor/actions/catalog.py")
    spec = importlib.util.spec_from_file_location("civ6_catalog_ref", catalog_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CATALOG = _load_catalog()


def make_full_snapshot(*, turn=50, variant=0):
    """Build a rich synthetic Civ VI inspect_game snapshot exercising all domains."""
    x0 = 10 + (variant % 5)
    y0 = 12 + (variant % 4)
    return {
        "session": f"sess-1:{variant}",
        "player": 0,
        "turn": turn,
        "active": True,
        "finished": False,
        "can_end": True,
        "blocker": "ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK",
        "research": "TECH_POTTERY",
        "civic": "CIVIC_CODE_OF_LAWS",
        "available_research": ["TECH_POTTERY", "TECH_MINING", "TECH_ANIMAL_HUSBANDRY", "TECH_WRITING"],
        "available_civics": ["CIVIC_CODE_OF_LAWS", "CIVIC_CRAFTSMANSHIP", "CIVIC_FOREIGN_TRADE"],
        "tech_prerequisites": {"TECH_WRITING": ["TECH_POTTERY"], "TECH_IRRIGATION": ["TECH_POTTERY"]},
        "research_details": {
            "TECH_MINING": {"progress": 10.0, "cost": 25.0, "boosted": False},
            "TECH_WRITING": {"progress": 0.0, "cost": 50.0, "boosted": True},
        },
        "policies": ["POLICY_DISCIPLINE", "POLICY_URBAN_PLANNING"],
        "available_policies": {
            "0": ["POLICY_DISCIPLINE", "POLICY_SURVEY"],
            "1": ["POLICY_URBAN_PLANNING", "POLICY_GOD_KING"],
        },
        "available_governments": ["GOVERNMENT_CHIEFDOM", "GOVERNMENT_AUTOCRACY", "GOVERNMENT_OLIGARCHY"],
        "economy": {
            "gold": 420.0 + variant * 10,
            "gold_per_turn": 28.5,
            "science_per_turn": 19.2,
            "culture_per_turn": 14.0,
            "faith": 310.0,
            "faith_per_turn": 11.5,
            "iron": 20.0,
            "iron_per_turn": 2.0,
            "horses": 15.0,
            "horses_per_turn": 2.0,
            "envoys_available": 2,
            "government": "GOVERNMENT_CHIEFDOM",
            "era_score": 26.0,
            "golden_age_threshold": 30.0,
        },
        "strategic_context": {
            "current_era": 2.0,
            "climate_level": 0.0,
            "war_weariness": 1.0,
        },
        "military_strength": 165.0,
        "tech_count": 6,
        "civic_count": 5,
        "victory_progress": {
            "0": {
                "VICTORY_SCORE": 142.0,
                "score": 142.0,
                "tourism": 8.0,
                "visiting_tourists": 1.0,
                "converted_civs": 1.0,
                "religion_needed": 4.0,
                "science_points": 0.0,
                "diplomatic_points": 2.0,
                "original_capitals": 1.0,
            },
            "1": {
                "VICTORY_SCORE": 158.0,
                "score": 158.0,
                "military_strength": 210.0,
                "tourism": 12.0,
                "visiting_tourists": 2.0,
                "converted_civs": 2.0,
                "religion_needed": 4.0,
                "tech_count": 7.0,
                "civic_count": 6.0,
            },
        },
        "cities": {
            "101": {
                "x": x0,
                "y": y0,
                "name": "Rome",
                "population": 6,
                "production_hash": 1001,
                "production_type": "BUILDING_MONUMENT",
                "turns_left": 3,
                "food": 14.0,
                "production": 12.5,
                "science": 8.0,
                "gold": 10.0,
                "culture": 6.0,
                "faith": 4.0,
                "defense": 28,
                "loyalty": 100.0,
                "loyalty_per_turn": 20.0,
                "housing": 8.0,
                "amenities": 2.0,
                "amenities_needed": 2.0,
                "occupied": 0,
                "under_siege": 0,
                "turns_to_rebel": 0.0,
                "production_cost": 60.0,
                "production_progress": 25.0,
            },
            "102": {
                "x": x0 + 4,
                "y": y0,
                "name": "Ostia",
                "population": 3,
                "production_hash": 1002,
                "production_type": "UNIT_WARRIOR",
                "turns_left": 5,
                "food": 7.0,
                "production": 6.0,
                "science": 3.0,
                "gold": 4.0,
                "defense": 22,
                "loyalty": 95.0,
                "housing": 5.0,
                "amenities": 1.0,
                "occupied": 0,
                "under_siege": 0,
                "production_cost": 40.0,
                "production_progress": 10.0,
            },
        },
        "available_production": {
            "101": ["BUILDING_GRANARY", "UNIT_BUILDER", "DISTRICT_CAMPUS", "BUILDING_PYRAMIDS"],
            "102": ["BUILDING_MONUMENT", "UNIT_SLINGER"],
        },
        "production_options": {
            "101": [
                {"item": "BUILDING_GRANARY", "turns": 5.0, "cost": 65.0, "progress": 0.0},
                {"item": "UNIT_BUILDER", "turns": 4.0, "cost": 50.0, "progress": 0.0},
            ],
        },
        "placement_candidates": [
            {
                "city_id": 101,
                "items": [
                    {
                        "item": "DISTRICT_CAMPUS",
                        "kind": "DISTRICT",
                        "turns": 8,
                        "valid_tiles": [
                            {"x": x0 + 1, "y": y0, "adjacency": 3.0},
                            {"x": x0, "y": y0 + 1, "adjacency": 2.0},
                        ],
                    },
                    {
                        "item": "BUILDING_PYRAMIDS",
                        "kind": "WONDER",
                        "turns": 18,
                        "valid_tiles": [{"x": x0 - 1, "y": y0}],
                    },
                ],
            }
        ],
        "city_buildings": {"101": ["BUILDING_PALACE"], "102": []},
        "city_districts": {"101": ["DISTRICT_CITY_CENTER"], "102": ["DISTRICT_CITY_CENTER"]},
        "purchase_options": {
            "101": [
                {"item": "UNIT_BUILDER", "currency": "gold", "cost": 200.0},
                {"item": "BUILDING_SHRINE", "currency": "faith", "cost": 140.0},
            ]
        },
        "city_tiles": {
            "101": {
                "worked_tiles": [
                    {"x": x0, "y": y0, "locked": False},
                    {"x": x0 + 1, "y": y0, "locked": False},
                    {"x": x0, "y": y0 - 1, "locked": True},
                ],
                "purchasable_plots": [{"x": x0 + 2, "y": y0, "cost": 55}],
                "swappable_plots": [{"x": x0 + 2, "y": y0 + 1, "owner_city_id": 102}],
            }
        },
        "units": {
            "10": {"x": x0 + 1, "y": y0 + 1, "moves": 2, "damage": 15, "activity": 0, "type": "UNIT_WARRIOR"},
            "11": {"x": x0 + 2, "y": y0 + 1, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_ARCHER"},
            "12": {"x": x0 + 1, "y": y0 - 1, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_BUILDER"},
            "13": {"x": x0 - 2, "y": y0, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_SETTLER"},
            "14": {"x": x0, "y": y0, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_TRADER"},
            "15": {"x": x0 + 3, "y": y0, "moves": 4, "damage": 0, "activity": 0, "type": "UNIT_MISSIONARY"},
            "16": {"x": x0 + 5, "y": y0 + 2, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_SPY"},
            "17": {"x": x0, "y": y0 + 2, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_BIPLANE"},
            "18": {"x": x0 - 1, "y": y0 + 1, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_GREAT_SCIENTIST"},
        },
        "unit_experience": {
            "10": {"xp": 15, "next_level_xp": 15, "level": 1},
        },
        "unit_actions": {
            "10": ["skip_unit", "fortify_unit", "heal_unit", "alert_unit", "sleep_unit", "explore", "pillage"],
            "12": ["skip_unit", "rush_wonder", "rush_district", "remove_feature", "harvest_resource", "remove_improvement"],
            "13": ["found_city", "skip_unit"],
            "18": ["activate_great_person", "skip_unit"],
        },
        "unit_move_options": {
            "10": [{"x": x0 + 2, "y": y0 + 2}, {"x": x0 + 1, "y": y0 + 2}],
            "13": [{"x": x0 - 3, "y": y0}],
        },
        "combat_observed": True,
        "visible_hostiles": [
            {
                "owner": 63,
                "id": 900,
                "type": "UNIT_BARBARIAN_WARRIOR",
                "x": x0 + 2,
                "y": y0 + 2,
                "damage": 10,
                "wall_damage": 0,
                "distance_to_own_city": 2,
            },
            {
                "owner": 1,
                "id": 901,
                "type": "UNIT_ARCHER",
                "x": x0 + 3,
                "y": y0 + 1,
                "damage": 0,
                "wall_damage": 0,
                "distance_to_own_city": 3,
            },
        ],
        "attack_options": [
            {"action": "melee_attack", "parameters": {"unit_id": 10, "x": x0 + 2, "y": y0 + 2}},
            {"action": "ranged_attack", "parameters": {"unit_id": 11, "x": x0 + 3, "y": y0 + 1}},
            {"action": "air_attack", "parameters": {"unit_id": 17, "x": x0 + 3, "y": y0 + 1}},
            {"action": "city_ranged_attack", "parameters": {"city_id": 101, "x": x0 + 2, "y": y0 + 2}},
        ],
        "builder_tasks": [
            {
                "unit_id": 12,
                "x": x0 + 1,
                "y": y0 - 1,
                "charges": 3,
                "can_build_here": ["IMPROVEMENT_MINE", "IMPROVEMENT_FARM", "REPAIR"],
                "can_remove_feature": True,
                "can_harvest_resource": True,
                "nearby_targets": [],
            }
        ],
        "unit_upgrades": [
            {"unit_id": 10, "to_type": "UNIT_SWORDSMAN", "gold_cost": 110},
        ],
        "unit_promotions": [
            {"unit_id": 10, "available_promotions": ["PROMOTION_BATTLECRY", "PROMOTION_TORTOISE"]},
        ],
        "trade": {
            "used": 0,
            "capacity": 2,
            "targets": [
                {"city_id": 102, "x": x0 + 4, "y": y0, "owner": 0, "unit_id": 14, "legal": True},
                {"city_id": 200, "x": x0 + 10, "y": y0 + 5, "owner": 1, "unit_id": 14, "legal": False},
            ],
        },
        "religion": {
            "can_choose_pantheon": True,
            "available_pantheons": ["BELIEF_RELIGIOUS_SETTLEMENTS", "BELIEF_DANCE_OF_THE_AURORA"],
            "can_found_religion": True,
            "available_religions": ["RELIGION_CATHOLICISM", "RELIGION_BUDDHISM"],
            "available_beliefs": ["BELIEF_CHORAL_MUSIC", "BELIEF_WORK_ETHIC"],
            "spread_targets": [
                {"unit_id": 15, "x": x0 + 4, "y": y0, "city_id": 102, "owner": 0, "name": "Ostia", "charges": 3},
            ],
        },
        "spy_tasks": [
            {
                "unit_id": 16,
                "x": x0 + 5,
                "y": y0 + 2,
                "missions": ["UNITOPERATION_SPY_SIPHON_FUNDS", "UNITOPERATION_SPY_GAIN_SOURCES"],
                "travel_targets": [
                    {"city_id": 200, "x": x0 + 8, "y": y0 + 3, "owner": 1, "name": "Kyoto"},
                ],
            }
        ],
        "governors": {
            "points_available": 1,
            "available_to_appoint": ["GOVERNOR_THE_BUILDER", "GOVERNOR_THE_CARDINAL"],
            "appointed": [
                {
                    "governor_type": "GOVERNOR_THE_EDUCATOR",
                    "city_id": 101,
                    "established": True,
                    "owned_promotions": ["GOVERNOR_PROMOTION_EDUCATOR_LIBRARIAN"],
                    "available_promotions": ["GOVERNOR_PROMOTION_EDUCATOR_CONNOISSEUR"],
                }
            ],
        },
        "city_states": [
            {
                "player_id": 10,
                "name": "Geneva",
                "category": "SCIENTIFIC",
                "envoys_sent": 2,
                "is_suzerain": False,
                "at_war": False,
                "civ_type": "CIVILIZATION_GENEVA",
            },
            {
                "player_id": 11,
                "name": "Kabul",
                "category": "MILITARISTIC",
                "envoys_sent": 0,
                "is_suzerain": False,
                "at_war": True,
                "civ_type": "CIVILIZATION_KABUL",
            },
        ],
        "met_civs": [
            {
                "player_id": 1,
                "name": "Japan",
                "leader": "Hojo Tokimune",
                "at_war": False,
                "relationship": 12,
                "civ_type": "CIVILIZATION_JAPAN",
                "leader_type": "LEADER_HOJO",
            }
        ],
        "diplomacy_details": [
            {
                "player_id": 1,
                "civ_type": "CIVILIZATION_JAPAN",
                "leader_type": "LEADER_HOJO",
                "available_actions": [
                    "DIPLOMATIC_DELEGATION",
                    "DECLARE_FRIEND",
                    "DENOUNCE",
                    "DECLARE_SURPRISE_WAR",
                    "MAKE_DEAL",
                ],
                "is_friend": False,
                "has_delegation": False,
                "has_embassy": False,
                "gold": 250.0,
                "gold_per_turn": 15.0,
                "incoming_deal": "THEM=GOLD*30@0+ME=RESOURCE_WINE*1@30",
                "pending_deal": True,
                "exchange_options": [
                    {
                        "offer": "RESOURCE_WINE",
                        "offer_amount": 1,
                        "offer_duration": 30,
                        "request": "GOLD",
                        "request_amount": 120,
                        "request_duration": 0,
                    }
                ],
            }
        ],
        "dialogue": {
            "id": 7,
            "other": 1,
            "type": "FIRST_MEET",
            "phase": "GREETING",
            "serial": 3,
            "choices": ["WELCOME", "REFUSE", "EXIT"],
        },
        "great_people": [
            {
                "individual_id": 42,
                "individual_type": "GREAT_PERSON_INDIVIDUAL_HYPATIA",
                "class_type": "GREAT_PERSON_CLASS_SCIENTIST",
                "can_recruit": True,
                "can_reject": True,
                "can_patronize_gold": True,
                "gold_cost": 350,
                "can_patronize_faith": True,
                "faith_cost": 260,
            }
        ],
        "dedications": {
            "remaining": 1,
            "choices": [
                {"item": "COMMEMORATION_ECONOMIC", "name": "Free Inquiry"},
                {"item": "COMMEMORATION_INFRASTRUCTURE", "name": "Monumentality"},
            ],
            "active": [],
        },
        "world_congress": {
            "voting_open": True,
            "favor": 35,
            "resolutions": [
                {"hash": 123456, "type": "WC_RES_LUXURY", "name": "Luxury Policy", "options": 2},
            ],
        },
        "map_info": {"width": 60, "height": 38, "wrap_x": True},
        "tiles": [
            {"x": x0, "y": y0, "v": 2, "t": "TERRAIN_GRASS", "ylds": [2, 1, 0, 0, 0, 0]},
            {"x": x0 + 1, "y": y0, "v": 2, "t": "TERRAIN_PLAINS_HILLS", "f": "FEATURE_FOREST", "rs": "RESOURCE_IRON", "ylds": [1, 3, 0, 0, 0, 0]},
            {"x": x0 + 1, "y": y0 - 1, "v": 2, "t": "TERRAIN_GRASS_HILLS", "im": "IMPROVEMENT_MINE", "ip": True, "ylds": [2, 2, 0, 0, 0, 0]},
            {"x": x0 + 2, "y": y0, "v": 1, "t": "TERRAIN_DESERT", "ylds": [0, 0, 0, 0, 0, 0]},
            {"x": x0 + 3, "y": y0, "v": 0, "t": "TERRAIN_OCEAN", "ylds": [1, 0, 0, 0, 0, 0]},
            {"x": x0 + 25, "y": y0 + 20, "v": 2, "t": "TERRAIN_TUNDRA", "ylds": [1, 0, 0, 0, 0, 0]},
        ],
    }


class FullAdapterTest(unittest.TestCase):
    def test_verbs_preserve_indices_and_cover_all_catalog_actions(self):
        original_30 = (
            "unknown",
            "set_production",
            "end_turn",
            "research",
            "policy",
            "buy",
            "move",
            "attack",
            "spread",
            "diplomacy",
            "project",
            "wait",
            "query",
            "civic",
            "set_policy_slot",
            "move_unit",
            "melee_attack",
            "ranged_attack",
            "air_attack",
            "found_city",
            "skip_unit",
            "sleep_unit",
            "fortify_unit",
            "alert_unit",
            "heal_unit",
            "rush_wonder",
            "rush_district",
            "activate_great_person",
            "remove_feature",
            "harvest_resource",
        )
        self.assertEqual(VERBS[:30], original_30)
        self.assertEqual(VERBS.index("move_unit"), 15)
        self.assertEqual(len(VERBS), len(set(VERBS)))
        self.assertLessEqual(len(VERBS), 128)
        missing = set(CATALOG.ACTIONS) - set(VERBS)
        self.assertEqual(missing, set())

    def test_all_55_catalog_actions_validate_via_turn_request(self):
        snap = make_full_snapshot()
        inp = observe_turn(snap, include_queries=True)
        items = inp["actions"]["items"]
        non_query = [i for i in items if i["verb"] != "query"]
        seen_verbs = set()
        for item in non_query:
            req = turn_request(item)
            verb = req["action"]
            seen_verbs.add(verb)
            self.assertIn(verb, CATALOG.ACTIONS)
            CATALOG.validate(CATALOG.ACTIONS[verb], req["parameters"])

        # Confirm every single one of the 55 catalog verbs is exercised and validated.
        self.assertEqual(seen_verbs, set(CATALOG.ACTIONS))

        # Query action must be rejected by turn_request
        query_item = next(i for i in items if i["verb"] == "query")
        with self.assertRaises(ValueError):
            turn_request(query_item)

        # Illegal/unsupported verb rejected
        with self.assertRaises(ValueError):
            turn_request({"actor": "player:self", "verb": "not_a_real_verb", "args": {}})

    def test_observe_turn_encoding_dimensions_collisions_and_model_compat(self):
        snap = make_full_snapshot()
        inp = observe_turn(snap, include_queries=True)
        enc = encode(inp)
        self.assertNotEqual(enc.get("status"), "refresh")
        self.assertTrue(enc["states"])
        self.assertTrue(enc["actions"])
        for row in enc["states"]:
            self.assertEqual(len(row), 96)
        for row in enc["actions"]:
            self.assertEqual(len(row), 64)
        self.assertTrue(all(v > 0 for v in enc["verb_index"]))
        sigs = [
            (a, v, tuple(f))
            for a, v, f, leg in zip(
                enc["actor_index"], enc["verb_index"], enc["actions"], enc["legal"]
            )
            if leg
        ]
        self.assertEqual(len(sigs), len(set(sigs)))

        # Verify all 7 entity kinds are present with visible=True and as_of=turn
        kinds = {e["kind"] for e in inp["state"]["entities"]}
        self.assertEqual(
            kinds,
            {"city", "unit", "hostile", "civ", "city_state", "great_person", "tile"},
        )
        for ent in inp["state"]["entities"]:
            self.assertIs(ent["visible"], True)
            self.assertEqual(ent["as_of"], snap["turn"])

        # Verify neural player accepts encoded full-turn observation directly
        model = build_model(7, width=32, heads=4, layers=1, ff=64)
        out = decide(model, enc, sample=False, seed=0)
        self.assertEqual(out["obs_id"], enc["obs_id"])
        self.assertIn(out["key"], enc["action_keys"])

    def test_observe_turn_validation_errors(self):
        base = make_full_snapshot()
        for patch in (
            {"active": False},
            {"finished": True},
            {"error": "tuner disconnected"},
            {"turn": -1},
            {"turn": True},
        ):
            bad = deepcopy(base)
            bad.update(patch)
            with self.assertRaises(ValueError):
                observe_turn(bad)

    def test_fog_of_war_and_tile_bounds(self):
        snap = make_full_snapshot()
        map_snap = {
            "width": 60,
            "height": 38,
            "wrap_x": True,
            "player": 0,
            "tiles": [
                {"x": 10, "y": 12, "v": 2, "t": "TERRAIN_GRASS"},
                {"x": 11, "y": 12, "v": 1, "t": "TERRAIN_PLAINS"},
                {"x": 12, "y": 12, "v": 0, "t": "TERRAIN_OCEAN"},
                {"x": 13, "y": 12, "t": "TERRAIN_DESERT"},  # missing v
                {"x": 10, "y": 12, "v": 2, "t": "TERRAIN_GRASS"},  # duplicate coord
                {"x": 50, "y": 30, "v": 2, "t": "TERRAIN_SNOW"},  # far away
            ],
            "units": [
                # Hidden enemy unit in map_snapshot NOT in visible_hostiles must NEVER leak
                {"owner": 2, "id": 777, "type": "UNIT_TANK", "name": "Tank", "x": 40, "y": 20, "hp": 100, "moves": 4, "formation": ""},
            ],
        }
        inp = observe_turn(snap, map_snapshot=map_snap, include_queries=True)
        eids = {e["id"] for e in inp["state"]["entities"]}
        self.assertIn("tile:10:12", eids)
        self.assertNotIn("tile:11:12", eids)
        self.assertNotIn("tile:12:12", eids)
        self.assertNotIn("tile:13:12", eids)
        self.assertNotIn("tile:50:30", eids)
        self.assertNotIn("hostile:2:777", eids)

        # Verify tile count cap
        many_tiles = [
            {"x": x, "y": y, "v": 2, "t": "TERRAIN_GRASS"}
            for x in range(6, 20)
            for y in range(8, 22)
        ]
        inp_capped = observe_turn(snap, map_snapshot={"tiles": many_tiles})
        tile_entities = [e for e in inp_capped["state"]["entities"] if e["kind"] == "tile"]
        self.assertLessEqual(len(tile_entities), MAX_VISIBLE_TILES)

    def test_handle_query_and_query_cache(self):
        snap = make_full_snapshot()
        snap_before = deepcopy(snap)
        inp = observe_turn(snap, include_queries=True)
        obs_id = inp["state"]["obs_id"]
        queries = {
            i["args"]["query_kind"]: i
            for i in inp["actions"]["items"]
            if i["verb"] == "query"
        }
        self.assertEqual(
            set(queries), {"city_detail", "rival_victory", "tech_prereqs", "map_region"}
        )

        cache = QueryCache()
        calls = []

        def fetch(item):
            calls.append(item["args"]["query_kind"])
            return handle_query(snap, item)

        # Caching determinism per obs_id
        for qkind, qitem in queries.items():
            r1 = cache.read(obs_id, qitem, fetch)
            r2 = cache.read(obs_id, qitem, fetch)
            self.assertEqual(r1, r2)
            self.assertEqual(r1["query_kind"], qkind)
            # Mutating returned copy must not corrupt cache
            r1["mutated"] = True
            r3 = cache.read(obs_id, qitem, fetch)
            self.assertNotIn("mutated", r3)

        self.assertEqual(len(calls), 4)

        # Fog-of-war inside map_region query
        region = cache.read(obs_id, queries["map_region"], fetch)
        self.assertTrue(all(t["v"] == 2 for t in region["tiles"]))

        # Cache invalidates on new obs_id
        cache.read(obs_id + "-next", queries["tech_prereqs"], fetch)
        self.assertEqual(len(calls), 5)

        # Snapshot was never mutated
        self.assertEqual(snap, snap_before)

        # Non-query action rejected by handle_query and QueryCache
        non_q = next(i for i in inp["actions"]["items"] if i["verb"] == "end_turn")
        with self.assertRaises(ValueError):
            handle_query(snap, non_q)
        with self.assertRaises(ValueError):
            cache.read(obs_id, non_q, fetch)

    def test_extract_terminal(self):
        base = make_full_snapshot()
        self.assertIsNone(extract_terminal(base))

        # Finished without terminal payload -> None (never fabricate)
        fin_empty = deepcopy(base)
        fin_empty["finished"] = True
        self.assertIsNone(extract_terminal(fin_empty))

        # Won
        won = deepcopy(base)
        won["finished"] = True
        won["terminal"] = {
            "own_team": 0,
            "winner_team": 0,
            "victory_type": "VICTORY_SCIENCE",
            "eliminated": False,
        }
        t_won = extract_terminal(won)
        self.assertEqual(t_won["outcome"], "won")
        self.assertEqual(t_won["victory_type"], "VICTORY_SCIENCE")
        self.assertTrue(t_won["evidence_id"])

        # Lost to rival victory
        lost = deepcopy(base)
        lost["finished"] = True
        lost["terminal"] = {
            "own_team": 0,
            "winner_team": 2,
            "victory_type": "VICTORY_CULTURE",
            "eliminated": False,
        }
        t_lost = extract_terminal(lost)
        self.assertEqual(t_lost["outcome"], "lost")
        self.assertEqual(t_lost["victory_type"], "VICTORY_CULTURE")

        # Eliminated (empty victory_type)
        elim = deepcopy(base)
        elim["finished"] = True
        elim["terminal"] = {
            "own_team": 0,
            "winner_team": -1,
            "victory_type": "",
            "eliminated": True,
        }
        t_elim = extract_terminal(elim)
        self.assertEqual(t_elim["outcome"], "lost")
        self.assertEqual(t_elim["victory_type"], "ELIMINATED")
        self.assertNotEqual(t_won["evidence_id"], t_elim["evidence_id"])

    def test_verify_receipt_positive_and_negative_all_categories(self):
        before = make_full_snapshot()
        items = turn_options(before, include_queries=True)

        # Negative baseline: unchanged snapshot MUST NEVER confirm any action!
        for item in items:
            self.assertIsNone(
                verify_receipt(before, deepcopy(before), item),
                f"false positive on unchanged state for {item['verb']}",
            )

        # Guard checks: error, session mismatch, turn regression, wrong turn for same-turn action
        research_item = next(i for i in items if i["verb"] == "research" and i["args"]["item"] == "TECH_MINING")
        after_err = deepcopy(before)
        after_err["research"] = "TECH_MINING"
        after_err["error"] = "bridge lost"
        self.assertIsNone(verify_receipt(before, after_err, research_item))

        after_sess = deepcopy(before)
        after_sess["research"] = "TECH_MINING"
        after_sess["session"] = "different-session"
        self.assertIsNone(verify_receipt(before, after_sess, research_item))

        after_next_turn = deepcopy(before)
        after_next_turn["research"] = "TECH_MINING"
        after_next_turn["turn"] = before["turn"] + 1
        self.assertIsNone(verify_receipt(before, after_next_turn, research_item))

        def find_item(verb, **arg_filter):
            for it in items:
                if it["verb"] == verb and all(it["args"].get(k) == v for k, v in arg_filter.items()):
                    return it
            raise AssertionError(f"item not found: {verb} {arg_filter}")

        # 1. end_turn (turn increment + inactive handoff)
        et = find_item("end_turn")
        a = deepcopy(before); a["turn"] += 1
        self.assertIsNotNone(verify_receipt(before, a, et))
        a = deepcopy(before); a["active"] = False
        self.assertIsNotNone(verify_receipt(before, a, et))

        # 2. research & civic
        a = deepcopy(before); a["research"] = "TECH_MINING"
        self.assertIsNotNone(verify_receipt(before, a, research_item))
        civ_item = find_item("civic", item="CIVIC_CRAFTSMANSHIP")
        a = deepcopy(before); a["civic"] = "CIVIC_CRAFTSMANSHIP"
        self.assertIsNotNone(verify_receipt(before, a, civ_item))

        # 3. set_production (regular + placement)
        prod_item = find_item("set_production", item="BUILDING_GRANARY")
        a = deepcopy(before); a["cities"]["101"]["production_type"] = "BUILDING_GRANARY"
        self.assertIsNotNone(verify_receipt(before, a, prod_item))
        dist_item = find_item("set_production", item="DISTRICT_CAMPUS", x=11, y=12)
        a = deepcopy(before)
        a["cities"]["101"]["production_type"] = "DISTRICT_CAMPUS"
        a["active_district_sites"] = [{"city_id": 101, "item": "DISTRICT_CAMPUS", "x": 11, "y": 12}]
        self.assertIsNotNone(verify_receipt(before, a, dist_item))

        # 4. set_policy_slot & change_government
        pol_item = find_item("set_policy_slot", slot=0, item="POLICY_SURVEY")
        a = deepcopy(before); a["policies"][0] = "POLICY_SURVEY"
        self.assertIsNotNone(verify_receipt(before, a, pol_item))
        gov_item = find_item("change_government", item="GOVERNMENT_OLIGARCHY")
        a = deepcopy(before); a["economy"]["government"] = "GOVERNMENT_OLIGARCHY"
        self.assertIsNotNone(verify_receipt(before, a, gov_item))

        # 5. found_city (positive + partial negative)
        fc_item = find_item("found_city")
        a = deepcopy(before)
        a["cities"]["103"] = {"x": fc_item["args"]["x"], "y": fc_item["args"]["y"], "population": 1}
        # Settler not gone yet -> negative
        self.assertIsNone(verify_receipt(before, a, fc_item))
        del a["units"]["13"]
        self.assertIsNotNone(verify_receipt(before, a, fc_item))

        # 6. move_unit (arrived + partial move)
        mv_item = find_item("move_unit", x=12, y=14)
        a = deepcopy(before); a["units"]["10"]["x"] = 12; a["units"]["10"]["y"] = 14
        self.assertIsNotNone(verify_receipt(before, a, mv_item))
        a = deepcopy(before); a["units"]["10"]["x"] = 11; a["units"]["10"]["y"] = 14; a["units"]["10"]["moves"] = 1
        r = verify_receipt(before, a, mv_item)
        self.assertIsNotNone(r)
        self.assertTrue(r["evidence"]["partial_move"])

        # 7. Combat (melee, ranged, air, city_ranged_attack)
        melee = find_item("melee_attack", x=12, y=14)
        a = deepcopy(before); a["visible_hostiles"][0]["damage"] = 45
        self.assertIsNotNone(verify_receipt(before, a, melee))
        a = deepcopy(before); a["visible_hostiles"] = [a["visible_hostiles"][1]]
        self.assertIsNotNone(verify_receipt(before, a, melee))

        ranged = find_item("ranged_attack", x=13, y=13)
        a = deepcopy(before); a["visible_hostiles"][1]["damage"] = 30
        self.assertIsNotNone(verify_receipt(before, a, ranged))

        air = find_item("air_attack", x=13, y=13)
        self.assertIsNotNone(
            verify_receipt(before, deepcopy(before), air, events=[{"type": "combat", "actor": air["actor"], "x": 13, "y": 13}])
        )

        city_atk = find_item("city_ranged_attack", x=12, y=14)
        a = deepcopy(before); a["visible_hostiles"][0]["damage"] = 35
        self.assertIsNotNone(verify_receipt(before, a, city_atk))

        # 8. Unit posture & explore
        for verb in ("fortify_unit", "heal_unit", "skip_unit", "sleep_unit", "alert_unit", "explore"):
            it = find_item(verb)
            a = deepcopy(before); a["units"]["10"]["activity"] = 5
            self.assertIsNotNone(verify_receipt(before, a, it))

        # 9. Builder & field commands + upgrade + promote
        bi = find_item("build_improvement", item="IMPROVEMENT_MINE")
        a = deepcopy(before); a["builder_tasks"][0]["charges"] = 2
        self.assertIsNotNone(verify_receipt(before, a, bi))

        ri = find_item("repair_improvement")
        a = deepcopy(before); a["tiles"][2]["ip"] = False
        self.assertIsNotNone(verify_receipt(before, a, ri))

        rf = find_item("remove_feature")
        a = deepcopy(before); a["builder_tasks"][0]["can_remove_feature"] = False
        self.assertIsNotNone(verify_receipt(before, a, rf))

        hr = find_item("harvest_resource")
        a = deepcopy(before); a["builder_tasks"][0]["can_harvest_resource"] = False
        self.assertIsNotNone(verify_receipt(before, a, hr))

        rw = find_item("rush_wonder")
        a = deepcopy(before); a["cities"]["101"]["production_progress"] = 55.0
        self.assertIsNotNone(verify_receipt(before, a, rw))

        rd = find_item("rush_district")
        a = deepcopy(before); del a["units"]["12"]
        self.assertIsNotNone(verify_receipt(before, a, rd))

        pil = find_item("pillage")
        a = deepcopy(before); a["units"]["10"]["moves"] = 0; a["unit_actions"]["10"].remove("pillage")
        self.assertIsNotNone(verify_receipt(before, a, pil))

        agp = find_item("activate_great_person")
        a = deepcopy(before); del a["units"]["18"]
        self.assertIsNotNone(verify_receipt(before, a, agp))

        upg = find_item("upgrade_unit")
        a = deepcopy(before); a["units"]["10"]["type"] = "UNIT_SWORDSMAN"
        self.assertIsNotNone(verify_receipt(before, a, upg))

        prm = find_item("promote_unit", item="PROMOTION_BATTLECRY")
        a = deepcopy(before); a["unit_promotions"] = []
        self.assertIsNotNone(verify_receipt(before, a, prm))

        # 10. Purchases, plots, swap, citizen
        p_unit = find_item("purchase_item", item="UNIT_BUILDER", currency="gold")
        a = deepcopy(before); a["units"]["99"] = {"x": 10, "y": 12, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_BUILDER"}
        self.assertIsNotNone(verify_receipt(before, a, p_unit))

        p_bldg = find_item("purchase_item", item="BUILDING_SHRINE", currency="faith")
        a = deepcopy(before); a["city_buildings"]["101"].append("BUILDING_SHRINE")
        self.assertIsNotNone(verify_receipt(before, a, p_bldg))

        pp = find_item("purchase_plot", x=12, y=12)
        a = deepcopy(before); a["city_tiles"]["101"]["purchasable_plots"] = []; a["economy"]["gold"] -= 55
        self.assertIsNotNone(verify_receipt(before, a, pp))

        sw = find_item("swap_tile", x=12, y=13)
        a = deepcopy(before); a["city_tiles"]["101"]["swappable_plots"] = []
        self.assertIsNotNone(verify_receipt(before, a, sw))

        mc = find_item("manage_citizen", x=11, y=12, locked=True)
        a = deepcopy(before); a["city_tiles"]["101"]["worked_tiles"][1]["locked"] = True
        self.assertIsNotNone(verify_receipt(before, a, mc))

        # 11. Governors & Envoys
        apg = find_item("appoint_governor", item="GOVERNOR_THE_BUILDER")
        a = deepcopy(before); a["governors"]["appointed"].append({"governor_type": "GOVERNOR_THE_BUILDER", "city_id": -1})
        self.assertIsNotNone(verify_receipt(before, a, apg))

        asg = find_item("assign_governor", item="GOVERNOR_THE_EDUCATOR", city_id=102)
        a = deepcopy(before); a["governors"]["appointed"][0]["city_id"] = 102
        self.assertIsNotNone(verify_receipt(before, a, asg))

        prg = find_item("promote_governor", item="GOVERNOR_THE_EDUCATOR", promotion="GOVERNOR_PROMOTION_EDUCATOR_CONNOISSEUR")
        a = deepcopy(before); a["governors"]["appointed"][0]["owned_promotions"].append("GOVERNOR_PROMOTION_EDUCATOR_CONNOISSEUR")
        self.assertIsNotNone(verify_receipt(before, a, prg))

        env = find_item("send_envoy", target_player=10)
        a = deepcopy(before); a["city_states"][0]["envoys_sent"] = 3
        self.assertIsNotNone(verify_receipt(before, a, env))

        # 12. Religion & Dedications
        pan = find_item("choose_pantheon", item="BELIEF_RELIGIOUS_SETTLEMENTS")
        a = deepcopy(before); a["religion"]["can_choose_pantheon"] = False
        self.assertIsNotNone(verify_receipt(before, a, pan))

        frel = find_item("found_religion", item="RELIGION_CATHOLICISM")
        a = deepcopy(before); a["religion"]["can_found_religion"] = False
        self.assertIsNotNone(verify_receipt(before, a, frel))

        abel = find_item("add_belief", item="BELIEF_CHORAL_MUSIC")
        a = deepcopy(before); a["religion"]["available_beliefs"].remove("BELIEF_CHORAL_MUSIC")
        self.assertIsNotNone(verify_receipt(before, a, abel))

        ded = find_item("choose_dedication", item="COMMEMORATION_ECONOMIC")
        a = deepcopy(before); a["dedications"]["active"].append("COMMEMORATION_ECONOMIC"); a["dedications"]["remaining"] = 0
        self.assertIsNotNone(verify_receipt(before, a, ded))

        # 13. Great People
        for verb in ("recruit_great_person", "reject_great_person", "patronize_great_person"):
            it = find_item(verb, individual_id=42)
            a = deepcopy(before); a["great_people"] = []
            self.assertIsNotNone(verify_receipt(before, a, it))

        # 14. Trade, Spread Religion, Spy
        tr = find_item("trade_route", x=14, y=12)
        a = deepcopy(before); a["trade"]["used"] = 1
        self.assertIsNotNone(verify_receipt(before, a, tr))

        sr = find_item("spread_religion", x=14, y=12)
        a = deepcopy(before); a["religion"]["spread_targets"][0]["charges"] = 2
        self.assertIsNotNone(verify_receipt(before, a, sr))

        st = find_item("spy_travel", x=18, y=15)
        a = deepcopy(before); a["spy_tasks"] = []; a["units"]["16"]["moves"] = 0
        self.assertIsNotNone(verify_receipt(before, a, st))

        sm = find_item("spy_mission", item="UNITOPERATION_SPY_SIPHON_FUNDS")
        a = deepcopy(before); a["spy_tasks"] = []; a["units"]["16"]["activity"] = 3
        self.assertIsNotNone(verify_receipt(before, a, sm))

        # 15. Diplomacy
        rdlg = find_item("respond_to_dialogue", choice="WELCOME")
        a = deepcopy(before); a["dialogue"] = None
        self.assertIsNotNone(verify_receipt(before, a, rdlg))

        rdeal = find_item("respond_to_deal", target_player=1, accept=True)
        a = deepcopy(before); a["diplomacy_details"][0]["incoming_deal"] = None; a["diplomacy_details"][0]["pending_deal"] = False
        self.assertIsNotNone(verify_receipt(before, a, rdeal))

        od_war = find_item("open_diplomacy", target_player=1, interaction="DECLARE_SURPRISE_WAR")
        a = deepcopy(before); a["met_civs"][0]["at_war"] = True
        self.assertIsNotNone(verify_receipt(before, a, od_war))

        od_fr = find_item("open_diplomacy", target_player=1, interaction="DECLARE_FRIEND")
        a = deepcopy(before); a["diplomacy_details"][0]["is_friend"] = True
        self.assertIsNotNone(verify_receipt(before, a, od_fr))

        od_del = find_item("open_diplomacy", target_player=1, interaction="DIPLOMATIC_DELEGATION")
        a = deepcopy(before); a["diplomacy_details"][0]["has_delegation"] = True
        self.assertIsNotNone(verify_receipt(before, a, od_del))

        od_den = find_item("open_diplomacy", target_player=1, interaction="DENOUNCE")
        a = deepcopy(before); a["diplomacy_details"][0]["available_actions"].remove("DENOUNCE")
        self.assertIsNotNone(verify_receipt(before, a, od_den))

        pex = find_item("propose_exchange", target_player=1)
        a = deepcopy(before); a["economy"]["gold"] += 120
        self.assertIsNotNone(verify_receipt(before, a, pex))

        # 16. World Congress & Mandatory Blocker
        cv = find_item("congress_vote", resolution=123456, option=1, target_index=0, votes=2)
        a = deepcopy(before); a["world_congress"]["favor"] = 25
        self.assertIsNotNone(verify_receipt(before, a, cv))
        # 1-vote without state/event evidence remains None
        cv1 = find_item("congress_vote", resolution=123456, option=1, target_index=0, votes=1)
        self.assertIsNone(verify_receipt(before, deepcopy(before), cv1))
        self.assertIsNotNone(
            verify_receipt(before, deepcopy(before), cv1, events=[{"type": "congress_vote", "resolution": 123456}])
        )

        cs = find_item("congress_submit")
        a = deepcopy(before); a["world_congress"]["voting_open"] = False
        self.assertIsNotNone(verify_receipt(before, a, cs))

        rm = find_item("resolve_mandatory", blocker="ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK")
        a = deepcopy(before); a["blocker"] = ""
        self.assertIsNotNone(verify_receipt(before, a, rm))

        # Additional branches: remove_improvement, MAKE_PEACE, RESIDENT_EMBASSY, MAKE_DEAL
        rem_imp = find_item("remove_improvement")
        a = deepcopy(before); a["tiles"][2].pop("im", None)
        self.assertIsNotNone(verify_receipt(before, a, rem_imp))

        war_before = deepcopy(before)
        war_before["met_civs"][0]["at_war"] = True
        war_before["diplomacy_details"][0]["available_actions"] = ["MAKE_PEACE"]
        peace_item = next(
            i for i in turn_options(war_before)
            if i["verb"] == "open_diplomacy" and i["args"]["interaction"] == "MAKE_PEACE"
        )
        self.assertIsNone(verify_receipt(war_before, deepcopy(war_before), peace_item))
        a = deepcopy(war_before); a["met_civs"][0]["at_war"] = False
        self.assertIsNotNone(verify_receipt(war_before, a, peace_item))

        emb_before = deepcopy(before)
        emb_before["diplomacy_details"][0]["available_actions"].append("RESIDENT_EMBASSY")
        emb_item = next(
            i for i in turn_options(emb_before)
            if i["verb"] == "open_diplomacy" and i["args"]["interaction"] == "RESIDENT_EMBASSY"
        )
        a = deepcopy(emb_before); a["diplomacy_details"][0]["has_embassy"] = True
        self.assertIsNotNone(verify_receipt(emb_before, a, emb_item))

        deal_item = find_item("open_diplomacy", target_player=1, interaction="MAKE_DEAL")
        a = deepcopy(before); a["dialogue"] = {"id": 99, "other": 1, "serial": 1, "choices": ["EXIT"]}
        self.assertIsNotNone(verify_receipt(before, a, deal_item))

    def test_turn1_no_cities_snapshot(self):
        snap = {
            "session": "t1:0",
            "turn": 1,
            "active": True,
            "finished": False,
            "can_end": False,
            "cities": {},
            "units": {
                "1": {"x": 5, "y": 5, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_SETTLER"},
                "2": {"x": 6, "y": 5, "moves": 2, "damage": 0, "activity": 0, "type": "UNIT_WARRIOR"},
            },
            "unit_actions": {"1": ["found_city", "skip_unit"], "2": ["skip_unit", "fortify_unit"]},
            "unit_move_options": {"1": [{"x": 5, "y": 6}], "2": [{"x": 7, "y": 5}]},
            "tiles": [
                {"x": 5, "y": 5, "v": 2, "t": "TERRAIN_GRASS", "ylds": [2, 1, 0, 0, 0, 0]},
                {"x": 6, "y": 5, "v": 1, "t": "TERRAIN_PLAINS", "ylds": [1, 1, 0, 0, 0, 0]},
            ],
        }
        inp = observe_turn(snap, include_queries=True)
        enc = encode(inp)
        self.assertEqual(len(enc["states"][0]), 96)
        self.assertEqual(len(enc["actions"][0]), 64)
        eids = {e["id"] for e in inp["state"]["entities"]}
        self.assertEqual(eids, {"unit:1", "unit:2", "tile:5:5"})
        q_items = [i for i in inp["actions"]["items"] if i["verb"] == "query"]
        self.assertEqual(len(q_items), 1)
        self.assertEqual(q_items[0]["args"]["query_kind"], "map_region")
        res = handle_query(snap, q_items[0])
        self.assertEqual(len(res["tiles"]), 1)
        self.assertEqual(res["tiles"][0]["x"], 5)

    def test_100_scenario_synthetic_audit(self):
        families = (
            "economy_production",
            "military_combat",
            "builders_tiles",
            "governors_envoys",
            "religion_dedications",
            "great_people",
            "trade_espionage",
            "diplomacy",
            "world_congress",
            "mandatory_blockers",
        )
        records = []
        for f_idx, family in enumerate(families):
            for s_idx in range(10):
                variant = f_idx * 10 + s_idx
                snap = make_full_snapshot(turn=10 + variant * 2, variant=variant)
                # Vary blocker, world congress, war/peace, and candidate counts per family
                snap["blocker"] = MANDATORY_BLOCKERS[variant % len(MANDATORY_BLOCKERS)]
                if family == "world_congress":
                    snap["world_congress"]["resolutions"].append(
                        {
                            "hash": 200000 + variant,
                            "type": "WC_RES_MERCENARY_COMPANIES",
                            "name": "Mercenary Companies",
                            "options": 2,
                            "possible_targets": [0, 1],
                        }
                    )
                if family == "diplomacy" and s_idx % 2 == 1:
                    snap["met_civs"][0]["at_war"] = True
                    snap["diplomacy_details"][0]["available_actions"] = ["MAKE_PEACE"]
                if family == "economy_production":
                    snap["available_production"]["101"].append(f"UNIT_SCOUT")
                if family == "military_combat":
                    snap["unit_move_options"]["11"] = [
                        {"x": 12 + (s_idx % 3), "y": 14 + (s_idx % 2)},
                    ]

                inp = observe_turn(snap, include_queries=(s_idx % 2 == 0))
                obs_id = inp["state"]["obs_id"]
                items = inp["actions"]["items"]

                # Validate every non-query item against catalog.py across all 100 scenarios
                for item in items:
                    if item["verb"] != "query":
                        req = turn_request(item)
                        CATALOG.validate(CATALOG.ACTIONS[req["action"]], req["parameters"])

                chosen = items[variant % len(items)]
                records.append(
                    {
                        "family": family,
                        "meta": {"synthetic": True, "step": 1},
                        "input": inp,
                        "decision": {"obs_id": obs_id, "key": chosen["key"], "plan": None},
                        "result": {
                            "request_id": f"req-{variant}",
                            "obs_id": obs_id,
                            "key": chosen["key"],
                            "status": "confirmed",
                            "terminal": None,
                        },
                    }
                )

        self.assertEqual(len(records), 100)
        report = audit(records)
        self.assertEqual(len(report), 10)
        total_scenes = sum(r["scenes"] for r in report.values())
        total_mapped = sum(r["mapped"] for r in report.values())
        total_missing = sum(r["missing"] for r in report.values())
        total_collisions = sum(r["encoded_collisions"] for r in report.values())
        total_unknown = sum(r["unknown_verbs"] for r in report.values())
        self.assertEqual(total_scenes, 100)
        self.assertEqual(total_mapped, 100)
        self.assertEqual(total_missing, 0)
        self.assertEqual(total_collisions, 0)
        self.assertEqual(total_unknown, 0)


if __name__ == "__main__":
    unittest.main()
