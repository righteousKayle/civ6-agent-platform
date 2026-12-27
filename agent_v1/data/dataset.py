import json, random
from pathlib import Path
from .api import partition, validate_event
from .teacher import packet


def write_jsonl(path, rows):
    with Path(path).open("x", encoding="utf-8") as out:
        for row in rows:
            print(
                json.dumps(row, sort_keys=True, ensure_ascii=False, allow_nan=False),
                file=out,
            )


def read_jsonl(path):
    with Path(path).open(encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def deduplicate(events):
    seen = {}
    for e in events:
        rid = e["result"]["request_id"]
        if seen.setdefault(rid, e) != e:
            raise ValueError("conflicting request")
    return list(seen.values())


def annotations(events, *, count, seed):
    train = partition(events)["train"]
    items = deduplicate(train)
    if any(validate_event(e) for e in items):
        raise ValueError("invalid export")
    rng = random.Random(seed)
    return [packet(e["input"]) for e in rng.sample(items, min(count, len(items)))]
