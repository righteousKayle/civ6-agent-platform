"""Train and score teacher choices on disjoint families, without simulating receipts."""

from pathlib import Path
from collections import Counter
import random
from agent_v1.data.api import examples
from agent_v1.player.api import build_model, load
from agent_v1.trainer.runner import update, digest, export
from ..pipeline import align, score, fingerprint
from ..session import persist
from .teaching import confirmed


def samples(store):
    rows = []
    if not store.synthetic:
        rows = [
            dict(row, split="train")
            for row in examples(confirmed(store), objective="bc", model="initial")
        ]
    records = store.records()
    source = [
        dict(input=r["input"], decision=r["proposals"]["teacher"], meta=r)
        for r in records
        if "teacher" in r["proposals"] and (store.synthetic or r["split"] == "dev")
    ]
    for e in source:
        m = e["meta"]
        d = e["decision"]
        rows.append(
            dict(
                input=e["input"],
                chosen_key=d["key"],
                plan=d.get("plan"),
                map_family=m["map_family"],
                split=m["split"],
                step=m.get("step", 0),
                synthetic=store.synthetic,
                source=d["source"],
                weight=1.0,
            )
        )
    return rows


def train(store, folder, *, steps=12, seed=7):
    rows = samples(store)
    train_rows = [r for r in rows if r["split"] == "train"]
    dev = [r for r in rows if r["split"] == "dev"]
    if not train_rows or steps < 1:
        raise ValueError("no eligible demonstration or invalid step budget")
    counts = Counter(r["map_family"] for r in train_rows)
    for r in train_rows:
        r["weight"] = 1 / counts[r["map_family"]]
    parent = build_model(seed)
    model = parent
    history = []
    # Each update is a new candidate. The parent snapshot stays available for rollback.
    rng = random.Random(seed)
    queue = []
    for i in range(steps):
        if not queue:
            queue = rng.sample(train_rows, len(train_rows))
        chunk, queue = queue[:32], queue[32:]
        batch, targets = align(chunk, "bc", plan_labels=True)
        model, info = update(
            model,
            batch,
            targets,
            objective="bc",
            model_id=digest(model),
            rows=chunk,
            seed=seed,
        )
        history.extend(info["reports"])

    def metrics(policy, examples):
        if not examples:
            return None
        scored = [
            v
            for i in range(0, len(examples), 32)
            for v in score(policy, examples[i : i + 32])
        ]
        return dict(
            count=len(scored),
            accuracy=sum(v["correct"] for v in scored) / len(scored),
            nll=sum(v["nll"] for v in scored) / len(scored),
        )

    report = dict(
        synthetic=store.synthetic,
        book=store.root.name,
        dev_reference="teacher proposals",
        seed=seed,
        steps=steps,
        data_digest=fingerprint(rows),
        initial=digest(parent),
        candidate_digest=digest(model),
        status="candidate",
        objective="bc",
        history=history,
        train_before=metrics(parent, train_rows),
        train_after=metrics(model, train_rows),
        dev_before=metrics(parent, dev),
        dev_after=metrics(model, dev),
        scope="teacher imitation",
    )
    directory = Path(folder)
    directory.mkdir(parents=True, exist_ok=False)
    target = export(model, report, directory)
    if digest(load(target / "model.pt")) != digest(model):
        raise ValueError("checkpoint mismatch")
    persist(directory / "report.json", report)
    return report
