"""Validate, bind and submit game requests through the Windows bridge."""

import math
import re
import threading
import time
from pathlib import Path

from civ6_advisor.actions.catalog import ACTIONS, validate
from civ6_advisor.actions.tuner import DISMISSIBLE_POPUP_CONTEXTS, TunerScriptError
from civ6_advisor.collector.recovery import request_snapshot


SOURCE = Path(__file__).resolve().parent
GUARD = (SOURCE / "guard.lua").read_text(encoding="utf-8")
OBSERVER = (SOURCE / "observe.lua").read_text(encoding="utf-8")
DEDICATION = (SOURCE / "dedication.lua").read_text(encoding="utf-8")
PROMOTION = (SOURCE / "promotion.lua").read_text(encoding="utf-8")
PURCHASE = (SOURCE / "purchase.lua").read_text(encoding="utf-8")
TRADE = (SOURCE / "trade.lua").read_text(encoding="utf-8")
INSPECT = (SOURCE / "inspect.lua").read_text(encoding="utf-8")
MAP_INSPECT = (SOURCE / "map.lua").read_text(encoding="utf-8")
COMBAT = (SOURCE / "combat.lua").read_text(encoding="utf-8")
HANDLERS = {
    family: (SOURCE / f"{family}.lua").read_text(encoding="utf-8")
    for family in {action.family for action in ACTIONS.values()}
}
END_TURN_SETTLEMENT = """
local ledger = Civ6AdvisorControlLedger
if not ledger or ledger.token ~= expectedToken or ledger.submitted[requestId] ~= "end_turn" then
    respond("blocked|End turn was not submitted with this request ID")
elseif player:IsTurnActive() then
    respond("blocked|The local player is still active")
else
    respond("ready")
end
"""


def lua_literal(value):
    if value is None:
        return "nil"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str) and value.isascii():
        # Decimal escapes are accepted by the game's Lua parser.
        value = value.replace("\\", "\\\\").replace('"', '\\"')
        value = re.sub(r"[\x00-\x1f\x7f]", lambda found: f"\\{ord(found[0]):03d}", value)
        return f'"{value}"'
    if isinstance(value, dict):
        return "{" + ",".join(f"[{lua_literal(key)}]={lua_literal(item)}" for key, item in value.items()) + "}"
    if isinstance(value, list):
        return "{" + ",".join(map(lua_literal, value)) + "}"
    raise ValueError("Unsupported value for a game request")


def game_script(action, parameters, game, request_id, check_only, *, settle_only=False, check_popup=False):
    if settle_only:
        options = {"allow_inactive": True}
    elif check_popup:
        options = {**action.options, "check_popup": True, "popup_contexts": list(DISMISSIBLE_POPUP_CONTEXTS)}
    else:
        options = action.options
    values = {
        "args": parameters, "options": options,
        "expectedPlayer": game["player"], "expectedTurn": game["turn"],
        "expectedToken": game["control_token"], "requestId": request_id, "checkOnly": check_only,
        "probe": False,
    }
    declarations = "\n".join(f"local {name} = {lua_literal(value)}" for name, value in values.items())
    if settle_only:
        return "\n".join((declarations, GUARD, END_TURN_SETTLEMENT))
    return "\n".join((declarations, GUARD, OBSERVER, DEDICATION, PROMOTION, PURCHASE if action.family == "city" else "", TRADE if action.family == "diplomacy" else "", HANDLERS[action.family], """
local ok, outcome = pcall(action)
if ok then respond(outcome)
else respond("unknown|The game API raised an error: " .. tostring(outcome)) end
"""))


class ActionService:
    def __init__(self, tuner, get_state):
        self.tuner = tuner
        self.get_state = get_state
        self.lock = threading.Lock()

    def close(self):
        with self.lock:
            self.tuner.close()

    def request_snapshot(self, reason="recovery"):
        with self.lock:
            return request_snapshot(self.tuner, reason)

    def inspect(self, game):
        values = {"expectedPlayer": game["player"], "expectedTurn": game["turn"],
                  "expectedToken": game["control_token"], "options": {"allow_inactive": True}}
        declarations = "\n".join(f"local {name} = {lua_literal(value)}" for name, value in values.items())
        with self.lock:
            outcome = self.tuner.run("\n".join((declarations, GUARD, OBSERVER, COMBAT, DEDICATION, PROMOTION, PURCHASE, TRADE, INSPECT)))
        status, _, payload = outcome.partition("|")
        if status != "observed":
            return {"error": payload or status,
                    "transition": outcome == "blocked|The loaded game or turn changed"}
        parts = payload.split("|")
        (active, blocker, can_end, finished, tech, civic, techs, civics, units, cities, policies,
         dialogue, ready_unit, production, available_policies, ready_actions, combat, hostiles, attacks) = parts[:19]
        extra = parts[19:]
        result = {"active": active == "true", "blocker": blocker, "can_end": can_end == "true",
                  "finished": finished == "true", "research": tech or None, "civic": civic or None,
                  "available_research": techs.split(",") if techs else [],
                  "available_civics": civics.split(",") if civics else [],
                  "policies": policies.split(",") if policies else [], "units": {}, "cities": {}}
        result["ready_unit"] = int(ready_unit) if ready_unit else None
        result["ready_unit_actions"] = ready_actions.split(",") if ready_actions else []
        result["combat_observed"] = combat == "observed"
        if not result["combat_observed"]:
            result["combat_error"] = combat
        result["visible_hostiles"] = []
        for row in filter(None, hostiles.split(";")):
            owner, target, kind, x, y, damage, walls, distance = row.split(",")
            result["visible_hostiles"].append({
                "owner": int(owner), "id": int(target), "type": kind, "x": int(x), "y": int(y),
                "damage": int(damage), "wall_damage": int(walls), "distance_to_own_city": int(distance),
            })
        result["attack_options"] = []
        for row in filter(None, attacks.split(";")):
            action, source, x, y = row.split(",")
            actor = "city_id" if action == "city_ranged_attack" else "unit_id"
            result["attack_options"].append({"action": action, "parameters": {
                actor: int(source), "x": int(x), "y": int(y),
            }})
        for key, rows in (("available_production", production), ("available_policies", available_policies)):
            result[key] = {}
            for row in filter(None, rows.split(";")):
                identifier, *items = row.split(",")
                result[key][identifier] = items
        for row in filter(None, units.split(";")):
            unit, kind, x, y, moves, damage, activity = row.split(",")
            moves_val = float(moves)
            result["units"][unit] = {
                "x": int(x),
                "y": int(y),
                "moves": int(moves_val) if moves_val.is_integer() else moves_val,
                "damage": int(float(damage)),
                "activity": int(activity),
                "type": kind,
            }
        for row in filter(None, cities.split(";")):
            city, x, y, population, production_hash, production_type = row.split(",")
            result["cities"][city] = {
                "x": int(x), "y": int(y), "population": int(population),
                "production_hash": int(production_hash), "production_type": production_type,
            }
        if len(extra) >= 1 and extra[0]:
            eco = extra[0].split(",")
            if len(eco) >= 13:
                result["economy"] = {
                    "gold": float(eco[0]), "gold_per_turn": float(eco[1]),
                    "science_per_turn": float(eco[2]), "culture_per_turn": float(eco[3]),
                    "faith": float(eco[4]), "faith_per_turn": float(eco[5]),
                    "iron": float(eco[6]), "iron_per_turn": float(eco[7]),
                    "horses": float(eco[8]), "horses_per_turn": float(eco[9]),
                    "envoys_available": int(float(eco[10])),
                    "government": eco[11],
                    "era_score": None if eco[12] == "-" else float(eco[12]),
                    "golden_age_threshold": float(eco[13]) if len(eco) > 13 and eco[13] != "-" else None,
                }
        result["city_states"] = []
        if len(extra) >= 2 and extra[1]:
            for row in filter(None, extra[1].split(";")):
                cs_parts = row.split(",")
                if len(cs_parts) >= 6:
                    cs_entry = {
                        "player_id": int(cs_parts[0]), "name": cs_parts[1], "category": cs_parts[2],
                        "envoys_sent": int(float(cs_parts[3])), "is_suzerain": cs_parts[4] == "1",
                        "at_war": cs_parts[5] == "1",
                    }
                    if len(cs_parts) >= 7 and cs_parts[6]:
                        cs_entry["civ_type"] = cs_parts[6]
                    result["city_states"].append(cs_entry)
        result["met_civs"] = []
        if len(extra) >= 3 and extra[2]:
            for row in filter(None, extra[2].split(";")):
                cv_parts = row.split(",")
                if len(cv_parts) >= 5:
                    cv_entry = {
                        "player_id": int(cv_parts[0]), "name": cv_parts[1], "leader": cv_parts[2],
                        "at_war": cv_parts[3] == "1", "relationship": int(float(cv_parts[4])),
                    }
                    if len(cv_parts) >= 6 and cv_parts[5]:
                        cv_entry["civ_type"] = cv_parts[5]
                    if len(cv_parts) >= 7 and cv_parts[6]:
                        cv_entry["leader_type"] = cv_parts[6]
                    result["met_civs"].append(cv_entry)
        if len(extra) >= 4 and extra[3]:
            for row in filter(None, extra[3].split(";")):
                cm = row.split(",")
                if len(cm) >= 9 and cm[0] in result["cities"]:
                    result["cities"][cm[0]].update({
                        "name": cm[1], "turns_left": int(float(cm[2])),
                        "food": float(cm[3]), "production": float(cm[4]),
                        "science": float(cm[5]), "gold": float(cm[6]),
                        "defense": int(float(cm[7])),
                        "loyalty": float(cm[8]) if cm[8] else None,
                    })
                    fields = ("housing", "amenities", "amenities_needed", "food_surplus",
                              "food_stored", "food_threshold", "turns_until_growth",
                              "turns_until_starvation", "happiness", "loyalty_per_turn",
                              "production_cost", "production_progress", "power_required", "power_supplied",
                              "culture", "faith")
                    for field, value in zip(fields, cm[9:]):
                        try:
                            number = float(value)
                            if math.isfinite(number):
                                result["cities"][cm[0]][field] = number
                        except (ValueError, TypeError):
                            pass
        result["available_governments"] = extra[4].split(",") if len(extra) >= 5 and extra[4] else []
        result["builder_tasks"] = []
        if len(extra) >= 6 and extra[5]:
            for row in filter(None, extra[5].split(";")):
                bt = row.split(",", 5)
                if len(bt) >= 6:
                    can_here = [x for x in bt[4].split("/") if x]
                    targets = []
                    for t_raw in filter(None, bt[5].split("/")):
                        tp = t_raw.split(":")
                        if len(tp) >= 8:
                            targets.append({
                                "x": int(tp[0]),
                                "y": int(tp[1]),
                                "improvement": tp[2],
                                "resource": tp[3] or None,
                                "resource_name": tp[4] or None,
                                "terrain": tp[5] or None,
                                "feature": tp[6] or None,
                                "distance": int(tp[7]),
                            })
                    result["builder_tasks"].append({
                        "unit_id": int(bt[0]),
                        "x": int(bt[1]),
                        "y": int(bt[2]),
                        "charges": int(float(bt[3])),
                        "can_build_here": can_here,
                        "nearby_targets": targets,
                    })
        # Extra[6]: Placement candidates (Wonders & Districts with verified legal coordinates)
        result["placement_candidates"] = []
        if len(extra) >= 7 and extra[6]:
            for row in filter(None, extra[6].split(";")):
                parts_c = row.split(",")
                if len(parts_c) >= 2:
                    cid = int(parts_c[0])
                    items = []
                    for item_raw in parts_c[1:]:
                        ip = item_raw.split(":")
                        if len(ip) >= 4:
                            tiles = []
                            for pair in filter(None, ip[3].split("/")):
                                xy = pair.split("_")
                                if len(xy) >= 2:
                                    tile = {"x": int(xy[0]), "y": int(xy[1])}
                                    if len(xy) >= 3 and xy[2]:
                                        try:
                                            tile["adjacency"] = float(xy[2])
                                        except ValueError:
                                            pass
                                    tiles.append(tile)
                            if tiles:
                                items.append({
                                    "item": ip[0],
                                    "kind": ip[1],
                                    "turns": int(float(ip[2])) if ip[2] else 0,
                                    "valid_tiles": tiles,
                                })
                    if items:
                        result["placement_candidates"].append({"city_id": cid, "items": items})

        # Extra[7]: Own districts, built world wonders, revealed natural wonders
        result["city_districts"] = {}
        result["built_wonders"] = []
        result["natural_wonders"] = []
        if len(extra) >= 8 and extra[7]:
            sec = extra[7].split("~")
            if len(sec) >= 1 and sec[0]:
                for item in filter(None, sec[0].split(",")):
                    cid_s, _, dists_s = item.partition(":")
                    if cid_s and dists_s:
                        result["city_districts"][cid_s] = [d for d in dists_s.split("/") if d]
            if len(sec) >= 2 and sec[1]:
                for item in filter(None, sec[1].split(",")):
                    w_code, _, owner_s = item.partition(":")
                    if w_code:
                        result["built_wonders"].append({
                            "wonder": w_code,
                            "owner_player": int(owner_s) if owner_s.isdigit() else -1,
                        })
            if len(sec) >= 3 and sec[2]:
                for item in filter(None, sec[2].split(",")):
                    np_parts = item.split(":")
                    if len(np_parts) == 3:
                        result["natural_wonders"].append({
                            "feature": np_parts[0],
                            "x": int(np_parts[1]),
                            "y": int(np_parts[2]),
                        })

        # Extra[8]: Deep diplomacy details, extra luxuries, all 7 strategic resources
        result["diplomacy_details"] = []
        result["extra_luxuries"] = {}
        result["strategic_resources"] = {}
        if len(extra) >= 9 and extra[8]:
            dsec = extra[8].split("~")
            if len(dsec) >= 1 and dsec[0]:
                for row in filter(None, dsec[0].split(";")):
                    dp = row.split(":", 9)
                    if len(dp) >= 10:
                        result["diplomacy_details"].append({
                            "player_id": int(dp[0]),
                            "civ_type": dp[1],
                            "leader_type": dp[2],
                            "available_actions": [a for a in dp[3].split("/") if a],
                            "is_friend": dp[4] == "1",
                            "has_delegation": dp[5] == "1",
                            "has_embassy": dp[6] == "1",
                            "gold": float(dp[7]) if dp[7] else 0.0,
                            "gold_per_turn": float(dp[8]) if dp[8] else 0.0,
                            "incoming_deal": dp[9] or None,
                        })
            if len(dsec) >= 2 and dsec[1]:
                for item in filter(None, dsec[1].split(",")):
                    rc, _, amt = item.partition("=")
                    if rc and amt:
                        result["extra_luxuries"][rc] = int(float(amt))
            if len(dsec) >= 3 and dsec[2]:
                for item in filter(None, dsec[2].split(",")):
                    rc, _, vals = item.partition("=")
                    if rc and vals:
                        amt_s, _, per_s = vals.partition("_")
                        result["strategic_resources"][rc] = {
                            "amount": int(float(amt_s)) if amt_s else 0,
                            "per_turn": float(per_s) if per_s else 0.0,
                        }
            def luxury_inventory(rows):
                return {code: int(amt) for code, _, amt in
                        (entry.partition("=") for entry in filter(None, rows.split(","))) if code and amt}

            if len(dsec) >= 4 and dsec[3].startswith("observed:"):
                result["luxury_resources"] = luxury_inventory(dsec[3][9:])
            if len(dsec) >= 5 and dsec[4]:
                partners = {d["player_id"]: d for d in result["diplomacy_details"]}
                for row in filter(None, dsec[4].split(";")):
                    player_id, pending, inventory = row.split(":", 2)
                    if int(player_id) in partners:
                        partner = partners[int(player_id)]
                        partner["pending_deal"] = pending == "1"
                        if inventory != "unknown":
                            partner["luxury_resources"] = luxury_inventory(inventory)
            if len(dsec) >= 6 and dsec[5]:
                partners = {d["player_id"]: d for d in result["diplomacy_details"]}
                for row in filter(None, dsec[5].split(";")):
                    player_id, ours, theirs = row.split(":", 2)
                    partner = partners.get(int(player_id))
                    if not partner:
                        continue
                    for key, items in (("our_tradeable_resources", ours), ("tradeable_resources", theirs)):
                        if items == "unknown":
                            continue
                        partner[key] = [
                            {"item": item, "kind": kind, "max_amount": int(amount),
                             **({"duration": int(duration)} if duration else {})}
                            for item, kind, amount, duration in
                            (entry.split(",") for entry in filter(None, items.split("/")))
                        ]

        # Extra[9]: Governors state
        if len(extra) >= 10 and extra[9]:
            gsec = extra[9].split("~")
            pts = int(float(gsec[0])) if len(gsec) >= 1 and gsec[0] else 0
            avail_app = [x for x in gsec[1].split(",") if x] if len(gsec) >= 2 and gsec[1] else []
            appointed = []
            if len(gsec) >= 3 and gsec[2]:
                for row in filter(None, gsec[2].split(";")):
                    gp = row.split(":")
                    if len(gp) >= 5:
                        appointed.append({
                            "governor_type": gp[0],
                            "city_id": int(gp[1]),
                            "established": gp[2] == "1",
                            "owned_promotions": [x for x in gp[3].split("/") if x],
                            "available_promotions": [x for x in gp[4].split("/") if x],
                        })
            result["governors"] = {
                "points_available": pts,
                "available_to_appoint": avail_app,
                "appointed": appointed,
            }

        # Extra[10]: Great People timeline & eligibility
        result["great_people"] = []
        if len(extra) >= 11 and extra[10]:
            for row in filter(None, extra[10].split(";")):
                gp_p = row.split(",")
                if len(gp_p) >= 9:
                    result["great_people"].append({
                        "individual_id": int(gp_p[0]),
                        "individual_type": gp_p[1],
                        "class_type": gp_p[2],
                        "can_recruit": gp_p[3] == "1",
                        "can_reject": gp_p[4] == "1",
                        "can_patronize_gold": gp_p[5] == "1",
                        "gold_cost": int(float(gp_p[6])) if gp_p[6] else 0,
                        "can_patronize_faith": gp_p[7] == "1",
                        "faith_cost": int(float(gp_p[8])) if gp_p[8] else 0,
                    })

        # Extra[11]: Religion pantheon, Unit upgrades & promotions, Trade routes
        result["unit_upgrades"] = []
        result["unit_promotions"] = []
        result["unit_experience"] = {}
        if len(extra) >= 12 and extra[11]:
            rsec = extra[11].split("~")
            if len(rsec) >= 1 and rsec[0]:
                can_p, _, pantheons_s = rsec[0].partition(":")
                result["religion"] = {
                    "can_choose_pantheon": can_p == "1",
                    "available_pantheons": [x for x in pantheons_s.split("/") if x],
                }
            if len(rsec) >= 2 and rsec[1]:
                for row in filter(None, rsec[1].split(";")):
                    up = row.split(":")
                    if len(up) >= 5:
                        uid = int(up[0])
                        if up[1] == "1" and up[2]:
                            result["unit_upgrades"].append({
                                "unit_id": uid,
                                "to_type": up[2],
                                "gold_cost": int(float(up[3])) if up[3] else 0,
                            })
                        experience = {
                            field: int(float(value))
                            for field, value in zip(("xp", "next_level_xp", "level"), up[5:8])
                            if value
                        }
                        if experience:
                            result["unit_experience"][str(uid)] = experience
                        promos = [x for x in up[4].split("/") if x]
                        if promos:
                            result["unit_promotions"].append({
                                "unit_id": uid,
                                "available_promotions": promos,
                            })
            if len(rsec) >= 3 and rsec[2]:
                tp = rsec[2].split(":", 2)
                if len(tp) >= 2:
                    targets = []
                    if len(tp) >= 3 and tp[2]:
                        for t_raw in filter(None, tp[2].split("/")):
                            t_parts = t_raw.split("_")
                            if len(t_parts) >= 4:
                                target = {
                                    "city_id": int(t_parts[0]),
                                    "x": int(t_parts[1]),
                                    "y": int(t_parts[2]),
                                    "owner": int(t_parts[3]),
                                }
                                if len(t_parts) >= 5 and t_parts[4]:
                                    target["unit_id"] = int(t_parts[4])
                                if len(t_parts) >= 6 and t_parts[5]:
                                    target["name"] = t_parts[5]
                                if len(t_parts) >= 7 and t_parts[6]:
                                    target["distance"] = int(t_parts[6])
                                if len(t_parts) >= 8 and t_parts[7]:
                                    target["kind"] = t_parts[7]
                                if len(t_parts) >= 9 and t_parts[8] in ("0", "1"):
                                    target["legal"] = t_parts[8] == "1"
                                if len(t_parts) >= 10 and t_parts[9]:
                                    yields = {}
                                    for pair in filter(None, t_parts[9].split("&")):
                                        k, sep, v = pair.partition("=")
                                        if sep and k and v:
                                            try:
                                                yields[k] = float(v)
                                            except ValueError:
                                                pass
                                    if yields:
                                        target["yields"] = yields
                                if len(t_parts) >= 11 and t_parts[10]:
                                    dest_yields = {}
                                    for pair in filter(None, t_parts[10].split("&")):
                                        k, sep, v = pair.partition("=")
                                        if sep and k and v:
                                            try:
                                                dest_yields[k] = float(v)
                                            except ValueError:
                                                pass
                                    if dest_yields:
                                        target["dest_yields"] = dest_yields
                                if len(t_parts) >= 12 and t_parts[11]:
                                    target["path_length"] = int(t_parts[11])
                                if len(t_parts) >= 13 and t_parts[12]:
                                    target["trips"] = int(t_parts[12])
                                if len(t_parts) >= 14 and t_parts[13]:
                                    target["turns"] = int(t_parts[13])
                                targets.append(target)
                    result["trade"] = {
                        "used": int(float(tp[0])) if tp[0] else 0,
                        "capacity": int(float(tp[1])) if tp[1] else 0,
                        "targets": targets,
                    }
        result["settler_sites"] = []
        if len(extra) >= 13 and extra[12]:
            for row in filter(None, extra[12].split(";")):
                fields = row.split(",")
                if len(fields) == 5:
                    result["settler_sites"].append({"unit_id": int(fields[0]), "x": int(fields[1]),
                        "y": int(fields[2]), "distance": int(fields[3]),
                        "fresh_water": fields[4] == "true"})
                elif len(fields) == 6:
                    result["settler_sites"].append({"unit_id": int(fields[0]), "x": int(fields[1]),
                        "y": int(fields[2]), "distance": int(fields[3]),
                        "fresh_water": fields[5] == "true"})
        if len(extra) >= 14 and extra[13]:
            mp = extra[13].split("~")
            if len(mp) >= 14:
                modes = []
                for entry in filter(None, mp[13].split(";")):
                    mid, _, mname = entry.partition(":")
                    if mid:
                        modes.append({"id": mid, "name": mname or mid})
                result["match_meta"] = {
                    "ruleset": mp[0] or None,
                    "civilization_type": mp[1] or None,
                    "civilization_name": mp[2] or None,
                    "leader_type": mp[3] or None,
                    "leader_name": mp[4] or None,
                    "difficulty_type": mp[5] or None,
                    "difficulty_name": mp[6] or None,
                    "game_speed_type": mp[7] or None,
                    "game_speed_name": mp[8] or None,
                    "map_script": mp[9] or None,
                    "map_name": mp[10] or None,
                    "map_size_type": mp[11] or None,
                    "map_size_name": mp[12] or None,
                    "game_modes": modes,
                }
                if mp[0]:
                    result["ruleset"] = mp[0]
                result["game_modes"] = modes
        result["unit_actions"] = {}
        if len(extra) >= 15 and extra[14]:
            for row in filter(None, extra[14].split(";")):
                uid_s, _, acts_s = row.partition(":")
                if uid_s:
                    result["unit_actions"][uid_s] = [a for a in acts_s.split(",") if a]
        elif result["ready_unit"] is not None:
            result["unit_actions"][str(result["ready_unit"])] = list(result["ready_unit_actions"])
        if len(extra) >= 18:
            result["dedications"] = {
                "remaining": int(extra[15]),
                "choices": [dict(zip(("item", "name"), row.split("~", 1)))
                            for row in filter(None, extra[16].split(";"))],
                "active": list(filter(None, extra[17].split(","))),
            }
        if len(extra) >= 19 and extra[18]:
            prerequisites = result["tech_prerequisites"] = {}
            for row in extra[18].split(";"):
                tech, prereq = row.split(":", 1)
                prerequisites.setdefault(tech, []).append(prereq)
        if dialogue:
            sid, other, kind, subtype, serial, choices = dialogue.split(",", 5)
            result["dialogue"] = {"id": int(sid), "other": int(other), "type": kind, "phase": subtype,
                                  "serial": int(serial), "choices": choices.split(",") if choices else []}
        if len(extra) >= 21:
            result["purchase_options"] = {}
            for row in filter(None, extra[19].split(";")):
                city, item, currency, cost = row.split(",")
                result["purchase_options"].setdefault(city, []).append({
                    "item": item, "currency": currency, "cost": float(cost),
                })
            if extra[20]:
                result["city_buildings"] = {}
                for row in extra[20].split(";"):
                    city, *items = row.split(",")
                    result["city_buildings"][city] = items
        result["active_wonder_sites"] = []
        if len(extra) >= 22 and extra[21]:
            for row in filter(None, extra[21].split(";")):
                wp = row.split(":")
                if len(wp) == 4:
                    result["active_wonder_sites"].append({
                        "city_id": int(wp[0]), "item": wp[1], "x": int(wp[2]), "y": int(wp[3]),
                    })
        if len(extra) >= 23 and extra[22]:
            mi = extra[22].split(",")
            if len(mi) >= 3:
                result["map_info"] = {
                    "width": int(mi[0]), "height": int(mi[1]), "wrap_x": mi[2] == "1",
                }
        result["active_district_sites"] = []
        if len(extra) >= 24 and extra[23]:
            for row in filter(None, extra[23].split(";")):
                dp = row.split(":")
                if len(dp) == 4:
                    result["active_district_sites"].append({
                        "city_id": int(dp[0]), "item": dp[1], "x": int(dp[2]), "y": int(dp[3]),
                    })
        if len(extra) >= 25:
            result["victory_progress"] = {}
            for entry in filter(None, extra[24].split(";")):
                fields = entry.split(",")
                if len(fields) != 3:
                    continue
                try:
                    value = float(fields[2])
                    if math.isfinite(value) and value >= 0:
                        result["victory_progress"].setdefault(fields[0], {})[fields[1]] = value
                except ValueError:
                    continue
        if len(extra) >= 26 and extra[25]:
            try:
                value = float(extra[25])
                if math.isfinite(value) and value >= 0:
                    result["military_strength"] = value
            except ValueError:
                pass
        if len(extra) >= 27 and extra[26]:
            fields = extra[26].split(",")
            if len(fields) == 4:
                try:
                    result["terminal"] = {"own_team": int(fields[0]), "winner_team": int(fields[1]),
                                          "victory_type": fields[2], "eliminated": fields[3] == "1"}
                except ValueError:
                    pass
        for key, value in zip(("tech_count", "civic_count"), extra[27:29]):
            if value.isdigit():
                result[key] = int(value)
        def parse_measurements(fields, names):
            values = {}
            for name, value in zip(names, fields):
                try:
                    n = float(value)
                    if math.isfinite(n) and n >= 0:
                        values[name] = n
                except ValueError:
                    pass
            return values
        if len(extra) >= 30:
            result["production_options"] = {}
            for row in filter(None, extra[29].split(";")):
                fields = row.split(",")
                if len(fields) == 5:
                    result["production_options"].setdefault(fields[0], []).append(
                        {"item": fields[1], **parse_measurements(fields[2:], ("turns", "cost", "progress"))})
        if len(extra) >= 31:
            result["research_details"] = {}
            for row in filter(None, extra[30].split(";")):
                fields = row.split(",")
                if len(fields) == 4:
                    value = parse_measurements(fields[1:3], ("progress", "cost"))
                    if fields[3] in ("0", "1"):
                        value["boosted"] = fields[3] == "1"
                    result["research_details"][fields[0]] = value
        if len(extra) >= 32 and extra[31]:
            for row in filter(None, extra[31].split(";")):
                fields = row.split(",")
                if len(fields) == 4 and fields[0] in result["cities"]:
                    if fields[1] in ("0", "1"):
                        result["cities"][fields[0]]["occupied"] = int(fields[1])
                    if fields[2] in ("0", "1"):
                        result["cities"][fields[0]]["under_siege"] = int(fields[2])
                    if fields[3]:
                        try:
                            n = float(fields[3])
                            if math.isfinite(n) and n >= 0:
                                result["cities"][fields[0]]["turns_to_rebel"] = n
                        except ValueError:
                            pass
        if len(extra) >= 33 and extra[32]:
            fields = extra[32].split(",")
            if len(fields) == 3:
                ctx = parse_measurements(fields, ("current_era", "climate_level", "war_weariness"))
                if ctx:
                    result["strategic_context"] = ctx
        if len(extra) >= 34 and extra[33]:
            r_ext = extra[33].split("~")
            if len(r_ext) >= 4:
                rel_obj = result.setdefault("religion", {
                    "can_choose_pantheon": False,
                    "available_pantheons": [],
                })
                rel_obj["can_found_religion"] = r_ext[0] == "1"
                avail_rels = [x for x in r_ext[1].split("/") if x]
                if avail_rels:
                    rel_obj["available_religions"] = avail_rels
                avail_beliefs = [x for x in r_ext[2].split("/") if x]
                if avail_beliefs:
                    rel_obj["available_beliefs"] = avail_beliefs
                spread_targets = []
                for s_raw in filter(None, r_ext[3].split("/")):
                    sp = s_raw.split("_")
                    if len(sp) >= 7:
                        spread_targets.append({
                            "unit_id": int(sp[0]),
                            "x": int(sp[1]),
                            "y": int(sp[2]),
                            "city_id": int(sp[3]),
                            "owner": int(sp[4]),
                            "name": sp[5],
                            "charges": int(sp[6]),
                        })
                if spread_targets:
                    rel_obj["spread_targets"] = spread_targets
        if len(extra) >= 35 and extra[34]:
            spy_tasks = []
            for row in filter(None, extra[34].split(";")):
                sp = row.split(",", 4)
                if len(sp) >= 5:
                    travel = []
                    for t_raw in filter(None, sp[4].split("/")):
                        tp = t_raw.split("_")
                        if len(tp) >= 5:
                            travel.append({
                                "city_id": int(tp[0]),
                                "x": int(tp[1]),
                                "y": int(tp[2]),
                                "owner": int(tp[3]),
                                "name": tp[4],
                            })
                    spy_tasks.append({
                        "unit_id": int(sp[0]),
                        "x": int(sp[1]),
                        "y": int(sp[2]),
                        "missions": [x for x in sp[3].split("/") if x],
                        "travel_targets": travel,
                    })
            if spy_tasks:
                result["spy_tasks"] = spy_tasks
        if len(extra) >= 36 and extra[35]:
            wc = extra[35].split("~", 2)
            if len(wc) >= 3:
                resolutions = []
                for r_raw in filter(None, wc[2].split(";")):
                    rp = r_raw.split(",")
                    if len(rp) >= 4:
                        resolutions.append({
                            "hash": int(rp[0]),
                            "type": rp[1],
                            "name": rp[2],
                            "options": int(rp[3]),
                        })
                result["world_congress"] = {
                    "voting_open": wc[0] == "1",
                    "favor": int(float(wc[1])) if wc[1] else 0,
                    "resolutions": resolutions,
                }
        if len(extra) >= 37 and extra[36]:
            city_tiles = {}
            for row in filter(None, extra[36].split(";")):
                parts_t = row.split("~", 3)
                if len(parts_t) >= 4 and parts_t[0]:
                    worked = []
                    for entry in filter(None, parts_t[1].split("/")):
                        wp = entry.split("_")
                        if len(wp) >= 3:
                            worked.append({"x": int(wp[0]), "y": int(wp[1]), "locked": wp[2] == "1"})
                    purchasable = []
                    for entry in filter(None, parts_t[2].split("/")):
                        pp = entry.split("_")
                        if len(pp) >= 3:
                            purchasable.append({"x": int(pp[0]), "y": int(pp[1]), "cost": int(float(pp[2]))})
                    swappable = []
                    for entry in filter(None, parts_t[3].split("/")):
                        sp = entry.split("_")
                        if len(sp) >= 3:
                            swappable.append({"x": int(sp[0]), "y": int(sp[1]), "owner_city_id": int(sp[2])})
                    city_tiles[parts_t[0]] = {
                        "worked_tiles": worked,
                        "purchasable_plots": purchasable,
                        "swappable_plots": swappable,
                    }
            if city_tiles:
                result["city_tiles"] = city_tiles
        if len(extra) >= 38 and extra[37]:
            by_unit = {bt["unit_id"]: bt for bt in result["builder_tasks"]}
            builder_chops = []
            for row in filter(None, extra[37].split(";")):
                parts_b = row.split("~", 6)
                if len(parts_b) >= 6 and parts_b[0].isdigit():
                    uid = int(parts_b[0])
                    can_rf = parts_b[1] == "1"
                    can_hr = parts_b[2] == "1"
                    feat = parts_b[3] or None
                    res = parts_b[4] or None
                    nearby_chops = []
                    for entry in filter(None, parts_b[5].split("/")):
                        # Format: x_y_kind_code_dist_ownerCityId (code may contain underscores like FEATURE_FOREST)
                        cp = entry.split("_")
                        if len(cp) >= 6:
                            nearby_chops.append({
                                "x": int(cp[0]),
                                "y": int(cp[1]),
                                "kind": cp[2],
                                "code": "_".join(cp[3:-2]),
                                "distance": int(cp[-2]),
                                "owner_city_id": int(cp[-1]),
                            })
                    chop_info = {
                        "unit_id": uid,
                        "can_remove_feature": can_rf,
                        "can_harvest_resource": can_hr,
                        "feature": feat,
                        "resource": res,
                        "nearby_chops": nearby_chops,
                    }
                    builder_chops.append(chop_info)
                    if uid not in by_unit and len(parts_b) >= 7:
                        unit = result["units"].get(str(uid))
                        if unit and unit["type"] == "UNIT_BUILDER":
                            task = {"unit_id": uid, "x": unit["x"], "y": unit["y"],
                                    "charges": int(parts_b[6]), "can_build_here": [], "nearby_targets": []}
                            result["builder_tasks"].append(task)
                            by_unit[uid] = task
                    if uid in by_unit:
                        by_unit[uid].update({
                            "can_remove_feature": can_rf,
                            "can_harvest_resource": can_hr,
                            "feature": feat,
                            "resource": res,
                            "nearby_chops": nearby_chops,
                        })
            if builder_chops:
                result["builder_chops"] = builder_chops
        if len(extra) >= 39 and extra[38]:
            site_index = {(s["unit_id"], s["x"], s["y"]): s for s in result["settler_sites"]}
            for row in filter(None, extra[38].split(";")):
                sp = row.split("~", 15)
                if len(sp) >= 14 and sp[0].isdigit():
                    key = (int(sp[0]), int(sp[1]), int(sp[2]))
                    if key in site_index:
                        site_index[key].update({
                            "coastal": sp[3] == "1",
                            "plains_hill": sp[4] == "1",
                            "ring1_food": int(float(sp[5])) if sp[5] else 0,
                            "ring1_prod": int(float(sp[6])) if sp[6] else 0,
                            "natural_wonder_tiles": int(float(sp[7])) if sp[7] else 0,
                            "adjacency_tiles": int(float(sp[8])) if sp[8] else 0,
                            "chop_tiles": int(float(sp[9])) if sp[9] else 0,
                            "luxuries": [x for x in sp[10].split(",") if x],
                            "strategics": [x for x in sp[11].split(",") if x],
                            "bonuses": [x for x in sp[12].split(",") if x],
                            "natural_wonders": [x for x in sp[13].split(",") if x],
                        })
                        if len(sp) >= 16 and sp[14].isdigit() and sp[15].isdigit():
                            ring1 = int(sp[14])
                            total_inner = site_index[key]["natural_wonder_tiles"]
                            if ring1 <= total_inner:
                                site_index[key].update({
                                    "natural_wonder_ring1_tiles": ring1,
                                    "natural_wonder_ring2_tiles": total_inner - ring1,
                                    "natural_wonder_ring3_tiles": int(sp[15]),
                                })
        result["revealed_map_resources"] = []
        if len(extra) >= 40 and extra[39]:
            for row in filter(None, extra[39].split(";")):
                rp = row.split("~", 4)
                if len(rp) >= 5:
                    result["revealed_map_resources"].append({
                        "x": int(rp[0]),
                        "y": int(rp[1]),
                        "kind": rp[2],
                        "code": rp[3],
                        "owner": int(rp[4]),
                    })
        if len(extra) >= 41 and extra[40]:
            result["unit_move_options"] = {}
            for row in filter(None, extra[40].split(";")):
                uid, moves = row.split("~", 1)
                result["unit_move_options"][uid] = [
                    {"x": int(x), "y": int(y)} for x, y in
                    (coord.split(":") for coord in filter(None, moves.split("/")))
                ]
        result["completed_district_sites"] = []
        if len(extra) >= 42 and extra[41]:
            for row in filter(None, extra[41].split(";")):
                parts_d = row.split(":", 3)
                if len(parts_d) >= 4:
                    result["completed_district_sites"].append({
                        "city_id": int(parts_d[0]),
                        "item": parts_d[1],
                        "x": int(parts_d[2]),
                        "y": int(parts_d[3]),
                    })
        return result

    def inspect_map(self, game):
        values = {"expectedPlayer": game["player"], "expectedTurn": game["turn"],
                  "expectedToken": game["control_token"], "options": {"allow_inactive": True}}
        declarations = "\n".join(f"local {name} = {lua_literal(value)}" for name, value in values.items())
        with self.lock:
            outcome = self.tuner.run("\n".join((declarations, GUARD, MAP_INSPECT)), timeout=12.0)
        status, _, payload = outcome.partition("|")
        if status != "map":
            return {"error": payload or status,
                    "transition": outcome == "blocked|The loaded game or turn changed"}
        parts = payload.split("|")
        if len(parts) < 8:
            return {"error": "Malformed map snapshot payload"}
        width_s, height_s, wrap_s, player_s, players_s, tiles_s, cities_s, units_s = parts[:8]

        players = []
        for row in filter(None, players_s.split(";")):
            fields = row.split(",", 7)
            if len(fields) >= 8:
                players.append({
                    "id": int(fields[0]),
                    "kind": fields[1],
                    "relation": fields[2],
                    "category": fields[3] or None,
                    "name": fields[4],
                    "leader": fields[5] or None,
                    "primary_color": fields[6] or None,
                    "secondary_color": fields[7] or None,
                })

        tiles = []
        for row in filter(None, tiles_s.split(";")):
            fields = row.split(",", 13)
            if len(fields) < 4:
                continue
            while len(fields) < 14:
                fields.append("")
            tile = {
                "x": int(fields[0]),
                "y": int(fields[1]),
                "v": int(fields[2]),
                "t": fields[3],
            }
            if fields[4]:
                tile["f"] = fields[4]
            if fields[5]:
                tile["rv"] = int(fields[5])
            if fields[6]:
                tile["ow"] = int(fields[6])
            if fields[7]:
                res_code, _, res_cls = fields[7].partition(":")
                tile["rs"] = res_code
                if res_cls:
                    tile["rc"] = res_cls
            if fields[8]:
                if fields[8].endswith("!"):
                    tile["im"] = fields[8][:-1]
                    tile["ip"] = True
                else:
                    tile["im"] = fields[8]
            if fields[9]:
                tile["di"] = fields[9]
            if fields[10]:
                tile["wo"] = fields[10]
            if fields[11]:
                tile["rd"] = int(fields[11])
            if fields[12] == "1":
                tile["fw"] = True
            if fields[13]:
                yp = fields[13].split(".")
                if len(yp) == 6:
                    tile["ylds"] = [int(v) for v in yp]
            tiles.append(tile)

        cities = []
        for row in filter(None, cities_s.split(";")):
            fields = row.split(",", 9)
            if len(fields) >= 10:
                cities.append({
                    "owner": int(fields[0]),
                    "id": int(fields[1]),
                    "name": fields[2],
                    "x": int(fields[3]),
                    "y": int(fields[4]),
                    "population": int(fields[5]),
                    "is_capital": fields[6] == "1",
                    "defense": int(fields[7]),
                    "hp_pct": int(fields[8]),
                    "walls_pct": int(fields[9]),
                })

        units = []
        for row in filter(None, units_s.split(";")):
            fields = row.split(",", 8)
            if len(fields) >= 9:
                units.append({
                    "owner": int(fields[0]),
                    "id": int(fields[1]),
                    "type": fields[2],
                    "name": fields[3],
                    "x": int(fields[4]),
                    "y": int(fields[5]),
                    "hp": int(fields[6]),
                    "moves": int(fields[7]),
                    "formation": fields[8],
                })

        return {
            "width": int(width_s),
            "height": int(height_s),
            "wrap_x": wrap_s == "1",
            "player": int(player_s),
            "players": players,
            "tiles": tiles,
            "cities": cities,
            "units": units,
        }

    def status(self):
        with self.lock:
            status = self.get_state()
            game = status.get("game") or {}
            result = {"ready": False, "session": game.get("session"), "turn": game.get("turn")}
            try:
                outcome = self.tuner.run("local probe = true\n" + GUARD)
            except (OSError, TunerScriptError) as error:
                return {**result, "detail": str(error)}
        state, _, rest = outcome.partition("|")
        if state != "ready":
            return {**result, "detail": rest}
        live_turn, live_player, token = rest.split("|", 2)
        ready = (status.get("connection") == "connected" and bool(token)
                 and game.get("control_token") == token and str(game.get("turn")) == live_turn
                 and str(game.get("player")) == live_player)
        return {**result, "ready": ready,
                "detail": "Game is ready" if ready else "Waiting for a current mod snapshot with a control token"}

    def execute(self, name, parameters, session, turn, request_id, check_only, *, settle_only=False):
        action = ACTIONS.get(name)
        if action is None:
            raise ValueError("Unknown action; see list_game_actions")
        if settle_only and (name != "end_turn" or check_only):
            raise ValueError("settle_only requires an already submitted end_turn request")
        validate(action, parameters)
        with self.lock:
            state = self.get_state()
            game = state.get("game") or {}
            if (state.get("connection") != "connected" or not game.get("control_token")
                    or session != game.get("session") or turn != game.get("turn")):
                return {"status": "blocked", "detail": "The requested session and turn need a current mod snapshot",
                        "request_id": request_id}
            try:
                if settle_only:
                    guard = game_script(action, parameters, game, request_id, check_only, settle_only=True)
                    status, _, detail = self.tuner.run(guard).partition("|")
                    if status != "ready":
                        return {"status": status, "detail": detail or None, "request_id": request_id}
                    return {"status": "settling", "request_id": request_id,
                            "dismissed_popups": self.tuner.dismiss_info_popups()}
                dismissed = []
                if name == "end_turn" and not check_only and hasattr(self.tuner, "dismiss_info_popups"):
                    dismissed = self.tuner.dismiss_info_popups()
                    if dismissed:
                        time.sleep(0.25)
                check_popup = (
                    not check_only
                    and name != "end_turn"
                    and not action.options.get("allow_inactive")
                    and hasattr(self.tuner, "dismiss_info_popups")
                )
                outcome = self.tuner.run(game_script(action, parameters, game, request_id, check_only, check_popup=check_popup))
                if check_popup and outcome.startswith("popup_active|"):
                    dismissed = self.tuner.dismiss_info_popups()
                    if dismissed:
                        time.sleep(0.25)
                    outcome = self.tuner.run(game_script(action, parameters, game, request_id, check_only, check_popup=False))
            except (OSError, TunerScriptError) as error:
                return {"status": "unknown", "detail": f"{error}. Read state before retrying; reuse request_id.",
                        "request_id": request_id}
            status, _, detail = outcome.partition("|")
            if (name == "end_turn" and dismissed and status == "blocked"
                    and detail in ("The local player's turn is not active", "The loaded game or turn changed")):
                return {"status": "submitted", "detail": None, "request_id": request_id}
            return {"status": status, "detail": detail or None, "request_id": request_id}
