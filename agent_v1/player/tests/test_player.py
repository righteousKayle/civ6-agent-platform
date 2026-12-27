import tempfile, runpy, unittest
import torch
from agent_v1.player.api import build_model, collate, decide, load, save

encoded = runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")["encoded"]


class PlayerTest(unittest.TestCase):
    def setUp(self):
        self.model = build_model(2, width=32, layers=1, ff=64)
        self.r = encoded()

    def test_hierarchy(self):
        r = encoded(5)
        r.update(actor_index=[1, 1, 0, 1, 3], verb_index=[1, 1, 2, 3, 1])
        for p in self.model.parameters():
            p.data.zero_()
        out = self.model(collate([r]))["logits"].exp()[0]
        torch.testing.assert_close(out, torch.tensor([0.125, 0.125, 0.0, 0.25, 0.5]))
        self.assertEqual(decide(self.model, r, sample=False, seed=0)["key"], "a5")

    def test_permutation_padding(self):
        before = self.model(collate([self.r]))["logits"][0]
        r = encoded()
        big = encoded(129)
        big["states"].append([0.0] * 96)
        big["entity_ids"].append(None)
        for f in ("legal", "actions", "actor_index", "verb_index", "action_keys"):
            r[f].reverse()
        after = self.model(collate([r, big]))["logits"][0]
        self.assertTrue((after[3:] == -torch.inf).all())
        torch.testing.assert_close(before, after[:3].flip(0))

    def test_legality(self):
        r = encoded(129)
        r["legal"] = [False] * 128 + [True]
        d = decide(self.model, r, sample=True, seed=0)
        self.assertEqual((d["key"], d["logp"]), ("a129", 0.0))
        r["legal"][-1] = False
        self.assertEqual(
            decide(self.model, r, sample=False, seed=0)["status"], "refresh"
        )
        with self.assertRaises(ValueError):
            collate([r])

    def test_replay(self):
        with tempfile.TemporaryDirectory() as root:
            save(self.model, root + "/model.pt")
            restored = load(root + "/model.pt")
        self.r.update(plan_target_missing=True)
        d = decide(restored, self.r, sample=True, seed=7)
        self.assertNotEqual(d["plan"]["op"], "keep")
        self.assertEqual(d, decide(self.model, self.r, sample=True, seed=7))
        self.assertNotEqual(d["key"], "a3")
        self.assertIsNone(decide(self.model, self.r, sample=False, seed=7)["logp"])

    def test_gradients(self):
        batch = collate([self.r, encoded(129)])
        out = self.model(batch)
        (-out["logits"][:, 0].mean()).backward()
        for p in self.model.parameters():
            if p.grad is not None:
                self.assertTrue(torch.isfinite(p.grad).all())
        self.assertGreater(self.model.plan.weight.grad.norm().item(), 0)

    def test_memory_ablation(self):
        model = build_model(3, width=32, layers=1, ff=64, plan=False, memory=False)
        self.r["memory_mask"] = [False, False, False, True]
        d = decide(model, self.r, sample=False, seed=3)
        self.assertIsNone(d["plan"])
        self.r["states"][3] = [10.0] * 96
        self.r["states"][1][-2:] = [1.0, 1.0]
        self.assertEqual(d, decide(model, self.r, sample=False, seed=3))

    def test_high_actor(self):
        self.r["actor_index"] = [3, 3, 0]
        self.assertEqual(self.model(collate([self.r]))["logits"].shape, (1, 3))
