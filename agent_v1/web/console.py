"""Read live lesson data and run the same operations as the development CLI."""

from contextlib import closing
from pathlib import Path
import json
import sqlite3
import threading
from uuid import uuid4

from agent_v1.coordinator.development.bridge import capture
from agent_v1.coordinator.development.adapter import options
from agent_v1.coordinator.development.store import Lessons
from agent_v1.coordinator.development.teaching import submit, reconcile, receipts
from agent_v1.coordinator.development.train import train, samples
from agent_v1.coordinator.pipeline import fingerprint
from agent_v1.coordinator.session import exclusive
from agent_v1.data.teacher import feedback
from agent_v1.player.api import load, decide
from agent_v1.trainer.runner import digest
from agent_v1.world.api import advance, encode


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def probe(fn):
    try:
        return dict(ready=True, **fn())
    except (ValueError, OSError, RuntimeError, KeyError) as exc:
        return dict(ready=False, error=str(exc))


class Console:
    def __init__(self, base, bridge, coach, allow_submit=False):
        self.base = Path(base)
        self.bridge = bridge
        self.coach = coach
        self.allow_submit = allow_submit
        self.lock = threading.Lock()
        self.job = None
        self.last_error = None
        self.base.mkdir(parents=True, exist_ok=True)
        if not self.books():
            Lessons.create(self.base / "development-01", synthetic=False)

    def books(self):
        books = {}
        for path in sorted(self.base.glob("*/lessons.sqlite")):
            if not path.is_symlink() and not path.parent.is_symlink():
                book = Lessons(path.parent)
                books[path.parent.name] = book
        return books

    def reports(self, book):
        reports = {}
        legacy_digest = None
        for path in sorted(
            self.base.glob("*/report.json"), key=lambda p: p.stat().st_mtime_ns
        ):
            report = read_json(path)
            if (
                report.get("objective") != "bc"
                or report.get("synthetic") is not book.synthetic
            ):
                continue
            if report.get("book") and report["book"] != book.root.name:
                continue
            if not report.get("book"):
                if legacy_digest is None:
                    legacy_digest = fingerprint(samples(book))
                if report.get("data_digest") != legacy_digest:
                    continue
            reports[path.parent.name] = report
        return reports

    def trials(self, synthetic):
        records = []
        ledger = self.base.parent / "v1-judge.sqlite"
        if ledger.is_file():
            with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True)) as db:
                for manifest, result in db.execute(
                    "SELECT manifest,result FROM registration ORDER BY id DESC"
                ):
                    design = json.loads(manifest)
                    if design["synthetic"] is synthetic:
                        records.append(
                            json.loads(result)
                            if result
                            else dict(
                                mode=design["mode"],
                                attempt=design["attempt"],
                                pending=True,
                            )
                        )
        if synthetic:
            records.extend(
                read_json(p)
                for p in sorted(self.base.parent.glob("offline-*/judge/report.json"))
            )
        return records

    def state(self, name):
        books = self.books()
        book = books[name]
        records = book.records()
        with closing(book.connect()) as db:
            statuses = {
                q: dict(request=rid, status=json.loads(body)["status"])
                for q, rid, body in db.execute(
                    "SELECT q,request_id,body FROM submissions"
                )
            }
            for q, body in db.execute("SELECT q,record FROM receipts"):
                statuses[q].update(json.loads(body)["result"])
        for row in records:
            row["receipt"] = statuses.get(row["id"])
            row.pop("session", None)
            row["input"]["memory"].pop("seen", None)
        records.sort(key=lambda row: row["input"]["state"]["turn"], reverse=True)
        return dict(
            books=[dict(name=k, synthetic=v.synthetic) for k, v in books.items()],
            name=name,
            synthetic=book.synthetic,
            records=records,
            models=self.reports(book),
            trials=self.trials(book.synthetic),
            job=self.job,
            error=self.last_error,
            allowSubmit=self.allow_submit,
        )

    def health(self):
        def game():
            status = self.bridge.call("get_game_control_status")
            return dict(
                turn=status.get("turn"),
                detail=status.get("detail"),
                control=status.get("ready"),
            )

        def collector():
            state = self.bridge.call("get_game_state")
            return dict(
                connected=state.get("connection") == "connected",
                turn=(state.get("game") or {}).get("turn"),
            )

        result = dict(
            collector=probe(collector),
            game=probe(game),
            coach=probe(lambda: dict(model=self.coach.verify())),
        )
        result["game"]["ready"] = bool(result["game"].get("control"))
        if result["game"]["ready"]:
            result["game"].update(probe(self.available))
            if not result["game"]["ready"]:
                result["game"]["detail"] = result["game"]["error"]
        return result

    def available(self):
        snapshot = self.bridge.inspect()
        if not snapshot["active"] or snapshot["finished"]:
            raise ValueError("等待玩家回合")
        subjects = dict(
            research=[None],
            civic=[None],
            policy=list(map(int, snapshot.get("available_policies", {}))),
            production=list(map(int, snapshot.get("available_production", {}))),
            unit=list(map(int, snapshot.get("units", {}))),
            attack=sorted(
                {
                    a["parameters"]["unit_id"]
                    for a in snapshot.get("attack_options", [])
                    if "unit_id" in a["parameters"]
                }
            ),
        )
        choices = {}
        for scope, ids in subjects.items():
            for subject in ids:
                try:
                    count = len(options(snapshot, scope, subject))
                except (KeyError, ValueError):
                    continue
                if count >= 2:
                    choices.setdefault(scope, []).append(
                        dict(subject=subject, count=count)
                    )
        return dict(choices=choices, turn=snapshot["turn"])

    def capture(self, book, body):
        if book.synthetic:
            raise ValueError("请先切换到实机开发库")
        if any(
            not isinstance(body[k], str) or not body[k].strip()
            for k in ("family", "episode", "environment")
        ):
            raise ValueError("请填写地图族、局号和环境版本")
        with exclusive(book.root, "game"):
            snapshot = (
                self.bridge.snapshot("unit")
                if body["scope"] == "unit"
                else self.bridge.inspect()
            )
            memory = None
            for event in receipts(book):
                meta = event["meta"]
                if meta["episode_id"] == body["episode"]:
                    if (meta["map_family"], meta["environment"]) != (
                        body["family"],
                        body["environment"],
                    ):
                        raise ValueError("局号与地图或环境不匹配")
                    memory = advance(event["input"]["memory"], event)
            row = capture(
                snapshot,
                body["scope"],
                body.get("subject"),
                family=body["family"],
                episode_id=body["episode"],
                environment=body["environment"],
                split=body["split"],
                memory=memory,
            )
            return dict(qid=book.add(row))

    def start_training(self, book, steps):
        if type(steps) != int or not 1 <= steps <= 100:
            raise ValueError("训练步数需在 1 到 100 之间")
        if not book.synthetic and not any(
            e["result"]["status"] == "confirmed" for e in receipts(book)
        ):
            raise ValueError("请先采集已确认的示范")
        run = "bc-" + uuid4().hex[:12]
        self.job = dict(name=run, book=book.root.name, steps=steps)
        self.last_error = None

        def work():
            try:
                with exclusive(book.root, "gpu"):
                    train(book, self.base / run, steps=steps)
            except Exception as exc:
                self.last_error = str(exc)
            finally:
                self.job = None
                self.lock.release()

        threading.Thread(target=work).start()
        return dict(run=run)

    def action(self, op, body):
        book = self.books()[body["book"]]
        if not self.lock.acquire(blocking=False):
            raise ValueError("另一个任务正在执行")
        pending = False
        try:
            self.last_error = None
            if op == "fit":
                out = self.start_training(book, body["steps"])
                pending = True
                return out
            if op == "capture":
                return self.capture(book, body)
            qid = body["qid"]
            inp = book.get(qid)["input"]
            if op in ("human", "teach") and any(
                r["id"] == qid and r["receipt"]
                for r in self.state(book.root.name)["records"]
            ):
                raise ValueError("已提交的局面不能补录事前建议")
            if op == "human":
                book.annotate(qid, feedback(inp, dict(key=body["key"]), source="human"))
            elif op == "teach":
                with exclusive(book.root, "gpu"):
                    self.coach.verify()
                    book.annotate(qid, self.coach.propose(inp))
            elif op == "submit":
                if not self.allow_submit:
                    raise ValueError("实机写入未开放")
                return submit(book, self.bridge, qid, body["source"])
            elif op == "reconcile":
                result = reconcile(book, self.bridge, qid)
                return result.get("result", result)
            elif op == "shadow":
                name = body["model"]
                report = self.reports(book)[name]
                ident = report["candidate_digest"]
                if len(ident) != 64 or not all(x in "0123456789abcdef" for x in ident):
                    raise ValueError("模型摘要无效")
                model = load(
                    self.base / name / ("candidate-" + ident[:16]) / "model.pt"
                )
                if digest(model) != ident:
                    raise ValueError("模型版本不符")
                return decide(model, encode(inp), sample=False, seed=0)
            else:
                raise ValueError("未知操作")
            return dict(ok=True)
        finally:
            if not pending:
                self.lock.release()
