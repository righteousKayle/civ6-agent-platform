"""Exercise the web adapter with a temporary V1 database and a scripted MCP bridge."""

import tempfile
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
        self.root = Path(tmp.name)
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
        qid = self.console.action("capture", self.body)["qid"]
        body = dict(self.body, qid=qid)
        self.console.action("teach", body)
        row = self.console.state(body["book"])["records"][0]
        self.assertIn("teacher", row["proposals"])
        self.assertNotIn("session", row)
        self.assertIsNone(row["receipt"])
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
        self.assertEqual(self.console.state("development-01")["records"], [])
