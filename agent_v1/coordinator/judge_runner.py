"""Independent judge orchestration, promotion/rollback management, and P7 curriculum."""

from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import time
from typing import Any, Callable

from agent_v1.judge.registry import Ledger
from agent_v1.judge.report import render as render_report
from .session import persist as atomic_persist

SCHEMA_VERSION = "xw.agent.v1.0"
CURRICULUM_SCHEMA = "xw.agent.v1.0.curriculum"
VALID_MODES = ("compare", "exam", "autonomy")
CONSECUTIVE_FAILURE_PAUSE_THRESHOLD = 2

__all__ = [
    "AutoPromotionPausedError",
    "CONSECUTIVE_FAILURE_PAUSE_THRESHOLD",
    "CURRICULUM_DISCLAIMER",
    "CURRICULUM_SCHEMA",
    "CURRICULUM_TIERS",
    "CurriculumManager",
    "JudgeOrchestrator",
    "P7_MIN_GAMES",
    "P7_MIN_WINS",
    "SCHEMA_VERSION",
    "VALID_MODES",
]

P7_MIN_GAMES = 10
P7_MIN_WINS = 6
P7_MIN_WIN_RATE_NUM = 6
P7_MIN_WIN_RATE_DEN = 10

CURRICULUM_TIERS: tuple[dict[str, Any], ...] = (
    {
        "index": 0,
        "name": "duel-practice",
        "difficulty": "DIFFICULTY_PRINCE",
        "size": "MAPSIZE_DUEL",
        "speed": "GAMESPEED_ONLINE",
        "is_practice": True,
    },
    {
        "index": 1,
        "name": "standard-prince",
        "difficulty": "DIFFICULTY_PRINCE",
        "size": "MAPSIZE_STANDARD",
        "speed": "GAMESPEED_STANDARD",
        "is_practice": False,
    },
    {
        "index": 2,
        "name": "standard-king",
        "difficulty": "DIFFICULTY_KING",
        "size": "MAPSIZE_STANDARD",
        "speed": "GAMESPEED_STANDARD",
        "is_practice": False,
    },
    {
        "index": 3,
        "name": "standard-emperor",
        "difficulty": "DIFFICULTY_EMPEROR",
        "size": "MAPSIZE_STANDARD",
        "speed": "GAMESPEED_STANDARD",
        "is_practice": False,
    },
    {
        "index": 4,
        "name": "standard-immortal",
        "difficulty": "DIFFICULTY_IMMORTAL",
        "size": "MAPSIZE_STANDARD",
        "speed": "GAMESPEED_STANDARD",
        "is_practice": False,
    },
    {
        "index": 5,
        "name": "standard-deity",
        "difficulty": "DIFFICULTY_DEITY",
        "size": "MAPSIZE_STANDARD",
        "speed": "GAMESPEED_STANDARD",
        "is_practice": False,
    },
)

_TIER_BY_NAME: dict[str, dict[str, Any]] = {t["name"]: t for t in CURRICULUM_TIERS}

CURRICULUM_DISCLAIMER = (
    "Curriculum dev pass (P7) only unlocks the next difficulty tier for development. "
    "Formal version promotion must go through JudgeOrchestrator P6 paired compare, "
    "and final certification must go through P8 3x20 Deity exam."
)


class AutoPromotionPausedError(ValueError):
    """Raised when registering a compare trial while auto-promotion is paused."""


class JudgeOrchestrator:
    """Orchestrates pre-registered judge trials, deterministic scheduling, and releases."""

    def __init__(self, ledger_path: str | Path = ":memory:"):
        self.ledger_path = str(ledger_path)
        if self.ledger_path != ":memory:" and not self.ledger_path.startswith("file:"):
            Path(self.ledger_path).parent.mkdir(parents=True, exist_ok=True)
        self.ledger = Ledger(self.ledger_path)

    def close(self) -> None:
        self.ledger.db.close()

    def __enter__(self) -> JudgeOrchestrator:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def initialize_baseline(self, model_id: str) -> dict[str, Any]:
        """Initialize the baseline stable model version in an empty ledger."""
        if not isinstance(model_id, str) or not model_id.strip():
            raise ValueError("model_id must be a non-empty string")
        self.ledger.baseline(model_id)
        return {"initialized": True, "stable": self.ledger.current()}

    def next_attempt(self, mode: str) -> int:
        """Compute the next 1-indexed attempt number for a judge mode."""
        if mode not in VALID_MODES:
            raise ValueError(f"unsupported judge mode: {mode!r}")
        row = self.ledger.db.execute(
            "SELECT COUNT(*) FROM registration WHERE mode=?", (mode,)
        ).fetchone()
        return int(row[0]) + 1

    def consecutive_compare_failures(self) -> int:
        """Count consecutive most-recent settled compare trials that did not pass."""
        rows = self.ledger.db.execute(
            "SELECT result FROM registration "
            "WHERE mode='compare' AND result IS NOT NULL "
            "ORDER BY id DESC"
        ).fetchall()
        failures = 0
        for (result_json,) in rows:
            report = json.loads(result_json)
            if report.get("valid") is True and report.get("passed") is True:
                break
            failures += 1
        return failures

    def auto_promotion_paused(self) -> bool:
        """Return True after >= 2 consecutive failed compare trials (README 5.1)."""
        return (
            self.consecutive_compare_failures() >= CONSECUTIVE_FAILURE_PAUSE_THRESHOLD
        )

    def register_trial(
        self,
        *,
        mode: str,
        maps: list[str],
        start_ids: dict[str, str],
        environment: str,
        difficulty: str,
        candidate: str,
        parent: str | None = None,
        max_recoveries: int = 2,
        settings_digest: str = "",
        time_budget_s: int | float = 0,
        synthetic: bool = False,
        allow_when_paused: bool = False,
        registered_at: int | float | None = None,
        deadline: int | float | None = None,
    ) -> dict[str, Any]:
        """Validate, construct, and atomically register a trial manifest in the ledger."""
        if mode not in VALID_MODES:
            raise ValueError(f"unsupported judge mode: {mode!r}")
        if type(synthetic) is not bool:
            raise ValueError("synthetic must be a bool")
        if type(allow_when_paused) is not bool:
            raise ValueError("allow_when_paused must be a bool")
        if not isinstance(maps, (list, tuple)):
            raise ValueError("maps must be a list or tuple of map family names")
        if not isinstance(start_ids, dict):
            raise ValueError("start_ids must be a dict mapping map_family to start_id")
        if isinstance(time_budget_s, bool) or not isinstance(time_budget_s, (int, float)):
            raise ValueError("time_budget_s must be a number")
        if registered_at is not None and (
            isinstance(registered_at, bool) or not isinstance(registered_at, (int, float))
        ):
            raise ValueError("registered_at must be a number")
        if deadline is not None and (
            isinstance(deadline, bool) or not isinstance(deadline, (int, float))
        ):
            raise ValueError("deadline must be a number")

        if mode == "compare" and self.auto_promotion_paused() and not allow_when_paused:
            raise AutoPromotionPausedError(
                "auto-promotion paused after >= 2 consecutive failed compare trials; "
                "diagnose before registering with allow_when_paused=True"
            )

        if mode in ("exam", "autonomy"):
            if parent is not None:
                raise ValueError("unexpected_parent")
            resolved_parent: str | None = None
        else:
            resolved_parent = self.ledger.current() if parent is None else parent
            if not resolved_parent:
                raise ValueError(
                    "baseline stable model must be initialized before compare trial"
                )

        maps_list = list(maps)
        starts_map = dict(start_ids)
        attempt = self.next_attempt(mode)
        reg_at = time.time() if registered_at is None else registered_at

        manifest: dict[str, Any] = {
            "schema": SCHEMA_VERSION,
            "mode": mode,
            "maps": maps_list,
            "start_ids": starts_map,
            "environment": environment,
            "difficulty": difficulty,
            "candidate": candidate,
            "parent": resolved_parent,
            "attempt": attempt,
            "max_recoveries": max_recoveries,
            "synthetic": synthetic,
            "registered_at": reg_at,
        }

        expected_games = max(1, len(maps_list)) * (2 if mode == "compare" else 1)
        valid_budget = (
            isinstance(time_budget_s, (int, float))
            and not isinstance(time_budget_s, bool)
            and time_budget_s > 0
        )

        if not synthetic:
            manifest["settings_digest"] = settings_digest
            manifest["time_budget_s"] = time_budget_s
            if deadline is not None:
                manifest["deadline"] = deadline
            elif valid_budget:
                manifest["deadline"] = reg_at + expected_games * time_budget_s
            else:
                manifest["deadline"] = reg_at
        else:
            if settings_digest:
                manifest["settings_digest"] = settings_digest
            if valid_budget:
                manifest["time_budget_s"] = time_budget_s
            if deadline is not None:
                manifest["deadline"] = deadline

        trial_id = self.ledger.register(manifest)
        return {
            "trial_id": trial_id,
            "attempt": attempt,
            "manifest": deepcopy(manifest),
        }

    @staticmethod
    def _validate_game_identity(
        summary: Any, *, map_family: str, start_id: str, model: str
    ) -> dict[str, Any]:
        if not isinstance(summary, dict):
            raise ValueError("run_game_fn must return a dict game summary")
        if summary.get("map_family") != map_family:
            raise ValueError(
                f"game summary map_family mismatch: expected {map_family!r}, "
                f"got {summary.get('map_family')!r}"
            )
        if summary.get("start_id") != start_id:
            raise ValueError(
                f"game summary start_id mismatch: expected {start_id!r}, "
                f"got {summary.get('start_id')!r}"
            )
        if summary.get("model") != model:
            raise ValueError(
                f"game summary model mismatch: expected {model!r}, "
                f"got {summary.get('model')!r}"
            )
        return deepcopy(summary)

    def execute_trial(
        self,
        trial_id: int,
        run_game_fn: Callable[..., dict[str, Any]],
        *,
        report_dir: str | Path | None = None,
    ) -> dict[str, Any]:
        """Run all games for a registered trial in deterministic order and settle atomically."""
        row = self.ledger.db.execute(
            "SELECT mode, attempt, manifest, result FROM registration WHERE id=?",
            (trial_id,),
        ).fetchone()
        if not row:
            raise ValueError(f"unknown trial: {trial_id}")
        mode, attempt, manifest_json, existing_result = row
        if existing_result is not None:
            raise ValueError(f"trial already settled: {trial_id}")
        manifest = json.loads(manifest_json)

        results: list[dict[str, Any]] = []
        if mode == "compare":
            for idx, map_family in enumerate(manifest["maps"]):
                start_id = manifest["start_ids"][map_family]
                schedule = (
                    [("parent", manifest["parent"]), ("candidate", manifest["candidate"])]
                    if idx % 2 == 0
                    else [
                        ("candidate", manifest["candidate"]),
                        ("parent", manifest["parent"]),
                    ]
                )
                pair: dict[str, Any] = {"map_family": map_family}
                for order, (role, model) in enumerate(schedule):
                    summary = run_game_fn(
                        map_family=map_family,
                        start_id=start_id,
                        model=model,
                        role=role,
                        order=order,
                        manifest=deepcopy(manifest),
                    )
                    pair[role] = self._validate_game_identity(
                        summary, map_family=map_family, start_id=start_id, model=model
                    )
                results.append(pair)
        elif mode in ("autonomy", "exam"):
            for map_family in manifest["maps"]:
                start_id = manifest["start_ids"][map_family]
                model = manifest["candidate"]
                summary = run_game_fn(
                    map_family=map_family,
                    start_id=start_id,
                    model=model,
                    role="candidate",
                    order=0,
                    manifest=deepcopy(manifest),
                )
                results.append(
                    self._validate_game_identity(
                        summary, map_family=map_family, start_id=start_id, model=model
                    )
                )
        else:
            raise ValueError(f"unsupported trial mode: {mode!r}")

        report = self.ledger.settle(trial_id, results)
        if report_dir is not None:
            render_report(report, report_dir)
        return {
            "trial_id": trial_id,
            "mode": mode,
            "attempt": attempt,
            "report": report,
            "auto_promotion_paused": self.auto_promotion_paused(),
        }

    def promote(self, trial_id: int) -> dict[str, Any]:
        """Promote an eligible non-synthetic compare trial's candidate to stable."""
        self.ledger.promote(trial_id)
        return {
            "promoted": True,
            "stable": self.ledger.current(),
            "trial_id": trial_id,
        }

    def rollback(self, model_id: str) -> dict[str, Any]:
        """Roll back the active stable version to a previously stable model."""
        self.ledger.rollback(model_id)
        return {"rolled_back": True, "stable": self.ledger.current()}

    def export_report(self, trial_id: int, directory: str | Path) -> dict[str, Any]:
        """Render standalone HTML and JSON reports for a settled trial."""
        row = self.ledger.db.execute(
            "SELECT result FROM registration WHERE id=?", (trial_id,)
        ).fetchone()
        if not row or row[0] is None:
            raise ValueError(f"trial not found or not settled: {trial_id}")
        report = json.loads(row[0])
        render_report(report, directory)
        return report

    def status(self) -> dict[str, Any]:
        """Return full JSON-serializable judge ledger status for CLI and Web Console."""
        trial_rows = self.ledger.db.execute(
            "SELECT id, mode, attempt, manifest, result FROM registration ORDER BY id ASC"
        ).fetchall()
        trials: list[dict[str, Any]] = []
        for tid, mode, attempt, manifest_json, result_json in trial_rows:
            manifest = json.loads(manifest_json)
            report = json.loads(result_json) if result_json is not None else None
            trials.append(
                {
                    "trial_id": tid,
                    "mode": mode,
                    "attempt": attempt,
                    "candidate": manifest["candidate"],
                    "parent": manifest["parent"],
                    "difficulty": manifest["difficulty"],
                    "environment": manifest["environment"],
                    "synthetic": manifest["synthetic"],
                    "maps_count": len(manifest["maps"]),
                    "settled": report is not None,
                    "valid": report["valid"] if report is not None else None,
                    "passed": report["passed"] if report is not None else None,
                    "manifest": manifest,
                    "report": report,
                }
            )

        transition_rows = self.ledger.db.execute(
            "SELECT id, model, action, trial FROM transition ORDER BY id ASC"
        ).fetchall()
        transitions = [
            {"id": row_id, "model": model, "action": action, "trial_id": trial_id}
            for row_id, model, action, trial_id in transition_rows
        ]

        failures = self.consecutive_compare_failures()
        return {
            "stable": self.ledger.current(),
            "trials": trials,
            "transitions": transitions,
            "consecutive_compare_failures": failures,
            "auto_promotion_paused": failures >= CONSECUTIVE_FAILURE_PAUSE_THRESHOLD,
        }


class CurriculumManager:
    """Manages the P7 difficulty curriculum ladder with atomic JSON persistence."""

    def __init__(self, state_path: str | Path | None = None):
        self.state_path = Path(state_path) if state_path is not None else None
        if self.state_path is not None and self.state_path.exists():
            self.state = self._load(self.state_path)
        else:
            self.state = self._initial_state()
            if self.state_path is not None:
                self.persist()

    @staticmethod
    def _initial_state() -> dict[str, Any]:
        tiers: dict[str, dict[str, Any]] = {}
        for spec in CURRICULUM_TIERS:
            tiers[spec["name"]] = {
                "index": spec["index"],
                "name": spec["name"],
                "difficulty": spec["difficulty"],
                "size": spec["size"],
                "speed": spec["speed"],
                "is_practice": spec["is_practice"],
                "unlocked": spec["index"] == 0,
                "verified": False,
                "verified_model_id": None,
                "verified_at": None,
                "best_win_rate": None,
                "batches": [],
                "synthetic_batches": [],
            }
        return {
            "schema": CURRICULUM_SCHEMA,
            "current_tier": CURRICULUM_TIERS[0]["name"],
            "highest_verified_tier": None,
            "highest_verified_index": -1,
            "tiers": tiers,
            "regression_checks": [],
        }

    @staticmethod
    def _load(path: Path) -> dict[str, Any]:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("schema") != CURRICULUM_SCHEMA:
            raise ValueError(f"invalid curriculum state schema in {path}")
        tiers = data.get("tiers")
        if not isinstance(tiers, dict) or set(tiers.keys()) != set(_TIER_BY_NAME.keys()):
            raise ValueError(f"corrupted curriculum tier definitions in {path}")
        if data.get("current_tier") not in _TIER_BY_NAME:
            raise ValueError(f"invalid current_tier in {path}")
        if not isinstance(data.get("regression_checks"), list):
            raise ValueError(f"invalid regression_checks in {path}")
        if type(data.get("highest_verified_index")) is not int:
            raise ValueError(f"invalid highest_verified_index in {path}")
        return data

    def persist(self) -> Path | None:
        """Atomically persist curriculum state to disk as JSON."""
        if self.state_path is None:
            return None
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_persist(self.state_path, self.state)
        return self.state_path

    @staticmethod
    def get_tier(tier_name: str) -> dict[str, Any]:
        if tier_name not in _TIER_BY_NAME:
            raise ValueError(f"unknown curriculum tier: {tier_name!r}")
        return deepcopy(_TIER_BY_NAME[tier_name])

    @staticmethod
    def _validate_batch_games(
        tier: dict[str, Any],
        games: list[dict[str, Any]],
        *,
        model_id: str,
        synthetic: bool,
    ) -> None:
        if not isinstance(games, (list, tuple)):
            raise ValueError("games must be a list of game summary dicts")

        tier_name = tier["name"]
        expected_diff = tier["difficulty"]
        expected_size = tier["size"]
        expected_speed = tier["speed"]

        seen_env: str | None = None
        seen_maps: set[str] = set()
        seen_terminals: set[str] = set()

        for idx, g in enumerate(games):
            if not isinstance(g, dict):
                raise ValueError(f"game[{idx}] must be a dict")

            if g.get("difficulty") != expected_diff:
                raise ValueError(
                    f"game[{idx}] difficulty mismatch for tier {tier_name!r}: "
                    f"expected {expected_diff!r}, got {g.get('difficulty')!r}"
                )

            for size_key in ("size", "map_size"):
                g_size = g.get(size_key)
                if g_size is not None and g_size != expected_size:
                    raise ValueError(
                        f"game[{idx}] map size mismatch for tier {tier_name!r}: "
                        f"expected {expected_size!r}, got {g_size!r}"
                    )

            for speed_key in ("speed", "game_speed"):
                g_speed = g.get(speed_key)
                if g_speed is not None and g_speed != expected_speed:
                    raise ValueError(
                        f"game[{idx}] game speed mismatch for tier {tier_name!r}: "
                        f"expected {expected_speed!r}, got {g_speed!r}"
                    )

            if "tier" in g and g["tier"] != tier_name:
                raise ValueError(
                    f"game[{idx}] tier mismatch: expected {tier_name!r}, got {g['tier']!r}"
                )

            if "model" in g and g["model"] != model_id:
                raise ValueError(
                    f"game[{idx}] model mismatch: expected {model_id!r}, got {g['model']!r}"
                )

            if "synthetic" in g and g["synthetic"] is not synthetic:
                raise ValueError(
                    f"game[{idx}] synthetic flag mismatch: cannot mix synthetic and real evidence"
                )

            if "environment" in g:
                env = g["environment"]
                if not isinstance(env, str) or not env.strip():
                    raise ValueError(f"game[{idx}] environment must be a non-empty string")
                env_upper = env.upper()
                if "DIFFICULTY_" in env_upper and expected_diff not in env_upper:
                    raise ValueError(
                        f"game[{idx}] environment {env!r} conflicts with {expected_diff}"
                    )
                if "MAPSIZE_" in env_upper and expected_size not in env_upper:
                    raise ValueError(
                        f"game[{idx}] environment {env!r} conflicts with {expected_size}"
                    )
                if "GAMESPEED_" in env_upper and expected_speed not in env_upper:
                    raise ValueError(
                        f"game[{idx}] environment {env!r} conflicts with {expected_speed}"
                    )
                env_lower = env.lower()
                if expected_size == "MAPSIZE_STANDARD" and "duel" in env_lower:
                    raise ValueError(
                        f"game[{idx}] duel environment {env!r} cannot enter standard tier {tier_name!r}"
                    )
                if expected_size == "MAPSIZE_DUEL" and "standard" in env_lower:
                    raise ValueError(
                        f"game[{idx}] standard environment {env!r} cannot enter duel tier {tier_name!r}"
                    )
                if expected_speed == "GAMESPEED_STANDARD" and "online" in env_lower:
                    raise ValueError(
                        f"game[{idx}] online-speed environment {env!r} cannot enter standard tier {tier_name!r}"
                    )
                if expected_speed == "GAMESPEED_ONLINE" and "standard" in env_lower:
                    raise ValueError(
                        f"game[{idx}] standard-speed environment {env!r} cannot enter duel-practice tier {tier_name!r}"
                    )
                if seen_env is None:
                    seen_env = env
                elif env != seen_env:
                    raise ValueError(
                        f"game[{idx}] mixes environments within batch: {seen_env!r} vs {env!r}"
                    )

            map_family = g.get("map_family")
            if map_family is not None:
                if not isinstance(map_family, str) or not map_family:
                    raise ValueError(f"game[{idx}] map_family must be a non-empty string")
                if map_family in seen_maps:
                    raise ValueError(f"duplicate map_family in dev batch: {map_family!r}")
                seen_maps.add(map_family)

            terminal_id = g.get("terminal_id")
            if terminal_id is not None:
                if not isinstance(terminal_id, str) or not terminal_id:
                    raise ValueError(f"game[{idx}] terminal_id must be a non-empty string")
                if terminal_id in seen_terminals:
                    raise ValueError(f"duplicate terminal_id in dev batch: {terminal_id!r}")
                seen_terminals.add(terminal_id)

    @staticmethod
    def _evaluate_games(games: list[dict[str, Any]]) -> tuple[bool, list[str], dict[str, Any]]:
        total = len(games)
        wins = 0
        losses = 0
        incomplete = 0
        interventions = 0
        teacher_calls_total = 0
        rule_actions_total = 0
        invalid_teacher = False
        invalid_rules = False

        for g in games:
            outcome = g.get("outcome")
            intervention = g.get("intervention", False)
            teacher_calls = g.get("teacher_calls", 0)
            rule_actions = g.get("rule_actions", 0)

            clean_intervention = intervention is False
            if not clean_intervention:
                interventions += 1

            clean_teacher = type(teacher_calls) is int and teacher_calls == 0
            if type(teacher_calls) is int and teacher_calls >= 0:
                teacher_calls_total += teacher_calls
            else:
                invalid_teacher = True

            clean_rules = type(rule_actions) is int and rule_actions == 0
            if type(rule_actions) is int and rule_actions >= 0:
                rule_actions_total += rule_actions
            else:
                invalid_rules = True

            if outcome not in ("won", "lost"):
                incomplete += 1
            elif clean_intervention and clean_teacher and clean_rules:
                if outcome == "won":
                    wins += 1
                else:
                    losses += 1

        completed = wins + losses
        win_rate = (wins / total) if total > 0 else 0.0

        reasons: list[str] = []
        if total < P7_MIN_GAMES:
            reasons.append("insufficient_games")
        if incomplete > 0:
            reasons.append("incomplete_games")
        if interventions > 0:
            reasons.append("interventions_detected")
        if teacher_calls_total > 0 or invalid_teacher:
            reasons.append("teacher_calls_detected")
        if rule_actions_total > 0 or invalid_rules:
            reasons.append("rule_actions_detected")
        if completed != total and not reasons:
            reasons.append("incomplete_completion")
        if not (
            wins >= P7_MIN_WINS
            and total > 0
            and wins * P7_MIN_WIN_RATE_DEN >= total * P7_MIN_WIN_RATE_NUM
        ):
            reasons.append("win_rate_below_60pct")

        metrics = {
            "total": total,
            "completed": completed,
            "wins": wins,
            "losses": losses,
            "incomplete": incomplete,
            "interventions": interventions,
            "teacher_calls": teacher_calls_total,
            "rule_actions": rule_actions_total,
            "win_rate": win_rate,
        }
        return (len(reasons) == 0), reasons, metrics

    def _schedule_regression_checks(
        self, *, max_prior_index: int, triggered_by_tier: str, model_id: str, now: float
    ) -> list[dict[str, Any]]:
        scheduled: list[dict[str, Any]] = []
        for spec in CURRICULUM_TIERS:
            if spec["index"] > max_prior_index:
                break
            prior_name = spec["name"]
            if not self.state["tiers"][prior_name]["verified"]:
                continue
            existing_due = next(
                (
                    task
                    for task in self.state["regression_checks"]
                    if task["tier"] == prior_name and task["status"] == "due"
                ),
                None,
            )
            if existing_due is not None:
                existing_due["triggered_by_tier"] = triggered_by_tier
                existing_due["model_id"] = model_id
                scheduled.append(deepcopy(existing_due))
                continue
            task = {
                "id": f"reg-{len(self.state['regression_checks']) + 1}",
                "tier": prior_name,
                "triggered_by_tier": triggered_by_tier,
                "model_id": model_id,
                "status": "due",
                "created_at": now,
                "completed_at": None,
                "result": None,
            }
            self.state["regression_checks"].append(task)
            scheduled.append(deepcopy(task))
        return scheduled

    def record_dev_batch(
        self,
        tier_name: str,
        games: list[dict[str, Any]],
        *,
        model_id: str,
        synthetic: bool = False,
    ) -> dict[str, Any]:
        """Validate and evaluate a P7 dev batch, updating tier progression and regressions."""
        if tier_name not in _TIER_BY_NAME:
            raise ValueError(f"unknown curriculum tier: {tier_name!r}")
        if not isinstance(model_id, str) or not model_id.strip():
            raise ValueError("model_id must be a non-empty string")
        if type(synthetic) is not bool:
            raise ValueError("synthetic must be a bool")

        tier_spec = _TIER_BY_NAME[tier_name]
        tier_state = self.state["tiers"][tier_name]

        if not synthetic and not tier_state["unlocked"]:
            prev_name = CURRICULUM_TIERS[tier_spec["index"] - 1]["name"]
            raise ValueError(
                f"tier {tier_name!r} is locked; pass prior tier {prev_name!r} first"
            )

        self._validate_batch_games(
            tier_spec, games, model_id=model_id, synthetic=synthetic
        )

        criteria_met, reasons, metrics = self._evaluate_games(games)
        now = time.time()

        batch_record = {
            "tier": tier_name,
            "model_id": model_id,
            "synthetic": synthetic,
            "recorded_at": now,
            "criteria_met": criteria_met,
            "reasons": list(reasons),
            "metrics": deepcopy(metrics),
        }

        if synthetic:
            tier_state["synthetic_batches"].append(batch_record)
            self.persist()
            out_reasons = list(reasons)
            out_reasons.append("synthetic_cannot_verify_real_tier")
            return {
                "tier": tier_name,
                "model_id": model_id,
                "synthetic": True,
                "criteria_met": criteria_met,
                "passed": False,
                "verified": False,
                "advanced": False,
                "next_tier": None,
                "reasons": out_reasons,
                "metrics": metrics,
                "regression_checks_scheduled": [],
                "regression_checks_resolved": [],
            }

        tier_state["batches"].append(batch_record)

        # Resolve open regression checks if this batch re-tests a previously passed tier.
        current_idx = _TIER_BY_NAME[self.state["current_tier"]]["index"]
        tier_idx = tier_spec["index"]
        regression_resolved: list[dict[str, Any]] = []
        if tier_state["verified"] and tier_idx < current_idx:
            for task in self.state["regression_checks"]:
                if task["tier"] == tier_name and task["status"] in ("due", "failed"):
                    task["status"] = "passed" if criteria_met else "failed"
                    task["completed_at"] = now
                    task["result"] = deepcopy(batch_record)
                    regression_resolved.append(deepcopy(task))

        advanced = False
        next_tier: str | None = None
        scheduled_regressions: list[dict[str, Any]] = []

        if criteria_met:
            was_verified = tier_state["verified"]
            tier_state["verified"] = True
            tier_state["verified_model_id"] = model_id
            tier_state["verified_at"] = now
            if (
                tier_state["best_win_rate"] is None
                or metrics["win_rate"] > tier_state["best_win_rate"]
            ):
                tier_state["best_win_rate"] = metrics["win_rate"]

            if tier_idx > self.state["highest_verified_index"]:
                self.state["highest_verified_index"] = tier_idx
                self.state["highest_verified_tier"] = tier_name

            if tier_idx + 1 < len(CURRICULUM_TIERS):
                candidate_next = CURRICULUM_TIERS[tier_idx + 1]["name"]
                self.state["tiers"][candidate_next]["unlocked"] = True
                if current_idx <= tier_idx:
                    self.state["current_tier"] = candidate_next
                    advanced = True
                    next_tier = candidate_next
                    scheduled_regressions = self._schedule_regression_checks(
                        max_prior_index=tier_idx,
                        triggered_by_tier=candidate_next,
                        model_id=model_id,
                        now=now,
                    )
            elif not was_verified and tier_idx > 0:
                scheduled_regressions = self._schedule_regression_checks(
                    max_prior_index=tier_idx - 1,
                    triggered_by_tier=tier_name,
                    model_id=model_id,
                    now=now,
                )

        self.persist()
        return {
            "tier": tier_name,
            "model_id": model_id,
            "synthetic": False,
            "criteria_met": criteria_met,
            "passed": criteria_met,
            "verified": tier_state["verified"],
            "advanced": advanced,
            "next_tier": next_tier,
            "reasons": reasons,
            "metrics": metrics,
            "regression_checks_scheduled": scheduled_regressions,
            "regression_checks_resolved": regression_resolved,
        }

    def summary(self) -> dict[str, Any]:
        """Return current tier, ladder status, regression tasks due, and P7 disclaimer."""
        ladder = []
        for spec in CURRICULUM_TIERS:
            t = self.state["tiers"][spec["name"]]
            ladder.append(
                {
                    "index": t["index"],
                    "name": t["name"],
                    "difficulty": t["difficulty"],
                    "size": t["size"],
                    "speed": t["speed"],
                    "is_practice": t["is_practice"],
                    "unlocked": t["unlocked"],
                    "verified": t["verified"],
                    "verified_model_id": t["verified_model_id"],
                    "verified_at": t["verified_at"],
                    "best_win_rate": t["best_win_rate"],
                    "real_batches_count": len(t["batches"]),
                    "synthetic_batches_count": len(t["synthetic_batches"]),
                }
            )
        due = [
            deepcopy(task)
            for task in self.state["regression_checks"]
            if task["status"] == "due"
        ]
        failed = [
            deepcopy(task)
            for task in self.state["regression_checks"]
            if task["status"] == "failed"
        ]
        return {
            "current_tier": self.state["current_tier"],
            "highest_verified_tier": self.state["highest_verified_tier"],
            "ladder": ladder,
            "regression_tasks_due": due,
            "regression_failures": failed,
            "regression_history": deepcopy(self.state["regression_checks"]),
            "disclaimer": CURRICULUM_DISCLAIMER,
        }
