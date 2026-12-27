"""Read live lesson data and run the same operations as the development CLI."""

from contextlib import closing
from pathlib import Path
import json
import math
import re
import sqlite3
import tempfile
import threading
from uuid import uuid4
import torch

from agent_v1.coordinator.development.bridge import capture
from agent_v1.coordinator.development.adapter import options
from agent_v1.coordinator.development.store import Lessons
from agent_v1.coordinator.development.teaching import submit, reconcile, receipts
from agent_v1.coordinator.development.train import train, samples
from agent_v1.coordinator.judge_runner import CurriculumManager, JudgeOrchestrator
from agent_v1.coordinator.pipeline import fingerprint
from agent_v1.coordinator.session import exclusive, persist
from agent_v1.coordinator.training import benchmark_inference, train_bc
from agent_v1.data.teacher import feedback
from agent_v1.player.api import collate, decide, load
from agent_v1.trainer.runner import digest
from agent_v1.world.api import advance, encode

BOOK_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$")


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

    def _model_path(self, book, name):
        report = self.reports(book)[name]
        ident = report["candidate_digest"]
        if len(ident) != 64 or not all(x in "0123456789abcdef" for x in ident):
            raise ValueError("模型摘要无效")
        return self.base / name / ("candidate-" + ident[:16]) / "model.pt", ident

    def _load_model(self, book, name):
        path, ident = self._model_path(book, name)
        model = load(path)
        if digest(model) != ident:
            raise ValueError("模型版本不符")
        return model

    def trials(self, synthetic):
        records = []
        ledger = self.base.parent / "v1-judge.sqlite"
        if ledger.is_file():
            with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True)) as db:
                for tid, manifest, result in db.execute(
                    "SELECT id,manifest,result FROM registration ORDER BY id DESC"
                ):
                    design = json.loads(manifest)
                    if design["synthetic"] is synthetic:
                        if result:
                            entry = json.loads(result)
                            entry.setdefault("trial_id", tid)
                            entry.setdefault("candidate", design.get("candidate"))
                            entry.setdefault("parent", design.get("parent"))
                            records.append(entry)
                        else:
                            records.append(
                                dict(
                                    trial_id=tid,
                                    mode=design["mode"],
                                    attempt=design["attempt"],
                                    candidate=design.get("candidate"),
                                    parent=design.get("parent"),
                                    pending=True,
                                )
                            )
        if synthetic:
            records.extend(
                read_json(p)
                for p in sorted(self.base.parent.glob("offline-*/judge/report.json"))
            )
        return records

    def _judge_status(self):
        ledger_path = self.base.parent / "v1-judge.sqlite"
        if not ledger_path.is_file():
            return dict(
                stable=None,
                trials=[],
                transitions=[],
                consecutive_compare_failures=0,
                auto_promotion_paused=False,
            )
        orch = JudgeOrchestrator(ledger_path)
        try:
            return orch.status()
        finally:
            orch.ledger.db.close()

    def _curriculum_status(self):
        cur_path = self.base.parent / "v1-curriculum.json"
        mgr = CurriculumManager(cur_path if cur_path.is_file() else None)
        return mgr.summary()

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
        ablation_file = book.root / "ablation.json"
        return dict(
            books=[dict(name=k, synthetic=v.synthetic) for k, v in books.items()],
            name=name,
            synthetic=book.synthetic,
            records=records,
            models=self.reports(book),
            trials=self.trials(book.synthetic),
            judge=self._judge_status(),
            curriculum=self._curriculum_status(),
            ablation=read_json(ablation_file) if ablation_file.is_file() else None,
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

        cuda_ok = bool(torch.cuda.is_available())
        result = dict(
            collector=probe(collector),
            game=probe(game),
            coach=probe(lambda: dict(model=self.coach.verify())),
            compute=dict(
                cuda=cuda_ok,
                device=torch.cuda.get_device_name(0) if cuda_ok else None,
            ),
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

    def start_training(
        self, book, steps, *, parent=None, device="cpu", bf16=False
    ):
        if type(steps) != int or not 1 <= steps <= 100:
            raise ValueError("训练步数需在 1 到 100 之间")
        if device not in ("cpu", "cuda", "auto"):
            raise ValueError("不支持的计算设备")
        if device == "cuda" and not torch.cuda.is_available():
            raise ValueError("当前环境未检测到可用 CUDA GPU")
        parent_path = None
        if parent:
            parent_path, _ = self._model_path(book, parent)
        if not book.synthetic and not any(
            e["result"]["status"] == "confirmed" for e in receipts(book)
        ):
            raise ValueError("请先采集已确认的示范")
        run = "bc-" + uuid4().hex[:12]
        self.job = dict(
            name=run,
            book=book.root.name,
            steps=steps,
            device=device,
            parent=parent or None,
        )
        self.last_error = None

        def work():
            try:
                with exclusive(book.root, "gpu"):
                    train(
                        book,
                        self.base / run,
                        steps=steps,
                        parent_path=parent_path,
                        device=device,
                        bf16=bool(bf16),
                    )
            except Exception as exc:
                msg = str(exc)
                self.last_error = (
                    "CUDA 显存不足（可能 Qwen 35B 正在占用显卡），请切换 CPU 或先卸载教师模型"
                    if "out of memory" in msg.lower()
                    else msg
                )
            finally:
                self.job = None
                self.lock.release()

        threading.Thread(target=work).start()
        return dict(run=run)

    def _run_ablation(self, book, *, steps=6, device="cpu"):
        if type(steps) != int or not 1 <= steps <= 50:
            raise ValueError("消融步数需在 1 到 50 之间")
        if device not in ("cpu", "cuda", "auto"):
            raise ValueError("不支持的计算设备")
        rows = samples(book)
        train_rows = [r for r in rows if r["split"] == "train"]
        dev_rows = [r for r in rows if r["split"] == "dev"]
        if not train_rows or not dev_rows:
            raise ValueError("消融对比需要同时具备训练示范与留出验证示范")
        variants = {}
        with exclusive(book.root, "gpu"):
            with tempfile.TemporaryDirectory() as tmp:
                for label, enabled in (("with_plan", True), ("without_plan", False)):
                    rep = train_bc(
                        train_rows,
                        Path(tmp) / label,
                        steps=steps,
                        seed=7,
                        device=device,
                        bf16=False,
                        synthetic=book.synthetic,
                        book=book.root.name,
                        dev_rows=dev_rows,
                        plan_labels=enabled,
                        config=dict(plan=enabled, memory=enabled),
                    )
                    variants[label] = dict(
                        dev_before=rep["dev_before"],
                        dev_after=rep["dev_after"],
                        train_after=rep["train_after"],
                        steps=steps,
                        candidate_digest=rep["candidate_digest"],
                    )
        with_nll = variants["with_plan"]["dev_after"]["nll"]
        without_nll = variants["without_plan"]["dev_after"]["nll"]
        out = dict(
            scope="local imitation only",
            synthetic=book.synthetic,
            steps=steps,
            device=device,
            held_out_maps=len({r["map_family"] for r in dev_rows}),
            train_count=len(train_rows),
            dev_count=len(dev_rows),
            mean_nll_delta=with_nll - without_nll,
            variants=variants,
        )
        persist(book.root / "ablation.json", out)
        return out

    @torch.no_grad()
    def _run_dagger(self, book, model_name, *, limit=10):
        if type(limit) != int or not 1 <= limit <= 50:
            raise ValueError("抽样数量需在 1 到 50 之间")
        model = self._load_model(book, model_name)
        records = book.records()
        scored = []
        for row in records:
            enc = encode(row["input"])
            if enc.get("status") == "refresh":
                continue
            legal_count = sum(1 for flag in enc["legal"] if flag)
            if legal_count < 2:
                continue
            batch = collate([enc])
            out = model(batch)
            logits = out["logits"][0]
            mask = batch["legal"][0]
            masked = logits.masked_fill(~mask, float("-inf"))
            probs = torch.softmax(masked, dim=-1)
            legal_probs = probs[mask]
            top_vals, _ = torch.topk(legal_probs, k=min(2, legal_probs.numel()))
            margin = float(top_vals[0] - (top_vals[1] if top_vals.numel() > 1 else 0.0))
            entropy = float(
                -(legal_probs * legal_probs.clamp_min(1e-12).log()).sum().item()
            )
            pred_idx = int(torch.argmax(masked).item())
            pred_key = enc["action_keys"][pred_idx]
            teacher = row["proposals"].get("teacher")
            disagree = bool(teacher and teacher["key"] != pred_key)
            unlabeled = not row["proposals"]
            reasons = []
            if disagree:
                reasons.append("师生分歧")
            if margin < 0.25:
                reasons.append("低置信边界")
            if unlabeled:
                reasons.append("待标注")
            if not reasons:
                reasons.append("常规复核")
            priority = (
                (2.0 if disagree else 0.0)
                + (1.0 - margin)
                + min(entropy, 2.0) * 0.35
                + (0.4 if unlabeled else 0.0)
            )
            scored.append(
                dict(
                    qid=row["id"],
                    turn=row["input"]["state"]["turn"],
                    scope=row["scope"],
                    split=row["split"],
                    margin=round(margin, 4),
                    entropy=round(entropy, 4),
                    predicted_key=pred_key,
                    disagree=disagree,
                    reasons=reasons,
                    priority=round(priority, 4),
                )
            )
        scored.sort(key=lambda item: (-item["priority"], item["margin"]))
        return dict(model=model_name, total=len(scored), items=scored[:limit])

    def action(self, op, body):
        if not self.lock.acquire(blocking=False):
            raise ValueError("另一个任务正在执行")
        pending = False
        try:
            self.last_error = None
            if op == "create_book":
                name = str(body.get("name", "")).strip()
                if not BOOK_NAME.fullmatch(name):
                    raise ValueError("库名须为 1–48 位字母、数字、下划线或短横线")
                target = self.base / name
                if target.exists():
                    raise ValueError("同名教学库已存在")
                Lessons.create(target, synthetic=False)
                return dict(book=name)
            book = self.books()[body["book"]]
            if op == "fit":
                out = self.start_training(
                    book,
                    body["steps"],
                    parent=body.get("parent") or None,
                    device=body.get("device", "cpu"),
                    bf16=bool(body.get("bf16", False)),
                )
                pending = True
                return out
            if op == "capture":
                return self.capture(book, body)
            if op == "ablation":
                return self._run_ablation(
                    book,
                    steps=int(body.get("steps", 6)),
                    device=body.get("device", "cpu"),
                )
            if op == "benchmark":
                name = body["model"]
                iterations = int(body.get("iterations", 200))
                if not 10 <= iterations <= 1000:
                    raise ValueError("测速迭代次数需在 10 到 1000 之间")
                device = body.get("device", "cpu")
                if device not in ("cpu", "cuda", "auto"):
                    raise ValueError("不支持的计算设备")
                model = self._load_model(book, name)
                encoded = [
                    enc
                    for row in book.records()
                    for enc in (encode(row["input"]),)
                    if enc.get("status") != "refresh"
                ]
                if not encoded:
                    raise ValueError("当前教学库没有可编码的局面")
                try:
                    return benchmark_inference(
                        model, encoded, iterations=iterations, device=device
                    )
                except RuntimeError as exc:
                    if "out of memory" in str(exc).lower():
                        raise RuntimeError(
                            "CUDA 显存不足（可能 Qwen 35B 正在占用显卡），请切换 CPU 或先卸载教师模型"
                        ) from exc
                    raise
            if op == "dagger":
                return self._run_dagger(
                    book, body["model"], limit=int(body.get("limit", 10))
                )
            if op == "promote":
                if book.synthetic:
                    raise ValueError("合成库禁止晋级正式稳定版")
                ledger_path = self.base.parent / "v1-judge.sqlite"
                if not ledger_path.is_file():
                    raise ValueError("尚未初始化独立裁判账本")
                orch = JudgeOrchestrator(ledger_path)
                try:
                    return orch.promote(int(body["trial_id"]))
                finally:
                    orch.ledger.db.close()
            if op == "rollback":
                if book.synthetic:
                    raise ValueError("合成库禁止回滚正式稳定版")
                ledger_path = self.base.parent / "v1-judge.sqlite"
                if not ledger_path.is_file():
                    raise ValueError("尚未初始化独立裁判账本")
                orch = JudgeOrchestrator(ledger_path)
                try:
                    return orch.rollback(str(body["model"]))
                finally:
                    orch.ledger.db.close()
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
                model = self._load_model(book, body["model"])
                return decide(model, encode(inp), sample=False, seed=0)
            else:
                raise ValueError("未知操作")
            return dict(ok=True)
        finally:
            if not pending:
                self.lock.release()
