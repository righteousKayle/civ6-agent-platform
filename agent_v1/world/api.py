"""World v1.0. Only observations cross the policy boundary."""

import hashlib
import json
import math
from copy import deepcopy

from .memory import advance, empty_memory, restore, snapshot

__all__ = [
    "advance",
    "empty_memory",
    "restore",
    "snapshot",
    "encode",
    "make_actions",
    "stable_key",
    "QueryCache",
    "refresh",
]

VERBS = (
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
    "explore",
    "build_improvement",
    "repair_improvement",
    "remove_improvement",
    "pillage",
    "upgrade_unit",
    "promote_unit",
    "trade_route",
    "spread_religion",
    "spy_travel",
    "spy_mission",
    "purchase_item",
    "purchase_plot",
    "swap_tile",
    "manage_citizen",
    "city_ranged_attack",
    "send_envoy",
    "appoint_governor",
    "assign_governor",
    "promote_governor",
    "change_government",
    "choose_pantheon",
    "found_religion",
    "add_belief",
    "recruit_great_person",
    "reject_great_person",
    "patronize_great_person",
    "open_diplomacy",
    "respond_to_deal",
    "respond_to_dialogue",
    "propose_exchange",
    "congress_vote",
    "congress_submit",
    "choose_dedication",
    "resolve_mandatory",
)
FIELDS = (
    "x y population production faith_pressure converted_civs religion_needed "
    "science culture gold faith food health moves defense strength housing "
    "amenities loyalty tourism tourists religion votes score_progress "
    "turns_remaining cost charges range distance era turn review_turn confidence gold_per_turn"
).split()
ARGS = "x y quantity cost amount duration slot".split()
LABELS = (
    "item",
    "kind",
    "name",
    "type",
    "resource",
    "status",
    "tech",
    "civic",
    "religion",
    "district",
    "yield",
    "metric",
    "unit",
    "promotion",
    "project",
    "op",
    "event",
    "policy",
    "topic",
    "terrain",
    "target_player",
    "individual_id",
    "resolution",
    "option",
    "target_index",
    "votes",
    "dialogue_id",
    "statement_serial",
    "currency",
    "interaction",
    "choice",
    "offer",
    "offer_amount",
    "offer_duration",
    "request",
    "request_amount",
    "request_duration",
    "blocker",
    "accept",
    "locked",
    "append",
    "query_kind",
    "city_id",
    "player_id",
    "government",
    "category",
    "leader",
    "feature",
    "improvement",
)


def canonical(obj):
    return json.dumps(
        obj, sort_keys=True, allow_nan=False, separators=(",", ":"), ensure_ascii=False
    )


def stable_key(action):
    return hashlib.sha256(
        canonical([action["actor"], action["verb"], action["args"]]).encode()
    ).hexdigest()


def make_actions(obs_id, items, *, complete):
    return dict(
        obs_id=obs_id,
        complete=complete,
        items=[dict(i, key=stable_key(i)) for i in items],
    )


def refresh(reason):
    return {"status": "refresh", "reason": reason}


def numbers(values, fields):
    vec = []
    for f in fields:
        v = values.get(f)
        if v is None:
            vec.extend((0.0, 1.0))
            continue
        if type(v) not in (float, int) or not math.isfinite(v):
            raise ValueError(f"bad numeric {f}")
        if f in ("x", "y") and (type(v) != int or v < 0):
            raise ValueError("invalid coordinate")
        vec.extend((math.asinh(v) / 8, 0.0))
    return vec


def categories(n, **tokens):
    # Feature hashing, never hashes arbitrary metadata, keys or entity identifiers.
    vector = [0.0] * n
    for name, val in tokens.items():
        if type(val) is bool:
            encoded = "true" if val else "false"
        elif isinstance(val, str) or type(val) is int:
            encoded = str(val)
        else:
            continue
        bits = hashlib.blake2s(f"{name}={encoded}".encode()).digest()
        for j in range(4):
            vector[bits[j] % n] += 0.5 if bits[j + 4] & 1 else -0.5
    return vector


def labels(values):
    return {k: values[k] for k in LABELS if k in values}


def encode(input: dict) -> dict:
    state, acts, memory = (input[k] for k in ("state", "actions", "memory"))
    obs = state["obs_id"]
    turn = state["turn"]
    if not obs or acts["obs_id"] != obs or type(turn) != int or turn < 0:
        raise ValueError("observation mismatch")
    if not acts["complete"] is True:
        return refresh("incomplete_actions")
    if not state["active"]:
        return refresh("inactive")
    states = []
    ids = []
    indices = {}
    mem_mask = []

    def add(kind, when, values, entity_id=None, history=False, **tokens):
        if type(when) != int or not 0 <= when <= turn:
            raise ValueError("future timestamp")
        if entity_id is not None:
            if not isinstance(entity_id, str) or not entity_id or entity_id in indices:
                raise ValueError("duplicate or invalid entity")
            indices[entity_id] = len(states)
        vec = numbers(values, FIELDS) + [math.asinh(turn - when) / 8, float(history)]
        states.append(
            vec + categories(96 - len(vec), role=kind, **labels(values), **tokens)
        )
        ids.append(entity_id)
        mem_mask.append(history)

    add(
        "global",
        turn,
        dict(state.get("values", {}), turn=turn),
        blocker=state.get("blocker"),
    )
    for e in state["entities"]:
        if e["visible"] is True:
            add(e["kind"], e["as_of"], e["values"], e["id"])
    # Only already observed facts can survive fog of war. Never create a live actor.
    for event in memory["events"]:
        if event["step"] > memory["through_step"]:
            raise ValueError("future event")
        if turn - event["turn"] < 8:
            add("event", event["turn"], event, history=True)
    plan = memory.get("plan")
    target = plan.get("target") if plan else None
    if plan:
        add("plan", plan.get("turn", turn), plan, history=True)
    for request in memory.get("pending", {}).values():
        add("pending", request["turn"], request, history=True)
    for milestone in memory.get("milestones", []):
        add("milestone", milestone["turn"], milestone, history=True)
    for ref, index in indices.items():
        # Last two reserved channels annotate relations for plan and pending actions.
        states[index][-2:] = [
            float(ref == target),
            float(
                any(x.get("actor") == ref for x in memory.get("pending", {}).values())
            ),
        ]
    keys = []
    key_set = set()
    seen = set()
    legal = []
    actors = []
    verbs = []
    actions = []
    for item in acts["items"]:
        key = item["key"]
        token = stable_key(item)
        verb = item["verb"]
        actor = item["actor"]
        if not isinstance(key, str) or not key or key in key_set or token in seen:
            raise ValueError("duplicate or missing action")
        if type(item["legal"]) != bool or not isinstance(item["args"], dict):
            raise ValueError("invalid candidate")
        row = 0 if actor == "player:self" else indices.get(actor)
        args = item["args"]
        if item["legal"] and (
            row is None
            or (args.get("target") is not None and args["target"] not in indices)
        ):
            return refresh("unobserved_entity")
        key_set.add(key)
        keys.append(key)
        seen.add(token)
        legal.append(item["legal"])
        actors.append(row or 0)
        verbs.append(VERBS.index(verb) if verb in VERBS else 0)
        dest = indices.get(args.get("target"))
        features = numbers(args, ARGS) + [
            float(verb == "query"),
            float(dest is not None),
        ]
        features += states[dest][:16] if dest is not None else [0.0] * 16
        cat_dim = 64 - len(features)
        if cat_dim <= 0:
            raise ValueError("action feature overflow")
        actions.append(features + categories(cat_dim, verb=verb, **labels(args)))
    if not any(legal):
        return refresh("no_legal_action")
    return dict(
        obs_id=obs,
        states=states,
        entity_ids=ids,
        actions=actions,
        action_keys=keys,
        actor_index=actors,
        verb_index=verbs,
        legal=legal,
        memory_mask=mem_mask,
        turn=turn,
        plan_target_missing=target is not None and target not in indices,
        query_mask=[v == VERBS.index("query") for v in verbs],
    )


class QueryCache:
    def __init__(self):
        self.obs = None
        self.cache = {}

    def read(self, obs_id, item, fetch):
        if item["verb"] != "query" or not item["legal"]:
            raise ValueError("read-only queries only")
        if self.obs != obs_id:
            self.cache.clear()
            self.obs = obs_id
        key = stable_key(item)
        if key not in self.cache:
            self.cache[key] = deepcopy(fetch(item))
        return deepcopy(self.cache[key])
