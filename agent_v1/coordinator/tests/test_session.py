import tempfile, unittest
from pathlib import Path
from agent_v1.data.demo import event
from agent_v1.player.api import build_model, decide
from agent_v1.coordinator.session import Session, FakeGame, exclusive


class SessionChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "session.json"
        self.e = event()
        self.e["meta"]["mode"] = "rollout"
        self.g = FakeGame(self.e["input"])
        self.m = build_model(7, width=32, ff=64, layers=1)

    def session(self, save="save", budget=10):
        return Session(
            self.path,
            meta=self.e["meta"],
            memory=self.e["input"]["memory"],
            save=save,
            budget=budget,
        )

    def test_recover_without_resubmit(self):
        s = self.session(budget=4)
        self.g.fail_after = True
        with self.assertRaises(ConnectionError):
            s.tick(self.g, self.m)
        with self.assertRaises(ValueError):
            self.session("wrong-save")
        self.g.status = "queued"
        recovered = self.session()
        self.assertEqual(recovered.state["remaining"], 3)
        queued = recovered.tick(self.g, self.m)
        self.assertIsNone(recovered.state["last_confirmed"])
        self.g.status = "confirmed"
        again = self.session()
        result = again.tick(self.g, self.m)
        self.assertEqual(result["result"]["request_id"], queued["result"]["request_id"])
        self.assertEqual(self.g.submissions, [again.state["last_confirmed"]])
        self.assertEqual(again.tick(self.g, self.m)["reason"], "already_processed")
        self.assertEqual(
            self.session().tick(self.g, self.m)["reason"], "budget_exhausted"
        )
        self.assertEqual(len(self.g.submissions), 1)

    def test_pending_at_terminal(self):
        s = self.session()
        self.g.status = "unknown"
        self.g.terminal = dict(outcome="lost", evidence_id="t", victory_type="culture")
        result = s.tick(self.g, self.m)
        self.assertEqual(result["result"]["status"], "unknown")
        self.assertEqual(s.tick(self.g, self.m)["status"], "terminal")
        self.assertTrue(s.state["pending"])
        self.assertIsNone(s.state["last_confirmed"])

    def test_no_candidates(self):
        s = self.session()
        self.g.visible["actions"]["items"] = []
        self.assertEqual(s.tick(self.g, self.m)["reason"], "no_legal_action")
        self.g.visible["actions"]["complete"] = False
        self.assertEqual(s.tick(self.g, self.m)["reason"], "incomplete_actions")
        self.assertFalse(self.g.submissions)

    def test_before_commit(self):
        def mutate(*args, **kw):
            self.g.visible["state"]["turn"] += 1
            return decide(*args, **kw)

        self.assertEqual(
            self.session().tick(self.g, self.m, policy=mutate)["reason"],
            "stale_observation",
        )
        self.assertFalse(self.g.submissions)

    def test_no_teacher(self):
        with self.assertRaises(ValueError):
            self.session().tick(
                self.g, self.m, policy=lambda *a, **k: self.e["decision"]
            )
        self.assertFalse(self.g.submissions)

    def test_query(self):
        self.g.visible["actions"]["items"] = self.g.visible["actions"]["items"][:1]
        self.g.visible["actions"]["items"][0]["verb"] = "query"
        s = self.session()
        for _ in range(2):
            self.assertEqual(s.tick(self.g, self.m)["status"], "query")
        self.assertEqual(self.g.queries, 1)
        self.assertFalse(self.g.submissions)

    def test_receipt_mismatch(self):
        s = self.session()
        self.g.status = "queued"
        s.tick(self.g, self.m)
        old = self.g.receipt
        self.g.receipt = lambda e: dict(old(e), request_id="wrong")
        with self.assertRaises(ValueError):
            s.tick(self.g, self.m)
        self.assertTrue(self.session().state["pending"])

    def test_ownership(self):
        s = self.session()
        stale = self.session()
        s.tick(self.g, self.m)
        with self.assertRaises(ValueError):
            stale.tick(self.g, self.m)
        with exclusive(self.path.parent, "offline-test"):
            with self.assertRaises(BlockingIOError):
                s.tick(self.g, self.m)
        with self.assertRaises(ValueError):
            s.tick(object(), self.m)
