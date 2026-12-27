"""Full-turn Civ VI adapter: observation, complete action enumeration,
native request conversion, read-only queries, terminal extraction, and
positive-evidence receipt verification.
"""

from copy import deepcopy
import hashlib
import json
import math

from agent_v1.data.teacher import validate_input
from agent_v1.world.api import empty_memory, encode, make_actions, stable_key

MAX_VISIBLE_TILES = 96
TILE_RADIUS = 4

MANDATORY_BLOCKERS = (
    "ENDTURN_BLOCKING_CONSIDER_DISLOYAL_CITY",
    "ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK",
    "ENDTURN_BLOCKING_EMERGENCY_NEEDS_ATTENTION",
    "ENDTURN_BLOCKING_CONSIDER_RAZE_CITY",
    "ENDTURN_BLOCKING_ARTIFACT",
    "ENDTURN_BLOCKING_SPY_CHOOSE_ESCAPE_ROUTE",
    "ENDTURN_BLOCKING_SPY_CHOOSE_DRAGNET_PRIORITY",
)

OPEN_DIPLOMACY_INTERACTIONS = frozenset(
    {
        "DIPLOMATIC_DELEGATION",
        "DECLARE_FRIEND",
        "RESIDENT_EMBASSY",
        "DENOUNCE",
        "DECLARE_SURPRISE_WAR",
        "DECLARE_FORMAL_WAR",
        "MAKE_DEAL",
        "MAKE_PEACE",
    }
)

DIALOGUE_CHOICES = frozenset({"WELCOME", "REFUSE", "EXIT"})

UNIT_NOARG_VERBS = frozenset(
    {
        "fortify_unit",
        "heal_unit",
        "skip_unit",
        "sleep_unit",
        "alert_unit",
        "explore",
        "found_city",
        "repair_improvement",
        "rush_wonder",
        "rush_district",
        "remove_feature",
        "harvest_resource",
        "remove_improvement",
        "pillage",
        "upgrade_unit",
        "activate_great_person",
    }
)

UNIT_XY_VERBS = frozenset(
    {
        "move_unit",
        "melee_attack",
        "ranged_attack",
        "air_attack",
        "trade_route",
        "spread_religion",
        "spy_travel",
    }
)

UNIT_ITEM_VERBS = frozenset({"build_improvement", "promote_unit"})

CITY_XY_VERBS = frozenset({"purchase_plot", "swap_tile", "city_ranged_attack"})

PLAYER_ITEM_VERBS = frozenset(
    {
        "research",
        "civic",
        "appoint_governor",
        "change_government",
        "choose_pantheon",
        "found_religion",
        "add_belief",
        "choose_dedication",
    }
)

PLAYER_NOARG_VERBS = frozenset({"congress_submit", "end_turn"})

UNIT_POSTURE_VERBS = frozenset(
    {
        "fortify_unit",
        "heal_unit",
        "skip_unit",
        "sleep_unit",
        "alert_unit",
        "explore",
    }
)

COMBAT_VERBS = frozenset(
    {"melee_attack", "ranged_attack", "air_attack", "city_ranged_attack"}
)

BUILDER_FIELD_VERBS = frozenset(
    {
        "build_improvement",
        "repair_improvement",
        "remove_improvement",
        "remove_feature",
        "harvest_resource",
        "rush_wonder",
        "rush_district",
        "pillage",
        "activate_great_person",
    }
)


def digest(value):
    return hashlib.sha256(
        json.dumps(
            value,
            sort_keys=True,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()


def _finite(value):
    if type(value) in (int, float) and math.isfinite(value):
        return value
    return None


def _nonneg_int(value):
    if type(value) is int and value >= 0:
        return value
    return None


def _nonempty_str(value):
    if isinstance(value, str) and value:
        return value
    return None


def _clean_dict(mapping):
    return {k: v for k, v in mapping.items() if v is not None}


def _chebyshev(x1, y1, x2, y2, *, width=0, wrap_x=False):
    dx = abs(x1 - x2)
    if wrap_x and width > 0:
        dx = min(dx, width - dx)
    return max(dx, abs(y1 - y2))


def _map_geometry(snapshot, map_snapshot=None):
    info = map_snapshot if isinstance(map_snapshot, dict) and "width" in map_snapshot else (
        snapshot.get("map_info") or {}
    )
    width = info.get("width", 0)
    wrap_x = bool(info.get("wrap_x", False))
    return (width if type(width) is int and width > 0 else 0), wrap_x


def _self_player_id(snapshot, map_snapshot=None):
    if type(snapshot.get("player")) is int:
        return snapshot["player"]
    if isinstance(map_snapshot, dict) and type(map_snapshot.get("player")) is int:
        return map_snapshot["player"]
    vp = snapshot.get("victory_progress")
    if isinstance(vp, dict) and vp:
        known_rivals = {
            str(entry["player_id"])
            for entry in (snapshot.get("met_civs") or [])
            if isinstance(entry, dict) and type(entry.get("player_id")) is int
        }
        known_rivals.update(
            str(entry["player_id"])
            for entry in (snapshot.get("diplomacy_details") or [])
            if isinstance(entry, dict) and type(entry.get("player_id")) is int
        )
        candidates = [k for k in vp if k.isdigit() and k not in known_rivals]
        if "0" in candidates:
            return 0
        if len(candidates) == 1:
            return int(candidates[0])
    return None


def _unit_charges_map(snapshot):
    charges = {}
    for bt in snapshot.get("builder_tasks") or []:
        if isinstance(bt, dict) and type(bt.get("unit_id")) is int:
            ch = _finite(bt.get("charges"))
            if ch is not None:
                charges[str(bt["unit_id"])] = ch
    rel = snapshot.get("religion") or {}
    for st in rel.get("spread_targets") or []:
        if isinstance(st, dict) and type(st.get("unit_id")) is int:
            ch = _finite(st.get("charges"))
            if ch is not None:
                charges.setdefault(str(st["unit_id"]), ch)
    return charges


def _global_values(snapshot, *, map_snapshot=None):
    eco = snapshot.get("economy") or {}
    ctx = snapshot.get("strategic_context") or {}
    govs = snapshot.get("governors") or {}
    wc = snapshot.get("world_congress") or {}
    trade = snapshot.get("trade") or {}
    vp_all = snapshot.get("victory_progress") or {}
    self_pid = _self_player_id(snapshot, map_snapshot=map_snapshot)
    vp = vp_all.get(str(self_pid), {}) if self_pid is not None and isinstance(vp_all, dict) else {}

    converted = vp.get("converted_civs")
    if converted is None:
        converted = vp.get("known_converted_civs")
    score_progress = vp.get("VICTORY_SCORE")
    if score_progress is None:
        score_progress = vp.get("score")

    values = {
        "gold": _finite(eco.get("gold")),
        "gold_per_turn": _finite(eco.get("gold_per_turn")),
        "science": _finite(eco.get("science_per_turn")),
        "culture": _finite(eco.get("culture_per_turn")),
        "faith": _finite(eco.get("faith")),
        "faith_per_turn": _finite(eco.get("faith_per_turn")),
        "iron": _finite(eco.get("iron")),
        "horses": _finite(eco.get("horses")),
        "envoys_available": _finite(eco.get("envoys_available")),
        "government": _nonempty_str(eco.get("government")),
        "era_score": _finite(eco.get("era_score")),
        "golden_age_threshold": _finite(eco.get("golden_age_threshold")),
        "era": _finite(ctx.get("current_era")),
        "climate_level": _finite(ctx.get("climate_level")),
        "war_weariness": _finite(ctx.get("war_weariness")),
        "governor_points": _finite(govs.get("points_available")),
        "favor": _finite(wc.get("favor")),
        "votes": _finite(wc.get("favor")),
        "strength": _finite(snapshot.get("military_strength")),
        "military_strength": _finite(snapshot.get("military_strength")),
        "tech_count": _finite(snapshot.get("tech_count")),
        "civic_count": _finite(snapshot.get("civic_count")),
        "city_count": len(snapshot.get("cities") or {}),
        "unit_count": len(snapshot.get("units") or {}),
        "tech": _nonempty_str(snapshot.get("research")),
        "civic": _nonempty_str(snapshot.get("civic")),
        "can_end": bool(snapshot.get("can_end", False)),
        "trade_used": _finite(trade.get("used")),
        "trade_capacity": _finite(trade.get("capacity")),
        "tourism": _finite(vp.get("tourism")),
        "tourists": _finite(vp.get("visiting_tourists")),
        "converted_civs": _finite(converted),
        "religion_needed": _finite(vp.get("religion_needed")),
        "score_progress": _finite(score_progress),
        "science_victory_points": _finite(vp.get("science_points")),
        "diplomatic_victory_points": _finite(vp.get("diplomatic_points")),
        "original_capitals": _finite(vp.get("original_capitals")),
    }
    return _clean_dict(values)


def _build_entities(snapshot, turn, *, map_snapshot=None):
    entities = []
    seen = set()

    def add_entity(eid, kind, values):
        if eid in seen:
            return
        seen.add(eid)
        entities.append(
            {
                "id": eid,
                "kind": kind,
                "visible": True,
                "as_of": turn,
                "values": _clean_dict(values),
            }
        )

    anchors = []

    # 1. Own cities
    cities = snapshot.get("cities") or {}
    for ident in sorted(cities, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if not str(ident).isdigit():
            raise ValueError("invalid entity ID")
        raw = cities[ident]
        x = _nonneg_int(raw.get("x"))
        y = _nonneg_int(raw.get("y"))
        if x is not None and y is not None:
            anchors.append((x, y))
        values = {
            "x": x,
            "y": y,
            "population": _finite(raw.get("population")),
            "food": _finite(raw.get("food")),
            "production": _finite(raw.get("production")),
            "science": _finite(raw.get("science")),
            "gold": _finite(raw.get("gold")),
            "culture": _finite(raw.get("culture")),
            "faith": _finite(raw.get("faith")),
            "defense": _finite(raw.get("defense")),
            "loyalty": _finite(raw.get("loyalty")),
            "loyalty_per_turn": _finite(raw.get("loyalty_per_turn")),
            "housing": _finite(raw.get("housing")),
            "amenities": _finite(raw.get("amenities")),
            "amenities_needed": _finite(raw.get("amenities_needed")),
            "food_surplus": _finite(raw.get("food_surplus")),
            "turns_until_growth": _finite(raw.get("turns_until_growth")),
            "turns_until_starvation": _finite(raw.get("turns_until_starvation")),
            "occupied": _finite(raw.get("occupied")),
            "under_siege": _finite(raw.get("under_siege")),
            "turns_to_rebel": _finite(raw.get("turns_to_rebel")),
            "turns_remaining": _finite(raw.get("turns_left")),
            "cost": _finite(raw.get("production_cost")),
            "production_cost": _finite(raw.get("production_cost")),
            "production_progress": _finite(raw.get("production_progress")),
            "item": _nonempty_str(raw.get("production_type")),
            "name": _nonempty_str(raw.get("name")),
        }
        add_entity(f"city:{ident}", "city", values)

    # 2. Own units
    units = snapshot.get("units") or {}
    charges_map = _unit_charges_map(snapshot)
    exp_map = snapshot.get("unit_experience") or {}
    for ident in sorted(units, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if not str(ident).isdigit():
            raise ValueError("invalid entity ID")
        raw = units[ident]
        x = _nonneg_int(raw.get("x"))
        y = _nonneg_int(raw.get("y"))
        if x is not None and y is not None:
            anchors.append((x, y))
        dmg = _finite(raw.get("damage"))
        ch = _finite(raw.get("charges"))
        if ch is None:
            ch = charges_map.get(str(ident))
        exp = exp_map.get(str(ident)) or {}
        values = {
            "x": x,
            "y": y,
            "moves": _finite(raw.get("moves")),
            "damage": dmg,
            "health": max(0, 100 - dmg) if dmg is not None else None,
            "activity": _finite(raw.get("activity")),
            "type": _nonempty_str(raw.get("type")),
            "charges": ch,
            "xp": _finite(exp.get("xp")),
            "level": _finite(exp.get("level")),
        }
        add_entity(f"unit:{ident}", "unit", values)

    # 3. Visible hostiles (strictly from visible_hostiles; never leak fogged units)
    hostiles = sorted(
        (h for h in (snapshot.get("visible_hostiles") or []) if isinstance(h, dict)),
        key=lambda h: (int(h.get("owner", -1)), int(h.get("id", -1))),
    )
    for h in hostiles:
        owner = h.get("owner")
        hid = h.get("id")
        if type(owner) is not int or type(hid) is not int:
            continue
        dmg = _finite(h.get("damage"))
        values = {
            "x": _nonneg_int(h.get("x")),
            "y": _nonneg_int(h.get("y")),
            "damage": dmg,
            "health": max(0, 100 - dmg) if dmg is not None else None,
            "wall_damage": _finite(h.get("wall_damage")),
            "distance": _finite(h.get("distance_to_own_city")),
            "type": _nonempty_str(h.get("type")),
            "player_id": owner,
        }
        add_entity(f"hostile:{owner}:{hid}", "hostile", values)

    # 4. Met major civs (merged with diplomacy_details and rival victory progress)
    met_by_id = {}
    for mc in snapshot.get("met_civs") or []:
        if isinstance(mc, dict) and type(mc.get("player_id")) is int:
            met_by_id[mc["player_id"]] = mc
    dip_by_id = {}
    for dd in snapshot.get("diplomacy_details") or []:
        if isinstance(dd, dict) and type(dd.get("player_id")) is int:
            dip_by_id[dd["player_id"]] = dd
    vp_all = snapshot.get("victory_progress") or {}
    for pid in sorted(set(met_by_id) | set(dip_by_id)):
        mc = met_by_id.get(pid, {})
        dd = dip_by_id.get(pid, {})
        vp = vp_all.get(str(pid), {}) if isinstance(vp_all, dict) else {}
        at_war = bool(mc.get("at_war", False))
        is_friend = bool(dd.get("is_friend", False))
        status = "war" if at_war else ("friend" if is_friend else "peace")
        converted = vp.get("converted_civs")
        if converted is None:
            converted = vp.get("known_converted_civs")
        score_progress = vp.get("VICTORY_SCORE")
        if score_progress is None:
            score_progress = vp.get("score")
        values = {
            "player_id": pid,
            "name": _nonempty_str(mc.get("name")),
            "leader": _nonempty_str(
                mc.get("leader") or mc.get("leader_type") or dd.get("leader_type")
            ),
            "type": _nonempty_str(mc.get("civ_type") or dd.get("civ_type")),
            "status": status,
            "at_war": at_war,
            "relationship": _finite(mc.get("relationship")),
            "is_friend": is_friend,
            "has_delegation": bool(dd.get("has_delegation", False)),
            "has_embassy": bool(dd.get("has_embassy", False)),
            "has_incoming_deal": bool(dd.get("incoming_deal") or dd.get("pending_deal")),
            "gold": _finite(dd.get("gold")),
            "gold_per_turn": _finite(dd.get("gold_per_turn")),
            "strength": _finite(vp.get("military_strength")),
            "tourism": _finite(vp.get("tourism")),
            "tourists": _finite(vp.get("visiting_tourists")),
            "converted_civs": _finite(converted),
            "religion_needed": _finite(vp.get("religion_needed")),
            "score_progress": _finite(score_progress),
            "tech_count": _finite(vp.get("tech_count")),
            "civic_count": _finite(vp.get("civic_count")),
        }
        add_entity(f"civ:{pid}", "civ", values)

    # 5. Met city-states
    city_states = sorted(
        (cs for cs in (snapshot.get("city_states") or []) if isinstance(cs, dict)),
        key=lambda cs: int(cs.get("player_id", -1)),
    )
    for cs in city_states:
        pid = cs.get("player_id")
        if type(pid) is not int:
            continue
        at_war = bool(cs.get("at_war", False))
        is_suz = bool(cs.get("is_suzerain", False))
        status = "war" if at_war else ("suzerain" if is_suz else "peace")
        envoys = _finite(cs.get("envoys_sent"))
        values = {
            "player_id": pid,
            "name": _nonempty_str(cs.get("name")),
            "category": _nonempty_str(cs.get("category")),
            "type": _nonempty_str(cs.get("civ_type")),
            "charges": envoys,
            "envoys_sent": envoys,
            "status": status,
            "is_suzerain": is_suz,
            "at_war": at_war,
        }
        add_entity(f"cs:{pid}", "city_state", values)

    # 6. Great people
    great_people = sorted(
        (gp for gp in (snapshot.get("great_people") or []) if isinstance(gp, dict)),
        key=lambda gp: int(gp.get("individual_id", -1)),
    )
    for gp in great_people:
        iid = gp.get("individual_id")
        if type(iid) is not int:
            continue
        values = {
            "individual_id": iid,
            "item": _nonempty_str(gp.get("individual_type")),
            "type": _nonempty_str(gp.get("class_type")),
            "cost": _finite(gp.get("gold_cost")),
            "faith_cost": _finite(gp.get("faith_cost")),
            "can_recruit": bool(gp.get("can_recruit", False)),
            "can_reject": bool(gp.get("can_reject", False)),
            "can_patronize_gold": bool(gp.get("can_patronize_gold", False)),
            "can_patronize_faith": bool(gp.get("can_patronize_faith", False)),
        }
        add_entity(f"gp:{iid}", "great_person", values)

    # 7. Visible tiles ONLY with v == 2 near own cities/units
    raw_tiles = (
        map_snapshot.get("tiles")
        if isinstance(map_snapshot, dict) and map_snapshot.get("tiles") is not None
        else snapshot.get("tiles") or []
    )
    if raw_tiles and anchors:
        width, wrap_x = _map_geometry(snapshot, map_snapshot=map_snapshot)
        candidates = {}
        for tile in raw_tiles:
            if not isinstance(tile, dict) or tile.get("v") != 2:
                continue
            tx = _nonneg_int(tile.get("x"))
            ty = _nonneg_int(tile.get("y"))
            if tx is None or ty is None:
                continue
            min_dist = min(
                _chebyshev(tx, ty, ax, ay, width=width, wrap_x=wrap_x)
                for ax, ay in anchors
            )
            if min_dist > TILE_RADIUS:
                continue
            coord = (tx, ty)
            if coord not in candidates or min_dist < candidates[coord][0]:
                candidates[coord] = (min_dist, tile)
        ranked = sorted(candidates.items(), key=lambda kv: (kv[1][0], kv[0][0], kv[0][1]))
        kept = sorted(ranked[:MAX_VISIBLE_TILES], key=lambda kv: (kv[0][0], kv[0][1]))
        for (tx, ty), (min_dist, tile) in kept:
            values = {
                "x": tx,
                "y": ty,
                "distance": min_dist,
                "terrain": _nonempty_str(tile.get("t")),
                "kind": _nonempty_str(tile.get("f")),
                "feature": _nonempty_str(tile.get("f")),
                "resource": _nonempty_str(tile.get("rs")),
                "improvement": _nonempty_str(tile.get("im")),
                "district": _nonempty_str(tile.get("di")),
            }
            ylds = tile.get("ylds")
            if isinstance(ylds, list):
                for name, val in zip(
                    ("food", "production", "gold", "science", "culture", "faith"), ylds
                ):
                    fv = _finite(val)
                    if fv is not None:
                        values[name] = fv
            add_entity(f"tile:{tx}:{ty}", "tile", values)

    return entities, seen


def _expected_visible_ids(snapshot):
    ids = set()
    for cid in snapshot.get("cities") or {}:
        if str(cid).isdigit():
            ids.add(f"city:{cid}")
    for uid in snapshot.get("units") or {}:
        if str(uid).isdigit():
            ids.add(f"unit:{uid}")
    for h in snapshot.get("visible_hostiles") or []:
        if isinstance(h, dict) and type(h.get("owner")) is int and type(h.get("id")) is int:
            ids.add(f"hostile:{h['owner']}:{h['id']}")
    for mc in snapshot.get("met_civs") or []:
        if isinstance(mc, dict) and type(mc.get("player_id")) is int:
            ids.add(f"civ:{mc['player_id']}")
    for dd in snapshot.get("diplomacy_details") or []:
        if isinstance(dd, dict) and type(dd.get("player_id")) is int:
            ids.add(f"civ:{dd['player_id']}")
    for cs in snapshot.get("city_states") or []:
        if isinstance(cs, dict) and type(cs.get("player_id")) is int:
            ids.add(f"cs:{cs['player_id']}")
    for gp in snapshot.get("great_people") or []:
        if isinstance(gp, dict) and type(gp.get("individual_id")) is int:
            ids.add(f"gp:{gp['individual_id']}")
    return ids


def turn_options(snapshot, include_queries=True, *, visible_ids=None):
    """Enumerate all legal actions for a full Civ VI turn."""
    entities = _expected_visible_ids(snapshot) if visible_ids is None else visible_ids
    cities = snapshot.get("cities") or {}
    units = snapshot.get("units") or {}
    items = []
    seen = set()

    def add(actor, verb, args=None, *, legal=True, reason=None):
        clean_args = _clean_dict(args or {})
        if "target" in clean_args and clean_args["target"] not in entities:
            clean_args.pop("target")
        entry = {
            "actor": actor,
            "verb": verb,
            "args": clean_args,
            "legal": legal,
            "reason": reason,
        }
        key = stable_key(entry)
        if key not in seen:
            seen.add(key)
            items.append(entry)

    # 1. Research & Civic
    current_research = snapshot.get("research")
    for tech in sorted(
        {t for t in (snapshot.get("available_research") or []) if _nonempty_str(t)}
    ):
        if tech != current_research:
            add("player:self", "research", {"item": tech})

    current_civic = snapshot.get("civic")
    for civ in sorted(
        {c for c in (snapshot.get("available_civics") or []) if _nonempty_str(c)}
    ):
        if civ != current_civic:
            add("player:self", "civic", {"item": civ})

    # 2. City production (placement items with coordinates + regular items)
    placement_by_city = {}
    for entry in snapshot.get("placement_candidates") or []:
        if not isinstance(entry, dict) or type(entry.get("city_id")) is not int:
            continue
        cid_s = str(entry["city_id"])
        if cid_s not in cities:
            continue
        placed = placement_by_city.setdefault(cid_s, set())
        for item_entry in entry.get("items") or []:
            item_name = _nonempty_str(item_entry.get("item")) if isinstance(item_entry, dict) else None
            if not item_name:
                continue
            placed.add(item_name)
            for tile in item_entry.get("valid_tiles") or []:
                tx = _nonneg_int(tile.get("x")) if isinstance(tile, dict) else None
                ty = _nonneg_int(tile.get("y")) if isinstance(tile, dict) else None
                if tx is not None and ty is not None:
                    add(f"city:{cid_s}", "set_production", {"item": item_name, "x": tx, "y": ty})

    avail_prod = snapshot.get("available_production") or {}
    for cid_s in sorted(avail_prod, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if cid_s not in cities:
            continue
        placed = placement_by_city.get(cid_s, set())
        for item_name in sorted({n for n in (avail_prod.get(cid_s) or []) if _nonempty_str(n)}):
            if item_name in placed or item_name.startswith("DISTRICT_"):
                continue
            add(f"city:{cid_s}", "set_production", {"item": item_name})

    # 3. City purchases, plots, swaps, citizens, ranged attacks
    purchase_opts = snapshot.get("purchase_options") or {}
    for cid_s in sorted(purchase_opts, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if cid_s not in cities:
            continue
        for opt in purchase_opts.get(cid_s) or []:
            if not isinstance(opt, dict):
                continue
            item_name = _nonempty_str(opt.get("item"))
            currency = opt.get("currency")
            if item_name and currency in ("gold", "faith"):
                args = {"item": item_name, "currency": currency}
                cost = _finite(opt.get("cost"))
                if cost is not None:
                    args["cost"] = cost
                add(f"city:{cid_s}", "purchase_item", args)

    city_tiles = snapshot.get("city_tiles") or {}
    for cid_s in sorted(city_tiles, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if cid_s not in cities:
            continue
        city = cities[cid_s]
        cx, cy = city.get("x"), city.get("y")
        ct = city_tiles.get(cid_s) or {}
        for p in ct.get("purchasable_plots") or []:
            if not isinstance(p, dict):
                continue
            px, py = _nonneg_int(p.get("x")), _nonneg_int(p.get("y"))
            if px is not None and py is not None:
                args = {"x": px, "y": py}
                cost = _finite(p.get("cost"))
                if cost is not None:
                    args["cost"] = cost
                add(f"city:{cid_s}", "purchase_plot", args)
        for p in ct.get("swappable_plots") or []:
            if not isinstance(p, dict):
                continue
            px, py = _nonneg_int(p.get("x")), _nonneg_int(p.get("y"))
            if px is not None and py is not None:
                add(f"city:{cid_s}", "swap_tile", {"x": px, "y": py})
        for t in ct.get("worked_tiles") or []:
            if not isinstance(t, dict):
                continue
            tx, ty = _nonneg_int(t.get("x")), _nonneg_int(t.get("y"))
            if tx is None or ty is None or (tx == cx and ty == cy):
                continue
            add(
                f"city:{cid_s}",
                "manage_citizen",
                {"x": tx, "y": ty, "locked": not bool(t.get("locked", False))},
            )

    for opt in snapshot.get("attack_options") or []:
        if not isinstance(opt, dict) or opt.get("action") != "city_ranged_attack":
            continue
        params = opt.get("parameters") or {}
        cid = params.get("city_id")
        tx, ty = _nonneg_int(params.get("x")), _nonneg_int(params.get("y"))
        if type(cid) is int and str(cid) in cities and tx is not None and ty is not None:
            add(f"city:{cid}", "city_ranged_attack", {"x": tx, "y": ty})

    # 4. Policies & Government
    avail_policies = snapshot.get("available_policies") or {}
    for slot_s in sorted(avail_policies, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if not str(slot_s).isdigit():
            continue
        slot = int(slot_s)
        for pol in sorted({p for p in (avail_policies.get(slot_s) or []) if _nonempty_str(p)}):
            add("player:self", "set_policy_slot", {"slot": slot, "item": pol})

    current_gov = (snapshot.get("economy") or {}).get("government")
    for gov in sorted(
        {g for g in (snapshot.get("available_governments") or []) if _nonempty_str(g)}
    ):
        if gov != current_gov:
            add("player:self", "change_government", {"item": gov})

    # 5. Governors
    govs = snapshot.get("governors") or {}
    gov_points = govs.get("points_available") or 0
    if type(gov_points) in (int, float) and gov_points > 0:
        for gtype in sorted(
            {g for g in (govs.get("available_to_appoint") or []) if _nonempty_str(g)}
        ):
            add("player:self", "appoint_governor", {"item": gtype})
    for app in govs.get("appointed") or []:
        if not isinstance(app, dict):
            continue
        gtype = _nonempty_str(app.get("governor_type"))
        if not gtype:
            continue
        cur_cid = app.get("city_id")
        for cid_s in sorted(cities, key=lambda k: int(k) if str(k).isdigit() else -1):
            if not str(cid_s).isdigit():
                continue
            cid = int(cid_s)
            if cid != cur_cid:
                add(
                    "player:self",
                    "assign_governor",
                    {"item": gtype, "city_id": cid, "target": f"city:{cid}"},
                )
        if type(gov_points) in (int, float) and gov_points > 0:
            for promo in sorted(
                {p for p in (app.get("available_promotions") or []) if _nonempty_str(p)}
            ):
                add("player:self", "promote_governor", {"item": gtype, "promotion": promo})

    # 6. City-State Envoys
    envoys_avail = (snapshot.get("economy") or {}).get("envoys_available") or 0
    if type(envoys_avail) in (int, float) and envoys_avail > 0:
        for cs in snapshot.get("city_states") or []:
            if not isinstance(cs, dict) or cs.get("at_war"):
                continue
            pid = cs.get("player_id")
            if type(pid) is int and pid >= 0:
                add(
                    "player:self",
                    "send_envoy",
                    {"target_player": pid, "target": f"cs:{pid}"},
                )

    # 7. Religion & Era Dedications
    rel = snapshot.get("religion") or {}
    if rel.get("can_choose_pantheon"):
        for belief in sorted(
            {b for b in (rel.get("available_pantheons") or []) if _nonempty_str(b)}
        ):
            add("player:self", "choose_pantheon", {"item": belief})
    if rel.get("can_found_religion"):
        for rtype in sorted(
            {r for r in (rel.get("available_religions") or []) if _nonempty_str(r)}
        ):
            add("player:self", "found_religion", {"item": rtype})
    for belief in sorted(
        {b for b in (rel.get("available_beliefs") or []) if _nonempty_str(b)}
    ):
        add("player:self", "add_belief", {"item": belief})

    ded = snapshot.get("dedications") or {}
    ded_rem = ded.get("remaining") or 0
    if type(ded_rem) in (int, float) and ded_rem > 0:
        for ch in ded.get("choices") or []:
            item_name = _nonempty_str(ch.get("item") if isinstance(ch, dict) else ch)
            if item_name:
                add("player:self", "choose_dedication", {"item": item_name})

    # 8. Great People
    for gp in snapshot.get("great_people") or []:
        if not isinstance(gp, dict) or type(gp.get("individual_id")) is not int:
            continue
        iid = gp["individual_id"]
        if iid < 0:
            continue
        target_ref = f"gp:{iid}"
        if gp.get("can_recruit"):
            add("player:self", "recruit_great_person", {"individual_id": iid, "target": target_ref})
        if gp.get("can_reject"):
            add("player:self", "reject_great_person", {"individual_id": iid, "target": target_ref})
        if gp.get("can_patronize_gold"):
            args = {"individual_id": iid, "currency": "gold", "target": target_ref}
            cost = _finite(gp.get("gold_cost"))
            if cost is not None:
                args["cost"] = cost
            add("player:self", "patronize_great_person", args)
        if gp.get("can_patronize_faith"):
            args = {"individual_id": iid, "currency": "faith", "target": target_ref}
            cost = _finite(gp.get("faith_cost"))
            if cost is not None:
                args["cost"] = cost
            add("player:self", "patronize_great_person", args)

    # 9. Unit actions
    upgraded_units = set()
    for up in snapshot.get("unit_upgrades") or []:
        if not isinstance(up, dict) or type(up.get("unit_id")) is not int:
            continue
        uid_s = str(up["unit_id"])
        if uid_s not in units or uid_s in upgraded_units:
            continue
        upgraded_units.add(uid_s)
        args = {}
        cost = _finite(up.get("gold_cost"))
        if cost is not None:
            args["cost"] = cost
        add(f"unit:{uid_s}", "upgrade_unit", args)

    unit_actions = snapshot.get("unit_actions")
    if not unit_actions and snapshot.get("ready_unit") is not None:
        unit_actions = {str(snapshot["ready_unit"]): snapshot.get("ready_unit_actions") or []}
    for uid_s in sorted(
        unit_actions or {}, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))
    ):
        if uid_s not in units:
            continue
        unit = units[uid_s]
        for verb in unit_actions.get(uid_s) or []:
            if verb not in UNIT_NOARG_VERBS:
                continue
            if verb == "upgrade_unit" and uid_s in upgraded_units:
                continue
            if verb == "found_city":
                ux, uy = _nonneg_int(unit.get("x")), _nonneg_int(unit.get("y"))
                args = {"x": ux, "y": uy} if ux is not None and uy is not None else {}
                add(f"unit:{uid_s}", verb, args)
            else:
                add(f"unit:{uid_s}", verb, {})

    move_opts = snapshot.get("unit_move_options") or {}
    for uid_s in sorted(move_opts, key=lambda k: (int(k) if str(k).isdigit() else -1, str(k))):
        if uid_s not in units:
            continue
        for tile in move_opts.get(uid_s) or []:
            if not isinstance(tile, dict):
                continue
            tx, ty = _nonneg_int(tile.get("x")), _nonneg_int(tile.get("y"))
            if tx is not None and ty is not None:
                add(f"unit:{uid_s}", "move_unit", {"x": tx, "y": ty})

    for opt in snapshot.get("attack_options") or []:
        if not isinstance(opt, dict):
            continue
        verb = opt.get("action")
        if verb not in ("melee_attack", "ranged_attack", "air_attack"):
            continue
        params = opt.get("parameters") or {}
        uid = params.get("unit_id")
        tx, ty = _nonneg_int(params.get("x")), _nonneg_int(params.get("y"))
        if type(uid) is int and str(uid) in units and tx is not None and ty is not None:
            add(f"unit:{uid}", verb, {"x": tx, "y": ty})

    for bt in snapshot.get("builder_tasks") or []:
        if not isinstance(bt, dict) or type(bt.get("unit_id")) is not int:
            continue
        uid_s = str(bt["unit_id"])
        if uid_s not in units:
            continue
        for entry in bt.get("can_build_here") or []:
            if not _nonempty_str(entry):
                continue
            if entry == "REPAIR":
                add(f"unit:{uid_s}", "repair_improvement", {})
            else:
                add(f"unit:{uid_s}", "build_improvement", {"item": entry})
        if bt.get("can_remove_feature"):
            add(f"unit:{uid_s}", "remove_feature", {})
        if bt.get("can_harvest_resource"):
            add(f"unit:{uid_s}", "harvest_resource", {})

    for up in snapshot.get("unit_promotions") or []:
        if not isinstance(up, dict) or type(up.get("unit_id")) is not int:
            continue
        uid_s = str(up["unit_id"])
        if uid_s not in units:
            continue
        for promo in sorted(
            {p for p in (up.get("available_promotions") or []) if _nonempty_str(p)}
        ):
            add(f"unit:{uid_s}", "promote_unit", {"item": promo})

    trade = snapshot.get("trade") or {}
    for target in trade.get("targets") or []:
        if not isinstance(target, dict) or target.get("legal") is False:
            continue
        uid = target.get("unit_id")
        tx, ty = _nonneg_int(target.get("x")), _nonneg_int(target.get("y"))
        if type(uid) is int and str(uid) in units and tx is not None and ty is not None:
            add(f"unit:{uid}", "trade_route", {"x": tx, "y": ty})

    for st in rel.get("spread_targets") or []:
        if not isinstance(st, dict):
            continue
        uid = st.get("unit_id")
        tx, ty = _nonneg_int(st.get("x")), _nonneg_int(st.get("y"))
        charges = st.get("charges", 1)
        if (
            type(uid) is int
            and str(uid) in units
            and tx is not None
            and ty is not None
            and (type(charges) in (int, float) and charges > 0)
        ):
            add(f"unit:{uid}", "spread_religion", {"x": tx, "y": ty})

    for spy in snapshot.get("spy_tasks") or []:
        if not isinstance(spy, dict) or type(spy.get("unit_id")) is not int:
            continue
        uid_s = str(spy["unit_id"])
        if uid_s not in units:
            continue
        sx, sy = _nonneg_int(spy.get("x")), _nonneg_int(spy.get("y"))
        if sx is not None and sy is not None:
            for mission in sorted(
                {m for m in (spy.get("missions") or []) if _nonempty_str(m)}
            ):
                add(f"unit:{uid_s}", "spy_mission", {"item": mission, "x": sx, "y": sy})
        for dest in spy.get("travel_targets") or []:
            if not isinstance(dest, dict):
                continue
            dx, dy = _nonneg_int(dest.get("x")), _nonneg_int(dest.get("y"))
            if dx is not None and dy is not None:
                add(f"unit:{uid_s}", "spy_travel", {"x": dx, "y": dy})

    # 10. Diplomacy
    dlg = snapshot.get("dialogue")
    if isinstance(dlg, dict):
        did = _nonneg_int(dlg.get("id"))
        serial = _nonneg_int(dlg.get("serial"))
        if did is not None and serial is not None:
            other = dlg.get("other")
            target_ref = f"civ:{other}" if type(other) is int else None
            for choice in sorted(
                {c for c in (dlg.get("choices") or []) if c in DIALOGUE_CHOICES}
            ):
                args = {
                    "dialogue_id": did,
                    "statement_serial": serial,
                    "choice": choice,
                }
                if target_ref is not None:
                    args["target"] = target_ref
                add("player:self", "respond_to_dialogue", args)

    for dd in snapshot.get("diplomacy_details") or []:
        if not isinstance(dd, dict) or type(dd.get("player_id")) is not int:
            continue
        pid = dd["player_id"]
        if pid < 0:
            continue
        target_ref = f"civ:{pid}"
        for inter in sorted(
            {
                a
                for a in (dd.get("available_actions") or [])
                if a in OPEN_DIPLOMACY_INTERACTIONS
            }
        ):
            add(
                "player:self",
                "open_diplomacy",
                {"target_player": pid, "interaction": inter, "target": target_ref},
            )
        if dd.get("incoming_deal") or dd.get("pending_deal"):
            for accept in (True, False):
                add(
                    "player:self",
                    "respond_to_deal",
                    {"target_player": pid, "accept": accept, "target": target_ref},
                )
        for ex in dd.get("exchange_options") or []:
            if not isinstance(ex, dict):
                continue
            offer = _nonempty_str(ex.get("offer"))
            request = _nonempty_str(ex.get("request"))
            offer_amt = _nonneg_int(ex.get("offer_amount"))
            req_amt = _nonneg_int(ex.get("request_amount"))
            if offer and request and offer_amt is not None and req_amt is not None:
                args = {
                    "target_player": pid,
                    "offer": offer,
                    "offer_amount": offer_amt,
                    "request": request,
                    "request_amount": req_amt,
                    "target": target_ref,
                }
                if _nonneg_int(ex.get("offer_duration")) is not None:
                    args["offer_duration"] = ex["offer_duration"]
                if _nonneg_int(ex.get("request_duration")) is not None:
                    args["request_duration"] = ex["request_duration"]
                add("player:self", "propose_exchange", args)

    # 11. World Congress
    wc = snapshot.get("world_congress") or {}
    if wc.get("voting_open") is True:
        favor = wc.get("favor") or 0
        if type(favor) not in (int, float):
            favor = 0
        vote_tiers = [v for v, cost in ((1, 0), (2, 10), (3, 30)) if favor >= cost]
        for res in wc.get("resolutions") or []:
            if not isinstance(res, dict) or type(res.get("hash")) is not int:
                continue
            res_hash = res["hash"]
            opt_count = res.get("options", 2)
            opt_count = max(1, min(2, int(opt_count))) if type(opt_count) is int else 2
            possible = res.get("possible_targets")
            target_indices = (
                list(range(len(possible)))
                if isinstance(possible, list) and possible
                else [0]
            )
            for opt in range(1, opt_count + 1):
                for tidx in target_indices:
                    for votes in vote_tiers:
                        add(
                            "player:self",
                            "congress_vote",
                            {
                                "resolution": res_hash,
                                "option": opt,
                                "target_index": tidx,
                                "votes": votes,
                            },
                        )
        add("player:self", "congress_submit", {})

    # 12. Mandatory blockers
    blocker = snapshot.get("blocker")
    if blocker in MANDATORY_BLOCKERS:
        add("player:self", "resolve_mandatory", {"blocker": blocker})

    # 13. End turn
    if snapshot.get("can_end") is True:
        add("player:self", "end_turn", {})

    # 14. Read-only queries
    if include_queries:
        for cid_s in sorted(cities, key=lambda k: int(k) if str(k).isdigit() else -1):
            if str(cid_s).isdigit():
                cid = int(cid_s)
                add(
                    "player:self",
                    "query",
                    {"query_kind": "city_detail", "city_id": cid, "target": f"city:{cid}"},
                )

        rival_ids = set()
        for mc in snapshot.get("met_civs") or []:
            if isinstance(mc, dict) and type(mc.get("player_id")) is int:
                rival_ids.add(mc["player_id"])
        for dd in snapshot.get("diplomacy_details") or []:
            if isinstance(dd, dict) and type(dd.get("player_id")) is int:
                rival_ids.add(dd["player_id"])
        for pid in sorted(rival_ids):
            add(
                "player:self",
                "query",
                {"query_kind": "rival_victory", "player_id": pid, "target": f"civ:{pid}"},
            )

        if snapshot.get("tech_prerequisites") or snapshot.get("available_research"):
            add("player:self", "query", {"query_kind": "tech_prereqs"})

        region_centers = []
        for cid_s in sorted(cities, key=lambda k: int(k) if str(k).isdigit() else -1):
            c = cities[cid_s]
            cx, cy = _nonneg_int(c.get("x")), _nonneg_int(c.get("y"))
            if cx is not None and cy is not None:
                region_centers.append((cx, cy))
        if not region_centers:
            for uid_s in sorted(units, key=lambda k: int(k) if str(k).isdigit() else -1):
                u = units[uid_s]
                ux, uy = _nonneg_int(u.get("x")), _nonneg_int(u.get("y"))
                if ux is not None and uy is not None:
                    region_centers.append((ux, uy))
                    break
        for rx, ry in sorted(set(region_centers)):
            add("player:self", "query", {"query_kind": "map_region", "x": rx, "y": ry})

    return sorted(
        items,
        key=lambda i: (
            i["actor"],
            i["verb"],
            json.dumps(i["args"], sort_keys=True, separators=(",", ":")),
        ),
    )


def observe_turn(snapshot, *, memory=None, map_snapshot=None, include_queries=True):
    """Build a validated, collision-free full-turn Agent v1 observation."""
    if (
        not isinstance(snapshot, dict)
        or snapshot.get("active") is not True
        or snapshot.get("finished") is not False
        or snapshot.get("error")
    ):
        raise ValueError("game not ready")
    turn = snapshot.get("turn")
    if type(turn) is not int or turn < 0:
        raise ValueError("bad turn")

    entities, visible_ids = _build_entities(snapshot, turn, map_snapshot=map_snapshot)
    global_values = _global_values(snapshot, map_snapshot=map_snapshot)
    state = {
        "turn": turn,
        "active": True,
        "blocker": _nonempty_str(snapshot.get("blocker")),
        "entities": entities,
        "values": global_values,
    }
    items = turn_options(
        snapshot, include_queries=include_queries, visible_ids=visible_ids
    )
    obs = digest([state, items])
    state["obs_id"] = obs
    result = {
        "state": state,
        "actions": make_actions(obs, items, complete=True),
        "memory": empty_memory() if memory is None else deepcopy(memory),
    }
    validate_input(result)
    encoded = encode(result)
    if encoded.get("status") == "refresh":
        raise ValueError(encoded["reason"])
    if any(v == 0 for v in encoded["verb_index"]):
        raise ValueError("unknown verb in encoded actions")
    signatures = [
        (a, v, tuple(f))
        for a, v, f, leg in zip(
            encoded["actor_index"],
            encoded["verb_index"],
            encoded["actions"],
            encoded["legal"],
        )
        if leg
    ]
    if len(signatures) != len(set(signatures)):
        raise ValueError("ambiguous candidate encoding")
    return result


def _actor_id(actor, prefix):
    if not isinstance(actor, str) or not actor.startswith(prefix + ":"):
        raise ValueError(f"expected actor with prefix {prefix}:")
    raw = actor.split(":", 1)[1]
    if not raw.isdigit():
        raise ValueError(f"invalid {prefix} id in actor")
    return int(raw)


def turn_request(item):
    """Convert any non-query action item to a native Civ VI action request."""
    verb = item["verb"]
    if verb == "query":
        raise ValueError("query actions are read-only")
    actor = item["actor"]
    args = item.get("args") or {}

    if verb in UNIT_NOARG_VERBS:
        return {"action": verb, "parameters": {"unit_id": _actor_id(actor, "unit")}}
    if verb in UNIT_XY_VERBS:
        return {
            "action": verb,
            "parameters": {
                "unit_id": _actor_id(actor, "unit"),
                "x": args["x"],
                "y": args["y"],
            },
        }
    if verb in UNIT_ITEM_VERBS:
        return {
            "action": verb,
            "parameters": {
                "unit_id": _actor_id(actor, "unit"),
                "item": args["item"],
            },
        }
    if verb == "spy_mission":
        return {
            "action": verb,
            "parameters": {
                "unit_id": _actor_id(actor, "unit"),
                "item": args["item"],
                "x": args["x"],
                "y": args["y"],
            },
        }
    if verb == "set_production":
        params = {
            "city_id": _actor_id(actor, "city"),
            "item": args["item"],
        }
        if "x" in args or "y" in args:
            params["x"] = args["x"]
            params["y"] = args["y"]
        if "append" in args:
            params["append"] = args["append"]
        return {"action": verb, "parameters": params}
    if verb == "purchase_item":
        return {
            "action": verb,
            "parameters": {
                "city_id": _actor_id(actor, "city"),
                "item": args["item"],
                "currency": args["currency"],
            },
        }
    if verb in CITY_XY_VERBS:
        return {
            "action": verb,
            "parameters": {
                "city_id": _actor_id(actor, "city"),
                "x": args["x"],
                "y": args["y"],
            },
        }
    if verb == "manage_citizen":
        return {
            "action": verb,
            "parameters": {
                "city_id": _actor_id(actor, "city"),
                "x": args["x"],
                "y": args["y"],
                "locked": args["locked"],
            },
        }
    if verb in PLAYER_ITEM_VERBS:
        return {"action": verb, "parameters": {"item": args["item"]}}
    if verb == "assign_governor":
        city_id = (
            args["city_id"] if "city_id" in args else _actor_id(actor, "city")
        )
        return {
            "action": verb,
            "parameters": {"city_id": city_id, "item": args["item"]},
        }
    if verb == "promote_governor":
        return {
            "action": verb,
            "parameters": {"item": args["item"], "promotion": args["promotion"]},
        }
    if verb == "set_policy_slot":
        return {
            "action": verb,
            "parameters": {"slot": args["slot"], "item": args["item"]},
        }
    if verb == "send_envoy":
        return {"action": verb, "parameters": {"target_player": args["target_player"]}}
    if verb in ("recruit_great_person", "reject_great_person"):
        return {
            "action": verb,
            "parameters": {"individual_id": args["individual_id"]},
        }
    if verb == "patronize_great_person":
        return {
            "action": verb,
            "parameters": {
                "individual_id": args["individual_id"],
                "currency": args["currency"],
            },
        }
    if verb == "resolve_mandatory":
        return {"action": verb, "parameters": {"blocker": args["blocker"]}}
    if verb == "open_diplomacy":
        return {
            "action": verb,
            "parameters": {
                "target_player": args["target_player"],
                "interaction": args["interaction"],
            },
        }
    if verb == "respond_to_deal":
        return {
            "action": verb,
            "parameters": {
                "target_player": args["target_player"],
                "accept": args["accept"],
            },
        }
    if verb == "respond_to_dialogue":
        return {
            "action": verb,
            "parameters": {
                "dialogue_id": args["dialogue_id"],
                "statement_serial": args["statement_serial"],
                "choice": args["choice"],
            },
        }
    if verb == "propose_exchange":
        params = {
            "target_player": args["target_player"],
            "offer": args["offer"],
            "offer_amount": args["offer_amount"],
            "request": args["request"],
            "request_amount": args["request_amount"],
        }
        if "offer_duration" in args:
            params["offer_duration"] = args["offer_duration"]
        if "request_duration" in args:
            params["request_duration"] = args["request_duration"]
        return {"action": verb, "parameters": params}
    if verb == "congress_vote":
        return {
            "action": verb,
            "parameters": {
                "resolution": args["resolution"],
                "option": args["option"],
                "target_index": args["target_index"],
                "votes": args["votes"],
            },
        }
    if verb in PLAYER_NOARG_VERBS:
        return {"action": verb, "parameters": {}}
    raise ValueError(f"unsupported verb: {verb}")


def handle_query(snapshot, item, *, map_snapshot=None):
    """Deterministic read-only detail lookup for verb == 'query'."""
    if item.get("verb") != "query" or item.get("legal") is not True:
        raise ValueError("read-only queries only")
    args = item.get("args") or {}
    qkind = args.get("query_kind")

    if qkind == "city_detail":
        cid = args.get("city_id")
        if type(cid) is not int or str(cid) not in (snapshot.get("cities") or {}):
            raise ValueError("unknown city")
        cid_s = str(cid)
        placements = [
            deepcopy(p)
            for p in (snapshot.get("placement_candidates") or [])
            if isinstance(p, dict) and p.get("city_id") == cid
        ]
        return {
            "query_kind": "city_detail",
            "city_id": cid,
            "city": deepcopy(snapshot["cities"][cid_s]),
            "buildings": sorted((snapshot.get("city_buildings") or {}).get(cid_s, [])),
            "districts": sorted((snapshot.get("city_districts") or {}).get(cid_s, [])),
            "production_options": deepcopy(
                (snapshot.get("production_options") or {}).get(cid_s, [])
            ),
            "purchase_options": deepcopy(
                (snapshot.get("purchase_options") or {}).get(cid_s, [])
            ),
            "tiles": deepcopy((snapshot.get("city_tiles") or {}).get(cid_s, {})),
            "placement_candidates": placements,
        }

    if qkind == "rival_victory":
        pid = args.get("player_id")
        if type(pid) is not int:
            raise ValueError("invalid player_id")
        civ = next(
            (
                deepcopy(c)
                for c in (snapshot.get("met_civs") or [])
                if isinstance(c, dict) and c.get("player_id") == pid
            ),
            None,
        )
        dip = next(
            (
                deepcopy(d)
                for d in (snapshot.get("diplomacy_details") or [])
                if isinstance(d, dict) and d.get("player_id") == pid
            ),
            None,
        )
        if civ is None and dip is None:
            raise ValueError("unknown rival")
        vp = deepcopy((snapshot.get("victory_progress") or {}).get(str(pid), {}))
        return {
            "query_kind": "rival_victory",
            "player_id": pid,
            "civ": civ,
            "diplomacy": dip,
            "victory_progress": vp,
        }

    if qkind == "tech_prereqs":
        return {
            "query_kind": "tech_prereqs",
            "current_research": snapshot.get("research"),
            "available_research": sorted(snapshot.get("available_research") or []),
            "prerequisites": deepcopy(snapshot.get("tech_prerequisites") or {}),
            "research_details": deepcopy(snapshot.get("research_details") or {}),
        }

    if qkind == "map_region":
        cx = _nonneg_int(args.get("x"))
        cy = _nonneg_int(args.get("y"))
        if cx is None or cy is None:
            raise ValueError("invalid map_region coordinates")
        radius = args.get("range", TILE_RADIUS)
        if type(radius) is not int or radius < 0:
            radius = TILE_RADIUS
        width, wrap_x = _map_geometry(snapshot, map_snapshot=map_snapshot)
        raw_tiles = (
            map_snapshot.get("tiles")
            if isinstance(map_snapshot, dict) and map_snapshot.get("tiles") is not None
            else snapshot.get("tiles") or []
        )
        tiles = []
        for t in raw_tiles:
            if not isinstance(t, dict) or t.get("v") != 2:
                continue
            tx, ty = _nonneg_int(t.get("x")), _nonneg_int(t.get("y"))
            if tx is None or ty is None:
                continue
            if _chebyshev(tx, ty, cx, cy, width=width, wrap_x=wrap_x) <= radius:
                tiles.append(deepcopy(t))
        tiles.sort(key=lambda t: (t["x"], t["y"]))
        hostiles = [
            deepcopy(h)
            for h in (snapshot.get("visible_hostiles") or [])
            if isinstance(h, dict)
            and _nonneg_int(h.get("x")) is not None
            and _nonneg_int(h.get("y")) is not None
            and _chebyshev(h["x"], h["y"], cx, cy, width=width, wrap_x=wrap_x) <= radius
        ]
        hostiles.sort(key=lambda h: (h.get("owner", -1), h.get("id", -1)))
        return {
            "query_kind": "map_region",
            "center": {"x": cx, "y": cy},
            "radius": radius,
            "tiles": tiles,
            "visible_hostiles": hostiles,
        }

    raise ValueError(f"unsupported query_kind: {qkind}")


def extract_terminal(snapshot):
    """Extract positive terminal outcome when game is finished."""
    if not isinstance(snapshot, dict) or snapshot.get("finished") is not True:
        return None
    term = snapshot.get("terminal")
    if not isinstance(term, dict):
        return None
    eliminated = bool(term.get("eliminated", False))
    own_team = term.get("own_team")
    winner_team = term.get("winner_team")
    if eliminated:
        outcome = "lost"
    elif type(own_team) is int and type(winner_team) is int and winner_team >= 0:
        outcome = "won" if winner_team == own_team else "lost"
    else:
        return None
    raw_vt = str(term.get("victory_type") or "").strip()
    if eliminated and not raw_vt:
        victory_type = "ELIMINATED"
    elif raw_vt:
        victory_type = raw_vt
    else:
        victory_type = "VICTORY_UNKNOWN"
    evidence_id = "term-" + digest(
        {
            "session": snapshot.get("session"),
            "turn": snapshot.get("turn"),
            "terminal": term,
        }
    )[:16]
    return {
        "outcome": outcome,
        "victory_type": victory_type,
        "evidence_id": evidence_id,
    }


def _after_obs_id(snapshot):
    return digest(
        {
            k: snapshot.get(k)
            for k in (
                "turn",
                "active",
                "finished",
                "blocker",
                "can_end",
                "units",
                "cities",
                "research",
                "civic",
                "policies",
                "economy",
                "governors",
                "great_people",
                "religion",
                "dedications",
                "city_states",
                "met_civs",
                "diplomacy_details",
                "dialogue",
                "world_congress",
                "city_tiles",
                "city_buildings",
                "city_districts",
                "visible_hostiles",
                "trade",
                "spy_tasks",
                "builder_tasks",
                "unit_upgrades",
                "unit_promotions",
            )
        }
    )


def _find_by(rows, key, val):
    for row in rows or []:
        if isinstance(row, dict) and row.get(key) == val:
            return row
    return None


def _tile_at(snapshot, x, y):
    for t in snapshot.get("tiles") or []:
        if isinstance(t, dict) and t.get("x") == x and t.get("y") == y:
            return t
    return None


def _hostiles_at(snapshot, x, y):
    return [
        h
        for h in (snapshot.get("visible_hostiles") or [])
        if isinstance(h, dict) and h.get("x") == x and h.get("y") == y
    ]


def _matching_events(events, kinds, *, actor=None, x=None, y=None, extra=None):
    matched = []
    for ev in events or []:
        if not isinstance(ev, dict):
            continue
        ev_type = ev.get("type") or ev.get("event")
        if ev_type not in kinds:
            continue
        if actor is not None and ev.get("actor") not in (None, actor):
            continue
        if x is not None and ev.get("x") not in (None, x):
            continue
        if y is not None and ev.get("y") not in (None, y):
            continue
        if extra and any(ev.get(k) != v for k, v in extra.items()):
            continue
        matched.append(ev)
    return matched


def verify_receipt(before, after, item, *, events=None):
    """Positive postcondition verification. Never converts unknown to success."""
    if not isinstance(before, dict) or not isinstance(after, dict) or not isinstance(item, dict):
        return None
    if after.get("error"):
        return None
    if before.get("session") and after.get("session") and before["session"] != after["session"]:
        return None
    bt, at = before.get("turn"), after.get("turn")
    if type(bt) is int and type(at) is int and at < bt:
        return None

    verb = item.get("verb")
    actor = item.get("actor", "")
    args = item.get("args") or {}
    if verb == "query" or not verb:
        return None

    def ok(evidence):
        return {"after_obs_id": _after_obs_id(after), "evidence": evidence}

    # Actions that may legitimately advance the turn or deactivate the turn
    if verb == "end_turn":
        if type(bt) is int and type(at) is int and at > bt:
            return ok({"verb": "end_turn", "turn_before": bt, "turn_after": at})
        if before.get("active") is True and after.get("active") is False:
            return ok({"verb": "end_turn", "active": False})
        if before.get("finished") is False and after.get("finished") is True:
            return ok({"verb": "end_turn", "finished": True})
        return None

    if verb == "resolve_mandatory":
        blocker = args.get("blocker")
        if before.get("blocker") == blocker and (
            after.get("blocker") != blocker or (type(bt) is int and type(at) is int and at > bt)
        ):
            return ok({"verb": verb, "cleared_blocker": blocker, "after_blocker": after.get("blocker")})
        return None

    if verb == "congress_submit":
        bwc = before.get("world_congress") or {}
        awc = after.get("world_congress") or {}
        if bwc.get("voting_open") is True and (
            awc.get("voting_open") is not True
            or (type(bt) is int and type(at) is int and at > bt)
            or (before.get("blocker") and before.get("blocker") != after.get("blocker"))
        ):
            return ok({"verb": verb, "voting_open": bool(awc.get("voting_open", False))})
        return None

    if verb == "respond_to_dialogue":
        bd = before.get("dialogue")
        ad = after.get("dialogue")
        did = args.get("dialogue_id")
        serial = args.get("statement_serial")
        if (
            isinstance(bd, dict)
            and bd.get("id") == did
            and bd.get("serial") == serial
            and (
                not isinstance(ad, dict)
                or ad.get("id") != did
                or (type(ad.get("serial")) is int and ad["serial"] > serial)
            )
        ):
            return ok({"verb": verb, "dialogue_id": did, "choice": args.get("choice")})
        return None

    # All remaining actions are same-turn actions: never attribute next-turn drift
    if type(bt) is int and type(at) is int and at != bt:
        return None

    # Research & Civic
    if verb in ("research", "civic"):
        target = args.get("item")
        if target and before.get(verb) != target and after.get(verb) == target:
            return ok({verb: target})
        return None

    # City production
    if verb == "set_production":
        cid = actor.split(":", 1)[1] if actor.startswith("city:") else None
        if not cid:
            return None
        bc = (before.get("cities") or {}).get(cid) or {}
        ac = (after.get("cities") or {}).get(cid) or {}
        target = args.get("item")
        if not target or not ac:
            return None
        if args.get("append") is True:
            ev = _matching_events(events, {"set_production", "production_queued"}, actor=actor, extra={"item": target})
            return ok({"city_id": int(cid), "item": target, "queued": True}) if ev else None
        placed_before = {
            (s.get("city_id"), s.get("item"), s.get("x"), s.get("y"))
            for s in (before.get("active_district_sites") or []) + (before.get("active_wonder_sites") or [])
            if isinstance(s, dict)
        }
        placed_after = {
            (s.get("city_id"), s.get("item"), s.get("x"), s.get("y"))
            for s in (after.get("active_district_sites") or []) + (after.get("active_wonder_sites") or [])
            if isinstance(s, dict)
        }
        new_site = (
            "x" in args
            and "y" in args
            and (int(cid), target, args["x"], args["y"]) in (placed_after - placed_before)
        )
        if ac.get("production_type") == target and (
            bc.get("production_type") != target
            or bc.get("production_hash") != ac.get("production_hash")
            or new_site
        ):
            return ok({"city_id": int(cid), "production_type": target})
        if new_site:
            return ok({"city_id": int(cid), "placed": target, "x": args["x"], "y": args["y"]})
        return None

    # Policy & Government
    if verb == "set_policy_slot":
        slot = args.get("slot")
        target = args.get("item")
        bp = before.get("policies") or []
        ap = after.get("policies") or []
        if (
            type(slot) is int
            and slot >= 0
            and target
            and len(ap) > slot
            and ap[slot] == target
            and (len(bp) <= slot or bp[slot] != target)
        ):
            return ok({"slot": slot, "policy": target})
        return None

    if verb == "change_government":
        target = args.get("item")
        bg = (before.get("economy") or {}).get("government")
        ag = (after.get("economy") or {}).get("government")
        if target and bg != target and ag == target:
            return ok({"government": target})
        return None

    # Found city
    if verb == "found_city":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        if not bu or uid in (after.get("units") or {}):
            return None
        ux = args.get("x", bu.get("x"))
        uy = args.get("y", bu.get("y"))
        before_cids = set((before.get("cities") or {}).keys())
        for cid, city in (after.get("cities") or {}).items():
            if cid not in before_cids and city.get("x") == ux and city.get("y") == uy:
                return ok({"founded_city_id": int(cid) if str(cid).isdigit() else cid, "x": ux, "y": uy})
        return None

    # Move unit
    if verb == "move_unit":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        tx, ty = args.get("x"), args.get("y")
        if not bu or not au:
            return None
        if (bu.get("x"), bu.get("y")) == (au.get("x"), au.get("y")):
            return None
        if (au.get("x"), au.get("y")) == (tx, ty):
            return ok({"unit_id": int(uid), "x": tx, "y": ty, "arrived": True})
        bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
        if bm is not None and am is not None and am < bm:
            return ok(
                {
                    "unit_id": int(uid),
                    "x": au.get("x"),
                    "y": au.get("y"),
                    "arrived": False,
                    "partial_move": True,
                }
            )
        return None

    # Combat
    if verb in COMBAT_VERBS:
        tx, ty = args.get("x"), args.get("y")
        ev = _matching_events(
            events,
            {"combat", "unit_attack", "city_attack", "damage", "unit_killed", verb},
            actor=actor,
            x=tx,
            y=ty,
        )
        if ev:
            return ok({"verb": verb, "x": tx, "y": ty, "event_confirmed": True})
        bh = _hostiles_at(before, tx, ty)
        ah = _hostiles_at(after, tx, ty)
        ah_by_key = {(h.get("owner"), h.get("id")): h for h in ah}
        for h in bh:
            key = (h.get("owner"), h.get("id"))
            after_h = ah_by_key.get(key)
            if after_h is None:
                return ok({"verb": verb, "x": tx, "y": ty, "target_removed": True})
            if (after_h.get("damage", 0) > h.get("damage", 0)) or (
                after_h.get("wall_damage", 0) > h.get("wall_damage", 0)
            ):
                return ok(
                    {
                        "verb": verb,
                        "x": tx,
                        "y": ty,
                        "damage_before": h.get("damage", 0),
                        "damage_after": after_h.get("damage", 0),
                        "wall_damage_after": after_h.get("wall_damage", 0),
                    }
                )
        if verb == "city_ranged_attack":
            cid_s = actor.split(":", 1)[1] if actor.startswith("city:") else None
            cid = int(cid_s) if cid_s and cid_s.isdigit() else None
            if cid is None:
                return None
            b_opts = [
                o
                for o in (before.get("attack_options") or [])
                if o.get("action") == "city_ranged_attack"
                and (o.get("parameters") or {}).get("city_id") == cid
            ]
            a_opts = [
                o
                for o in (after.get("attack_options") or [])
                if o.get("action") == "city_ranged_attack"
                and (o.get("parameters") or {}).get("city_id") == cid
            ]
            if b_opts and not a_opts and after.get("combat_observed") is True and bh:
                return ok({"verb": verb, "city_id": cid, "x": tx, "y": ty, "shot_expended": True})
            return None
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        if not uid or not uid.isdigit():
            return None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        if bu:
            if au and (au.get("x"), au.get("y")) == (tx, ty) and (bu.get("x"), bu.get("y")) != (tx, ty):
                return ok({"verb": verb, "unit_id": int(uid), "advanced_to": [tx, ty]})
            if au and (au.get("damage", 0) > bu.get("damage", 0)):
                return ok({"verb": verb, "unit_id": int(uid), "attacker_damaged": True})
            bxp = ((before.get("unit_experience") or {}).get(uid) or {}).get("xp")
            axp = ((after.get("unit_experience") or {}).get(uid) or {}).get("xp")
            if type(bxp) is int and type(axp) is int and axp > bxp:
                return ok({"verb": verb, "unit_id": int(uid), "xp_gained": axp - bxp})
            if au is None and bh:
                return ok({"verb": verb, "unit_id": int(uid), "attacker_lost_in_combat": True})
        return None

    # Unit posture / explore commands
    if verb in UNIT_POSTURE_VERBS:
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        if not bu or not au:
            return None
        if au.get("activity") != bu.get("activity"):
            return ok({"verb": verb, "unit_id": int(uid), "activity": au.get("activity")})
        bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
        if bm is not None and am is not None and am < bm:
            return ok({"verb": verb, "unit_id": int(uid), "moves_after": am})
        if verb == "explore" and (au.get("x"), au.get("y")) != (bu.get("x"), bu.get("y")):
            return ok({"verb": verb, "unit_id": int(uid), "x": au.get("x"), "y": au.get("y")})
        if before.get("ready_unit") == int(uid) and after.get("ready_unit") != int(uid):
            return ok({"verb": verb, "unit_id": int(uid), "ready_cleared": True})
        b_acts = (before.get("unit_actions") or {}).get(uid) or []
        a_acts = (after.get("unit_actions") or {}).get(uid)
        if verb in b_acts and a_acts is not None and verb not in a_acts:
            return ok({"verb": verb, "unit_id": int(uid), "action_consumed": True})
        return None

    # Builder & field unit commands
    if verb in BUILDER_FIELD_VERBS:
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        if not bu:
            return None
        if au is None:
            return ok({"verb": verb, "unit_id": int(uid), "unit_consumed": True})
        b_ch = _finite(bu.get("charges"))
        if b_ch is None:
            b_ch = _unit_charges_map(before).get(uid)
        a_ch = _finite(au.get("charges"))
        if a_ch is None:
            a_ch = _unit_charges_map(after).get(uid)
        if b_ch is not None and a_ch is not None and a_ch < b_ch:
            return ok({"verb": verb, "unit_id": int(uid), "charges_after": a_ch})
        ux, uy = bu.get("x"), bu.get("y")
        bt = _tile_at(before, ux, uy)
        at_tile = _tile_at(after, ux, uy)
        if verb == "build_improvement":
            imp = args.get("item")
            if at_tile and at_tile.get("im") == imp and (not bt or bt.get("im") != imp):
                return ok({"verb": verb, "unit_id": int(uid), "improvement": imp})
            b_task = _find_by(before.get("builder_tasks"), "unit_id", int(uid))
            a_task = _find_by(after.get("builder_tasks"), "unit_id", int(uid))
            if (
                b_task
                and imp in (b_task.get("can_build_here") or [])
                and a_task is not None
                and imp not in (a_task.get("can_build_here") or [])
            ):
                return ok({"verb": verb, "unit_id": int(uid), "improvement": imp})
        elif verb == "repair_improvement":
            if bt and at_tile and bt.get("ip") is True and not at_tile.get("ip"):
                return ok({"verb": verb, "unit_id": int(uid), "repaired": True})
            b_task = _find_by(before.get("builder_tasks"), "unit_id", int(uid))
            a_task = _find_by(after.get("builder_tasks"), "unit_id", int(uid))
            if (
                b_task
                and "REPAIR" in (b_task.get("can_build_here") or [])
                and a_task is not None
                and "REPAIR" not in (a_task.get("can_build_here") or [])
            ):
                return ok({"verb": verb, "unit_id": int(uid), "repaired": True})
        elif verb == "remove_improvement":
            if bt and bt.get("im") and at_tile and not at_tile.get("im"):
                return ok({"verb": verb, "unit_id": int(uid), "removed_improvement": bt["im"]})
            bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
            b_acts = (before.get("unit_actions") or {}).get(uid) or []
            a_acts = (after.get("unit_actions") or {}).get(uid) or []
            if bm is not None and am is not None and am < bm and verb in b_acts and verb not in a_acts:
                return ok({"verb": verb, "unit_id": int(uid), "removed": True})
        elif verb == "remove_feature":
            if bt and bt.get("f") and at_tile and not at_tile.get("f"):
                return ok({"verb": verb, "unit_id": int(uid), "removed_feature": bt["f"]})
            b_task = _find_by(before.get("builder_tasks"), "unit_id", int(uid))
            a_task = _find_by(after.get("builder_tasks"), "unit_id", int(uid))
            if b_task and b_task.get("can_remove_feature") and a_task and not a_task.get("can_remove_feature"):
                return ok({"verb": verb, "unit_id": int(uid), "removed_feature": True})
        elif verb == "harvest_resource":
            if bt and bt.get("rs") and at_tile and not at_tile.get("rs"):
                return ok({"verb": verb, "unit_id": int(uid), "harvested": bt["rs"]})
            b_task = _find_by(before.get("builder_tasks"), "unit_id", int(uid))
            a_task = _find_by(after.get("builder_tasks"), "unit_id", int(uid))
            if b_task and b_task.get("can_harvest_resource") and a_task and not a_task.get("can_harvest_resource"):
                return ok({"verb": verb, "unit_id": int(uid), "harvested": True})
        elif verb in ("rush_wonder", "rush_district"):
            for cid, ac in (after.get("cities") or {}).items():
                bc = (before.get("cities") or {}).get(cid) or {}
                bp, ap = _finite(bc.get("production_progress")), _finite(ac.get("production_progress"))
                if bp is not None and ap is not None and ap > bp:
                    return ok({"verb": verb, "city_id": int(cid), "production_progress": ap})
        elif verb == "pillage":
            if at_tile and at_tile.get("ip") is True and (not bt or not bt.get("ip")):
                return ok({"verb": verb, "unit_id": int(uid), "pillaged": True})
            bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
            b_acts = (before.get("unit_actions") or {}).get(uid) or []
            a_acts = (after.get("unit_actions") or {}).get(uid) or []
            if bm is not None and am is not None and am < bm and verb in b_acts and verb not in a_acts:
                return ok({"verb": verb, "unit_id": int(uid), "pillaged": True})
            ev = _matching_events(events, {"pillage"}, actor=actor)
            if ev:
                return ok({"verb": verb, "unit_id": int(uid), "event_confirmed": True})
        elif verb == "activate_great_person":
            brel = before.get("religion") or {}
            arel = after.get("religion") or {}
            if not brel.get("can_found_religion") and arel.get("can_found_religion"):
                return ok({"verb": verb, "unit_id": int(uid), "can_found_religion": True})
            b_acts = (before.get("unit_actions") or {}).get(uid) or []
            a_acts = (after.get("unit_actions") or {}).get(uid)
            bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
            if verb in b_acts and a_acts is not None and verb not in a_acts and (
                bm is not None and am is not None and am < bm
            ):
                return ok({"verb": verb, "unit_id": int(uid), "activated": True})
        return None

    # Unit upgrade & promotion
    if verb == "upgrade_unit":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        if bu and au and au.get("type") and au.get("type") != bu.get("type"):
            return ok({"verb": verb, "unit_id": int(uid), "from_type": bu.get("type"), "to_type": au.get("type")})
        return None

    if verb == "promote_unit":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        promo = args.get("item")
        if not bu or not au or not promo:
            return None
        b_up = _find_by(before.get("unit_promotions"), "unit_id", int(uid))
        a_up = _find_by(after.get("unit_promotions"), "unit_id", int(uid))
        if b_up and promo in (b_up.get("available_promotions") or []) and (
            a_up is None or promo not in (a_up.get("available_promotions") or [])
        ):
            return ok({"verb": verb, "unit_id": int(uid), "promotion": promo})
        blvl = ((before.get("unit_experience") or {}).get(uid) or {}).get("level")
        alvl = ((after.get("unit_experience") or {}).get(uid) or {}).get("level")
        if type(blvl) is int and type(alvl) is int and alvl > blvl:
            return ok({"verb": verb, "unit_id": int(uid), "promotion": promo, "level": alvl})
        return None

    # Purchase item, purchase plot, swap tile, manage citizen
    if verb == "purchase_item":
        cid = actor.split(":", 1)[1] if actor.startswith("city:") else None
        item_name = args.get("item")
        currency = args.get("currency")
        if not cid or not item_name or currency not in ("gold", "faith"):
            return None
        b_bldg = set((before.get("city_buildings") or {}).get(cid) or [])
        a_bldg = set((after.get("city_buildings") or {}).get(cid) or [])
        if item_name in (a_bldg - b_bldg):
            return ok({"verb": verb, "city_id": int(cid), "building": item_name, "currency": currency})
        b_uids = set((before.get("units") or {}).keys())
        for uid, u in (after.get("units") or {}).items():
            if uid not in b_uids and u.get("type") == item_name:
                return ok({"verb": verb, "city_id": int(cid), "unit_id": int(uid), "item": item_name})
        b_bal = _finite((before.get("economy") or {}).get(currency))
        a_bal = _finite((after.get("economy") or {}).get(currency))
        b_opts = {(o.get("item"), o.get("currency")) for o in (before.get("purchase_options") or {}).get(cid) or []}
        a_opts = {(o.get("item"), o.get("currency")) for o in (after.get("purchase_options") or {}).get(cid) or []}
        if (
            b_bal is not None
            and a_bal is not None
            and a_bal < b_bal
            and (item_name, currency) in b_opts
            and (item_name, currency) not in a_opts
        ):
            return ok({"verb": verb, "city_id": int(cid), "item": item_name, "spent": b_bal - a_bal})
        return None

    if verb == "purchase_plot":
        cid = actor.split(":", 1)[1] if actor.startswith("city:") else None
        tx, ty = args.get("x"), args.get("y")
        if not cid or tx is None or ty is None:
            return None
        b_ct = (before.get("city_tiles") or {}).get(cid) or {}
        a_ct = (after.get("city_tiles") or {}).get(cid) or {}
        b_purch = {(p["x"], p["y"]) for p in b_ct.get("purchasable_plots") or []}
        a_purch = {(p["x"], p["y"]) for p in a_ct.get("purchasable_plots") or []}
        if (tx, ty) in b_purch and (tx, ty) not in a_purch:
            b_gold = _finite((before.get("economy") or {}).get("gold"))
            a_gold = _finite((after.get("economy") or {}).get("gold"))
            if b_gold is None or a_gold is None or a_gold < b_gold:
                return ok({"verb": verb, "city_id": int(cid), "x": tx, "y": ty})
        bt = _tile_at(before, tx, ty)
        at_tile = _tile_at(after, tx, ty)
        if bt and at_tile and bt.get("ow") != at_tile.get("ow") and at_tile.get("ow") is not None:
            return ok({"verb": verb, "city_id": int(cid), "x": tx, "y": ty, "owner": at_tile["ow"]})
        return None

    if verb == "swap_tile":
        cid = actor.split(":", 1)[1] if actor.startswith("city:") else None
        tx, ty = args.get("x"), args.get("y")
        if not cid or tx is None or ty is None:
            return None
        b_ct = (before.get("city_tiles") or {}).get(cid) or {}
        a_ct = (after.get("city_tiles") or {}).get(cid) or {}
        b_swap = {(p["x"], p["y"]) for p in b_ct.get("swappable_plots") or []}
        a_swap = {(p["x"], p["y"]) for p in a_ct.get("swappable_plots") or []}
        if (tx, ty) in b_swap and (tx, ty) not in a_swap:
            return ok({"verb": verb, "city_id": int(cid), "x": tx, "y": ty})
        b_work = {(p["x"], p["y"]) for p in b_ct.get("worked_tiles") or []}
        a_work = {(p["x"], p["y"]) for p in a_ct.get("worked_tiles") or []}
        if (tx, ty) not in b_work and (tx, ty) in a_work:
            return ok({"verb": verb, "city_id": int(cid), "x": tx, "y": ty})
        return None

    if verb == "manage_citizen":
        cid = actor.split(":", 1)[1] if actor.startswith("city:") else None
        tx, ty = args.get("x"), args.get("y")
        locked = args.get("locked")
        if not cid or tx is None or ty is None or type(locked) is not bool:
            return None
        b_work = {
            (p["x"], p["y"]): bool(p.get("locked", False))
            for p in ((before.get("city_tiles") or {}).get(cid) or {}).get("worked_tiles") or []
        }
        a_work = {
            (p["x"], p["y"]): bool(p.get("locked", False))
            for p in ((after.get("city_tiles") or {}).get(cid) or {}).get("worked_tiles") or []
        }
        if (tx, ty) in a_work and a_work[(tx, ty)] is locked and b_work.get((tx, ty)) is not locked:
            return ok({"verb": verb, "city_id": int(cid), "x": tx, "y": ty, "locked": locked})
        return None

    # Governors
    if verb == "appoint_governor":
        gtype = args.get("item")
        b_app = {g.get("governor_type") for g in (before.get("governors") or {}).get("appointed") or []}
        a_app = {g.get("governor_type") for g in (after.get("governors") or {}).get("appointed") or []}
        if gtype and gtype not in b_app and gtype in a_app:
            return ok({"verb": verb, "governor": gtype})
        return None

    if verb == "assign_governor":
        gtype = args.get("item")
        cid = args.get("city_id")
        bg = _find_by((before.get("governors") or {}).get("appointed"), "governor_type", gtype)
        ag = _find_by((after.get("governors") or {}).get("appointed"), "governor_type", gtype)
        if gtype and type(cid) is int and ag and ag.get("city_id") == cid and (not bg or bg.get("city_id") != cid):
            return ok({"verb": verb, "governor": gtype, "city_id": cid})
        return None

    if verb == "promote_governor":
        gtype = args.get("item")
        promo = args.get("promotion")
        bg = _find_by((before.get("governors") or {}).get("appointed"), "governor_type", gtype)
        ag = _find_by((after.get("governors") or {}).get("appointed"), "governor_type", gtype)
        if gtype and promo and ag:
            if promo in (ag.get("owned_promotions") or []) and (
                not bg or promo not in (bg.get("owned_promotions") or [])
            ):
                return ok({"verb": verb, "governor": gtype, "promotion": promo})
            bpts = (before.get("governors") or {}).get("points_available")
            apts = (after.get("governors") or {}).get("points_available")
            if (
                bg
                and promo in (bg.get("available_promotions") or [])
                and promo not in (ag.get("available_promotions") or [])
                and type(bpts) is int
                and type(apts) is int
                and apts < bpts
            ):
                return ok({"verb": verb, "governor": gtype, "promotion": promo})
        return None

    # Envoys
    if verb == "send_envoy":
        pid = args.get("target_player")
        bcs = _find_by(before.get("city_states"), "player_id", pid)
        acs = _find_by(after.get("city_states"), "player_id", pid)
        if bcs and acs and acs.get("envoys_sent", 0) > bcs.get("envoys_sent", 0):
            return ok(
                {
                    "verb": verb,
                    "target_player": pid,
                    "envoys_sent": acs["envoys_sent"],
                }
            )
        return None

    # Religion & Dedication
    if verb == "choose_pantheon":
        brel = before.get("religion") or {}
        arel = after.get("religion") or {}
        if brel.get("can_choose_pantheon") is True and arel.get("can_choose_pantheon") is False:
            return ok({"verb": verb, "item": args.get("item")})
        return None

    if verb == "found_religion":
        brel = before.get("religion") or {}
        arel = after.get("religion") or {}
        if brel.get("can_found_religion") is True and arel.get("can_found_religion") is False:
            return ok({"verb": verb, "item": args.get("item")})
        return None

    if verb == "add_belief":
        belief = args.get("item")
        b_avail = (before.get("religion") or {}).get("available_beliefs") or []
        a_rel = after.get("religion")
        if belief and belief in b_avail and isinstance(a_rel, dict) and belief not in (a_rel.get("available_beliefs") or []):
            return ok({"verb": verb, "item": belief})
        return None

    if verb == "choose_dedication":
        item_name = args.get("item")
        bded = before.get("dedications") or {}
        aded = after.get("dedications") or {}
        if item_name and item_name in (aded.get("active") or []) and item_name not in (bded.get("active") or []):
            return ok({"verb": verb, "item": item_name})
        if (
            type(bded.get("remaining")) is int
            and type(aded.get("remaining")) is int
            and aded["remaining"] < bded["remaining"]
        ):
            return ok({"verb": verb, "item": item_name, "remaining": aded["remaining"]})
        return None

    # Great People
    if verb in ("recruit_great_person", "reject_great_person", "patronize_great_person"):
        iid = args.get("individual_id")
        bgp = _find_by(before.get("great_people"), "individual_id", iid)
        agp = _find_by(after.get("great_people"), "individual_id", iid)
        if bgp and agp is None:
            return ok({"verb": verb, "individual_id": iid})
        if verb == "reject_great_person" and bgp and agp and bgp.get("can_reject") and not agp.get("can_reject"):
            return ok({"verb": verb, "individual_id": iid, "rejected": True})
        return None

    # Trade route, spread religion, spy travel/mission
    if verb == "trade_route":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        btr = before.get("trade") or {}
        atr = after.get("trade") or {}
        if type(btr.get("used")) is int and type(atr.get("used")) is int and atr["used"] > btr["used"]:
            return ok({"verb": verb, "unit_id": int(uid), "trade_used": atr["used"]})
        if bu and au:
            b_has = any(t.get("unit_id") == int(uid) and t.get("legal") is not False for t in btr.get("targets") or [])
            a_has = any(t.get("unit_id") == int(uid) and t.get("legal") is not False for t in atr.get("targets") or [])
            if b_has and not a_has and (
                au.get("activity") != bu.get("activity")
                or (_finite(au.get("moves")) is not None and _finite(bu.get("moves")) is not None and au["moves"] < bu["moves"])
            ):
                return ok({"verb": verb, "unit_id": int(uid), "dispatched": True})
        return None

    if verb == "spread_religion":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        if not bu:
            return None
        if au is None:
            return ok({"verb": verb, "unit_id": int(uid), "unit_consumed": True})
        b_ch = _unit_charges_map(before).get(uid)
        a_ch = _unit_charges_map(after).get(uid)
        if b_ch is not None and a_ch is not None and a_ch < b_ch:
            return ok({"verb": verb, "unit_id": int(uid), "charges_after": a_ch})
        bm, am = _finite(bu.get("moves")), _finite(au.get("moves"))
        b_has = any(t.get("unit_id") == int(uid) for t in (before.get("religion") or {}).get("spread_targets") or [])
        a_has = any(t.get("unit_id") == int(uid) for t in (after.get("religion") or {}).get("spread_targets") or [])
        if b_has and not a_has and bm is not None and am is not None and am < bm:
            return ok({"verb": verb, "unit_id": int(uid), "spread_completed": True})
        return None

    if verb == "spy_travel":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        tx, ty = args.get("x"), args.get("y")
        if not bu or not au:
            return None
        if (au.get("x"), au.get("y")) == (tx, ty) and (bu.get("x"), bu.get("y")) != (tx, ty):
            return ok({"verb": verb, "unit_id": int(uid), "x": tx, "y": ty})
        b_spy = _find_by(before.get("spy_tasks"), "unit_id", int(uid))
        a_spy = _find_by(after.get("spy_tasks"), "unit_id", int(uid))
        if b_spy and a_spy is None and (
            au.get("activity") != bu.get("activity")
            or (_finite(au.get("moves")) is not None and _finite(bu.get("moves")) is not None and au["moves"] < bu["moves"])
        ):
            return ok({"verb": verb, "unit_id": int(uid), "in_transit": True})
        return None

    if verb == "spy_mission":
        uid = actor.split(":", 1)[1] if actor.startswith("unit:") else None
        bu = (before.get("units") or {}).get(uid) if uid else None
        au = (after.get("units") or {}).get(uid) if uid else None
        mission = args.get("item")
        if not bu or not au or not mission:
            return None
        b_spy = _find_by(before.get("spy_tasks"), "unit_id", int(uid))
        a_spy = _find_by(after.get("spy_tasks"), "unit_id", int(uid))
        if b_spy and mission in (b_spy.get("missions") or []) and (
            a_spy is None or mission not in (a_spy.get("missions") or [])
        ) and (
            au.get("activity") != bu.get("activity")
            or (_finite(au.get("moves")) is not None and _finite(bu.get("moves")) is not None and au["moves"] < bu["moves"])
        ):
            return ok({"verb": verb, "unit_id": int(uid), "mission": mission})
        return None

    # Diplomacy: open_diplomacy, respond_to_deal, propose_exchange
    if verb == "respond_to_deal":
        pid = args.get("target_player")
        bd = _find_by(before.get("diplomacy_details"), "player_id", pid)
        ad = _find_by(after.get("diplomacy_details"), "player_id", pid)
        if (
            bd
            and (bd.get("incoming_deal") or bd.get("pending_deal"))
            and ad is not None
            and not ad.get("incoming_deal")
            and not ad.get("pending_deal")
        ):
            return ok({"verb": verb, "target_player": pid, "accept": args.get("accept")})
        return None

    if verb == "open_diplomacy":
        pid = args.get("target_player")
        inter = args.get("interaction")
        bm = _find_by(before.get("met_civs"), "player_id", pid) or {}
        am = _find_by(after.get("met_civs"), "player_id", pid) or {}
        bd = _find_by(before.get("diplomacy_details"), "player_id", pid) or {}
        ad = _find_by(after.get("diplomacy_details"), "player_id", pid) or {}
        adlg = after.get("dialogue")
        bdlg = before.get("dialogue")
        opened_dlg = (
            isinstance(adlg, dict)
            and adlg.get("other") == pid
            and (not isinstance(bdlg, dict) or bdlg != adlg)
        )
        if inter in ("DECLARE_SURPRISE_WAR", "DECLARE_FORMAL_WAR"):
            if not bm.get("at_war") and am.get("at_war"):
                return ok({"verb": verb, "target_player": pid, "at_war": True})
        elif inter == "MAKE_PEACE":
            if bm.get("at_war") and am and not am.get("at_war"):
                return ok({"verb": verb, "target_player": pid, "at_war": False})
        elif inter == "DECLARE_FRIEND":
            if (not bd.get("is_friend") and ad.get("is_friend")) or opened_dlg:
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
        elif inter == "DIPLOMATIC_DELEGATION":
            if (not bd.get("has_delegation") and ad.get("has_delegation")) or opened_dlg:
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
            bg = _finite((before.get("economy") or {}).get("gold"))
            ag = _finite((after.get("economy") or {}).get("gold"))
            if (
                inter in (bd.get("available_actions") or [])
                and ad
                and inter not in (ad.get("available_actions") or [])
                and bg is not None
                and ag is not None
                and ag < bg
            ):
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
        elif inter == "RESIDENT_EMBASSY":
            if (not bd.get("has_embassy") and ad.get("has_embassy")) or opened_dlg:
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
            bg = _finite((before.get("economy") or {}).get("gold"))
            ag = _finite((after.get("economy") or {}).get("gold"))
            if (
                inter in (bd.get("available_actions") or [])
                and ad
                and inter not in (ad.get("available_actions") or [])
                and bg is not None
                and ag is not None
                and ag < bg
            ):
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
        elif inter == "DENOUNCE":
            if (
                inter in (bd.get("available_actions") or [])
                and ad
                and inter not in (ad.get("available_actions") or [])
            ) or opened_dlg:
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
        elif inter == "MAKE_DEAL":
            if opened_dlg or (not bd.get("pending_deal") and ad.get("pending_deal")):
                return ok({"verb": verb, "target_player": pid, "interaction": inter})
        return None

    if verb == "propose_exchange":
        pid = args.get("target_player")
        bd = _find_by(before.get("diplomacy_details"), "player_id", pid) or {}
        ad = _find_by(after.get("diplomacy_details"), "player_id", pid) or {}
        if not bd.get("pending_deal") and ad.get("pending_deal"):
            return ok({"verb": verb, "target_player": pid, "pending_deal": True})
        bg = _finite((before.get("economy") or {}).get("gold"))
        ag = _finite((after.get("economy") or {}).get("gold"))
        gold_changed = bg is not None and ag is not None and ag != bg
        lux_changed = (
            before.get("extra_luxuries") is not None
            and after.get("extra_luxuries") is not None
            and before["extra_luxuries"] != after["extra_luxuries"]
        )
        strat_changed = (
            before.get("strategic_resources") is not None
            and after.get("strategic_resources") is not None
            and before["strategic_resources"] != after["strategic_resources"]
        )
        if gold_changed or lux_changed or strat_changed:
            return ok({"verb": verb, "target_player": pid, "exchange_settled": True})
        ev = _matching_events(events, {"propose_exchange", "deal_accepted"}, extra={"target_player": pid})
        if ev:
            return ok({"verb": verb, "target_player": pid, "event_confirmed": True})
        return None

    # World Congress vote
    if verb == "congress_vote":
        bwc = before.get("world_congress") or {}
        awc = after.get("world_congress") or {}
        res_hash = args.get("resolution")
        bfav = _finite(bwc.get("favor"))
        afav = _finite(awc.get("favor"))
        if bfav is not None and afav is not None and afav < bfav:
            return ok({"verb": verb, "resolution": res_hash, "favor_after": afav})
        b_votes = bwc.get("recorded_votes") or {}
        a_votes = awc.get("recorded_votes") or {}
        if str(res_hash) in a_votes and a_votes.get(str(res_hash)) != b_votes.get(str(res_hash)):
            return ok({"verb": verb, "resolution": res_hash, "recorded": a_votes[str(res_hash)]})
        ev = _matching_events(events, {"congress_vote"}, extra={"resolution": res_hash})
        if ev:
            return ok({"verb": verb, "resolution": res_hash, "event_confirmed": True})
        return None

    return None
