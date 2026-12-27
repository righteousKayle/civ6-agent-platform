"""Adapters between world, player, data, trainer, and judge. Offline only."""

import hashlib
import json
import subprocess
from pathlib import Path
import torch
from agent_v1.world.api import advance, encode
from agent_v1.player import api as player
from agent_v1.player.network import OPS, WINDOWS, METRICS, SCHEMA
from agent_v1.data import api as data, testing
from agent_v1.trainer import runner
from .forecast import observations


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, allow_nan=False).encode()
    ).hexdigest()


def metadata(model, events, mode):
    code = subprocess.check_output(
        ["git", "-C", str(Path(__file__).parent), "rev-parse", "HEAD"], text=True
    ).strip()
    return dict(
        code=code,
        mode=mode,
        config=model.config,
        model=runner.digest(model),
        schema=SCHEMA,
        input_digest=fingerprint(events),
        device=str(next(model.parameters()).device),
        synthetic=events[0]["meta"]["synthetic"],
        source=sorted({e["decision"]["source"] for e in events}),
    )


def check_dataset(events):
    if not events:
        raise ValueError("no events")
    partitions = data.partition(events)
    if partitions["compare"] or partitions["exam"]:
        raise ValueError("sealed evaluation")
    if len({e["meta"]["synthetic"] for e in events}) != 1:
        raise ValueError("mixed evidence")
    for e in events:
        errors = data.validate_event(e)
        if errors:
            raise ValueError(errors)


def replay(event):
    check_dataset([event])
    enc = encode(event["input"])
    return dict(
        synthetic=event["meta"]["synthetic"],
        encoded=enc,
        memory_after_recorded_action=advance(event["input"]["memory"], event),
    )


def shadow(model, events):
    check_dataset(events)
    for e in events:
        d = player.decide(model, encode(e["input"]), sample=False, seed=0)
        # Never attach an observed outcome to a counterfactual decision.
        yield dict(
            synthetic=e["meta"]["synthetic"],
            obs_id=e["input"]["state"]["obs_id"],
            decision=d,
            mode="shadow",
        )


def align(rows, objective, *, plan_labels=False):
    encoded = [encode(row["input"]) for row in rows]
    if any(x.get("status") == "refresh" for x in encoded):
        raise ValueError("incomplete observation")
    batch = player.collate(encoded)

    def indices(field):
        out = []
        for row, enc in zip(rows, encoded):
            key = row[field]
            keys = enc["action_keys"]
            if keys.count(key) != 1 or not enc["legal"][keys.index(key)]:
                raise ValueError("missing or illegal choice")
            out.append(keys.index(key))
        return torch.tensor(out, dtype=torch.long)

    targets = dict(
        legal=batch["legal"].clone(),
        chosen_index=indices("chosen_key"),
        weight=torch.tensor([r["weight"] for r in rows], dtype=torch.float32),
    )
    if objective == "pair":
        targets["other_index"] = indices("other_key")
    if objective in ("ppo", "value"):
        targets["outcome"] = torch.tensor(
            [r["outcome"] for r in rows], dtype=torch.float32
        )
    if objective == "value":
        targets.update(observations(rows))
    if objective == "bc" and plan_labels:
        labels = {k: [] for k in ("op", "metric", "window", "target")}
        for row, enc in zip(rows, encoded):
            plan = row.get("plan") or {}
            target = plan.get("target")
            offset = plan.get("review_turn", -1) - enc["turn"]
            for name, vocab, value in [
                ("op", OPS, plan.get("op")),
                ("metric", METRICS, plan.get("metric")),
                ("window", WINDOWS, offset),
                ("target", enc["entity_ids"], target),
            ]:
                labels[name].append(
                    vocab.index(value) if value is not None and value in vocab else -1
                )
        targets["plan"] = {
            k: torch.tensor(v, dtype=torch.long) for k, v in labels.items()
        }
    return batch, targets


def fit(parent, events, objective, *, synthetic, seed=1, epochs=1, lr=None):
    check_dataset(events)
    model_id = runner.digest(parent)
    selector = testing if synthetic else data
    rows, selection = selector.select(events, objective=objective, model=model_id)
    if not rows:
        raise ValueError(f"no eligible examples: {selection}")
    batch, targets = align(rows, objective, plan_labels=parent.config["plan"])
    candidate, info = runner.update(
        parent,
        batch,
        targets,
        objective=objective,
        model_id=model_id,
        rows=rows,
        seed=seed,
        epochs=epochs,
        lr=lr,
    )
    info.update(selection=selection, run=metadata(parent, events, objective))
    return candidate, info


@torch.no_grad()
def score(model, rows):
    batch, targets = align(rows, "bc")
    logp = model(batch)["logits"].log_softmax(-1)
    return [
        {
            "map_family": r["map_family"],
            "step": r["step"],
            "correct": bool(logp[i].argmax() == targets["chosen_index"][i]),
            "nll": -float(logp[i, targets["chosen_index"][i]]),
        }
        for i, r in enumerate(rows)
    ]


def ablation(events, *, seed=7, config=None):
    """Local paired imitation check. Dev rows can only be scored."""
    check_dataset(events)
    parts = data.partition(events)
    if not parts["train"] or not parts["dev"]:
        raise ValueError("need held-out map families")
    synthetic = events[0]["meta"]["synthetic"]
    dev = []
    for e in parts["dev"]:
        if (
            e["meta"]["mode"] == "demo"
            and e["decision"]["source"] in ("teacher", "human")
            and e["result"]["status"] == "confirmed"
            and not e["result"]["intervention"]
            and not e["meta"].get("hindsight")
            and sum(a["legal"] for a in e["input"]["actions"]["items"]) > 1
        ):
            dev.append(
                dict(
                    input=e["input"],
                    chosen_key=e["decision"]["key"],
                    weight=1.0,
                    map_family=e["meta"]["map_family"],
                    step=e["meta"]["step"],
                )
            )
    if not dev:
        raise ValueError("no eligible validation labels")
    report = dict(
        scope="local imitation only",
        synthetic=synthetic,
        seed=seed,
        win_rate=None,
        plan_fulfillment=None,
        variants={},
    )
    for label, enabled in [("with_plan", True), ("without_plan", False)]:
        model = player.build_model(seed, **(config or {}), plan=enabled, memory=enabled)
        # Hold action labels fixed to isolate the availability of plan and memory.
        selected = (testing if synthetic else data).examples(
            parts["train"], objective="bc", model=runner.digest(model)
        )
        batch, targets = align(selected, "bc")
        candidate, run = runner.update(
            model,
            batch,
            targets,
            objective="bc",
            model_id=runner.digest(model),
            rows=selected,
            seed=seed,
        )
        scores = score(candidate, dev)
        report["variants"][label] = dict(
            initial=runner.digest(model, weights_only=True),
            model_id=run["parent_digest"],
            steps=run["epochs"],
            scores=scores,
        )
    a, b = report["variants"].values()
    if a["initial"] != b["initial"]:
        raise ValueError("unmatched initialization")
    by_map = {}
    for left, right in zip(a["scores"], b["scores"]):
        by_map.setdefault(left["map_family"], []).append(left["nll"] - right["nll"])
    report["mean_paired_nll_delta"] = sum(
        sum(v) / len(v) for v in by_map.values()
    ) / len(by_map)
    report["held_out_maps"] = len(by_map)
    return report
