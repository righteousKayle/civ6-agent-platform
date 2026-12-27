"""Run the actual five modules on clearly marked synthetic inputs."""

from pathlib import Path
import tempfile
from agent_v1.data.demo import event, fixtures
from agent_v1.data.dataset import write_jsonl
from agent_v1.data import api as data
from agent_v1.judge.api import compare
from agent_v1.judge.report import render, paired
from agent_v1.judge.registry import Ledger
from agent_v1.player import api as player
from agent_v1.trainer.runner import digest, export
from agent_v1.world.coverage import audit, scenarios
from .session import Session, FakeGame, persist
from .trace import trace_check
from .pipeline import fit, shadow, replay, ablation, metadata


def ensure(ok, why):
    if not ok:
        raise RuntimeError(why)


def student_events(parent, directory):
    episodes = []
    for i, outcome in enumerate(["lost", "won"]):
        e = event("trial-" + str(i))
        e["meta"].update(model=digest(parent), mode="rollout", episode_start=True)
        e["input"]["state"]["entities"][0]["values"]["population"] += i
        game = FakeGame(
            e["input"],
            terminal=dict(
                outcome=outcome, victory_type="science", evidence_id=f"fake-{i}"
            ),
        )
        session = Session(
            Path(directory) / f"{i}.json",
            meta=e["meta"],
            save=f"fake-save-{i}",
            memory=e["input"]["memory"],
        )
        record = session.tick(game, parent, sample=True, seed=11 + i)
        ensure(
            len(game.submissions) == 1 and not data.validate_event(record),
            "invalid sampling",
        )
        episodes.append(record)
    return episodes


def demo(root, *, config=None):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=False)
    parent = player.build_model(7, **(config or {}))
    original = digest(parent)
    demo = event()
    replayed = replay(demo)
    persist(root / "replay.json", replayed)
    write_jsonl(root / "shadow.jsonl", shadow(parent, [demo]))
    persist(root / "coverage.json", audit(scenarios()))
    try:
        data.examples([demo], objective="bc", model=original)
    except ValueError:
        pass
    else:
        raise RuntimeError("synthetic training data leak")
    student, bc = fit(parent, [demo], "bc", synthetic=True)
    ensure(
        bc["candidate_digest"] != original and digest(parent) == original,
        "mutation boundary",
    )
    folder = export(student, bc, root)
    restored = player.load(folder / "model.pt")
    ensure(digest(restored) == digest(student), "weight mismatch")
    ensure(
        list(shadow(restored, [demo])) == list(shadow(student, [demo])),
        "inference changed on reload",
    )
    branches = fixtures()[1:3]
    _, pair = fit(restored, branches, "pair", synthetic=True)
    with tempfile.TemporaryDirectory() as tmp:
        rollouts = student_events(restored, tmp)
    _, value = fit(restored, rollouts, "value", synthetic=True)
    next_model, ppo = fit(restored, rollouts, "ppo", synthetic=True)
    ensure(abs(ppo["reports"][0]["ratio"] - 1) < 1.0e-5, "behavior probability")
    ensure(next_model is not None, "ordinary update rolled back")
    bad, rollback = fit(restored, rollouts, "ppo", synthetic=True, lr=0.2)
    ensure(
        bad is None
        and rollback["status"] == "rolled_back"
        and digest(restored) == digest(student),
        "rollback failed",
    )
    write_jsonl(root / "rollouts.jsonl", rollouts)
    held = event("held")
    held["meta"]["split"] = "dev"
    held["input"]["state"]["entities"][0]["values"]["population"] = 9
    study = ablation([demo, held], config=config)
    persist(root / "ablation.json", study)
    ledger = Ledger()
    ledger.baseline("old")
    manifest, pairs = paired(20, 8, 1)
    trial = ledger.register(manifest)
    passing = ledger.settle(trial, pairs)
    try:
        ledger.promote(trial)
    except ValueError:
        pass
    else:
        raise RuntimeError("synthetic promotion")
    failed_manifest, weak = paired(20, 7, 1)
    failing = compare(weak, failed_manifest)
    ensure(
        passing["passed"]
        and failing["valid"]
        and not failing["passed"]
        and ledger.current() == "old",
        "judge boundary",
    )
    ledger.db.close()
    render(passing, root / "judge")
    trace_check(restored, root)
    # Trace a real policy decision in the mock through to its outcome, separately
    # from the independent statistical fixtures used to exercise the judge.
    traces = [
        dict(
            map_family=r["meta"]["map_family"],
            obs_id=r["decision"]["obs_id"],
            key=r["decision"]["key"],
            request_id=r["result"]["request_id"],
            receipt=r["result"]["status"],
            terminal=r["result"]["terminal"],
        )
        for r in rollouts
    ]
    summary = dict(
        synthetic=True,
        run=metadata(parent, [demo], "offline-demo"),
        updates=dict(bc=bc, pair=pair, value=value, ppo=ppo),
        rollback=rollback,
        stable_changed=False,
        matched_fixture=[passing, failing],
        traces=traces,
        real_games=0,
        real_win_rate=None,
        student_autonomy=None,
    )
    persist(root / "summary.json", summary)
    return summary
