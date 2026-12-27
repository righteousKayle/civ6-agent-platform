import unittest, tempfile
from pathlib import Path
from copy import deepcopy
from agent_v1.data import api, testing
from agent_v1.data.teacher import packet, feedback
from agent_v1.data.dataset import write_jsonl, read_jsonl, annotations, deduplicate
from agent_v1.data.demo import fixtures, event


def select(items, name="ppo", model="fixture-only"):
    return testing.examples(items, objective=name, model=model)


class TestData(unittest.TestCase):
    def test_channels(self):
        for name, n in [("bc", 1), ("value", 2), ("pair", 1), ("ppo", 2)]:
            rows = select(fixtures(), name)
            self.assertEqual(len(rows), n)
            self.assertTrue(all(r["synthetic"] for r in rows))
            with self.assertRaises(ValueError):
                api.examples(fixtures(), objective=name, model="x")

    def test_pair(self):
        a, b = fixtures()[1:3]
        self.assertEqual(select([a, b], "pair")[0]["chosen_key"], "a1")
        for field, val in [
            ("save_id", "other"),
            ("continuation_model", "other"),
            ("arm", "A"),
        ]:
            bad = deepcopy(b)
            bad["meta"][field] = val
            self.assertFalse(select([bad, a], "pair"))
        b["result"]["recovered"] = True
        self.assertFalse(select([a, b], "pair"))
        b["result"]["recovered"] = False
        b["result"]["terminal"]["outcome"] = "won"
        self.assertFalse(select([a, b], "pair"))

    def test_reject_ppo(self):
        w = fixtures()[3]
        self.assertFalse(select([event()]))
        self.assertFalse(select([w], model="old"))
        for section, field, value in [
            ("decision", "source", "teacher"),
            ("decision", "logp", None),
            ("result", "status", "unknown"),
            ("result", "terminal", None),
            ("result", "intervention", True),
            ("meta", "mode", "branch"),
            ("result", "key", "a3"),
        ]:
            bad = deepcopy(w)
            bad[section][field] = value
            self.assertFalse(select([bad]))
        self.assertFalse(select([w, w]))

    def test_episode(self):
        w = fixtures()[3]
        start = deepcopy(w)
        start["meta"]["step"] = 3
        start["input"]["memory"]["through_step"] = 2
        start["input"]["memory"]["events"] = []
        start["result"].update(terminal=None, request_id="r0")
        w["meta"]["episode_start"] = False
        rows = select([start, w])
        self.assertEqual([r["done"] for r in rows], [False, True])
        self.assertEqual(sum(r["weight"] for r in rows), 1)
        self.assertFalse(select([w, start]))

    def test_leak(self):
        e = event()
        e["input"]["state"]["outcome"] = "won"
        self.assertFalse(select([e], "bc"))
        with self.assertRaises(ValueError):
            packet(e["input"])
        e = event()
        e["input"]["state"]["entities"][0]["visible"] = False
        self.assertTrue(api.validate_event(e))

    def test_map_split(self):
        e = event()
        bad = deepcopy(e)
        bad["meta"]["split"] = "exam"
        with self.assertRaises(ValueError):
            api.partition([e, bad])
        self.assertFalse(select([bad], "bc"))

    def test_annotation(self):
        inp = event()["input"]
        self.assertEqual(len(packet(inp)["input"]["actions"]["items"]), 2)
        a = dict(key="a1", condition="x", expectation="y", plan=None)
        self.assertEqual(feedback(inp, a, source="teacher")["kind"], "proposal")
        self.assertEqual(
            feedback(inp, "x", source="human", after=True)["kind"], "hypothesis"
        )
        with self.assertRaises(ValueError):
            feedback(inp, {"key": "a3"}, source="human")
        self.assertFalse(select([event()], "ppo"))

    def test_jsonl(self):
        with tempfile.TemporaryDirectory() as root:
            p = Path(root) / "items"
            write_jsonl(p, fixtures())
            rows = read_jsonl(p)
            self.assertEqual(deduplicate(rows + rows), fixtures())
            self.assertEqual(
                annotations(rows, count=2, seed=1), annotations(rows, count=2, seed=1)
            )

    def test_missing_prefix_and_disguised_actions(self):
        for flags in [
            dict(episode_start=False),
            dict(forced=True),
            dict(teacher_calls=1),
            dict(rule_actions=1),
        ]:
            w = fixtures()[3]
            w["meta"].update(flags)
            self.assertFalse(select([w]))
            self.assertFalse(select([w], "value"))

    def test_future_plan(self):
        inp = event()["input"]
        inp["memory"]["plan"] = dict(turn=41, review_turn=48)
        with self.assertRaises(ValueError):
            packet(inp)
        inp["memory"]["plan"]["turn"] = 40
        self.assertIn("input", packet(inp))
