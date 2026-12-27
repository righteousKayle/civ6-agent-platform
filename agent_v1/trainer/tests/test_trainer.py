import math, runpy, unittest, tempfile
import torch
from torch import nn
from agent_v1.trainer.api import advantages, losses
from agent_v1.trainer.runner import digest, export, update


class Toy(nn.Module):
    def __init__(self):
        super().__init__()
        self.logits = nn.Parameter(torch.zeros(2, 3))
        self.v = nn.Parameter(torch.zeros(2))

    def forward(self, batch):
        return {"logits": self.logits, "value_logits": self.v}


def example(i):
    return dict(
        episode_id=str(i),
        step=0,
        source="student",
        model="p",
        mode="rollout",
        chosen_key=str(1 - i),
        logp=-math.log(2),
        value=0.5,
        done=True,
        outcome=float(i),
        next_value=0.0,
        delta_turns=0,
        weight=1.0,
        synthetic=True,
        input=dict(
            actions=dict(
                complete=True, items=[dict(key=str(j), legal=j != 2) for j in range(3)]
            )
        ),
    )


class Training(unittest.TestCase):
    def setUp(self):
        raw = runpy.run_path("docs/xiaowen-agent-v1/examples/batch.py")["tiny_batch"]()
        self.t = {k: torch.tensor(v) for k, v in raw.items()}
        self.out = {
            k: self.t.pop(k).requires_grad_() for k in ("logits", "value_logits")
        }
        self.parent = Toy()
        self.initial = digest(self.parent)
        self.rows = [example(0), example(1)]

    def update(self, **kw):
        return update(
            self.parent,
            {"legal": self.t["legal"]},
            self.t,
            objective="ppo",
            model_id="p",
            rows=self.rows,
            **kw
        )

    def test_bc(self):
        self.t["weight"] = torch.ones(2)
        loss = losses(self.out, self.t, objective="bc")["loss"]
        self.assertAlmostEqual(
            loss.item(), (math.log(2) + math.log1p(math.exp(-1))) / 2, places=6
        )
        loss.backward()
        self.assertTrue((self.out["logits"].grad[:, 2] == 0).all())
        self.assertAlmostEqual(
            losses(self.out, self.t, objective="value")["metrics"]["brier"], 0.25
        )

    def test_pair(self):
        for order in ([1, 0], [0, 1]):
            self.t["chosen_index"] = torch.tensor(order)
            self.t["other_index"] = 1 - self.t["chosen_index"]
            l = losses(self.out, self.t, objective="pair")["loss"]
            grad = torch.autograd.grad(l, self.out["logits"])[0]
            self.assertLess(grad[0, order[0]], 0.0)

    def test_gae(self):
        rows = [
            dict(
                example(1), value=v, next_value=nv, step=i, done=i == 2, delta_turns=dt
            )
            for i, (v, nv, dt) in enumerate(
                [(0.1, 0.2, 0), (0.2, 0.3, 1), (0.3, 0.0, 0)]
            )
        ]
        for x, y in zip(advantages(rows), [0.879, 0.779, 0.7]):
            self.assertAlmostEqual(x, y)
        with self.assertRaises(ValueError):
            advantages(rows[::-1])
        rows[1]["episode_id"] = "other"
        with self.assertRaises(ValueError):
            advantages(rows)
        with self.assertRaises(ValueError):
            advantages(rows[:1])

    def test_candidate(self):
        candidate, info = self.update()
        self.assertAlmostEqual(info["reports"][0]["ratio"], 1.0)
        self.assertNotEqual(digest(candidate), self.initial)
        self.assertEqual(digest(self.parent), self.initial)
        with tempfile.TemporaryDirectory() as folder:
            path = export(candidate, info, folder)
            self.assertTrue((path / "model.pt").exists())
            with self.assertRaises(FileExistsError):
                export(candidate, info, folder)

    def test_rollback(self):
        model, info = self.update(lr=0.5)
        self.assertIsNone(model)
        self.assertEqual(info["status"], "rolled_back")
        self.assertEqual(digest(self.parent), self.initial)

    def test_signal(self):
        self.rows[0]["outcome"] = 1.0
        self.assertEqual(self.update()[1]["reason"], "no_outcome_contrast")

    def test_invalid(self):
        for f, v in [
            ("source", "teacher"),
            ("source", "human"),
            ("mode", "branch"),
            ("model", "old"),
            ("logp", None),
            ("logp", -0.2),
            ("done", False),
            ("forced", True),
            ("intervention", True),
        ]:
            self.rows[0] = dict(example(0), **{f: v})
            with self.assertRaises(ValueError):
                self.update()
        self.rows[0] = example(0)
        self.rows[0]["input"]["actions"]["items"][1]["legal"] = False
        with self.assertRaises(ValueError):
            self.update()
        self.t["chosen_index"][0] = 2
        with self.assertRaises(ValueError):
            losses(self.out, self.t, objective="bc")
        self.t["chosen_index"][0] = 1
        self.out["logits"].data[0, 0] = torch.nan
        with self.assertRaises(ValueError):
            losses(self.out, self.t, objective="bc")

    def test_optional_labels(self):
        self.t.update(
            plan={"op": torch.tensor([-1, 2])},
            aux=torch.tensor([float("nan"), 1.0]),
            aux_mask=torch.tensor([False, True]),
        )
        self.out.update(plan={"op": torch.zeros(2, 4)}, aux=torch.zeros(2))
        result = losses(self.out, self.t, objective="bc")
        self.assertEqual(result["metrics"]["plan_op"], 1)
        self.assertTrue(torch.isfinite(result["loss"]))

    def test_configuration_is_part_of_model_identity(self):
        self.parent.config = {"memory": True}
        a = digest(self.parent)
        self.parent.config["memory"] = False
        self.assertNotEqual(digest(self.parent), a)
