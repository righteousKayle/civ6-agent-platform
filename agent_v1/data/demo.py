"""Create all four fixture sets for integration without accessing any games."""

import json, argparse
from pathlib import Path
from .testing import select
from .dataset import write_jsonl


def event(episode="demo", mode="demo", key="a2", outcome=None):
    e = json.loads(Path("docs/xiaowen-agent-v1/examples/turn.json").read_text())
    e["meta"].update(
        episode_id=episode,
        mode=mode,
        model="fixture-only",
        map_family="family-" + episode,
    )
    e["result"].update(key=key, request_id="req-" + episode)
    e["decision"]["key"] = key
    if mode == "rollout":
        e["meta"]["episode_start"] = True
        e["decision"].update(source="student", logp=-0.69, value=0.4)
    if mode == "branch":
        e["meta"].update(
            arm=episode,
            pair_id="p",
            save_id="s",
            continuation_model="fixture-only",
            map_family="branch",
        )
        e["decision"].update(source="branch")
    if outcome:
        e["result"]["terminal"] = dict(
            outcome=outcome, victory_type="science", evidence_id="end-" + episode
        )
    e["result"]["evidence"] = {
        "production_type": "UNIT_SCOUT" if key == "a2" else "UNIT_BUILDER"
    }
    return e


def fixtures():
    return [
        event(),
        event("A", "branch", "a1", "won"),
        event("B", "branch", "a2", "lost"),
        event("w", "rollout", "a1", "won"),
        event("l", "rollout", "a2", "lost"),
    ]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    args.directory.mkdir(parents=True, exist_ok=False)
    write_jsonl(args.directory / "events.jsonl", fixtures())
    manifest = {}
    for name in ("bc", "pair", "value", "ppo"):
        rows, manifest[name] = select(fixtures(), objective=name, model="fixture-only")
        write_jsonl(args.directory / (name + ".jsonl"), rows)
    (args.directory / "manifest.json").write_text(json.dumps(manifest, indent=2))
