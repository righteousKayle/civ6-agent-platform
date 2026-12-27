"""Civ VI inspect_game -> one complete decision domain for teaching.

This adapter does not assert that the bridge lists every legal action of a turn.
It deliberately cannot supply a full-turn rollout or an evaluation record.
"""

import hashlib
import json
from agent_v1.world.api import empty_memory, make_actions, encode
from agent_v1.data.teacher import validate_input

SCOPES = ("research", "civic", "production", "policy", "movement", "attack", "unit")
CITY_FIELDS = (
    "x",
    "y",
    "population",
    "production",
    "production_type",
    "food",
    "housing",
    "amenities",
    "science",
    "culture",
    "faith",
    "loyalty",
    "gold",
    "production_cost",
    "production_progress",
)
UNIT_FIELDS = ("x", "y", "moves", "damage", "type", "activity")
ECONOMY = (
    "gold",
    "gold_per_turn",
    "faith",
    "faith_per_turn",
    "science_per_turn",
    "culture_per_turn",
    "government",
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


def fields(d, names):
    return {k: d[k] for k in names if k in d}


def options(snapshot, scope, subject):
    if scope not in SCOPES:
        raise ValueError("unsupported decision scope")
    if scope == "unit":
        if type(subject) != int or str(subject) not in snapshot["units"]:
            raise ValueError("unknown unit")
        actor = "unit:" + str(subject)
        unit = snapshot["units"][str(subject)]
        items = [
            dict(
                actor=actor,
                verb=verb,
                args=fields(unit, ("x", "y")) if verb == "found_city" else {},
                legal=True,
                reason=None,
            )
            for verb in snapshot["unit_actions"].get(str(subject), [])
        ]
        for mode in ("movement", "attack"):
            if mode == "movement" and not snapshot.get("unit_move_options", {}).get(
                str(subject)
            ):
                continue
            if mode == "attack" and not any(
                x["parameters"].get("unit_id") == subject
                for x in snapshot.get("attack_options", [])
            ):
                continue
            items.extend(options(snapshot, mode, subject))
        return sorted(
            items,
            key=lambda i: (i["verb"], i["args"].get("x", 0), i["args"].get("y", 0)),
        )
    if scope in ("movement", "attack"):
        if type(subject) != int or str(subject) not in snapshot["units"]:
            raise ValueError("unknown unit")
        actor = "unit:" + str(subject)
        items = []
        if scope == "movement":
            for tile in snapshot["unit_move_options"][str(subject)]:
                items.append(
                    dict(
                        actor=actor,
                        verb="move_unit",
                        args=fields(tile, ("x", "y")),
                        legal=True,
                        reason=None,
                    )
                )
        else:
            for option in snapshot["attack_options"]:
                args = option["parameters"]
                if args.get("unit_id") == subject and option["action"] in (
                    "melee_attack",
                    "ranged_attack",
                    "air_attack",
                ):
                    items.append(
                        dict(
                            actor=actor,
                            verb=option["action"],
                            args=fields(args, ("x", "y")),
                            legal=True,
                            reason=None,
                        )
                    )
        if not items or any(set(i["args"]) != {"x", "y"} for i in items):
            raise ValueError("missing destinations")
        return sorted(items, key=lambda i: (i["verb"], i["args"]["x"], i["args"]["y"]))
    if scope in ("production", "policy"):
        if type(subject) != int or subject < 0:
            raise ValueError("city or slot required")
        if scope == "production" and str(subject) not in snapshot["cities"]:
            raise ValueError("unknown city")
        names = snapshot[
            "available_" + ("production" if scope == "production" else "policies")
        ].get(str(subject), [])
    else:
        if subject is not None:
            raise ValueError("unexpected subject")
        names = snapshot["available_" + ("civics" if scope == "civic" else "research")]
    if (
        not isinstance(names, list)
        or not names
        or any(not isinstance(x, str) or not x for x in names)
    ):
        raise ValueError("missing options")
    if scope in ("research", "civic"):
        names = [name for name in names if name != snapshot.get(scope)]
    if len(names) != len(set(names)):
        raise ValueError("duplicate options")
    verb = {"production": "set_production", "policy": "set_policy_slot"}.get(
        scope, scope
    )
    return [
        dict(
            actor="city:" + str(subject) if scope == "production" else "player:self",
            verb=verb,
            args=dict(item=name, **({"slot": subject} if scope == "policy" else {})),
            legal=True,
            reason=None,
        )
        for name in sorted(names)
    ]


def request(item):
    args = dict(item["args"])
    if item["verb"] == "found_city":
        args = {}
    if item["actor"].startswith("unit:"):
        args["unit_id"] = int(item["actor"].split(":")[1])
    if item["verb"] == "set_production":
        args["city_id"] = int(item["actor"].split(":")[1])
    return dict(action=item["verb"], parameters=args)


def observe(snapshot, scope, subject=None, *, memory=None):
    if (
        snapshot.get("active") is not True
        or snapshot.get("finished") is not False
        or snapshot.get("error")
    ):
        raise ValueError("game not ready")
    turn = snapshot["turn"]
    if type(turn) != int or turn < 0:
        raise ValueError("bad turn")
    eco = fields(snapshot.get("economy", {}), ECONOMY)
    for k in ("science", "culture"):
        eco[k] = eco.pop(k + "_per_turn", None)
    eco.update(
        city_count=len(snapshot["cities"]),
        tech=snapshot.get("research"),
        civic=snapshot.get("civic"),
    )
    entities = []
    for kind, names in [("city", CITY_FIELDS), ("unit", UNIT_FIELDS)]:
        collection = snapshot["cities" if kind == "city" else "units"]
        for ident, raw in sorted(collection.items()):
            if not str(ident).isdigit():
                raise ValueError("invalid entity ID")
            v = fields(raw, names)
            if kind == "city":
                v["item"] = v.pop("production_type", None)
            entities.append(
                dict(
                    id=f"{kind}:{ident}", kind=kind, visible=True, as_of=turn, values=v
                )
            )
    if scope == "unit":
        unit = snapshot["units"][str(subject)]
        for tile in snapshot.get("tiles", []):
            if (
                tile.get("v") != 2
                or max(abs(tile["x"] - unit["x"]), abs(tile["y"] - unit["y"])) > 4
            ):
                continue
            values = fields(tile, ("x", "y"))
            values.update(
                terrain=tile.get("t"), kind=tile.get("f"), resource=tile.get("rs")
            )
            values.update(
                zip(
                    ("food", "production", "gold", "science", "culture", "faith"),
                    tile.get("ylds", []),
                )
            )
            entities.append(
                dict(
                    id=f"tile:{tile['x']}:{tile['y']}",
                    kind="tile",
                    visible=True,
                    as_of=turn,
                    values=values,
                )
            )
    state = dict(
        turn=turn,
        active=True,
        blocker=snapshot.get("blocker"),
        entities=entities,
        values=eco,
    )
    items = options(snapshot, scope, subject)
    obs = digest([state, items])
    state.update(obs_id=obs)
    result = dict(
        state=state,
        actions=make_actions(obs, items, complete=True),
        memory=empty_memory() if memory is None else memory,
    )
    validate_input(result)
    encoded = encode(result)
    if encoded.get("status") == "refresh":
        raise ValueError(encoded["reason"])
    signatures = {
        (a, v, tuple(f))
        for a, v, f in zip(
            encoded["actor_index"], encoded["verb_index"], encoded["actions"]
        )
    }
    if len(signatures) != len(items):
        raise ValueError("ambiguous candidate encoding")
    return result


def changed(snapshot, item):
    """Positive postcondition evidence only. Unknown is never converted to success."""
    verb = item["verb"]
    args = item["args"]
    if verb == "found_city":
        return item["actor"].split(":")[1] not in snapshot["units"] and any(
            city.get("x") == args["x"] and city.get("y") == args["y"]
            for city in snapshot["cities"].values()
        )
    if verb == "move_unit":
        unit = snapshot["units"].get(item["actor"].split(":")[1], {})
        return unit.get("x") == args["x"] and unit.get("y") == args["y"]
    if verb == "set_production":
        return (
            snapshot["cities"]
            .get(item["actor"].split(":")[1], {})
            .get("production_type")
            == args["item"]
        )
    if verb == "set_policy_slot":
        slots = snapshot.get("policies", [])
        return len(slots) > args["slot"] and slots[args["slot"]] == args["item"]
    if verb in ("research", "civic"):
        return snapshot.get(verb) == args["item"]
    return False
