import unittest, json
from pathlib import Path
from agent_v1.world.api import (
    encode,
    advance,
    QueryCache,
    restore,
    snapshot,
    empty_memory,
    make_actions,
)
from agent_v1.world.coverage import scenarios, audit


class WorldTest(unittest.TestCase):
    def setUp(self):
        self.e = json.loads(
            Path("docs/xiaowen-agent-v1/examples/turn.json").read_text()
        )
        self.i = self.e["input"]
        self.a = self.i["actions"]
        self.m = self.i["memory"]

    def test_audit(self):
        report = audit(scenarios())
        self.assertEqual(len(report), 10)
        for c in report.values():
            self.assertEqual((c["mapped"], c["missing"]), (10, 0))
        for e in scenarios():
            self.assertEqual(
                encode(e["input"])["plan_target_missing"],
                e["family"] == "plan_interruption",
            )
            advance(e["input"]["memory"], e)

    def test_invariance(self):
        old = encode(self.i)
        self.e["result"]["terminal"] = {"outcome": "won"}
        self.i["state"].update(seed=127, save="secret")
        self.i["state"]["entities"].append(
            dict(id="hidden", visible=False, values={"production": 123})
        )
        self.assertEqual(old, encode(self.i))
        self.i["state"]["entities"][0]["values"]["faith_pressure"] = 0
        self.assertNotEqual(old, encode(self.i))
        self.i["state"]["entities"][0]["as_of"] = 50
        with self.assertRaises(ValueError):
            encode(self.i)

    def test_actions(self):
        actions = [dict(self.a["items"][0], args={"item": str(i)}) for i in range(129)]
        self.i["actions"] = make_actions(self.a["obs_id"], actions, complete=True)
        enc = encode(self.i)
        self.assertEqual(len(enc["actions"]), 129)
        self.assertEqual(len(enc["states"][0]), 96)
        self.assertEqual(len(enc["actions"][0]), 64)
        self.i["actions"]["items"].reverse()
        self.assertEqual(enc["action_keys"], encode(self.i)["action_keys"][::-1])
        self.i["actions"]["items"].append(self.i["actions"]["items"][0])
        with self.assertRaises(ValueError):
            encode(self.i)

    def test_incomplete(self):
        self.a["items"] = []
        self.assertEqual(encode(self.i)["reason"], "no_legal_action")
        self.a["complete"] = False
        self.assertEqual(encode(self.i)["reason"], "incomplete_actions")

    def test_receipts(self):
        self.e["result"]["status"] = "queued"
        pending = advance(self.m, self.e)
        self.assertEqual(self.m["events"], pending["events"])
        self.assertIn("req-4", pending["pending"])
        self.e["result"]["status"] = "confirmed"
        done = advance(pending, self.e)
        self.assertEqual(advance(done, self.e), done)
        self.assertEqual(len(done["events"]), 2)
        self.assertFalse(done["pending"])
        saved = snapshot(done, episode="A", save="x")
        self.assertEqual(done, restore(saved, episode="A", save="x"))
        with self.assertRaises(ValueError):
            restore(saved, episode="B", save="x")
        self.assertFalse(empty_memory()["events"])

    def test_history(self):
        self.m["events"][0]["turn"] = 32
        self.assertEqual(len(advance(self.m, self.e)["events"]), 1)
        self.e["decision"]["key"] = "illegal"
        with self.assertRaises(ValueError):
            advance(self.m, self.e)

    def test_cache(self):
        q = QueryCache()
        calls = []
        a = dict(self.a["items"][0], verb="query")
        for obs in ("x", "x", "y"):
            q.read(obs, a, lambda i: calls.append(i))
        self.assertEqual(len(calls), 2)
        with self.assertRaises(ValueError):
            q.read("x", self.a["items"][0], print)

    def test_unrepresented_arguments(self):
        for i, a in enumerate(self.a["items"][:2]):
            a["args"] = {"unencoded": i}
        report = audit([self.e])["synthetic/other"]
        self.assertEqual(report["encoded_collisions"], 1)
        self.assertEqual(report["mapped"], 1)
