"""Train and score teacher choices on disjoint families, without simulating receipts."""

from collections import Counter
from agent_v1.data.api import examples
from ..training import train_bc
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


def train(
    store,
    folder,
    *,
    steps=12,
    seed=7,
    parent_path=None,
    device="cpu",
    bf16=False,
    lr=1e-4,
):
    rows = samples(store)
    train_rows = [r for r in rows if r["split"] == "train"]
    dev = [r for r in rows if r["split"] == "dev"]
    if not train_rows or steps < 1:
        raise ValueError("no eligible demonstration or invalid step budget")
    counts = Counter(r["map_family"] for r in train_rows)
    for r in train_rows:
        r["weight"] = 1 / counts[r["map_family"]]
    return train_bc(
        train_rows,
        folder,
        parent_path=parent_path,
        steps=steps,
        lr=lr,
        seed=seed,
        device=device,
        bf16=bf16,
        synthetic=store.synthetic,
        book=store.root.name,
        dev_rows=dev,
        plan_labels=True,
    )
