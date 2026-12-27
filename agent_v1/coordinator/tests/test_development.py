import tempfile
import unittest
from pathlib import Path
from agent_v1.coordinator.development import teaching, coach, bridge, train
from agent_v1.coordinator.development.store import Lessons
from agent_v1.coordinator.development.samples import question
from agent_v1.data.api import examples


class Native:
    def __init__(self):
        self.snapshot = dict(
            session="1:2",
            active=True,
            finished=False,
            turn=1,
            cities={},
            units={},
            research=None,
            available_research=["TECH_MINING", "TECH_POTTERY"],
        )
        self.writes = []
        self.timeout = False

    def inspect(self):
        return self.snapshot

    def check(self, snapshot, item, request_id):
        return dict(request_id=request_id, **bridge.request(item))

    def submit(self, payload):
        self.writes.append(payload)
        if self.timeout:
            raise ConnectionError("lost response")
        return "submitted"


class TeachingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "lessons"
        self.db = Lessons.create(self.root, synthetic=False)
        self.native = Native()
        self.row = bridge.capture(
            self.native.inspect(),
            "research",
            None,
            family="f",
            split="train",
            environment="env",
            episode_id="e",
        )
        self.q = self.db.add(self.row)
        self.answer = dict(
            choice=1,
            op="create",
            target=None,
            metric="science",
            window=8,
            expectation="观察科研进度",
            condition="科技完成",
        )
        self.proposal = coach.parse(self.row["input"], self.answer)
        self.db.annotate(
            self.q, dict(self.proposal, model="qwen", prompt_version=coach.VERSION)
        )

    def test_legal_response(self):
        for patch in (
            dict(choice=3),
            dict(choice=True),
            dict(target="enemy"),
            dict(op="keep"),
            dict(window=3),
        ):
            with self.assertRaises(ValueError):
                coach.parse(self.row["input"], dict(self.answer, **patch))
        with self.assertRaises(ValueError):
            self.db.add(question(0))
        with self.assertRaises(ValueError):
            self.db.add(dict(self.row, split="dev"))
        self.assertEqual(train.samples(self.db), [])

    def test_effect(self):
        teaching.submit(self.db, self.native, self.q, "teacher")
        self.assertEqual(
            teaching.reconcile(self.db, self.native, self.q)["status"], "pending"
        )
        self.native.snapshot["research"] = "TECH_MINING"
        event = teaching.reconcile(self.db, self.native, self.q)
        self.assertEqual(teaching.reconcile(self.db, self.native, self.q), event)
        self.assertEqual(len(examples([event], objective="bc", model="m")), 1)
        self.assertEqual(len(train.samples(self.db)), 1)
        self.assertEqual(len(self.native.writes), 1)

    def test_timeout(self):
        self.native.timeout = True
        with self.assertRaises(ConnectionError):
            teaching.submit(self.db, self.native, self.q, "teacher")
        reopened = Lessons(self.root)
        self.assertEqual(
            teaching.reconcile(reopened, self.native, self.q)["status"], "unknown"
        )
        with self.assertRaises(ValueError):
            teaching.submit(reopened, self.native, self.q, "teacher")
        self.assertEqual(len(self.native.writes), 1)
        self.assertEqual(teaching.confirmed(reopened), [])

    def test_stale(self):
        self.native.snapshot["turn"] = 2
        with self.assertRaises(ValueError):
            teaching.submit(self.db, self.native, self.q, "teacher")
        self.assertFalse(self.native.writes)

    def test_preflight(self):
        b = bridge.Bridge("http://127.0.0.1:8766/mcp")
        calls = []

        def call(name, params):
            calls.append(params)
            return dict(
                request_id=params["request_id"],
                status="ready" if params["check_only"] else "submitted",
            )

        b.call = call
        item = self.row["input"]["actions"]["items"][0]
        payload = b.check(self.native.snapshot, item, "r")
        self.assertEqual(b.submit(payload), "submitted")
        self.assertEqual([p["check_only"] for p in calls], [True, False])
        self.assertEqual(calls[0]["parameters"], {"item": "TECH_MINING"})

    def test_movement(self):
        from agent_v1.world.api import encode

        snap = self.native.snapshot
        snap.update(
            units={"3": dict(x=1, y=2, type="UNIT_WARRIOR", moves=2)},
            unit_move_options={"3": [dict(x=1, y=3), dict(x=2, y=2)]},
        )
        inp = bridge.observe(snap, "movement", 3)
        item = inp["actions"]["items"][0]
        self.assertEqual(bridge.request(item)["parameters"], dict(unit_id=3, x=1, y=3))
        self.assertEqual(encode(inp)["verb_index"], [15, 15])
        self.assertFalse(bridge.changed(snap, item))
        snap["units"]["3"]["y"] = 3
        self.assertTrue(bridge.changed(snap, item))

    def test_unit_choices_and_fog(self):
        from agent_v1.world.api import encode

        snap = self.native.snapshot
        snap.update(
            units={"3": dict(x=1, y=2, type="UNIT_SETTLER", moves=2)},
            unit_actions={"3": ["found_city", "skip_unit"]},
            unit_move_options={"3": [dict(x=1, y=3), dict(x=2, y=2)]},
            tiles=[dict(x=1, y=2, v=2), dict(x=2, y=2, v=1)],
        )
        inp = bridge.observe(snap, "unit", 3)
        self.assertEqual(len(inp["state"]["entities"]), 2)
        self.assertEqual(len(encode(inp)["actions"]), 4)
        found = next(i for i in inp["actions"]["items"] if i["verb"] == "found_city")
        self.assertEqual(bridge.request(found)["parameters"], dict(unit_id=3))
        snap["cities"]["4"] = dict(x=1, y=2)
        self.assertFalse(bridge.changed(snap, found))
        snap["units"].clear()
        self.assertTrue(bridge.changed(snap, found))
