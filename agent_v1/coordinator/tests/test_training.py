"""Unit tests for agent_v1.coordinator.training."""

from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest

import torch

from agent_v1.coordinator.development.store import Lessons
from agent_v1.coordinator.training import (
    BranchScheduler,
    PPOLoop,
    benchmark_inference,
    calibrate_value,
    resolve_device,
    train_bc,
    train_objective,
)
from agent_v1.data.demo import event as demo_event, fixtures
from agent_v1.data.testing import select as synthetic_select
from agent_v1.player.api import build_model, decide, load
from agent_v1.trainer.runner import digest, export
from agent_v1.web.console import Console
from agent_v1.world.api import encode

SMALL = dict(width=64, heads=4, layers=2, ff=128)


def _make_bc_row(
    *,
    episode_id="ep-1",
    map_family="fam-1",
    step=0,
    turn=10,
    population=4,
    chosen_key="a2",
    synthetic=True,
    split="train",
):
    e = demo_event(episode_id, "demo", chosen_key)
    e["meta"].update(
        map_family=map_family,
        step=step,
        synthetic=synthetic,
        split=split,
    )
    e["input"]["state"]["turn"] = turn
    e["input"]["state"]["obs_id"] = f"obs-{episode_id}-{step}"
    e["input"]["actions"]["obs_id"] = f"obs-{episode_id}-{step}"
    e["input"]["memory"]["through_step"] = step - 1
    e["input"]["memory"]["events"] = []
    e["input"]["state"]["entities"][0]["as_of"] = turn
    e["input"]["state"]["entities"][0]["values"]["population"] = population
    e["input"]["state"]["entities"][1]["as_of"] = turn
    e["decision"]["obs_id"] = f"obs-{episode_id}-{step}"
    e["decision"]["plan"] = dict(
        id=f"plan-{episode_id}-{step}",
        op="create",
        target="city:7",
        metric="production_finished",
        review_turn=turn + 8,
    )
    e["result"]["obs_id"] = f"obs-{episode_id}-{step}"
    e["result"]["request_id"] = f"req-{episode_id}-{step}"
    return dict(
        input=e["input"],
        chosen_key=chosen_key,
        plan=e["decision"]["plan"],
        map_family=map_family,
        episode_id=episode_id,
        step=step,
        split=split,
        synthetic=synthetic,
        source="teacher",
        weight=1.0,
    )


def _make_rollout_episode(
    model,
    *,
    episode_id,
    map_family,
    outcome,
    split="train",
    turns=(1, 11, 21, 41),
    population_base=4,
    seed_offset=0,
    synthetic=True,
):
    model_id = digest(model)
    events = []
    for idx, turn in enumerate(turns):
        e = demo_event(episode_id, "rollout", "a1")
        e["meta"].update(
            episode_id=episode_id,
            map_family=map_family,
            split=split,
            mode="rollout",
            model=model_id,
            step=idx,
            synthetic=synthetic,
        )
        if idx == 0:
            e["meta"]["episode_start"] = True
        else:
            e["meta"].pop("episode_start", None)

        obs_id = f"obs-{episode_id}-{idx}"
        scale = 4.0 if outcome == "won" else 0.5
        e["input"]["state"]["obs_id"] = obs_id
        e["input"]["state"]["turn"] = turn
        e["input"]["state"]["values"] = dict(
            city_count=int(1 + idx * (2 if outcome == "won" else 0)),
            science=round((2.0 + 1.5 * idx) * scale, 2),
            culture=round((1.5 + 1.0 * idx) * scale, 2),
            gold=round((4.0 + 2.0 * idx) * scale, 2),
            cities_lost_total=1 if (outcome == "lost" and idx >= 2) else 0,
            rival_progress=0.1 + (0.05 if outcome == "won" else 0.25) * idx,
        )
        e["input"]["state"]["entities"][0]["as_of"] = turn
        e["input"]["state"]["entities"][0]["values"]["population"] = (
            population_base + idx
        )
        e["input"]["state"]["entities"][0]["values"]["production"] = (
            20.0 if outcome == "won" else 2.0
        )
        e["input"]["state"]["entities"][1]["as_of"] = turn
        e["input"]["actions"]["obs_id"] = obs_id
        e["input"]["memory"] = dict(through_step=idx - 1, events=[], plan=None)

        enc = encode(e["input"])
        decision = decide(model, enc, sample=True, seed=100 + seed_offset + idx)
        e["decision"] = dict(
            obs_id=obs_id,
            key=decision["key"],
            source="student",
            plan=decision["plan"],
            logp=decision["logp"],
            value=decision["value"],
        )
        is_last = idx == len(turns) - 1
        e["result"] = dict(
            obs_id=obs_id,
            key=decision["key"],
            request_id=f"req-{episode_id}-{idx}",
            status="confirmed",
            after_obs_id=f"{obs_id}-after",
            evidence={"confirmed_key": decision["key"]},
            terminal=(
                dict(
                    outcome=outcome,
                    victory_type="science",
                    evidence_id=f"term-{episode_id}",
                )
                if is_last
                else None
            ),
            intervention=False,
            recovered=False,
        )
        events.append(e)
    return events


def _make_branch_arm(
    point,
    *,
    arm,
    action_key,
    save_id,
    continuation_model,
    pair_id,
    outcome,
    episode_suffix="",
    intervention=False,
    recovered=False,
    completed=True,
    synthetic=True,
):
    ep_id = f"{pair_id}-{arm}{episode_suffix}"
    first_input = deepcopy(point["input"])
    step0 = point["step"]
    e0 = demo_event(ep_id, "branch", action_key, outcome=None)
    e0["meta"].update(
        episode_id=ep_id,
        map_family=point["map_family"],
        environment=point["environment"],
        split="train",
        mode="branch",
        model=continuation_model,
        step=step0,
        synthetic=synthetic,
        pair_id=pair_id,
        save_id=save_id,
        arm=arm,
        continuation_model=continuation_model,
    )
    e0["input"] = first_input
    obs0 = first_input["state"]["obs_id"]
    e0["decision"] = dict(
        obs_id=obs0,
        key=action_key,
        source="branch",
        plan=None,
        logp=None,
        value=None,
    )
    e0["result"] = dict(
        obs_id=obs0,
        key=action_key,
        request_id=f"req-{ep_id}-0",
        status="confirmed",
        after_obs_id=f"{obs0}-after",
        evidence={"confirmed_key": action_key},
        terminal=None,
        intervention=intervention,
        recovered=recovered,
    )

    step1 = step0 + 1
    e1 = deepcopy(e0)
    obs1 = f"obs-{ep_id}-1"
    turn1 = first_input["state"]["turn"] + 2
    e1["meta"]["step"] = step1
    e1["input"]["state"]["obs_id"] = obs1
    e1["input"]["state"]["turn"] = turn1
    for ent in e1["input"]["state"]["entities"]:
        ent["as_of"] = turn1
    e1["input"]["actions"]["obs_id"] = obs1
    e1["input"]["memory"] = dict(through_step=step0, events=[], plan=None)
    e1["decision"] = dict(
        obs_id=obs1,
        key="a1",
        source="student",
        plan=None,
        logp=-0.5,
        value=0.5,
    )
    e1["result"] = dict(
        obs_id=obs1,
        key="a1",
        request_id=f"req-{ep_id}-1",
        status="confirmed",
        after_obs_id=f"{obs1}-after",
        evidence={"confirmed_key": "a1"},
        terminal=(
            dict(
                outcome=outcome,
                victory_type="science",
                evidence_id=f"term-{ep_id}",
            )
            if completed
            else None
        ),
        intervention=False,
        recovered=False,
    )
    return [e0, e1]


class TrainingTests(unittest.TestCase):
    def test_resolve_device(self):
        dev, use_bf16 = resolve_device("cpu", bf16=False)
        self.assertEqual(dev, torch.device("cpu"))
        self.assertFalse(use_bf16)

        auto_dev, auto_bf16 = resolve_device("auto", bf16=True)
        if not torch.cuda.is_available():
            self.assertEqual(auto_dev, torch.device("cpu"))
            self.assertFalse(auto_bf16)
            with self.assertRaises(RuntimeError):
                resolve_device("cuda")
        with self.assertRaises(ValueError):
            resolve_device("tpu")

    def test_train_bc_from_scratch_and_resume_and_channel_mismatch(self):
        train_rows = [
            _make_bc_row(
                episode_id=f"tr-{i}",
                map_family=f"fam-tr-{i % 2}",
                step=i,
                turn=10 + i,
                population=2 + i,
                chosen_key="a2" if i % 2 == 0 else "a1",
                synthetic=True,
                split="train",
            )
            for i in range(6)
        ]
        dev_rows = [
            _make_bc_row(
                episode_id=f"dv-{i}",
                map_family="fam-dev",
                step=i,
                turn=20 + i,
                population=2 + i,
                chosen_key="a2" if i % 2 == 0 else "a1",
                synthetic=True,
                split="dev",
            )
            for i in range(2)
        ]

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lab = Lessons.create(root / "synthetic-book", synthetic=True)
            run1_dir = root / "bc-run-1"
            r1 = train_bc(
                train_rows,
                run1_dir,
                steps=10,
                batch_size=4,
                lr=3e-3,
                seed=7,
                device="cpu",
                bf16=False,
                synthetic=True,
                book=lab.root.name,
                dev_rows=dev_rows,
                plan_labels=True,
                config=SMALL,
            )
            self.assertEqual(r1["status"], "candidate")
            self.assertEqual(r1["objective"], "bc")
            self.assertEqual(len(r1["history"]), 10)
            self.assertIsNone(r1["parent_path"])
            self.assertEqual(r1["initial"], r1["parent_digest"])
            self.assertNotEqual(r1["candidate_digest"], r1["parent_digest"])
            self.assertLess(r1["history"][-1]["loss"], r1["history"][0]["loss"])
            self.assertLess(r1["train_after"]["nll"], r1["train_before"]["nll"])
            self.assertIsNotNone(r1["dev_before"])
            self.assertIsNotNone(r1["dev_after"])
            for step_info in r1["history"]:
                for key in ("loss", "kl", "grad_norm", "changed", "plan_op", "plan_metric"):
                    self.assertIn(key, step_info)

            # Verify reload digest equality and Console.reports() compatibility.
            ckpt1 = Path(r1["checkpoint_path"])
            self.assertTrue(ckpt1.is_file())
            self.assertEqual(digest(load(ckpt1)), r1["candidate_digest"])
            self.assertTrue((run1_dir / "report.json").is_file())
            console = Console(root, bridge=None, coach=None)
            reports = console.reports(lab)
            self.assertIn("bc-run-1", reports)
            self.assertEqual(
                reports["bc-run-1"]["candidate_digest"], r1["candidate_digest"]
            )

            # Resume from exported parent checkpoint and verify parent_digest chaining.
            run2_dir = root / "bc-run-2"
            r2 = train_bc(
                train_rows,
                run2_dir,
                parent_path=ckpt1,
                steps=6,
                batch_size=4,
                lr=1e-3,
                seed=11,
                device="cpu",
                synthetic=True,
                book=lab.root.name,
                dev_rows=dev_rows,
                plan_labels=True,
            )
            self.assertEqual(r2["parent_digest"], r1["candidate_digest"])
            self.assertEqual(r2["initial"], r1["candidate_digest"])
            self.assertEqual(r2["parent_path"], str(ckpt1))
            self.assertNotEqual(r2["candidate_digest"], r2["parent_digest"])
            # Original parent checkpoint on disk must remain untouched.
            self.assertEqual(digest(load(ckpt1)), r1["candidate_digest"])
            self.assertEqual(digest(load(r2["checkpoint_path"])), r2["candidate_digest"])

            # Resume from run directory (not only model.pt) and verify chaining.
            run3_dir = root / "bc-run-3"
            r3 = train_bc(
                train_rows,
                run3_dir,
                parent_path=run2_dir,
                steps=2,
                batch_size=4,
                lr=5e-4,
                seed=13,
                synthetic=True,
                book=lab.root.name,
            )
            self.assertEqual(r3["parent_digest"], r2["candidate_digest"])

            # Channel mismatch: synthetic=True parent checkpoint cannot resume under synthetic=False.
            prod_rows = [dict(r, synthetic=False) for r in train_rows]
            with self.assertRaises(ValueError):
                train_bc(
                    prod_rows,
                    root / "bc-bad-channel",
                    parent_path=ckpt1,
                    steps=2,
                    synthetic=False,
                )

            # Channel mismatch: synthetic=True rows rejected when synthetic=False.
            with self.assertRaises(ValueError):
                train_bc(
                    train_rows,
                    root / "bc-bad-rows",
                    steps=2,
                    synthetic=False,
                    config=SMALL,
                )

    def test_train_objective_value_pair_ppo_and_guards(self):
        parent = build_model(7, **SMALL)
        parent_digest = digest(parent)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent_dir = export(
                parent,
                dict(
                    status="candidate",
                    candidate_digest=parent_digest,
                    synthetic=True,
                ),
                root / "init",
            )
            parent_ckpt = parent_dir / "model.pt"

            # 1) Value objective on multi-step student rollouts with 10/20/40-turn values.
            ep_win = _make_rollout_episode(
                parent,
                episode_id="roll-win",
                map_family="fam-w",
                outcome="won",
                turns=(1, 11, 21, 41),
                population_base=10,
                seed_offset=1,
            )
            ep_loss = _make_rollout_episode(
                parent,
                episode_id="roll-loss",
                map_family="fam-l",
                outcome="lost",
                turns=(1, 11, 21, 41),
                population_base=2,
                seed_offset=20,
            )
            rollouts = ep_win + ep_loss

            val_report = train_objective(
                rollouts,
                root / "val-run",
                objective="value",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=4,
                lr=1e-3,
                seed=7,
                synthetic=True,
            )
            self.assertEqual(val_report["status"], "candidate")
            self.assertEqual(val_report["parent_digest"], parent_digest)
            self.assertNotEqual(val_report["candidate_digest"], parent_digest)
            self.assertTrue((root / "val-run" / "report.json").is_file())
            self.assertGreater(
                sum(step.get("observations", 0) for step in val_report["history"]), 0
            )
            self.assertEqual(
                digest(load(val_report["checkpoint_path"])),
                val_report["candidate_digest"],
            )

            # 2) Pair objective on contrasting branches.
            branches = fixtures()[1:3]
            pair_report = train_objective(
                branches,
                root / "pair-run",
                objective="pair",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=2,
                lr=1e-3,
                seed=7,
                synthetic=True,
            )
            self.assertEqual(pair_report["status"], "candidate")
            self.assertEqual(pair_report["parent_digest"], parent_digest)
            self.assertNotEqual(pair_report["candidate_digest"], parent_digest)
            self.assertTrue((root / "pair-run" / "report.json").is_file())

            # 3) PPO objective with outcome contrast and mini-batches.
            ppo_report = train_objective(
                rollouts,
                root / "ppo-run",
                objective="ppo",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=4,
                lr=3e-5,
                kl_limit=0.015,
                seed=7,
                synthetic=True,
            )
            self.assertEqual(ppo_report["status"], "candidate")
            self.assertAlmostEqual(ppo_report["history"][0]["ratio"], 1.0, places=5)
            self.assertTrue(
                all(h["kl"] <= 0.015 for h in ppo_report["history"])
            )
            self.assertEqual(
                digest(load(ppo_report["checkpoint_path"])),
                ppo_report["candidate_digest"],
            )

            # 4) PPO rollback when lr is huge: no candidate exported.
            rollback_dir = root / "ppo-rollback"
            rb_report = train_objective(
                rollouts,
                rollback_dir,
                objective="ppo",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=8,
                lr=0.5,
                kl_limit=0.015,
                seed=7,
                synthetic=True,
            )
            self.assertEqual(rb_report["status"], "rolled_back")
            self.assertEqual(rb_report["reason"], "kl_limit")
            self.assertIsNone(rb_report["candidate_digest"])
            self.assertFalse(rollback_dir.exists())
            self.assertEqual(digest(load(parent_ckpt)), parent_digest)

            # 5) PPO skipped on no_outcome_contrast (all losses).
            ep_loss_2 = _make_rollout_episode(
                parent,
                episode_id="roll-loss-2",
                map_family="fam-l2",
                outcome="lost",
                turns=(1, 11),
                population_base=3,
                seed_offset=40,
            )
            skip_dir = root / "ppo-skip"
            skip_report = train_objective(
                ep_loss + ep_loss_2,
                skip_dir,
                objective="ppo",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=4,
                lr=3e-5,
                synthetic=True,
            )
            self.assertEqual(skip_report["status"], "skipped")
            self.assertEqual(skip_report["reason"], "no_outcome_contrast")
            self.assertIsNone(skip_report["candidate_digest"])
            self.assertFalse(skip_dir.exists())

            # 6) BC objective through train_objective.
            bc_ev = demo_event("bc-ev", "demo", "a2")
            bc_obj_report = train_objective(
                [bc_ev],
                root / "bc-obj",
                objective="bc",
                parent_path=parent_ckpt,
                epochs=2,
                batch_size=2,
                lr=1e-3,
                synthetic=True,
            )
            self.assertEqual(bc_obj_report["status"], "candidate")
            self.assertEqual(bc_obj_report["parent_digest"], parent_digest)
            self.assertTrue((root / "bc-obj" / "report.json").is_file())

            # 7) Tampered PPO logp raises ValueError and never mutates parent.
            tampered = deepcopy(rollouts)
            tampered[0]["decision"]["logp"] = -3.5
            with self.assertRaises(ValueError):
                train_objective(
                    tampered,
                    root / "ppo-tampered",
                    objective="ppo",
                    parent_path=parent_ckpt,
                    synthetic=True,
                )
            self.assertEqual(digest(load(parent_ckpt)), parent_digest)

            # 8) Strict production channel rejects synthetic events.
            with self.assertRaises(ValueError):
                train_objective(
                    rollouts,
                    root / "prod-leak",
                    objective="ppo",
                    synthetic=False,
                    config=SMALL,
                )

    def test_calibrate_value_single_class_and_mixed_class(self):
        model = build_model(7, **SMALL)

        train_win = _make_rollout_episode(
            model,
            episode_id="tr-w",
            map_family="fam-tr-w",
            outcome="won",
            split="train",
            turns=(1, 11, 21, 41),
            population_base=20,
            seed_offset=1,
        )
        train_loss = _make_rollout_episode(
            model,
            episode_id="tr-l",
            map_family="fam-tr-l",
            outcome="lost",
            split="train",
            turns=(1, 11, 21, 41),
            population_base=1,
            seed_offset=10,
        )
        dev_win = _make_rollout_episode(
            model,
            episode_id="dv-w",
            map_family="fam-dv-w",
            outcome="won",
            split="dev",
            turns=(1, 11, 21, 41),
            population_base=20,
            seed_offset=20,
        )
        dev_loss = _make_rollout_episode(
            model,
            episode_id="dv-l",
            map_family="fam-dv-l",
            outcome="lost",
            split="dev",
            turns=(1, 11, 21, 41),
            population_base=1,
            seed_offset=30,
        )

        # Single-class dev set must report calibrated=False with single_outcome_class.
        single = calibrate_value(model, train_win + train_loss + dev_win, synthetic=True)
        self.assertFalse(single["calibrated"])
        self.assertEqual(single["reason"], "single_outcome_class")
        self.assertEqual(len(single["reliability_bins"]), 5)
        self.assertEqual(single["dev_wins"], 1)
        self.assertEqual(single["dev_losses"], 0)

        # Mixed-class dev set with unequal episode lengths: verify equal episode weighting.
        dev_loss_short = _make_rollout_episode(
            model,
            episode_id="dv-l-short",
            map_family="fam-dv-ls",
            outcome="lost",
            split="dev",
            turns=(1,),
            population_base=1,
            seed_offset=35,
        )
        unequal = calibrate_value(
            model, train_win + train_loss + dev_win + dev_loss_short, synthetic=True
        )
        # Equal episode weight: 1 win (4 steps) + 1 loss (1 step) -> dev_win_rate=0.5, baseline Brier=0.25.
        self.assertEqual(unequal["dev_steps"], 5)
        self.assertAlmostEqual(unequal["dev_win_rate"], 0.5, places=6)
        self.assertAlmostEqual(unequal["brier_baseline"], 0.25, places=6)
        self.assertAlmostEqual(
            sum(b["weight"] for b in unequal["reliability_bins"]), 1.0, places=6
        )

        # Mixed-class dev set: verify Brier metrics, reliability bins, and 10/20/40 forecasts.
        mixed = calibrate_value(
            model, train_win + train_loss + dev_win + dev_loss, synthetic=True
        )
        self.assertEqual(mixed["dev_wins"], 1)
        self.assertEqual(mixed["dev_losses"], 1)
        self.assertAlmostEqual(mixed["train_base_rate"], 0.5, places=6)
        self.assertAlmostEqual(mixed["brier_baseline"], 0.25, places=6)
        self.assertGreaterEqual(mixed["brier_model"], 0.0)
        self.assertAlmostEqual(
            mixed["brier_skill_score"],
            1.0 - mixed["brier_model"] / mixed["brier_baseline"],
            places=6,
        )
        self.assertEqual(len(mixed["reliability_bins"]), 5)
        self.assertAlmostEqual(
            sum(b["weight"] for b in mixed["reliability_bins"]), 1.0, places=6
        )
        for horizon in ("10", "20", "40"):
            fh = mixed["forecasts"][horizon]
            self.assertEqual(fh["horizon"], int(horizon))
            self.assertGreater(fh["count"], 0)
            self.assertIsNotNone(fh["aux_mse"])
            self.assertIsNotNone(fh["persist_baseline_mse"])
            self.assertIsInstance(fh["beats_persist"], bool)

        # Train value head on distinguishable win/loss states and verify calibrated=True.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent_dir = export(
                model,
                dict(
                    status="candidate",
                    candidate_digest=digest(model),
                    synthetic=True,
                ),
                root / "init",
            )
            val_report = train_objective(
                train_win + train_loss,
                root / "val-cal",
                objective="value",
                parent_path=parent_dir / "model.pt",
                epochs=30,
                batch_size=8,
                lr=5e-3,
                seed=7,
                synthetic=True,
            )
            trained = load(val_report["checkpoint_path"])
            cal_after = calibrate_value(
                trained, train_win + train_loss + dev_win + dev_loss, synthetic=True
            )
            self.assertTrue(cal_after["beats_baseline"])
            self.assertTrue(cal_after["calibrated"])
            self.assertIsNone(cal_after["reason"])
            self.assertGreater(cal_after["brier_skill_score"], 0.0)

            # Wrong channel raises ValueError.
            with self.assertRaises(ValueError):
                calibrate_value(
                    trained, train_win + train_loss + dev_win + dev_loss, synthetic=False
                )

    def test_branch_scheduler_selection_pairs_rejections_and_aa_noise(self):
        model = build_model(7, **SMALL)
        model_id = digest(model)

        # Create events across distinct episodes and early/mid/late stages.
        ep_early = _make_rollout_episode(
            model,
            episode_id="ep-early",
            map_family="fam-early",
            outcome="lost",
            turns=(12, 15),
            population_base=3,
            seed_offset=1,
        )
        ep_mid = _make_rollout_episode(
            model,
            episode_id="ep-mid",
            map_family="fam-mid",
            outcome="won",
            turns=(80, 90),
            population_base=5,
            seed_offset=10,
        )
        ep_late = _make_rollout_episode(
            model,
            episode_id="ep-late",
            map_family="fam-late",
            outcome="lost",
            turns=(180, 190),
            population_base=8,
            seed_offset=20,
        )

        # Teacher disagreement point: student's greedy choice vs opposite teacher choice.
        greedy_key = decide(model, encode(ep_mid[0]["input"]), sample=False, seed=0)["key"]
        disagree_key = "a2" if greedy_key == "a1" else "a1"
        teacher_ev = demo_event("ep-teacher", "demo", disagree_key)
        teacher_ev["meta"].update(
            map_family="fam-teacher",
            step=2,
            synthetic=True,
        )
        teacher_ev["input"] = deepcopy(ep_mid[0]["input"])
        teacher_ev["input"]["state"]["turn"] = 95
        teacher_ev["input"]["state"]["obs_id"] = "obs-teacher-2"
        teacher_ev["input"]["actions"]["obs_id"] = "obs-teacher-2"
        teacher_ev["input"]["memory"] = dict(through_step=1, events=[], plan=None)
        for ent in teacher_ev["input"]["state"]["entities"]:
            ent["as_of"] = 95
        teacher_ev["decision"].update(
            obs_id="obs-teacher-2", key=disagree_key, source="teacher"
        )
        teacher_ev["result"].update(
            obs_id="obs-teacher-2", key=disagree_key, request_id="req-teacher-2"
        )

        scheduler = BranchScheduler()
        points = scheduler.select_points(
            ep_early + ep_mid + ep_late + [teacher_ev], model, max_points=4, min_turn=1
        )
        self.assertEqual(len(points), 4)
        self.assertEqual({p["stage"] for p in points}, {"early", "mid", "late"})
        self.assertEqual(len({p["episode_id"] for p in points}), 4)
        for p in points:
            self.assertNotEqual(p["base_key"], p["alt_key"])
        teacher_pt = next(p for p in points if p["episode_id"] == "ep-teacher")
        self.assertTrue(teacher_pt["teacher_disagreement"])
        self.assertIn("teacher_disagreement", teacher_pt["reasons"])
        self.assertEqual(teacher_pt["base_key"], greedy_key)
        self.assertEqual(teacher_pt["alt_key"], disagree_key)
        early_pt = next(p for p in points if p["episode_id"] == "ep-early")
        self.assertTrue(early_pt["pre_failure"])
        self.assertIn("pre_failure", early_pt["reasons"])

        pt = points[0]

        # 1) Contrasting win/loss pair emits preference & valid pair events.
        def contrast_arm(point, arm, action_key, save_id, continuation_model, pair_id):
            outcome = "won" if arm == "B" else "lost"
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome=outcome,
            )

        res_ok = scheduler.run_pair(
            pt,
            save_id="save-1",
            continuation_model=model_id,
            run_arm_fn=contrast_arm,
            reverse_order=True,
        )
        self.assertTrue(res_ok["valid"])
        self.assertEqual(res_ok["execution_order"], ["B", "A"])
        self.assertIsNotNone(res_ok["preference"])
        self.assertEqual(res_ok["preference"]["winner"], "B")
        self.assertEqual(res_ok["preference"]["chosen_key"], pt["alt_key"])
        self.assertEqual(res_ok["preference"]["other_key"], pt["base_key"])
        self.assertEqual(len(res_ok["events"]), 4)
        # Verify emitted events pass data.testing.select(..., objective="pair").
        pair_rows, _ = synthetic_select(
            res_ok["events"], objective="pair", model=model_id
        )
        self.assertEqual(len(pair_rows), 1)
        self.assertEqual(pair_rows[0]["chosen_key"], pt["alt_key"])

        # 2) Same-outcome pair produces preference=None, reason="same_outcome", no events.
        def same_outcome_arm(
            point, arm, action_key, save_id, continuation_model, pair_id
        ):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome="lost",
            )

        res_same = scheduler.run_pair(
            pt,
            save_id="save-2",
            continuation_model=model_id,
            run_arm_fn=same_outcome_arm,
        )
        self.assertTrue(res_same["valid"])
        self.assertIsNone(res_same["preference"])
        self.assertEqual(res_same["reason"], "same_outcome")
        self.assertEqual(res_same["events"], [])

        # 3) Intervened arm rejected.
        def intervened_arm(
            point, arm, action_key, save_id, continuation_model, pair_id
        ):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome="won" if arm == "A" else "lost",
                intervention=(arm == "B"),
            )

        res_int = scheduler.run_pair(
            pt,
            save_id="save-3",
            continuation_model=model_id,
            run_arm_fn=intervened_arm,
        )
        self.assertFalse(res_int["valid"])
        self.assertIsNone(res_int["preference"])
        self.assertEqual(res_int["reason"], "intervention")
        self.assertEqual(res_int["events"], [])

        # 4) Recovered arm rejected.
        def recovered_arm(
            point, arm, action_key, save_id, continuation_model, pair_id
        ):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome="won" if arm == "A" else "lost",
                recovered=(arm == "A"),
            )

        res_rec = scheduler.run_pair(
            pt,
            save_id="save-4",
            continuation_model=model_id,
            run_arm_fn=recovered_arm,
        )
        self.assertFalse(res_rec["valid"])
        self.assertIsNone(res_rec["preference"])
        self.assertEqual(res_rec["reason"], "recovered")

        # 5) Mismatched save_id rejected.
        def bad_save_arm(point, arm, action_key, save_id, continuation_model, pair_id):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id="wrong-save" if arm == "B" else save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome="won" if arm == "A" else "lost",
            )

        res_save = scheduler.run_pair(
            pt,
            save_id="save-5",
            continuation_model=model_id,
            run_arm_fn=bad_save_arm,
        )
        self.assertFalse(res_save["valid"])
        self.assertEqual(res_save["reason"], "save_id_mismatch")

        # 6) A/A noise checks: one noisy (flip_rate=1.0), one stable (flip_rate=0.0).
        noisy_outcomes = iter(["won", "lost"])

        def noisy_aa(point, arm, action_key, save_id, continuation_model, pair_id):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome=next(noisy_outcomes),
            )

        aa1 = scheduler.run_aa_noise(
            pt,
            save_id="save-aa-1",
            continuation_model=model_id,
            run_arm_fn=noisy_aa,
            repeats=2,
        )
        self.assertTrue(aa1["flipped"])
        self.assertAlmostEqual(aa1["flip_rate"], 1.0)

        def stable_aa(point, arm, action_key, save_id, continuation_model, pair_id):
            return _make_branch_arm(
                point,
                arm=arm,
                action_key=action_key,
                save_id=save_id,
                continuation_model=continuation_model,
                pair_id=pair_id,
                outcome="lost",
            )

        aa2 = scheduler.run_aa_noise(
            pt,
            save_id="save-aa-2",
            continuation_model=model_id,
            run_arm_fn=stable_aa,
            repeats=2,
        )
        self.assertFalse(aa2["flipped"])
        self.assertAlmostEqual(aa2["flip_rate"], 0.0)

        summary = scheduler.summary()
        self.assertEqual(summary["attempted"], 5)
        self.assertEqual(summary["valid_pairs"], 2)
        self.assertEqual(summary["effective_preferences"], 1)
        self.assertAlmostEqual(summary["aa_flip_rate"], 0.5)
        self.assertEqual(len(summary["events"]), 4)

        # Feed emitted pair events end-to-end into train_objective(..., objective="pair").
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent_dir = export(
                model,
                dict(status="candidate", candidate_digest=model_id, synthetic=True),
                root / "init",
            )
            pair_rep = train_objective(
                summary["events"],
                root / "pair-from-scheduler",
                objective="pair",
                parent_path=parent_dir / "model.pt",
                epochs=1,
                lr=1e-3,
                synthetic=True,
            )
            self.assertEqual(pair_rep["status"], "candidate")
            self.assertEqual(pair_rep["examples"], 1)

    def test_ppo_loop_no_contrast_stop_and_contrast_update(self):
        parent = build_model(7, **SMALL)
        parent_digest = digest(parent)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent_dir = export(
                parent,
                dict(
                    status="candidate",
                    candidate_digest=parent_digest,
                    synthetic=True,
                ),
                root / "init",
            )
            parent_ckpt = parent_dir / "model.pt"

            # 1) All losses -> stops cleanly at max_no_contrast_games=10 (batches 4, 4, 2).
            seen_batch_sizes = []
            counter = [0]

            def collect_all_losses(model, n_games, batch_idx):
                seen_batch_sizes.append(n_games)
                events = []
                for _ in range(n_games):
                    idx = counter[0]
                    counter[0] += 1
                    events.extend(
                        _make_rollout_episode(
                            model,
                            episode_id=f"lose-{idx}",
                            map_family=f"fam-lose-{idx}",
                            outcome="lost",
                            turns=(1, 11),
                            seed_offset=idx * 5,
                        )
                    )
                return events

            loop = PPOLoop()
            stopped = loop.run_cycle(
                parent_ckpt,
                root / "ppo-stop",
                collect_rollouts_fn=collect_all_losses,
                batch_games=4,
                max_no_contrast_games=10,
                synthetic=True,
            )
            self.assertEqual(stopped["status"], "stopped_no_contrast")
            self.assertEqual(stopped["reason"], "no_outcome_contrast")
            self.assertEqual(stopped["games_collected"], 10)
            self.assertEqual(seen_batch_sizes, [4, 4, 2])
            self.assertEqual(stopped["wins"], 0)
            self.assertEqual(stopped["losses"], 10)
            self.assertIsNone(stopped["training"])
            self.assertFalse((root / "ppo-stop").exists())

            # 2) Batch 0 all losses, Batch 1 includes a win -> runs PPO and exports candidate.
            ep_idx = [0]

            def collect_with_contrast(model, n_games, batch_idx):
                events = []
                for j in range(n_games):
                    idx = ep_idx[0]
                    ep_idx[0] += 1
                    outcome = "won" if (batch_idx == 1 and j == 0) else "lost"
                    events.extend(
                        _make_rollout_episode(
                            model,
                            episode_id=f"mix-{idx}",
                            map_family=f"fam-mix-{idx}",
                            outcome=outcome,
                            turns=(1, 11),
                            population_base=10 if outcome == "won" else 2,
                            seed_offset=100 + idx * 5,
                        )
                    )
                return events

            ok = loop.run_cycle(
                parent_ckpt,
                root / "ppo-ok",
                collect_rollouts_fn=collect_with_contrast,
                batch_games=4,
                max_no_contrast_games=20,
                epochs=2,
                lr=3e-5,
                kl_limit=0.015,
                synthetic=True,
            )
            self.assertEqual(ok["status"], "candidate")
            self.assertEqual(ok["batches"], 2)
            self.assertEqual(ok["games_collected"], 8)
            self.assertEqual(ok["wins"], 1)
            self.assertEqual(ok["losses"], 7)
            self.assertEqual(ok["parent_digest"], parent_digest)
            self.assertNotEqual(ok["candidate_digest"], parent_digest)
            self.assertEqual(
                digest(load(ok["checkpoint_path"])), ok["candidate_digest"]
            )
            self.assertTrue((root / "ppo-ok" / "report.json").is_file())

    def test_benchmark_inference(self):
        model = build_model(7, **SMALL)
        samples = [
            encode(_make_bc_row(episode_id=f"bench-{i}", step=i, population=3 + i)["input"])
            for i in range(4)
        ]
        stats = benchmark_inference(model, samples, iterations=30, device="cpu")
        self.assertEqual(stats["iterations"], 30)
        self.assertEqual(stats["device"], "cpu")
        self.assertGreater(stats["mean_ms"], 0.0)
        self.assertGreater(stats["p50_ms"], 0.0)
        self.assertLessEqual(stats["p50_ms"], stats["p95_ms"])
        self.assertLessEqual(stats["p95_ms"], stats["p99_ms"])
        self.assertIsInstance(stats["meets_250ms_target"], bool)
        # Ensure JSON serialization with allow_nan=False succeeds.
        json.dumps(stats, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
