"""Exercise the web adapter with a temporary V1 database and a scripted MCP bridge."""

import tempfile
import time
import unittest
from pathlib import Path
from agent_v1.web.console import Console
from agent_v1.coordinator.development.samples import question
from agent_v1.coordinator.development.store import Lessons
from agent_v1.coordinator.development.coach import parse, VERSION


class BridgeFixture:
    def call(self, name):
        if name == "get_game_control_status":
            return dict(ready=True, turn=5)
        return dict(connection="connected", game=dict(turn=5))

    def inspect(self):
        return dict(
            session="1:2",
            turn=5,
            active=True,
            finished=False,
            cities={},
            units={},
            available_research=["TECH_MINING", "TECH_POTTERY"],
            available_civics=["CIVIC_CODE_OF_LAWS"],
        )


class CoachFixture:
    def verify(self):
        return "qwen-test"

    def propose(self, inp):
        answer = parse(
            inp,
            dict(
                choice=1,
                op="create",
                target=None,
                metric="science",
                window=8,
                expectation="科技推进",
                condition="科研完成",
            ),
        )
        return dict(answer, model=self.verify(), prompt_version=VERSION)


class ConsoleTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "v1-lessons"
        self.console = Console(self.root, BridgeFixture(), CoachFixture())
        self.body = dict(
            book="development-01",
            scope="research",
            family="m",
            episode="e",
            environment="v",
            split="train",
        )

    def test_capture_and_teacher(self):
        health = self.console.health()
        self.assertEqual(list(health["game"]["choices"]), ["research"])
        self.assertIn("compute", health)
        qid = self.console.action("capture", self.body)["qid"]
        body = dict(self.body, qid=qid)
        self.console.action("teach", body)
        st = self.console.state(body["book"])
        row = st["records"][0]
        self.assertIn("teacher", row["proposals"])
        self.assertNotIn("session", row)
        self.assertIsNone(row["receipt"])
        self.assertIn("judge", st)
        self.assertIn("curriculum", st)
        with self.assertRaises(ValueError):
            self.console.action("submit", dict(body, source="teacher"))
        with self.assertRaises(ValueError):
            self.console.action("fit", dict(body, steps=1))

    def test_channels(self):
        lab = Lessons.create(self.root / "test", synthetic=True)
        qid = lab.add(question(0))
        body = dict(self.body, book="test", qid=qid)
        self.console.action("teach", body)
        with self.assertRaises(ValueError):
            self.console.action("capture", body)
        with self.assertRaises(KeyError):
            self.console.action("shadow", dict(body, model="../other"))
        with self.assertRaises(ValueError):
            self.console.action("promote", dict(book="test", trial_id=1))
        self.assertEqual(self.console.state("development-01")["records"], [])

    def test_create_book_and_offline_workflows(self):
        created = self.console.action("create_book", dict(name="dev-02"))
        self.assertEqual(created["book"], "dev-02")
        self.assertIn("dev-02", self.console.books())
        with self.assertRaises(ValueError):
            self.console.action("create_book", dict(name="../escape"))

        # Populate synthetic book with disjoint train/dev families for offline BC resume, ablation, dagger, benchmark
        lab = Lessons.create(self.root / "synth-lab", synthetic=True)
        for i in range(4):
            q = question(i)
            q["split"] = "train" if i < 2 else "dev"
            q["map_family"] = f"fam-{i}"
            qid = lab.add(q)
            self.console.action("teach", dict(book="synth-lab", qid=qid))

        run1 = self.console.action("fit", dict(book="synth-lab", steps=2, device="cpu"))["run"]
        deadline = time.monotonic() + 15
        while self.console.job and time.monotonic() < deadline:
            time.sleep(0.05)
        st1 = self.console.state("synth-lab")
        self.assertIn(run1, st1["models"])

        # Resume from parent model
        run2 = self.console.action(
            "fit", dict(book="synth-lab", steps=2, parent=run1, device="cpu")
        )["run"]
        deadline = time.monotonic() + 15
        while self.console.job and time.monotonic() < deadline:
            time.sleep(0.05)
        st2 = self.console.state("synth-lab")
        self.assertIn(run2, st2["models"])
        self.assertEqual(
            st2["models"][run2]["initial"], st1["models"][run1]["candidate_digest"]
        )

        # Inference benchmark
        bench = self.console.action(
            "benchmark", dict(book="synth-lab", model=run2, iterations=12, device="cpu")
        )
        self.assertEqual(bench["iterations"], 12)
        self.assertGreater(bench["p95_ms"], 0.0)

        # DAgger uncertainty sampling
        dag = self.console.action(
            "dagger", dict(book="synth-lab", model=run2, limit=4)
        )
        self.assertGreaterEqual(dag["total"], 1)
        self.assertTrue(all("margin" in item for item in dag["items"]))

        # Plan/memory ablation
        abl = self.console.action("ablation", dict(book="synth-lab", steps=2, device="cpu"))
        self.assertEqual(abl["scope"], "local imitation only")
        self.assertEqual(abl["held_out_maps"], 2)
        self.assertIsNotNone(self.console.state("synth-lab")["ablation"])
