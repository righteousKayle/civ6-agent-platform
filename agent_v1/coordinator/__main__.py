"""Offline command line, no environment credentials or game endpoints."""

import argparse
import json
from pathlib import Path
from agent_v1.data.dataset import read_jsonl, write_jsonl
from agent_v1.player.api import build_model, load
from agent_v1.world.api import encode
from .demo import demo
from .pipeline import replay, shadow, ablation, metadata, check_dataset
from .runner import DaggerSampler
from .session import persist
from .training import benchmark_inference, calibrate_value, train_objective


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "command",
        choices=[
            "demo",
            "replay",
            "shadow",
            "fit",
            "ablation",
            "calibrate",
            "benchmark",
            "dagger",
        ],
    )
    p.add_argument("--input", type=Path)
    p.add_argument("--out", type=Path, required=True, help="new output directory")
    p.add_argument("--model", type=Path)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--objective", choices=["bc", "pair", "value", "ppo"], default="bc")
    p.add_argument("--epochs", type=int, default=1)
    p.add_argument("--lr", type=float)
    p.add_argument("--device", default="cpu")
    p.add_argument("--bf16", action="store_true")
    p.add_argument("--iterations", type=int, default=1000)
    p.add_argument("--limit", type=int, default=20)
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
    if a.command == "fit":
        report = train_objective(
            events,
            a.out,
            objective=a.objective,
            parent_path=a.model,
            epochs=a.epochs,
            lr=a.lr,
            seed=a.seed,
            device=a.device,
            bf16=a.bf16,
            synthetic=a.synthetic,
        )
        persist(a.out / "update.json", report)
        print(a.out)
        return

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
    elif a.command == "calibrate":
        persist(
            a.out / "calibration.json",
            calibrate_value(model, events, synthetic=a.synthetic),
        )
    elif a.command == "benchmark":
        encoded = [encode(e["input"]) for e in events]
        encoded = [enc for enc in encoded if enc.get("status") != "refresh"]
        persist(
            a.out / "benchmark.json",
            benchmark_inference(
                model, encoded, iterations=a.iterations, device=a.device
            ),
        )
    elif a.command == "dagger":
        selected = DaggerSampler().select_uncertain(events, model, limit=a.limit)
        persist(a.out / "dagger.json", dict(count=len(selected), items=selected))
    print(a.out)


if __name__ == "__main__":
    main()
