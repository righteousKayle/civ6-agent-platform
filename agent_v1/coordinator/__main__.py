"""Offline command line, no environment credentials or game endpoints."""

import argparse, json
from pathlib import Path
from agent_v1.data.dataset import read_jsonl, write_jsonl
from agent_v1.player.api import build_model, load
from agent_v1.trainer.runner import export
from .demo import demo
from .session import persist
from .pipeline import replay, shadow, fit, ablation, metadata, check_dataset


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=["demo", "replay", "shadow", "fit", "ablation"])
    p.add_argument("--input", type=Path)
    p.add_argument("--out", type=Path, required=True, help="new output directory")
    p.add_argument("--model", type=Path)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--objective", choices=["bc", "pair", "value", "ppo"], default="bc")
    p.add_argument(
        "--synthetic",
        action="store_true",
        help="isolate training on synthetic fixtures",
    )
    a = p.parse_args()
    if a.command == "demo":
        report = demo(a.out)
        print(
            json.dumps(
                dict(
                    synthetic=True,
                    updates={k: v["status"] for k, v in report["updates"].items()},
                    rollback=report["rollback"]["status"],
                    real_games=0,
                    output=str(a.out),
                )
            )
        )
        return
    if not a.input:
        p.error("--input must be a development JSONL export")
    events = read_jsonl(a.input)
    check_dataset(events)
    model = load(a.model) if a.model else build_model(a.seed)
    a.out.mkdir(parents=True, exist_ok=False)
    run = metadata(model, events, a.command)
    run.update(seed=a.seed, initialization="checkpoint" if a.model else "random")
    persist(a.out / "run.json", run)
    if a.command == "replay":
        write_jsonl(a.out / "replay.jsonl", map(replay, events))
    elif a.command == "shadow":
        write_jsonl(a.out / "shadow.jsonl", shadow(model, events))
    elif a.command == "ablation":
        if a.model:
            p.error("ablation creates two identically initialized models")
        persist(a.out / "ablation.json", ablation(events, seed=a.seed))
    else:
        candidate, info = fit(
            model, events, a.objective, synthetic=a.synthetic, seed=a.seed
        )
        persist(a.out / "update.json", info)
        if candidate is not None:
            export(candidate, info, a.out)
    print(a.out)


if __name__ == "__main__":
    main()
