import tempfile, unittest
from pathlib import Path
import torch
from agent_v1.data.demo import event
from agent_v1.data.testing import examples
from agent_v1.data.api import examples as production
from agent_v1.player.api import build_model, collate, decide
from agent_v1.world.api import encode, empty_memory
from agent_v1.trainer.runner import digest
from agent_v1.coordinator.pipeline import replay, shadow, fit, ablation, align
from agent_v1.coordinator.demo import demo, student_events

SMALL = dict(width=64, ff=128, layers=2)


class PipelineChecks(unittest.TestCase):
    def setUp(self):
        self.e = event()
        self.model = build_model(7, **SMALL)

    def test_end_to_end(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "demo"
            result = demo(output, config=SMALL)
            self.assertEqual(result["real_games"], 0)
            self.assertFalse(result["stable_changed"])
            self.assertTrue((output / "judge/report.html").is_file())
            for info in result["updates"].values():
                self.assertEqual(info["status"], "candidate")
            self.assertEqual(result["rollback"]["status"], "rolled_back")

    def test_unseen_outcomes(self):
        shadow_row = list(shadow(self.model, [self.e]))
        self.e["result"]["terminal"] = dict(
            outcome="won", evidence_id="later", victory_type="culture"
        )
        self.assertEqual(shadow_row, list(shadow(self.model, [self.e])))
        self.assertNotIn("result", shadow_row[0])
        self.assertEqual(
            replay(self.e)["memory_after_recorded_action"]["through_step"], 4
        )
        inp = self.e["input"]
        old = decide(self.model, encode(inp), sample=False, seed=7)
        inp["state"]["entities"].append(
            dict(id="enemy", visible=False, values={"science": 999})
        )
        self.assertEqual(old, decide(self.model, encode(inp), sample=False, seed=7))
        self.assertEqual(empty_memory()["events"], [])

    def test_held_out(self):
        with self.assertRaises(ValueError):
            ablation([self.e], config=SMALL)
        bad = event()
        bad["meta"]["split"] = "dev"
        with self.assertRaises(ValueError):
            ablation([self.e, bad], config=SMALL)
        bad["meta"]["split"] = "compare"
        with self.assertRaises(ValueError):
            list(shadow(self.model, [bad]))

    def test_training_channels(self):
        with self.assertRaises(ValueError):
            production([self.e], objective="bc", model="x")
        with self.assertRaises(ValueError):
            fit(self.model, [self.e], "ppo", synthetic=True)
        rows = examples([self.e], objective="bc", model="x")
        for key in ["bad", "a3"]:
            rows[0]["chosen_key"] = key
            with self.assertRaises(ValueError):
                align(rows, "bc")
        inp = self.e["input"]
        inp["actions"]["items"][1]["key"] = "a1"
        with self.assertRaises(ValueError):
            encode(inp)

    def test_policy_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            records = student_events(self.model, tmp)
        expected = digest(self.model)
        records[1]["decision"]["logp"] = -2.0
        with self.assertRaises(ValueError):
            fit(self.model, records, "ppo", synthetic=True)
        self.assertEqual(expected, digest(self.model))

    def test_batch_and_order(self):
        inp = self.e["input"]
        original = encode(inp)
        inp["actions"]["items"].reverse()
        reversed_row = encode(inp)
        inp["actions"]["items"] = [
            dict(
                inp["actions"]["items"][-1],
                key=str(i),
                args={"cost": i},
                legal=(i == 128),
            )
            for i in range(129)
        ]
        large = encode(inp)
        self.assertEqual(decide(self.model, large, sample=False, seed=7)["key"], "128")
        batch = collate([original, reversed_row, large])
        probs = self.model(batch)["logits"].exp()
        torch.testing.assert_close(probs[0, :3], probs[1, :3].flip(0))
        torch.testing.assert_close(probs.sum(1), torch.ones(3))

    def test_forecasts_use_only_measured_turns(self):
        from agent_v1.coordinator.forecast import observations

        rows = []
        for turn, episode in [(1, "ep"), (11, "ep"), (21, "other"), (42, "ep")]:
            rows.append(
                dict(
                    map_family="a",
                    episode_id=episode,
                    model="p",
                    input=dict(
                        state=dict(
                            turn=turn, values=dict(science=turn, cities_lost_total=turn)
                        )
                    ),
                )
            )
        tensor = observations(rows)
        self.assertEqual(float(tensor["aux"][0, 0, 1]), 11.0)
        self.assertEqual(float(tensor["aux"][0, 0, 4]), 1.0)
        self.assertFalse(tensor["aux_mask"][0, 1:].any())
        self.assertFalse(tensor["aux_mask"][0, 0, 2])

    def test_pre_registered_trace(self):
        from agent_v1.coordinator.trace import trace_check
        import json

        with tempfile.TemporaryDirectory() as folder:
            trace_check(self.model, folder)
            records = list(
                map(json.loads, (Path(folder) / "trace.jsonl").read_text().splitlines())
            )
            audit = json.loads((Path(folder) / "trace-audit.json").read_text())
            self.assertEqual(
                [r["result"]["terminal"]["evidence_id"] for r in records],
                audit["report"]["metrics"]["evidence"],
            )
            self.assertTrue(audit["report"]["synthetic"])
            self.assertEqual(audit["report"]["metrics"]["wins"], 0)
