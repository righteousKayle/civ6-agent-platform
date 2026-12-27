"""Pre-register ten synthetic one-action scenarios to test judge traceability."""

from pathlib import Path
import tempfile
from agent_v1.data.demo import event
from agent_v1.data.dataset import write_jsonl
from agent_v1.judge.registry import Ledger
from agent_v1.judge.report import fixture
from agent_v1.trainer.runner import digest
from .session import FakeGame, Session, persist


def trace_check(model, output):
    output = Path(output)
    manifest, _ = fixture(10, mode="autonomy")
    manifest.update(candidate=digest(model), difficulty="fixture")
    ledger = Ledger()
    try:
        trial = ledger.register(manifest)
        summaries = []
        records = []
        with tempfile.TemporaryDirectory() as folder:
            for i, family in enumerate(manifest["maps"]):
                start_id = manifest["start_ids"][family]
                e = event(f"judge-{i}")
                e["meta"].update(
                    split="dev",
                    map_family=family,
                    model=manifest["candidate"],
                    mode="rollout",
                    environment=manifest["environment"],
                    episode_start=True,
                )
                inp = e["input"]
                inp["state"]["entities"][0]["values"]["population"] += i
                game = FakeGame(
                    inp,
                    terminal=dict(
                        outcome="lost",
                        victory_type="science",
                        evidence_id="mock-end-" + str(i),
                    ),
                )
                session = Session(
                    Path(folder) / f"{i}.json",
                    meta=e["meta"],
                    save=start_id,
                    memory=inp["memory"],
                )
                record = session.tick(game, model)
                r = record["result"]
                t = r["terminal"]
                records.append(record)
                summaries.append(
                    dict(
                        map_family=family,
                        start_id=start_id,
                        model=record["meta"]["model"],
                        environment=record["meta"]["environment"],
                        difficulty="fixture",
                        synthetic=True,
                        outcome=(
                            t["outcome"]
                            if t and r["status"] == "confirmed"
                            else "incomplete"
                        ),
                        terminal_id=t["evidence_id"] if t else None,
                        intervention=r["intervention"],
                        teacher_calls=int(record["decision"]["source"] == "teacher"),
                        rule_actions=int(record["decision"]["source"] == "rule"),
                        recoveries=int(r["recovered"]),
                    )
                )
        result = ledger.settle(trial, summaries)
        if not result["passed"] or ledger.current() is not None:
            raise RuntimeError("trace validation failed")
        write_jsonl(output / "trace.jsonl", records)
        persist(
            output / "trace-audit.json",
            dict(
                synthetic=True,
                scope="scripted single-action receipts only",
                manifest=manifest,
                records=summaries,
                report=result,
            ),
        )
    finally:
        ledger.db.close()
