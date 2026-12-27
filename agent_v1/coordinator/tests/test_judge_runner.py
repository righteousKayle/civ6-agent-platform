"""Tests for JudgeOrchestrator and CurriculumManager."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from agent_v1.coordinator.judge_runner import (
    AutoPromotionPausedError,
    CURRICULUM_TIERS,
    CurriculumManager,
    JudgeOrchestrator,
)


def _make_maps(prefix: str, count: int) -> tuple[list[str], dict[str, str]]:
    maps = [f"{prefix}-map-{i:02d}" for i in range(count)]
    starts = {m: f"T1-{m}" for m in maps}
    return maps, starts


def _make_game_summary(
    *,
    map_family: str,
    start_id: str,
    model: str,
    environment: str,
    difficulty: str,
    outcome: str,
    synthetic: bool,
    terminal_id: str,
    started_at: float | None = None,
    ended_at: float | None = None,
    settings_digest: str | None = None,
    intervention: bool = False,
    recoveries: int = 0,
    teacher_calls: int = 0,
    rule_actions: int = 0,
) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "map_family": map_family,
        "start_id": start_id,
        "model": model,
        "environment": environment,
        "difficulty": difficulty,
        "outcome": outcome,
        "terminal_id": terminal_id,
        "intervention": intervention,
        "recoveries": recoveries,
        "teacher_calls": teacher_calls,
        "rule_actions": rule_actions,
        "synthetic": synthetic,
    }
    if settings_digest is not None:
        summary["settings_digest"] = settings_digest
    if started_at is not None:
        summary["started_at"] = started_at
    if ended_at is not None:
        summary["ended_at"] = ended_at
    return summary


def _make_dev_games(
    *,
    count: int = 10,
    wins: int = 6,
    incomplete: int = 0,
    difficulty: str = "DIFFICULTY_PRINCE",
    size: str = "MAPSIZE_DUEL",
    speed: str = "GAMESPEED_ONLINE",
    environment: str = "civ6-duel-online",
    model: str = "m1",
    synthetic: bool = False,
    prefix: str = "dev",
    intervention_idx: int | None = None,
    teacher_idx: int | None = None,
    rule_idx: int | None = None,
) -> list[dict[str, Any]]:
    games: list[dict[str, Any]] = []
    for i in range(count):
        if i < incomplete:
            outcome = "incomplete"
        elif i < incomplete + wins:
            outcome = "won"
        else:
            outcome = "lost"
        games.append(
            {
                "map_family": f"{prefix}-map-{i:02d}",
                "terminal_id": f"{prefix}-term-{i:02d}",
                "difficulty": difficulty,
                "size": size,
                "speed": speed,
                "environment": environment,
                "model": model,
                "synthetic": synthetic,
                "outcome": outcome,
                "intervention": i == intervention_idx,
                "teacher_calls": 1 if i == teacher_idx else 0,
                "rule_actions": 1 if i == rule_idx else 0,
            }
        )
    return games


class JudgeOrchestratorTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.orch = JudgeOrchestrator(self.root / "ledger.sqlite")
        self.addCleanup(self.orch.close)

    def test_autonomy_pass_and_incomplete_fail(self) -> None:
        maps_ok, starts_ok = _make_maps("auto-ok", 10)
        self.assertEqual(self.orch.next_attempt("autonomy"), 1)

        with self.assertRaises(ValueError):
            self.orch.register_trial(
                mode="autonomy",
                maps=maps_ok,
                start_ids=starts_ok,
                environment="civ6-standard",
                difficulty="prince",
                candidate="s0",
                parent="should-fail",
                settings_digest="sha256:cfg1",
                time_budget_s=600,
                registered_at=1000.0,
            )

        reg = self.orch.register_trial(
            mode="autonomy",
            maps=maps_ok,
            start_ids=starts_ok,
            environment="civ6-standard",
            difficulty="prince",
            candidate="s0",
            settings_digest="sha256:cfg1",
            time_budget_s=600,
            registered_at=1000.0,
        )
        self.assertEqual(reg["attempt"], 1)
        self.assertIsNone(reg["manifest"]["parent"])

        seen_maps: list[str] = []
        clock = [1000.0]

        def run_all_complete(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            self.assertEqual(role, "candidate")
            self.assertEqual(order, 0)
            seen_maps.append(map_family)
            t0 = clock[0]
            clock[0] += 100.0
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome="lost",  # autonomy checks 10/10 completion, not wins
                synthetic=False,
                terminal_id=f"term-{map_family}-{model}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock[0],
            )

        report_dir = self.root / "autonomy-report"
        res_ok = self.orch.execute_trial(
            reg["trial_id"], run_all_complete, report_dir=report_dir
        )
        self.assertEqual(seen_maps, maps_ok)
        self.assertTrue(res_ok["report"]["valid"])
        self.assertTrue(res_ok["report"]["passed"])
        self.assertEqual(res_ok["report"]["metrics"]["completion"], 1.0)
        self.assertTrue((report_dir / "report.json").exists())
        self.assertTrue((report_dir / "report.html").exists())

        # Second attempt with 1 incomplete game must fail
        maps_bad, starts_bad = _make_maps("auto-bad", 10)
        self.assertEqual(self.orch.next_attempt("autonomy"), 2)
        reg_bad = self.orch.register_trial(
            mode="autonomy",
            maps=maps_bad,
            start_ids=starts_bad,
            environment="civ6-standard",
            difficulty="prince",
            candidate="s0",
            settings_digest="sha256:cfg1",
            time_budget_s=600,
            registered_at=5000.0,
        )
        self.assertEqual(reg_bad["attempt"], 2)

        clock_bad = [5000.0]

        def run_one_incomplete(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            t0 = clock_bad[0]
            clock_bad[0] += 100.0
            outcome = "incomplete" if map_family == maps_bad[4] else "won"
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome=outcome,
                synthetic=False,
                terminal_id=f"term-{map_family}-{model}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock_bad[0],
            )

        res_bad = self.orch.execute_trial(reg_bad["trial_id"], run_one_incomplete)
        self.assertFalse(res_bad["report"]["valid"])
        self.assertFalse(res_bad["report"]["passed"])
        self.assertEqual(res_bad["report"]["metrics"]["incomplete"], 1)
        self.assertTrue(
            any("incomplete" in reason for reason in res_bad["report"]["reasons"])
        )

    def test_compare_alternating_promote_rollback_and_synthetic_refusal(self) -> None:
        init = self.orch.initialize_baseline("v0-base")
        self.assertEqual(init["stable"], "v0-base")

        maps, starts = _make_maps("cmp-pass", 20)
        reg = self.orch.register_trial(
            mode="compare",
            maps=maps,
            start_ids=starts,
            environment="civ6-standard",
            difficulty="deity",
            candidate="v1-cand",
            settings_digest="sha256:cmp-cfg",
            time_budget_s=300,
            synthetic=False,
            registered_at=10000.0,
        )
        self.assertEqual(reg["attempt"], 1)
        self.assertEqual(reg["manifest"]["parent"], "v0-base")

        # N=20, better=8 (indices 0..7), worse=1 (index 8), rest tied lost
        call_log: list[tuple[str, str, int, str]] = []
        clock = [10000.0]
        map_idx = {m: i for i, m in enumerate(maps)}

        def run_compare(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            idx = map_idx[map_family]
            call_log.append((map_family, role, order, model))
            t0 = clock[0]
            clock[0] += 50.0
            if idx < 8:
                outcome = "won" if role == "candidate" else "lost"
            elif idx == 8:
                outcome = "won" if role == "parent" else "lost"
            else:
                outcome = "lost"
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome=outcome,
                synthetic=False,
                terminal_id=f"term-{map_family}-{role}-{model}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock[0],
            )

        exec_res = self.orch.execute_trial(reg["trial_id"], run_compare)
        report = exec_res["report"]
        self.assertTrue(report["valid"])
        self.assertTrue(report["passed"])
        self.assertEqual(report["metrics"]["better"], 8)
        self.assertEqual(report["metrics"]["worse"], 1)
        self.assertAlmostEqual(report["metrics"]["net"], 7 / 20)
        self.assertLessEqual(report["metrics"]["p"], report["metrics"]["alpha"])
        self.assertFalse(exec_res["auto_promotion_paused"])

        # Verify strict alternating parent/candidate order across all 20 maps
        self.assertEqual(len(call_log), 40)
        for i, m in enumerate(maps):
            first = call_log[2 * i]
            second = call_log[2 * i + 1]
            self.assertEqual(first[0], m)
            self.assertEqual(second[0], m)
            self.assertEqual((first[2], second[2]), (0, 1))
            if i % 2 == 0:
                self.assertEqual((first[1], second[1]), ("parent", "candidate"))
                self.assertEqual((first[3], second[3]), ("v0-base", "v1-cand"))
            else:
                self.assertEqual((first[1], second[1]), ("candidate", "parent"))
                self.assertEqual((first[3], second[3]), ("v1-cand", "v0-base"))

        # Promote eligible formal trial -> switches stable to v1-cand
        prom = self.orch.promote(reg["trial_id"])
        self.assertTrue(prom["promoted"])
        self.assertEqual(prom["stable"], "v1-cand")
        self.assertEqual(self.orch.status()["stable"], "v1-cand")

        # Rollback back to baseline
        rb = self.orch.rollback("v0-base")
        self.assertTrue(rb["rolled_back"])
        self.assertEqual(rb["stable"], "v0-base")
        self.assertEqual(self.orch.status()["stable"], "v0-base")
        with self.assertRaises(ValueError):
            self.orch.rollback("never-stable")

        # Synthetic passing trial must still be refused by promote()
        syn_maps, syn_starts = _make_maps("cmp-syn", 20)
        syn_reg = self.orch.register_trial(
            mode="compare",
            maps=syn_maps,
            start_ids=syn_starts,
            environment="sim",
            difficulty="deity",
            candidate="v2-syn",
            synthetic=True,
        )
        syn_idx = {m: i for i, m in enumerate(syn_maps)}
        syn_clock = [20000.0]

        def run_syn_pass(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            idx = syn_idx[map_family]
            t0 = syn_clock[0]
            syn_clock[0] += 10.0
            # attempt=2 requires alpha = 0.05/6 = 0.00833 -> better=10, worse=0 passes
            outcome = "won" if (role == "candidate" and idx < 10) else "lost"
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome=outcome,
                synthetic=True,
                terminal_id=f"syn-{map_family}-{role}-{model}",
                started_at=t0,
                ended_at=syn_clock[0],
            )

        syn_res = self.orch.execute_trial(syn_reg["trial_id"], run_syn_pass)
        self.assertTrue(syn_res["report"]["valid"])
        self.assertTrue(syn_res["report"]["passed"])
        self.assertTrue(syn_res["report"]["synthetic"])
        with self.assertRaises(ValueError):
            self.orch.promote(syn_reg["trial_id"])
        self.assertEqual(self.orch.status()["stable"], "v0-base")

        # Status schema & JSON serializability
        st = self.orch.status()
        self.assertEqual(
            set(st.keys()),
            {
                "stable",
                "trials",
                "transitions",
                "consecutive_compare_failures",
                "auto_promotion_paused",
            },
        )
        json.dumps(st)

    def test_consecutive_compare_failures_pause_and_override(self) -> None:
        self.orch.initialize_baseline("base")

        def run_loss_trial(prefix: str, candidate: str, t_start: float) -> int:
            maps, starts = _make_maps(prefix, 6)
            reg = self.orch.register_trial(
                mode="compare",
                maps=maps,
                start_ids=starts,
                environment="civ6-standard",
                difficulty="deity",
                candidate=candidate,
                settings_digest="sha256:cfg",
                time_budget_s=100,
                synthetic=False,
                registered_at=t_start,
            )
            clock = [t_start]

            def runner(
                *, map_family, start_id, model, role, order, manifest
            ) -> dict[str, Any]:
                t0 = clock[0]
                clock[0] += 10.0
                return _make_game_summary(
                    map_family=map_family,
                    start_id=start_id,
                    model=model,
                    environment=manifest["environment"],
                    difficulty=manifest["difficulty"],
                    outcome="lost",
                    synthetic=False,
                    terminal_id=f"t-{map_family}-{role}",
                    settings_digest=manifest["settings_digest"],
                    started_at=t0,
                    ended_at=clock[0],
                )

            res = self.orch.execute_trial(reg["trial_id"], runner)
            self.assertTrue(res["report"]["valid"])
            self.assertFalse(res["report"]["passed"])
            return reg["trial_id"]

        run_loss_trial("fail1", "cand-1", 1000.0)
        self.assertEqual(self.orch.consecutive_compare_failures(), 1)
        self.assertFalse(self.orch.auto_promotion_paused())

        run_loss_trial("fail2", "cand-2", 2000.0)
        self.assertEqual(self.orch.consecutive_compare_failures(), 2)
        self.assertTrue(self.orch.auto_promotion_paused())
        self.assertTrue(self.orch.status()["auto_promotion_paused"])

        maps3, starts3 = _make_maps("recover3", 20)
        with self.assertRaises(AutoPromotionPausedError):
            self.orch.register_trial(
                mode="compare",
                maps=maps3,
                start_ids=starts3,
                environment="civ6-standard",
                difficulty="deity",
                candidate="cand-3",
                settings_digest="sha256:cfg",
                time_budget_s=100,
                synthetic=False,
                registered_at=3000.0,
            )

        # Registering with allow_when_paused=True succeeds and a pass lifts pause
        reg3 = self.orch.register_trial(
            mode="compare",
            maps=maps3,
            start_ids=starts3,
            environment="civ6-standard",
            difficulty="deity",
            candidate="cand-3",
            settings_digest="sha256:cfg",
            time_budget_s=100,
            synthetic=False,
            allow_when_paused=True,
            registered_at=3000.0,
        )
        self.assertEqual(reg3["attempt"], 3)
        idx3 = {m: i for i, m in enumerate(maps3)}
        clock3 = [3000.0]

        def run_pass3(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            t0 = clock3[0]
            clock3[0] += 10.0
            # attempt=3 -> alpha = 0.05/12 = 0.004167 -> better=10, worse=0 has p=0.000977
            outcome = "won" if (role == "candidate" and idx3[map_family] < 10) else "lost"
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome=outcome,
                synthetic=False,
                terminal_id=f"t3-{map_family}-{role}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock3[0],
            )

        res3 = self.orch.execute_trial(reg3["trial_id"], run_pass3)
        self.assertTrue(res3["report"]["valid"])
        self.assertTrue(res3["report"]["passed"])
        self.assertEqual(self.orch.consecutive_compare_failures(), 0)
        self.assertFalse(self.orch.auto_promotion_paused())

    def test_execute_trial_validates_game_identity(self) -> None:
        maps, starts = _make_maps("idcheck", 10)
        reg = self.orch.register_trial(
            mode="autonomy",
            maps=maps,
            start_ids=starts,
            environment="sim",
            difficulty="prince",
            candidate="s0",
            synthetic=True,
        )

        for field, bad_val in [
            ("map_family", "wrong-map"),
            ("start_id", "wrong-start"),
            ("model", "wrong-model"),
        ]:
            def bad_runner(
                *, map_family, start_id, model, role, order, manifest, f=field, v=bad_val
            ) -> dict[str, Any]:
                s = _make_game_summary(
                    map_family=map_family,
                    start_id=start_id,
                    model=model,
                    environment=manifest["environment"],
                    difficulty=manifest["difficulty"],
                    outcome="won",
                    synthetic=True,
                    terminal_id=f"id-{map_family}",
                )
                s[f] = v
                return s

            with self.assertRaises(ValueError, msg=f"expected mismatch on {field}"):
                self.orch.execute_trial(reg["trial_id"], bad_runner)

    def test_exam_grouped_pass_and_unbalanced_48_win_fail(self) -> None:
        # Passing 3x20 exam: (16, 17, 16) = 49 wins, all groups >= 16
        maps_pass, starts_pass = _make_maps("exam-pass", 60)
        reg_pass = self.orch.register_trial(
            mode="exam",
            maps=maps_pass,
            start_ids=starts_pass,
            environment="civ6-standard-deity",
            difficulty="deity",
            candidate="deity-v1",
            settings_digest="sha256:deity-exam",
            time_budget_s=100,
            synthetic=False,
            registered_at=1000.0,
        )
        pass_scores = (16, 17, 16)
        idx_pass = {m: i for i, m in enumerate(maps_pass)}
        clock_pass = [1000.0]

        def run_exam_pass(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            i = idx_pass[map_family]
            t0 = clock_pass[0]
            clock_pass[0] += 10.0
            won = (i % 20) < pass_scores[i // 20]
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome="won" if won else "lost",
                synthetic=False,
                terminal_id=f"ex-p-{i:02d}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock_pass[0],
            )

        res_pass = self.orch.execute_trial(reg_pass["trial_id"], run_exam_pass)
        self.assertTrue(res_pass["report"]["valid"])
        self.assertTrue(res_pass["report"]["passed"])
        self.assertEqual(res_pass["report"]["metrics"]["groups"], [16, 17, 16])
        self.assertEqual(res_pass["report"]["metrics"]["wins"], 49)

        # Failing unbalanced 48-win exam: (20, 15, 13) = 48 wins, min group < 16
        maps_fail, starts_fail = _make_maps("exam-fail", 60)
        reg_fail = self.orch.register_trial(
            mode="exam",
            maps=maps_fail,
            start_ids=starts_fail,
            environment="civ6-standard-deity",
            difficulty="deity",
            candidate="deity-v2",
            settings_digest="sha256:deity-exam",
            time_budget_s=100,
            synthetic=False,
            registered_at=20000.0,
        )
        fail_scores = (20, 15, 13)
        idx_fail = {m: i for i, m in enumerate(maps_fail)}
        clock_fail = [20000.0]

        def run_exam_fail(
            *, map_family, start_id, model, role, order, manifest
        ) -> dict[str, Any]:
            i = idx_fail[map_family]
            t0 = clock_fail[0]
            clock_fail[0] += 10.0
            won = (i % 20) < fail_scores[i // 20]
            return _make_game_summary(
                map_family=map_family,
                start_id=start_id,
                model=model,
                environment=manifest["environment"],
                difficulty=manifest["difficulty"],
                outcome="won" if won else "lost",
                synthetic=False,
                terminal_id=f"ex-f-{i:02d}",
                settings_digest=manifest["settings_digest"],
                started_at=t0,
                ended_at=clock_fail[0],
            )

        res_fail = self.orch.execute_trial(reg_fail["trial_id"], run_exam_fail)
        self.assertTrue(res_fail["report"]["valid"])
        self.assertFalse(res_fail["report"]["passed"])
        self.assertEqual(res_fail["report"]["metrics"]["wins"], 48)
        self.assertEqual(res_fail["report"]["metrics"]["groups"], [20, 15, 13])
        self.assertIn("group_below_16", res_fail["report"]["reasons"])


class CurriculumManagerTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_path = Path(tmp.name) / "curriculum.json"
        self.cm = CurriculumManager(self.state_path)

    def test_initial_six_tier_ladder(self) -> None:
        summary = self.cm.summary()
        self.assertEqual(len(CURRICULUM_TIERS), 6)
        self.assertEqual(
            [t["name"] for t in summary["ladder"]],
            [
                "duel-practice",
                "standard-prince",
                "standard-king",
                "standard-emperor",
                "standard-immortal",
                "standard-deity",
            ],
        )
        self.assertEqual(summary["current_tier"], "duel-practice")
        self.assertTrue(summary["ladder"][0]["unlocked"])
        self.assertFalse(any(t["unlocked"] for t in summary["ladder"][1:]))
        self.assertEqual(summary["regression_tasks_due"], [])

    def test_tier0_to_tier1_to_tier2_progression_and_guards(self) -> None:
        # 1. Fail on < 6 wins (5/10)
        res_low_wins = self.cm.record_dev_batch(
            "duel-practice",
            _make_dev_games(wins=5, prefix="t0-low"),
            model_id="m1",
        )
        self.assertFalse(res_low_wins["passed"])
        self.assertFalse(res_low_wins["advanced"])
        self.assertIn("win_rate_below_60pct", res_low_wins["reasons"])
        self.assertEqual(self.cm.summary()["current_tier"], "duel-practice")

        # 2. Fail on < 10 complete (9 complete + 1 incomplete, even with 8 wins)
        res_inc = self.cm.record_dev_batch(
            "duel-practice",
            _make_dev_games(wins=8, incomplete=1, prefix="t0-inc"),
            model_id="m1",
        )
        self.assertFalse(res_inc["passed"])
        self.assertIn("incomplete_games", res_inc["reasons"])

        # 3. Fail on < 10 games total (9/9 wins)
        res_short = self.cm.record_dev_batch(
            "duel-practice",
            _make_dev_games(count=9, wins=9, prefix="t0-short"),
            model_id="m1",
        )
        self.assertFalse(res_short["passed"])
        self.assertIn("insufficient_games", res_short["reasons"])

        # 4. Fail on intervention, teacher call, or rule action
        for kw, reason in [
            ({"intervention_idx": 0}, "interventions_detected"),
            ({"teacher_idx": 1}, "teacher_calls_detected"),
            ({"rule_idx": 2}, "rule_actions_detected"),
        ]:
            res_assist = self.cm.record_dev_batch(
                "duel-practice",
                _make_dev_games(wins=9, prefix=f"t0-{reason}", **kw),
                model_id="m1",
            )
            self.assertFalse(res_assist["passed"])
            self.assertIn(reason, res_assist["reasons"])

        # 5. Strictly refuse synthetic batch from verifying real tier
        res_syn = self.cm.record_dev_batch(
            "duel-practice",
            _make_dev_games(wins=10, model="m1-syn", synthetic=True, prefix="t0-syn"),
            model_id="m1-syn",
            synthetic=True,
        )
        self.assertTrue(res_syn["synthetic"])
        self.assertTrue(res_syn["criteria_met"])
        self.assertFalse(res_syn["passed"])
        self.assertFalse(res_syn["verified"])
        self.assertFalse(res_syn["advanced"])
        self.assertIn("synthetic_cannot_verify_real_tier", res_syn["reasons"])
        self.assertEqual(self.cm.summary()["current_tier"], "duel-practice")
        self.assertFalse(self.cm.summary()["ladder"][0]["verified"])
        self.assertFalse(self.cm.summary()["ladder"][1]["unlocked"])

        # Also reject synthetic game sneaked into real batch
        mixed_syn = _make_dev_games(wins=8, synthetic=False, prefix="t0-mixsyn")
        mixed_syn[3]["synthetic"] = True
        with self.assertRaisesRegex(ValueError, "synthetic flag mismatch"):
            self.cm.record_dev_batch("duel-practice", mixed_syn, model_id="m1")

        # 6. Block cross-difficulty mixing and locked tier skipping
        mixed_diff = _make_dev_games(wins=8, prefix="t0-mixdiff")
        mixed_diff[5]["difficulty"] = "DIFFICULTY_KING"
        with self.assertRaisesRegex(ValueError, "difficulty mismatch"):
            self.cm.record_dev_batch("duel-practice", mixed_diff, model_id="m1")

        with self.assertRaisesRegex(ValueError, "locked"):
            self.cm.record_dev_batch(
                "standard-prince",
                _make_dev_games(
                    wins=8,
                    difficulty="DIFFICULTY_PRINCE",
                    size="MAPSIZE_STANDARD",
                    speed="GAMESPEED_STANDARD",
                    environment="civ6-standard-prince",
                    prefix="t1-locked",
                ),
                model_id="m1",
            )

        # 7. Pass Tier 0 at 10/10 complete + 6 wins -> advance to Tier 1 (standard-prince)
        res_t0 = self.cm.record_dev_batch(
            "duel-practice",
            _make_dev_games(wins=6, prefix="t0-pass"),
            model_id="m1",
        )
        self.assertTrue(res_t0["passed"])
        self.assertTrue(res_t0["verified"])
        self.assertTrue(res_t0["advanced"])
        self.assertEqual(res_t0["next_tier"], "standard-prince")
        self.assertEqual(
            [t["tier"] for t in res_t0["regression_checks_scheduled"]],
            ["duel-practice"],
        )

        # Verify persistence across reload
        reloaded = CurriculumManager(self.state_path)
        sum_t1 = reloaded.summary()
        self.assertEqual(sum_t1["current_tier"], "standard-prince")
        self.assertEqual(sum_t1["highest_verified_tier"], "duel-practice")
        self.assertTrue(sum_t1["ladder"][0]["verified"])
        self.assertTrue(sum_t1["ladder"][1]["unlocked"])
        self.assertEqual(
            [t["tier"] for t in sum_t1["regression_tasks_due"]],
            ["duel-practice"],
        )

        # 8. Block duel games / wrong difficulty entering Tier 1 (standard-prince)
        with self.assertRaisesRegex(ValueError, "map size mismatch"):
            reloaded.record_dev_batch(
                "standard-prince",
                _make_dev_games(
                    wins=7,
                    difficulty="DIFFICULTY_PRINCE",
                    size="MAPSIZE_DUEL",
                    speed="GAMESPEED_ONLINE",
                    environment="civ6-duel-online",
                    model="m2",
                    prefix="t1-duel-bad",
                ),
                model_id="m2",
            )
        with self.assertRaisesRegex(ValueError, "difficulty mismatch"):
            reloaded.record_dev_batch(
                "standard-prince",
                _make_dev_games(
                    wins=7,
                    difficulty="DIFFICULTY_KING",
                    size="MAPSIZE_STANDARD",
                    speed="GAMESPEED_STANDARD",
                    environment="civ6-standard-king",
                    model="m2",
                    prefix="t1-king-bad",
                ),
                model_id="m2",
            )

        # 9. Pass Tier 1 at 10/10 + 6 wins -> advance to Tier 2 (standard-king)
        res_t1 = reloaded.record_dev_batch(
            "standard-prince",
            _make_dev_games(
                wins=6,
                difficulty="DIFFICULTY_PRINCE",
                size="MAPSIZE_STANDARD",
                speed="GAMESPEED_STANDARD",
                environment="civ6-standard-prince",
                model="m2",
                prefix="t1-pass",
            ),
            model_id="m2",
        )
        self.assertTrue(res_t1["passed"])
        self.assertTrue(res_t1["verified"])
        self.assertTrue(res_t1["advanced"])
        self.assertEqual(res_t1["next_tier"], "standard-king")

        sum_t2 = reloaded.summary()
        self.assertEqual(sum_t2["current_tier"], "standard-king")
        self.assertEqual(sum_t2["highest_verified_tier"], "standard-prince")
        self.assertTrue(sum_t2["ladder"][2]["unlocked"])
        self.assertEqual(
            {t["tier"] for t in sum_t2["regression_tasks_due"]},
            {"duel-practice", "standard-prince"},
        )

        # 10. Resolve prior-tier regression check on standard-prince
        res_reg = reloaded.record_dev_batch(
            "standard-prince",
            _make_dev_games(
                wins=7,
                difficulty="DIFFICULTY_PRINCE",
                size="MAPSIZE_STANDARD",
                speed="GAMESPEED_STANDARD",
                environment="civ6-standard-prince",
                model="m3",
                prefix="t1-reg",
            ),
            model_id="m3",
        )
        self.assertTrue(res_reg["passed"])
        self.assertFalse(res_reg["advanced"])
        self.assertEqual(
            [t["tier"] for t in res_reg["regression_checks_resolved"]],
            ["standard-prince"],
        )
        self.assertEqual(
            [t["tier"] for t in reloaded.summary()["regression_tasks_due"]],
            ["duel-practice"],
        )

        # 11. Tier 2 (standard-king) blocks Prince games and advances to standard-emperor on 6+ King wins
        with self.assertRaisesRegex(ValueError, "difficulty mismatch"):
            reloaded.record_dev_batch(
                "standard-king",
                _make_dev_games(
                    wins=8,
                    difficulty="DIFFICULTY_PRINCE",
                    size="MAPSIZE_STANDARD",
                    speed="GAMESPEED_STANDARD",
                    environment="civ6-standard-prince",
                    model="m3",
                    prefix="t2-prince-bad",
                ),
                model_id="m3",
            )

        res_t2 = reloaded.record_dev_batch(
            "standard-king",
            _make_dev_games(
                wins=6,
                difficulty="DIFFICULTY_KING",
                size="MAPSIZE_STANDARD",
                speed="GAMESPEED_STANDARD",
                environment="civ6-standard-king",
                model="m3",
                prefix="t2-pass",
            ),
            model_id="m3",
        )
        self.assertTrue(res_t2["passed"])
        self.assertTrue(res_t2["advanced"])
        self.assertEqual(res_t2["next_tier"], "standard-emperor")
        self.assertEqual(reloaded.summary()["current_tier"], "standard-emperor")
        self.assertEqual(
            {t["tier"] for t in reloaded.summary()["regression_tasks_due"]},
            {"duel-practice", "standard-prince", "standard-king"},
        )


if __name__ == "__main__":
    unittest.main()
