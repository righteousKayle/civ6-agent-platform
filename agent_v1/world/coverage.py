"""Reproducible synthetic coverage suite and auditing of exported observations."""

import argparse
import json
from pathlib import Path
from collections import Counter, defaultdict
from .api import encode, make_actions

FAMILIES = {
    "production": "set_production",
    "research": "research",
    "purchase": "buy",
    "movement": "move",
    "religion": "spread",
    "diplomacy": "diplomacy",
    "victory": "project",
    "plan_interruption": "wait",
    "receipts": "end_turn",
    "terminal": "end_turn",
}


def scenarios():
    for family, verb in FAMILIES.items():
        for index in range(10):
            turn = index * 8 + 1
            obs = f"{family}-{index}"
            actor = (
                "city:7"
                if family in ("production", "purchase", "victory")
                else "player:self"
            )
            command = (
                {"move": "attack", "research": "policy"}.get(verb, verb)
                if index % 2
                else verb
            )
            values = {
                "population": index,
                "x": index,
                "y": 10,
                "faith_pressure": None if index % 2 else 0,
            }
            items = [
                dict(
                    verb=command,
                    actor=actor,
                    args={"item": family + str(i), "cost": i + index},
                    legal=True,
                    reason=None,
                )
                for i in range(2 + index)
            ]
            actions = make_actions(obs, items, complete=True)
            state = dict(
                obs_id=obs,
                turn=turn,
                active=True,
                entities=[
                    dict(
                        id="city:7",
                        kind="city",
                        visible=True,
                        as_of=turn,
                        values=values,
                    )
                ],
            )
            plan = (
                {"op": "create", "target": "gone"}
                if family == "plan_interruption"
                else None
            )
            memory = dict(events=[], through_step=0, plan=plan)
            status = (
                ["queued", "confirmed", "unknown", "interrupted", "rejected"][index % 5]
                if family == "receipts"
                else "confirmed"
            )
            terminal = (
                None
                if family != "terminal"
                else dict(
                    evidence_id=obs,
                    victory_type="science",
                    outcome="won" if index % 2 else "lost",
                )
            )
            key = actions["items"][index]["key"]
            yield dict(
                family=family,
                meta=dict(synthetic=True, step=1),
                input=dict(state=state, memory=memory, actions=actions),
                decision=dict(obs_id=obs, key=key, plan=None),
                result=dict(
                    request_id=obs,
                    obs_id=obs,
                    key=key,
                    status=status,
                    terminal=terminal,
                ),
            )


def audit(records):
    counts = defaultdict(Counter)
    for record in records:
        if record["meta"].get("split") in ("compare", "exam"):
            raise ValueError("sealed evaluation")
        source = "synthetic" if record["meta"]["synthetic"] else "development"
        inp = record["input"]
        row = counts[source + "/" + record.get("family", "other")]
        row["scenes"] += 1
        row["visible"] += sum(e["visible"] for e in inp["state"]["entities"])
        row["unknown"] += sum(
            v is None
            for e in inp["state"]["entities"]
            if e["visible"]
            for v in e["values"].values()
        )
        encoded = encode(inp)
        # Two different keys with identical features cannot be distinguished by
        # the current policy even when both are present in a legal set.
        signatures = [
            (actor, verb, tuple(features))
            for actor, verb, features, legal in zip(
                encoded.get("actor_index", []),
                encoded.get("verb_index", []),
                encoded.get("actions", []),
                encoded.get("legal", []),
            )
            if legal
        ]
        row["encoded_collisions"] += len(signatures) - len(set(signatures))
        row["unknown_verbs"] += sum(verb == 0 for _, verb, _ in signatures)
        if "reason" in encoded:
            row[encoded["reason"]] += 1
        mapping = dict(zip(encoded.get("action_keys", []), encoded.get("legal", [])))
        found = mapping.get(record["decision"]["key"], False)
        row["mapped"] += found
        row["missing"] += not found
    return dict(counts)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--records", type=Path)
    p.add_argument("--output", type=Path, required=True)
    a = p.parse_args()
    rows = (
        scenarios()
        if a.records is None
        else map(json.loads, a.records.read_text().splitlines())
    )
    a.output.write_text(json.dumps(audit(rows), sort_keys=True, indent=2) + "\n")
