"""Explicit single-domain development workflow. Game writes require the submit command."""

import argparse
import json
from pathlib import Path
from .adapter import SCOPES
from .bridge import Bridge, capture
from .coach import Qwen
from .store import Lessons
from .teaching import submit, reconcile, confirmed, receipts
from .train import train
from ..session import exclusive
from agent_v1.data.teacher import feedback
from agent_v1.player.api import decide, load
from agent_v1.world.api import encode, advance
from agent_v1.trainer.runner import digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--bridge", default="http://127.0.0.1:8766/mcp")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init")
    commands.add_parser("status")
    commands.add_parser("pending")
    observe = commands.add_parser("capture")
    observe.add_argument("scope", choices=SCOPES)
    observe.add_argument("--subject", type=int)
    for flag in ("family", "environment", "episode"):
        observe.add_argument("--" + flag, required=True)
    observe.add_argument("--split", choices=["train", "dev"], required=True)
    teach = commands.add_parser("teach")
    teach.add_argument("--url", required=True)
    teach.add_argument("--model", default="qwen4-35b-a3b-compact")
    teach.add_argument("--limit", type=int, default=1)
    human = commands.add_parser("human")
    human.add_argument("qid")
    human.add_argument("key")
    for command in ("submit", "reconcile", "shadow"):
        sub = commands.add_parser(command)
        sub.add_argument("qid")
        if command == "submit":
            sub.add_argument("--source", choices=["human", "teacher"], required=True)
        if command == "shadow":
            sub.add_argument("model", type=Path)
    fit = commands.add_parser("fit")
    fit.add_argument("folder", type=Path)
    fit.add_argument("--steps", type=int, default=12)
    fit.add_argument("--parent", type=Path)
    fit.add_argument("--device", default="cpu")
    fit.add_argument("--bf16", action="store_true")
    args = parser.parse_args()
    action = args.command
    if action == "init":
        Lessons.create(args.root, synthetic=False)
        return
    store = Lessons(args.root)
    bridge = Bridge(args.bridge)
    if action == "status":
        out = dict(
            synthetic=store.synthetic,
            questions=len(store.records()),
            confirmed=len(confirmed(store)),
            proposals=sum(len(r["proposals"]) for r in store.records()),
        )
    elif action == "pending":
        from contextlib import closing

        with closing(store.connect()) as db:
            out = [
                dict(qid=q, request_id=rid, status=json.loads(body)["status"])
                for q, rid, body in db.execute(
                    "SELECT q,request_id,body FROM submissions WHERE q NOT IN (SELECT q FROM receipts)"
                )
            ]
    elif action == "capture":
        with exclusive(store.root, "game"):
            snapshot = bridge.inspect()
            memory = None
            for e in receipts(store):
                if e["meta"]["episode_id"] == args.episode:
                    if (
                        e["meta"]["map_family"] != args.family
                        or e["meta"]["environment"] != args.environment
                    ):
                        raise ValueError("episode identity changed")
                    memory = advance(e["input"]["memory"], e)
            row = capture(
                snapshot,
                args.scope,
                args.subject,
                family=args.family,
                split=args.split,
                environment=args.environment,
                episode_id=args.episode,
                memory=memory,
            )
            out = dict(qid=store.add(row), choices=row["input"]["actions"]["items"])
    elif action == "teach":
        with exclusive(store.root, "gpu"):
            out = store.teach(Qwen(args.url, args.model), args.limit)
    elif action == "human":
        proposal = feedback(
            store.get(args.qid)["input"], dict(key=args.key), source="human"
        )
        store.annotate(args.qid, proposal)
        out = proposal
    elif action == "submit":
        out = submit(store, bridge, args.qid, args.source)
    elif action == "reconcile":
        out = reconcile(store, bridge, args.qid)
    elif action == "fit":
        with exclusive(store.root, "gpu"):
            out = train(
                store,
                args.folder,
                steps=args.steps,
                parent_path=args.parent,
                device=args.device,
                bf16=args.bf16,
            )
    elif action == "shadow":
        manifest = json.loads(args.model.with_name("manifest.json").read_text())
        model = load(args.model)
        if (
            manifest["synthetic"] is not store.synthetic
            or digest(model) != manifest["candidate_digest"]
        ):
            raise ValueError("model identity or training channel mismatch")
        out = decide(model, encode(store.get(args.qid)["input"]), sample=False, seed=0)
    print(json.dumps(out, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
