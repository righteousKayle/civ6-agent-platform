"""Crash-recoverable V1 full-episode runner, live write safety guard, and DAgger sampler."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
import importlib
import inspect
import json
import math
import os
from pathlib import Path
import re
import secrets
import time
from typing import Any, Callable
from uuid import uuid4

import torch

from agent_v1.coordinator.session import exclusive, persist
from agent_v1.data.api import SPLITS, partition, validate_event
from agent_v1.data.teacher import packet, validate_input
from agent_v1.player.api import collate, decide
from agent_v1.trainer.runner import digest as model_digest
from agent_v1.world.api import QueryCache, advance, empty_memory, encode

SCHEMA_VERSION = "xw.agent.v1.0"
SAVE_SLOT_RE = re.compile(r"XW_[0-9a-f]{24}")
READ_ONLY_LIFECYCLE_OPS = frozenset({"status", "slot_size", "check", "list", "info"})
RUNNER_MODES = ("rollout", "eval", "compare", "exam", "autonomy", "demo", "branch")
VALID_RECEIPT_STATUSES = ("confirmed", "queued", "unknown", "rejected", "interrupted")


def make_save_slot() -> str:
    """Return a private campaign slot matching civ6_advisor lifecycle SLOT (XW_<24 lowercase hex>)."""
    return "XW_" + secrets.token_hex(12)


class BridgeTransport:
    """Transport wrapper over an offline mock or live MCP+Lifecycle bridge with a fail-closed write guard."""

    def __init__(
        self,
        bridge: Any,
        *,
        synthetic: bool = True,
        allow_live_writes: bool = False,
        lifecycle_fn: Callable[[dict[str, Any]], Any] | None = None,
    ):
        if type(synthetic) is not bool:
            raise ValueError("synthetic must be a bool")
        if type(allow_live_writes) is not bool:
            raise ValueError("allow_live_writes must be a bool")
        self.bridge = bridge
        self.synthetic = synthetic
        self.allow_live_writes = allow_live_writes
        self.lifecycle_fn = lifecycle_fn

    def _require_write_allowed(self) -> None:
        if not self.synthetic and not self.allow_live_writes:
            raise PermissionError("live game writes disabled")

    def ensure_write_allowed(self) -> None:
        """Raise PermissionError if writes are blocked by the live-write safety guard."""
        self._require_write_allowed()

    @property
    def supports_inspect_map(self) -> bool:
        return hasattr(self.bridge, "inspect_map") or hasattr(self.bridge, "call")

    @property
    def supports_lifecycle(self) -> bool:
        return self.lifecycle_fn is not None or hasattr(self.bridge, "lifecycle")

    def inspect(self) -> dict[str, Any]:
        return deepcopy(self.bridge.inspect())

    def inspect_map(self) -> dict[str, Any]:
        if hasattr(self.bridge, "inspect_map"):
            return deepcopy(self.bridge.inspect_map())
        if hasattr(self.bridge, "call"):
            return deepcopy(self.bridge.call("inspect_map"))
        raise NotImplementedError("bridge does not implement inspect_map")

    def check(
        self,
        snapshot: dict[str, Any],
        item: dict[str, Any],
        request_id: str,
        *,
        action_request: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not isinstance(request_id, str) or not request_id:
            raise ValueError("request_id must be a non-empty string")
        if hasattr(self.bridge, "check"):
            checked = self.bridge.check(deepcopy(snapshot), deepcopy(item), request_id)
        elif hasattr(self.bridge, "call") and action_request is not None:
            payload = dict(
                action_request,
                session=snapshot["session"],
                turn=snapshot["turn"],
                request_id=request_id,
                check_only=True,
            )
            status = self.bridge.call("execute_game_action", payload)
            if status.get("request_id") != request_id or status.get("status") != "ready":
                raise ValueError("native preflight failed: " + str(status.get("status")))
            checked = payload
        else:
            raise NotImplementedError("bridge does not implement check")

        if not isinstance(checked, dict):
            raise ValueError("preflight must return a dict payload")
        if "request_id" in checked and checked["request_id"] != request_id:
            raise ValueError("preflight request identity mismatch")
        if "status" in checked and checked["status"] not in ("ready", "ok", None):
            raise ValueError(f"preflight failed: {checked['status']!r}")
        if "action" in checked:
            payload = deepcopy(checked)
            payload.setdefault("request_id", request_id)
            return payload
        if action_request is not None:
            payload = deepcopy(action_request)
            payload.update(
                session=snapshot.get("session"),
                turn=snapshot.get("turn"),
                request_id=request_id,
                check_only=True,
            )
            return payload
        payload = deepcopy(checked)
        payload["request_id"] = request_id
        return payload

    def submit(self, payload: dict[str, Any]) -> Any:
        self._require_write_allowed()
        return self.bridge.submit(deepcopy(payload))

    def events_after(self, cursor: str | None = None) -> dict[str, Any]:
        if hasattr(self.bridge, "events_after"):
            raw = self.bridge.events_after(cursor)
        elif hasattr(self.bridge, "call"):
            args = {"after": cursor} if cursor is not None else {}
            raw = self.bridge.call("list_game_events", args)
        else:
            return {"events": [], "next_cursor": cursor}
        if isinstance(raw, list):
            return {"events": deepcopy(raw), "next_cursor": cursor}
        if isinstance(raw, dict):
            events = raw.get("events", [])
            if not isinstance(events, list):
                raise ValueError("events_after events must be a list")
            return {
                "events": deepcopy(events),
                "next_cursor": raw.get("next_cursor", cursor),
            }
        raise ValueError("invalid events_after response")

    def lifecycle(self, req: dict[str, Any]) -> Any:
        if not isinstance(req, dict) or not isinstance(req.get("op"), str) or not req["op"]:
            raise ValueError("invalid lifecycle request")
        op = req["op"]
        if op not in READ_ONLY_LIFECYCLE_OPS:
            self._require_write_allowed()
        if op in ("save", "load", "resume"):
            slot = req.get("slot")
            if not isinstance(slot, str) or not slot:
                raise ValueError("lifecycle save/load/resume requires a non-empty slot")
            if not self.synthetic and not SAVE_SLOT_RE.fullmatch(slot):
                raise ValueError(f"invalid live save slot: {slot!r}")
        if self.lifecycle_fn is not None:
            return self.lifecycle_fn(deepcopy(req))
        if hasattr(self.bridge, "lifecycle"):
            return self.bridge.lifecycle(deepcopy(req))
        raise NotImplementedError("bridge does not implement lifecycle")


@dataclass
class AdapterBundle:
    """Pluggable full-turn adapter callbacks with lazy default import from full_adapter."""

    observe_turn: Callable[..., dict[str, Any]] | None = None
    turn_request: Callable[[dict[str, Any]], dict[str, Any]] | None = None
    verify_receipt: Callable[..., dict[str, Any]] | None = None
    extract_terminal: Callable[..., dict[str, Any] | None] | None = None
    handle_query: Callable[..., Any] | None = None

    @classmethod
    def default(cls) -> AdapterBundle:
        full_adapter = importlib.import_module(
            "agent_v1.coordinator.development.full_adapter"
        )

        return cls(
            observe_turn=full_adapter.observe_turn,
            turn_request=full_adapter.turn_request,
            verify_receipt=full_adapter.verify_receipt,
            extract_terminal=full_adapter.extract_terminal,
            handle_query=getattr(full_adapter, "handle_query", None),
        )

    def _resolve(self, field: str) -> Callable[..., Any]:
        fn = getattr(self, field)
        if fn is not None:
            return fn
        full_adapter = importlib.import_module(
            "agent_v1.coordinator.development.full_adapter"
        )

        fn = getattr(full_adapter, field)
        setattr(self, field, fn)
        return fn

    def call_observe_turn(
        self,
        snapshot: dict[str, Any],
        *,
        map_snapshot: dict[str, Any] | None = None,
        memory: dict[str, Any] | None = None,
        query_results: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        fn = self._resolve("observe_turn")
        params = inspect.signature(fn).parameters
        has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
        snap = deepcopy(snapshot)
        if (
            map_snapshot is not None
            and "map_snapshot" not in params
            and not has_var_kw
            and isinstance(map_snapshot, dict)
            and "tiles" in map_snapshot
            and "tiles" not in snap
        ):
            snap["tiles"] = deepcopy(map_snapshot["tiles"])
        kwargs: dict[str, Any] = {}
        if "map_snapshot" in params or has_var_kw:
            kwargs["map_snapshot"] = deepcopy(map_snapshot)
        if "memory" in params or has_var_kw:
            kwargs["memory"] = deepcopy(memory)
        if "query_results" in params or (has_var_kw and query_results):
            kwargs["query_results"] = deepcopy(query_results or {})
        return fn(snap, **kwargs)

    def call_turn_request(self, item: dict[str, Any]) -> dict[str, Any]:
        fn = self._resolve("turn_request")
        req = fn(deepcopy(item))
        if not isinstance(req, dict):
            raise ValueError("turn_request must return a dict")
        return req

    def call_verify_receipt(
        self,
        before_snapshot: dict[str, Any],
        after_snapshot: dict[str, Any],
        item: dict[str, Any],
        *,
        events: list[dict[str, Any]] | None = None,
        submit_status: Any = None,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        fn = self._resolve("verify_receipt")
        params = inspect.signature(fn).parameters
        has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
        optional = {
            "events": deepcopy(events) if events is not None else [],
            "submit_status": submit_status,
            "request_id": request_id,
        }
        kwargs = {
            k: v for k, v in optional.items() if k in params or has_var_kw
        }
        verdict = fn(
            deepcopy(before_snapshot),
            deepcopy(after_snapshot),
            deepcopy(item),
            **kwargs,
        )
        if verdict is None:
            if submit_status in ("rejected", "blocked"):
                return {
                    "status": "rejected",
                    "after_obs_id": None,
                    "evidence": {"native_status": submit_status},
                }
            if submit_status in ("submitted", "queued"):
                return {
                    "status": "queued",
                    "after_obs_id": None,
                    "evidence": {"native_status": submit_status},
                }
            return {
                "status": "unknown",
                "after_obs_id": None,
                "evidence": {},
            }
        if not isinstance(verdict, dict):
            raise ValueError("verify_receipt must return a dict or None")
        if "status" not in verdict:
            if "after_obs_id" in verdict and "evidence" in verdict:
                return {"status": "confirmed", **verdict}
            raise ValueError(
                "verify_receipt dict must include 'status' or ('after_obs_id', 'evidence')"
            )
        return verdict

    def call_extract_terminal(
        self,
        snapshot: dict[str, Any],
        events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        fn = self._resolve("extract_terminal")
        params = inspect.signature(fn).parameters
        has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
        ev = deepcopy(events) if events is not None else []
        if "events" in params or has_var_kw:
            return fn(deepcopy(snapshot), events=ev)
        positional = [
            p
            for p in params.values()
            if p.kind
            in (
                inspect.Parameter.POSITIONAL_ONLY,
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
            )
        ]
        has_var_pos = any(
            p.kind == inspect.Parameter.VAR_POSITIONAL for p in params.values()
        )
        if has_var_pos or len(positional) >= 2:
            return fn(deepcopy(snapshot), ev)
        return fn(deepcopy(snapshot))

    def call_handle_query(
        self,
        transport: BridgeTransport,
        snapshot: dict[str, Any],
        item: dict[str, Any],
        *,
        map_snapshot: dict[str, Any] | None = None,
    ) -> Any:
        fn = self.handle_query
        if fn is None:
            try:
                full_adapter = importlib.import_module(
                    "agent_v1.coordinator.development.full_adapter"
                )
                fn = getattr(full_adapter, "handle_query", None)
                if fn is not None:
                    self.handle_query = fn
            except ImportError:
                fn = None
        if fn is None:
            return {
                "snapshot": transport.inspect(),
                "map": transport.inspect_map() if transport.supports_inspect_map else None,
            }
        params = inspect.signature(fn).parameters
        has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
        positional = [
            p
            for p in params.values()
            if p.kind
            in (
                inspect.Parameter.POSITIONAL_ONLY,
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
            )
        ]
        has_var_pos = any(
            p.kind == inspect.Parameter.VAR_POSITIONAL for p in params.values()
        )
        kw = (
            {"map_snapshot": deepcopy(map_snapshot)}
            if ("map_snapshot" in params or has_var_kw) and map_snapshot is not None
            else {}
        )
        if has_var_pos or len(positional) >= 3:
            return fn(transport, deepcopy(snapshot), deepcopy(item), **kw)
        if len(positional) == 2:
            if positional[0].name in ("snapshot", "state", "snap"):
                return fn(deepcopy(snapshot), deepcopy(item), **kw)
            return fn(transport, deepcopy(item), **kw)
        return fn(deepcopy(item), **kw)


def _validate_terminal(terminal: Any) -> dict[str, Any] | None:
    if terminal is None:
        return None
    if not isinstance(terminal, dict):
        raise ValueError("terminal must be a dict or None")
    if (
        terminal.get("outcome") not in ("won", "lost")
        or not isinstance(terminal.get("victory_type"), str)
        or not terminal["victory_type"]
        or not isinstance(terminal.get("evidence_id"), str)
        or not terminal["evidence_id"]
    ):
        raise ValueError(f"invalid terminal record: {terminal!r}")
    return dict(
        outcome=terminal["outcome"],
        victory_type=terminal["victory_type"],
        evidence_id=terminal["evidence_id"],
    )


def _safe_filename_token(value: str, label: str) -> str:
    if (
        not isinstance(value, str)
        or not value
        or "/" in value
        or "\\" in value
        or value in (".", "..")
    ):
        raise ValueError(f"invalid {label}: {value!r}")
    return value


def _default_split_for_mode(mode: str) -> str:
    if mode == "compare":
        return "compare"
    if mode == "exam":
        return "exam"
    if mode in ("eval", "autonomy"):
        return "dev"
    return "train"


def _resolve_meta_mode(mode: str, split: str) -> str:
    if mode in ("rollout", "demo", "branch", "compare", "exam"):
        return mode
    if split == "compare":
        return "compare"
    if split == "exam":
        return "exam"
    return "rollout"


class EpisodeRunner:
    """Crash-recoverable V1 full-episode execution engine across rollout/eval/demo/branch modes."""

    def __init__(
        self,
        work_dir: str | Path,
        *,
        transport: BridgeTransport,
        mode: str,
        map_family: str,
        episode_id: str,
        environment: str,
        difficulty: str = "DIFFICULTY_PRINCE",
        start_id: str | None = None,
        save_id: str | None = None,
        session_id: str | None = None,
        split: str | None = None,
        model: Any = None,
        model_id: str | None = None,
        coach: Any = None,
        adapter: AdapterBundle | None = None,
        memory: dict[str, Any] | None = None,
        initial_step: int = 0,
        seed: int = 1,
        max_steps: int = 500,
        max_queries_per_step: int = 4,
        max_recoveries: int = 2,
        time_budget_s: float | None = None,
        save_every: int | None = None,
        max_reconcile_polls: int = 4,
        poll_interval_s: float = 0.0,
        max_refresh_retries: int = 4,
        pair_id: str | None = None,
        arm: str | None = None,
        forced_key: str | None = None,
        continuation_model: str | None = None,
        branch_sample: bool = False,
        settings_digest: str | None = None,
        session_path: str | Path | None = None,
        trajectory_path: str | Path | None = None,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
    ):
        if not isinstance(transport, BridgeTransport):
            raise ValueError("transport must be a BridgeTransport")
        if mode not in RUNNER_MODES:
            raise ValueError(f"unsupported runner mode: {mode!r}")

        resolved_split = _default_split_for_mode(mode) if split is None else split
        if resolved_split not in SPLITS:
            raise ValueError(f"unsupported split: {resolved_split!r}")

        if mode == "demo" and resolved_split not in ("train", "dev"):
            raise ValueError("demo mode is restricted to train/dev splits")
        if mode == "branch" and resolved_split not in ("train", "dev"):
            raise ValueError("branch mode is restricted to train/dev splits")
        if mode == "rollout" and resolved_split not in ("train", "dev"):
            raise ValueError("rollout mode is restricted to train/dev splits")
        if mode in ("compare", "exam") and resolved_split == "train":
            raise ValueError(f"{mode} mode cannot run on train split")

        for field_name, val in (
            ("map_family", map_family),
            ("episode_id", episode_id),
            ("environment", environment),
            ("difficulty", difficulty),
        ):
            if not isinstance(val, str) or not val:
                raise ValueError(f"{field_name} must be a non-empty string")
        _safe_filename_token(episode_id, "episode_id")

        if type(initial_step) is not int or initial_step < 0:
            raise ValueError("initial_step must be a non-negative integer")
        if type(max_steps) is not int or max_steps < 0:
            raise ValueError("max_steps must be a non-negative integer")
        if type(max_queries_per_step) is not int or max_queries_per_step < 0:
            raise ValueError("max_queries_per_step must be a non-negative integer")
        if type(max_recoveries) is not int or max_recoveries < 0:
            raise ValueError("max_recoveries must be a non-negative integer")
        if time_budget_s is not None and (
            isinstance(time_budget_s, bool)
            or not isinstance(time_budget_s, (int, float))
            or time_budget_s < 0
        ):
            raise ValueError("time_budget_s must be None or a non-negative number")
        if save_every is not None and (type(save_every) is not int or save_every < 1):
            raise ValueError("save_every must be None or a positive integer")

        if mode in ("rollout", "eval", "compare", "exam", "autonomy"):
            if model is None:
                raise ValueError(f"{mode} mode requires a student model")
            if coach is not None:
                raise ValueError(f"teacher coach forbidden in {mode} mode")
        elif mode == "demo":
            if coach is None:
                raise ValueError("demo mode requires a coach")
        elif mode == "branch":
            if model is None:
                raise ValueError("branch mode requires a frozen continuation student model")
            if coach is not None:
                raise ValueError("teacher coach forbidden in branch mode")
            if not isinstance(save_id, str) or not save_id:
                raise ValueError("branch mode requires save_id")
            if not isinstance(pair_id, str) or not pair_id:
                raise ValueError("branch mode requires pair_id")
            if arm not in ("A", "B"):
                raise ValueError("branch mode requires arm 'A' or 'B'")
            if not isinstance(forced_key, str) or not forced_key:
                raise ValueError("branch mode requires forced_key")

        resolved_model_id = model_id
        if resolved_model_id is None:
            if model is not None:
                resolved_model_id = model_digest(model)
            else:
                resolved_model_id = getattr(coach, "model", None) or "teacher"
        if not isinstance(resolved_model_id, str) or not resolved_model_id:
            raise ValueError("model_id must be a non-empty string")

        branch_cfg: dict[str, Any] | None = None
        if mode == "branch":
            resolved_cont = continuation_model or resolved_model_id
            if not isinstance(resolved_cont, str) or not resolved_cont:
                raise ValueError("continuation_model must be a non-empty string")
            if model_id is not None and continuation_model is not None and model_id != continuation_model:
                raise ValueError("branch model_id must match continuation_model")
            resolved_model_id = resolved_cont
            branch_cfg = dict(
                pair_id=pair_id,
                save_id=save_id,
                arm=arm,
                forced_key=forced_key,
                continuation_model=resolved_cont,
            )

        init_memory = empty_memory() if memory is None else deepcopy(memory)
        if init_memory.get("through_step", -1) >= initial_step:
            raise ValueError("initial memory through_step must be < initial_step")

        self.work_dir = Path(work_dir)
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.transport = transport
        self.synthetic = transport.synthetic
        self.lock_name = "offline-test" if self.synthetic else "game"
        self.mode = mode
        self.meta_mode = _resolve_meta_mode(mode, resolved_split)
        self.split = resolved_split
        self.model = model
        self.coach = coach
        self.adapter = AdapterBundle() if adapter is None else adapter
        self.seed = seed
        self.max_steps = max_steps
        self.max_queries_per_step = max_queries_per_step
        self.max_recoveries = max_recoveries
        self.time_budget_s = time_budget_s
        self.save_every = save_every
        self.max_reconcile_polls = max(0, int(max_reconcile_polls))
        self.poll_interval_s = max(0.0, float(poll_interval_s))
        self.max_refresh_retries = max(1, int(max_refresh_retries))
        self.branch_sample = bool(branch_sample)
        self._clock = clock
        self._wall_clock = wall_clock
        self._run_mono_start = self._clock()
        self.query_cache = QueryCache()

        self.session_path = (
            Path(session_path)
            if session_path is not None
            else self.work_dir / f"{episode_id}.session.json"
        )
        self.trajectory_path = (
            Path(trajectory_path)
            if trajectory_path is not None
            else self.work_dir / f"{episode_id}.trajectory.jsonl"
        )
        self.session_path.parent.mkdir(parents=True, exist_ok=True)
        self.trajectory_path.parent.mkdir(parents=True, exist_ok=True)

        resolved_start_id = start_id if start_id is not None else (save_id or f"start-{map_family}")
        expected_identity = dict(
            episode_id=episode_id,
            mode=mode,
            meta_mode=self.meta_mode,
            split=resolved_split,
            synthetic=self.synthetic,
            map_family=map_family,
            start_id=resolved_start_id,
            save_id=save_id,
            session_id=session_id,
            model=resolved_model_id,
            environment=environment,
            difficulty=difficulty,
            initial_step=initial_step,
            branch=branch_cfg,
            settings_digest=settings_digest,
        )

        self._resumed_with_pending = False
        with exclusive(self.work_dir, self.lock_name):
            self._open(expected_identity, init_memory)

    def _open(
        self, expected: dict[str, Any], init_memory: dict[str, Any]
    ) -> None:
        if self.session_path.exists():
            loaded = json.loads(self.session_path.read_text(encoding="utf-8"))
            if loaded.get("schema") != SCHEMA_VERSION:
                raise ValueError("session schema mismatch")
            for key in (
                "episode_id",
                "mode",
                "meta_mode",
                "split",
                "synthetic",
                "map_family",
                "start_id",
                "save_id",
                "model",
                "environment",
                "difficulty",
                "initial_step",
                "branch",
            ):
                if loaded.get(key) != expected[key]:
                    raise ValueError(
                        f"wrong checkpoint identity for {key}: "
                        f"persisted={loaded.get(key)!r} != requested={expected[key]!r}"
                    )
            if (
                expected["session_id"] is not None
                and loaded.get("session_id") is not None
                and loaded.get("session_id") != expected["session_id"]
            ):
                raise ValueError(
                    f"wrong session identity: persisted={loaded.get('session_id')!r} "
                    f"!= requested={expected['session_id']!r}"
                )
            self.state = loaded
            if expected["session_id"] is not None and self.state.get("session_id") is None:
                self.state["session_id"] = expected["session_id"]
                persist(self.session_path, self.state)
            if self.state.get("pending") is not None:
                self._resumed_with_pending = True
            return

        self.state = dict(
            schema=SCHEMA_VERSION,
            episode_id=expected["episode_id"],
            mode=expected["mode"],
            meta_mode=expected["meta_mode"],
            split=expected["split"],
            synthetic=expected["synthetic"],
            map_family=expected["map_family"],
            start_id=expected["start_id"],
            save_id=expected["save_id"],
            session_id=expected["session_id"],
            model=expected["model"],
            environment=expected["environment"],
            difficulty=expected["difficulty"],
            initial_step=expected["initial_step"],
            step=expected["initial_step"],
            memory=deepcopy(init_memory),
            last_confirmed=None,
            consumed_obs=None,
            event_cursor=None,
            pending=None,
            terminal=None,
            interrupted_reason=None,
            intervention=False,
            teacher_calls=0,
            rule_actions=0,
            recoveries=0,
            steps_executed=0,
            consecutive_rejections=0,
            saved_turns=[],
            checkpoints=[],
            branch_loaded=False,
            branch=deepcopy(expected["branch"]),
            settings_digest=expected["settings_digest"],
            started_at=self._wall_clock(),
            ended_at=None,
            trajectory_path=str(self.trajectory_path),
        )
        persist(self.session_path, self.state)

    def _check_owner(self) -> None:
        disk = json.loads(self.session_path.read_text(encoding="utf-8"))
        if self.state != disk:
            raise ValueError("stale session owner")

    def _step_seed(self, query_idx: int = 0) -> int:
        return (self.seed * 1_000_003 + self.state["step"] * 9_176 + query_idx) & 0x7FFFFFFF

    def _time_exhausted(self) -> bool:
        if self.time_budget_s is None:
            return False
        return (self._clock() - self._run_mono_start) >= self.time_budget_s

    def _verify_snapshot_identity(self, snapshot: dict[str, Any]) -> None:
        if not isinstance(snapshot, dict):
            raise ValueError("bridge snapshot must be a dict")
        snap_save = snapshot.get("save_id")
        if (
            self.state["save_id"] is not None
            and snap_save is not None
            and snap_save != self.state["save_id"]
        ):
            raise ValueError(
                f"bridge save_id mismatch: expected {self.state['save_id']!r}, got {snap_save!r}"
            )
        snap_session = snapshot.get("session")
        if self.state["session_id"] is None:
            if snap_session is not None:
                self.state["session_id"] = snap_session
                persist(self.session_path, self.state)
        elif snap_session != self.state["session_id"]:
            raise ValueError(
                f"bridge session mismatch: expected {self.state['session_id']!r}, got {snap_session!r}"
            )

    def _append_trajectory(self, event: dict[str, Any]) -> None:
        req_id = event["result"]["request_id"]
        if self.trajectory_path.exists():
            with self.trajectory_path.open("r", encoding="utf-8") as fh:
                for line in fh:
                    text = line.strip()
                    if not text:
                        continue
                    existing = json.loads(text)
                    if existing.get("result", {}).get("request_id") == req_id:
                        return
        line = json.dumps(event, sort_keys=True, ensure_ascii=False, allow_nan=False)
        with self.trajectory_path.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
            fh.flush()
            os.fsync(fh.fileno())

    def _mark_interrupted(self, reason: str) -> dict[str, Any]:
        self.state["interrupted_reason"] = reason
        if self.state["ended_at"] is None:
            self.state["ended_at"] = self._wall_clock()
        persist(self.session_path, self.state)
        return {"status": "interrupted", "reason": reason}

    def _maybe_save_checkpoint(self, snapshot: dict[str, Any]) -> None:
        if self.save_every is None or not self.transport.supports_lifecycle:
            return
        if snapshot.get("active") is not True or snapshot.get("finished") is True:
            return
        turn = snapshot.get("turn")
        if type(turn) is not int or turn < 1:
            return
        if turn % self.save_every != 0 or turn in self.state["saved_turns"]:
            return
        slot = make_save_slot()
        identity = (
            self.state["save_id"]
            or self.state["session_id"]
            or self.state["episode_id"]
        )
        self.transport.lifecycle(
            {
                "op": "save",
                "slot": slot,
                "turn": turn,
                "identity": identity,
            }
        )
        self.state["saved_turns"].append(turn)
        self.state["checkpoints"].append(
            {"turn": turn, "step": self.state["step"], "slot": slot}
        )
        persist(self.session_path, self.state)

    def _build_meta(self, decision: dict[str, Any]) -> dict[str, Any]:
        s = self.state
        meta: dict[str, Any] = {
            "schema": SCHEMA_VERSION,
            "synthetic": s["synthetic"],
            "map_family": s["map_family"],
            "episode_id": s["episode_id"],
            "split": s["split"],
            "mode": s["meta_mode"],
            "model": s["model"],
            "environment": s["environment"],
            "step": s["step"],
        }
        if s["meta_mode"] == "rollout" and s["step"] == 0 and s["initial_step"] == 0:
            meta["episode_start"] = True
        if s["mode"] in ("eval", "autonomy") and s["meta_mode"] != s["mode"]:
            meta["eval_mode"] = s["mode"]
        if s["mode"] in ("rollout", "eval", "compare", "exam", "autonomy"):
            meta["teacher_calls"] = 0
            meta["rule_actions"] = 0
        elif decision.get("source") == "teacher":
            meta["teacher_calls"] = 1
            meta["rule_actions"] = 0
        elif decision.get("source") == "rule":
            meta["teacher_calls"] = 0
            meta["rule_actions"] = 1
        if s["mode"] == "branch":
            b = s["branch"]
            meta.update(
                pair_id=b["pair_id"],
                save_id=b["save_id"],
                arm=b["arm"],
                continuation_model=b["continuation_model"],
            )
        return meta

    def _choose_decision(
        self,
        inp: dict[str, Any],
        enc: dict[str, Any],
        *,
        query_idx: int = 0,
    ) -> dict[str, Any]:
        mode = self.state["mode"]
        obs_id = inp["state"]["obs_id"]
        legal_items = [a for a in inp["actions"]["items"] if a["legal"]]
        legal_keys = {a["key"] for a in legal_items}

        if mode == "rollout":
            decision = decide(
                self.model, enc, sample=True, seed=self._step_seed(query_idx)
            )
            if decision.get("status") == "refresh":
                return decision
            if decision.get("source") != "student" or decision.get("logp") is None:
                raise ValueError("rollout mode requires stochastic student decision")
            return decision

        if mode in ("eval", "compare", "exam", "autonomy"):
            decision = decide(
                self.model, enc, sample=False, seed=self._step_seed(query_idx)
            )
            if decision.get("status") == "refresh":
                return decision
            if decision.get("source") != "student" or decision.get("logp") is not None:
                raise ValueError("eval mode requires deterministic student decision")
            return decision

        if mode == "demo":
            if len(legal_items) == 1:
                try:
                    decision = self.coach.propose(deepcopy(inp))
                except ValueError as exc:
                    if "no meaningful choice" not in str(exc):
                        raise
                    return {
                        "obs_id": obs_id,
                        "key": legal_items[0]["key"],
                        "source": "rule",
                        "plan": None,
                        "logp": None,
                        "value": None,
                    }
            else:
                decision = self.coach.propose(deepcopy(inp))
            if not isinstance(decision, dict):
                raise ValueError("coach must return a decision dict")
            if decision.get("source") != "teacher":
                raise ValueError("demo coach decision must have source='teacher'")
            if decision.get("logp") is not None:
                raise ValueError("teacher decision must not invent logp")
            if decision.get("obs_id") != obs_id:
                raise ValueError("teacher decision obs_id mismatch")
            if decision.get("key") not in legal_keys:
                raise ValueError("teacher decision selected illegal key")
            decision = deepcopy(decision)
            decision.setdefault("value", None)
            decision.setdefault("plan", None)
            return decision

        if mode == "branch":
            if self.state["step"] == self.state["initial_step"]:
                forced_key = self.state["branch"]["forced_key"]
                if forced_key not in legal_keys:
                    raise ValueError(f"forced_key {forced_key!r} is not legal at branch start")
                return {
                    "obs_id": obs_id,
                    "key": forced_key,
                    "source": "branch",
                    "plan": None,
                    "logp": None,
                    "value": None,
                }
            decision = decide(
                self.model,
                enc,
                sample=self.branch_sample,
                seed=self._step_seed(query_idx),
            )
            if decision.get("status") == "refresh":
                return decision
            if decision.get("source") != "student":
                raise ValueError("branch continuation requires student decision")
            return decision

        raise ValueError(f"unsupported mode: {mode!r}")

    def _reconcile_pending(self, *, is_recovery: bool = False) -> dict[str, Any]:
        s = self.state
        pending = s["pending"]
        if pending is None:
            raise ValueError("no pending request to reconcile")

        if is_recovery and not pending.get("recovery_counted", False):
            s["recoveries"] += 1
            pending["recovery_counted"] = True
            pending["event"]["result"]["recovered"] = True
            persist(self.session_path, s)
            if s["recoveries"] > self.max_recoveries:
                return self._mark_interrupted("recovery_budget_exhausted")

        # Strictly read-only inspection and event retrieval — NEVER resubmit.
        after_snapshot = self.transport.inspect()
        self._verify_snapshot_identity(after_snapshot)
        ev_resp = self.transport.events_after(pending.get("before_cursor"))
        events = ev_resp["events"]
        next_cursor = ev_resp["next_cursor"]

        orig_result = pending["event"]["result"]
        verdict = self.adapter.call_verify_receipt(
            pending["before_snapshot"],
            after_snapshot,
            pending["item"],
            events=events,
            submit_status=pending.get("submit_status"),
            request_id=orig_result["request_id"],
        )

        raw_status = verdict.get("status", "unknown")
        status = "queued" if raw_status == "pending" else raw_status
        if status not in VALID_RECEIPT_STATUSES:
            raise ValueError(f"invalid receipt status: {raw_status!r}")

        for key in ("request_id", "key", "obs_id"):
            if key in verdict and verdict[key] is not None and verdict[key] != orig_result[key]:
                raise ValueError(f"mismatched receipt {key}")

        terminal = _validate_terminal(verdict.get("terminal"))
        if terminal is None:
            terminal = _validate_terminal(
                self.adapter.call_extract_terminal(after_snapshot, events)
            )

        event = deepcopy(pending["event"])
        event["result"].update(
            status=status,
            after_obs_id=verdict.get("after_obs_id"),
            evidence=deepcopy(verdict.get("evidence") or {}),
            terminal=deepcopy(terminal),
            intervention=bool(verdict.get("intervention", False)),
            recovered=bool(orig_result.get("recovered", False) or is_recovery),
        )

        errors = validate_event(event)
        if errors:
            raise ValueError(f"invalid event receipt: {errors}")

        new_memory = advance(s["memory"], event)
        s["memory"] = new_memory
        s["event_cursor"] = next_cursor
        if event["result"]["intervention"]:
            s["intervention"] = True

        if status in ("confirmed", "rejected"):
            self._append_trajectory(event)
            if status == "confirmed":
                s["last_confirmed"] = event["result"]["request_id"]
                s["consumed_obs"] = event["result"]["obs_id"]
                s["consecutive_rejections"] = 0
            else:
                s["consecutive_rejections"] = s.get("consecutive_rejections", 0) + 1
            if event["decision"]["source"] == "teacher":
                s["teacher_calls"] += 1
            elif event["decision"]["source"] == "rule":
                s["rule_actions"] += 1
            s["step"] += 1
            s["steps_executed"] += 1
            s["pending"] = None
            if terminal is not None:
                s["terminal"] = deepcopy(terminal)
                s["ended_at"] = self._wall_clock()
            persist(self.session_path, s)
            return event

        pending["event"] = event
        pending["reconcile_attempts"] = pending.get("reconcile_attempts", 0) + 1
        if status == "interrupted":
            reason = str(event["result"]["evidence"].get("reason") or "action_interrupted")
            if terminal is not None:
                s["terminal"] = deepcopy(terminal)
            s["interrupted_reason"] = reason
            s["ended_at"] = self._wall_clock()
        persist(self.session_path, s)
        return event

    def _poll_until_settled(self, *, is_recovery: bool = False) -> dict[str, Any]:
        event = self._reconcile_pending(is_recovery=is_recovery)
        if event.get("status") == "interrupted":
            return event
        status = event["result"]["status"]
        polls = 0
        while (
            status in ("queued", "unknown")
            and self.state["pending"] is not None
            and self.state["interrupted_reason"] is None
            and polls < self.max_reconcile_polls
        ):
            if self._time_exhausted():
                return self._mark_interrupted("budget_exhausted")
            if self.poll_interval_s > 0:
                time.sleep(self.poll_interval_s)
            polls += 1
            event = self._reconcile_pending(is_recovery=False)
            if event.get("status") == "interrupted":
                return event
            status = event["result"]["status"]
        if (
            self.state["pending"] is not None
            and self.state["interrupted_reason"] is None
            and event["result"].get("terminal") is not None
        ):
            self.state["terminal"] = deepcopy(event["result"]["terminal"])
            self._mark_interrupted("unresolved_pending_at_terminal")
        return event

    def _step_locked(self) -> dict[str, Any]:
        s = self.state
        if s["interrupted_reason"] is not None:
            return {"status": "interrupted", "reason": s["interrupted_reason"]}
        if s["terminal"] is not None:
            return {"status": "terminal", "terminal": deepcopy(s["terminal"])}

        # Reconcile any pre-existing write-ahead pending request BEFORE checking step budget or submitting!
        if s["pending"] is not None:
            is_recovery = self._resumed_with_pending or (
                not s["pending"].get("submitted", False)
            )
            self._resumed_with_pending = False
            return self._poll_until_settled(is_recovery=is_recovery)

        if self._time_exhausted() or s["steps_executed"] >= self.max_steps:
            return self._mark_interrupted("budget_exhausted")

        if s["mode"] == "branch" and not s["branch_loaded"]:
            self.transport.lifecycle(
                {"op": "load", "slot": s["branch"]["save_id"]}
            )
            s["branch_loaded"] = True
            persist(self.session_path, s)

        queries_this_step = 0
        query_results: dict[str, Any] = {}
        refresh_attempts = 0

        while True:
            if self._time_exhausted():
                return self._mark_interrupted("budget_exhausted")

            snapshot = self.transport.inspect()
            self._verify_snapshot_identity(snapshot)
            ev_resp = self.transport.events_after(s.get("event_cursor"))
            events = ev_resp["events"]
            next_cursor = ev_resp["next_cursor"]

            terminal = _validate_terminal(
                self.adapter.call_extract_terminal(snapshot, events)
            )
            if terminal is not None:
                s["terminal"] = deepcopy(terminal)
                s["event_cursor"] = next_cursor
                s["ended_at"] = self._wall_clock()
                persist(self.session_path, s)
                return {"status": "terminal", "terminal": deepcopy(terminal)}

            self._maybe_save_checkpoint(snapshot)

            map_snapshot: dict[str, Any] | None = None
            if self.transport.supports_inspect_map:
                map_snapshot = self.transport.inspect_map()
                if (
                    isinstance(map_snapshot, dict)
                    and "session" in map_snapshot
                    and "turn" in map_snapshot
                    and (map_snapshot["session"], map_snapshot["turn"])
                    != (snapshot.get("session"), snapshot.get("turn"))
                ):
                    refresh_attempts += 1
                    if refresh_attempts >= self.max_refresh_retries:
                        return self._mark_interrupted("map_changed_during_inspection")
                    continue

            inp = self.adapter.call_observe_turn(
                snapshot,
                map_snapshot=map_snapshot,
                memory=deepcopy(s["memory"]),
                query_results=query_results,
            )
            validate_input(inp)

            if inp["state"]["obs_id"] == s.get("consumed_obs"):
                refresh_attempts += 1
                if refresh_attempts >= self.max_refresh_retries:
                    return self._mark_interrupted("already_processed")
                continue

            enc = encode(inp)
            if enc.get("status") == "refresh":
                refresh_attempts += 1
                if refresh_attempts >= self.max_refresh_retries:
                    return self._mark_interrupted(str(enc.get("reason", "refresh")))
                continue

            decision = self._choose_decision(inp, enc, query_idx=queries_this_step)
            if decision.get("status") == "refresh":
                refresh_attempts += 1
                if refresh_attempts >= self.max_refresh_retries:
                    return self._mark_interrupted(str(decision.get("reason", "refresh")))
                continue

            if decision.get("obs_id") != enc["obs_id"]:
                refresh_attempts += 1
                if refresh_attempts >= self.max_refresh_retries:
                    return self._mark_interrupted("stale_observation")
                continue

            selected = [
                a
                for a in inp["actions"]["items"]
                if a["key"] == decision["key"] and a["legal"]
            ]
            if len(selected) != 1:
                raise ValueError("illegal submission")
            item = selected[0]

            if item["verb"] == "query":
                if queries_this_step >= self.max_queries_per_step:
                    return self._mark_interrupted("query_budget_exhausted")
                data = self.query_cache.read(
                    enc["obs_id"],
                    item,
                    lambda q: self.adapter.call_handle_query(
                        self.transport, snapshot, q, map_snapshot=map_snapshot
                    ),
                )
                query_results[item["key"]] = data
                queries_this_step += 1
                continue

            action_request = self.adapter.call_turn_request(item)
            request_id = uuid4().hex
            payload = self.transport.check(
                snapshot, item, request_id, action_request=action_request
            )

            # Verify freshness before committing write-ahead pending record.
            latest = self.transport.inspect()
            self._verify_snapshot_identity(latest)
            if latest != snapshot:
                latest_inp = self.adapter.call_observe_turn(
                    latest,
                    map_snapshot=map_snapshot,
                    memory=deepcopy(s["memory"]),
                    query_results=query_results,
                )
                if latest_inp["state"]["obs_id"] != inp["state"]["obs_id"]:
                    refresh_attempts += 1
                    if refresh_attempts >= self.max_refresh_retries:
                        return self._mark_interrupted("stale_observation")
                    continue

            meta = self._build_meta(decision)
            pending_event = {
                "meta": meta,
                "input": inp,
                "decision": decision,
                "result": {
                    "obs_id": decision["obs_id"],
                    "key": decision["key"],
                    "request_id": request_id,
                    "status": "unknown",
                    "after_obs_id": None,
                    "evidence": {},
                    "terminal": None,
                    "intervention": False,
                    "recovered": False,
                },
            }
            errors = validate_event(pending_event)
            if errors:
                raise ValueError(f"invalid pending event before submit: {errors}")

            # Fail closed before persisting write-ahead state if live writes are disabled.
            self.transport.ensure_write_allowed()

            # Atomic write-ahead persist BEFORE the single external submit().
            s["pending"] = {
                "event": pending_event,
                "item": deepcopy(item),
                "before_snapshot": deepcopy(snapshot),
                "before_cursor": next_cursor,
                "payload": deepcopy(payload),
                "submitted": False,
                "submit_status": None,
                "reconcile_attempts": 0,
                "recovery_counted": False,
            }
            persist(self.session_path, s)

            raw_submit = self.transport.submit(payload)
            if isinstance(raw_submit, dict):
                if (
                    "request_id" in raw_submit
                    and raw_submit["request_id"] != request_id
                ):
                    raise ValueError("submit request identity mismatch")
                submit_status = raw_submit.get("status", "unknown")
            else:
                submit_status = str(raw_submit) if raw_submit is not None else "unknown"

            s["pending"]["submitted"] = True
            s["pending"]["submit_status"] = submit_status
            persist(self.session_path, s)

            return self._poll_until_settled(is_recovery=False)

    def step(self) -> dict[str, Any]:
        """Execute one crash-safe step (or reconcile a persisted pending request)."""
        with exclusive(self.work_dir, self.lock_name):
            self._check_owner()
            return self._step_locked()

    def run(self) -> dict[str, Any]:
        """Run the episode to terminal or budget/interrupt stop and return a Judge-compatible summary."""
        self._run_mono_start = self._clock()
        while True:
            step_out = self.step()
            if step_out.get("status") in ("terminal", "interrupted"):
                break
            if "result" in step_out:
                r = step_out["result"]
                if r.get("terminal") is not None:
                    break
                if r["status"] in ("queued", "unknown"):
                    with exclusive(self.work_dir, self.lock_name):
                        self._check_owner()
                        self._mark_interrupted(f"unresolved_{r['status']}")
                    break
                if r["status"] == "rejected" and (
                    self.state.get("consecutive_rejections", 0)
                    > self.max_recoveries
                ):
                    with exclusive(self.work_dir, self.lock_name):
                        self._check_owner()
                        self._mark_interrupted("repeated_rejection")
                    break
        return self.summary()

    def events(self) -> list[dict[str, Any]]:
        """Read all finalized events written to the episode trajectory JSONL."""
        if not self.trajectory_path.exists():
            return []
        with self.trajectory_path.open("r", encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def summary(self) -> dict[str, Any]:
        """Emit a Judge-compatible episode summary dictionary."""
        s = self.state
        term = s.get("terminal")
        unresolved = s.get("pending") is not None
        if term is not None and not unresolved and s.get("interrupted_reason") is None:
            outcome = term["outcome"]
            terminal_id = term["evidence_id"]
        else:
            outcome = "incomplete"
            terminal_id = None

        out: dict[str, Any] = {
            "map_family": s["map_family"],
            "start_id": s["start_id"],
            "model": s["model"],
            "environment": s["environment"],
            "difficulty": s["difficulty"],
            "outcome": outcome,
            "terminal_id": terminal_id,
            "intervention": bool(s["intervention"]),
            "teacher_calls": int(s["teacher_calls"]),
            "rule_actions": int(s["rule_actions"]),
            "recoveries": int(s["recoveries"]),
            "synthetic": bool(s["synthetic"]),
            "episode_id": s["episode_id"],
            "steps": int(s["steps_executed"]),
            "trajectory_path": str(self.trajectory_path),
            "interrupted_reason": s["interrupted_reason"],
        }
        if not s["synthetic"] or s.get("settings_digest") is not None:
            ended = s["ended_at"] if s["ended_at"] is not None else self._wall_clock()
            out["settings_digest"] = s.get("settings_digest")
            out["started_at"] = s["started_at"]
            out["ended_at"] = ended
            out["seconds"] = max(0.0, float(ended - s["started_at"]))
        return out


class DaggerSampler:
    """Selects uncertain, rejected, and pre-failure states for teacher labeling without leaking future outcomes."""

    @staticmethod
    @torch.no_grad()
    def select_uncertain(
        events: list[dict[str, Any]],
        model: Any,
        *,
        limit: int = 20,
        margin_threshold: float = 0.15,
        entropy_threshold: float | None = None,
        include_pre_failure: bool = True,
        pre_failure_window: int = 3,
    ) -> list[dict[str, Any]]:
        if type(limit) is not int or limit < 0:
            raise ValueError("limit must be a non-negative integer")
        if (
            isinstance(margin_threshold, bool)
            or not isinstance(margin_threshold, (int, float))
            or not 0.0 <= margin_threshold <= 1.0
        ):
            raise ValueError("margin_threshold must be in [0, 1]")
        if entropy_threshold is not None and (
            isinstance(entropy_threshold, bool)
            or not isinstance(entropy_threshold, (int, float))
            or entropy_threshold < 0.0
        ):
            raise ValueError("entropy_threshold must be None or >= 0")
        if type(pre_failure_window) is not int or pre_failure_window < 1:
            raise ValueError("pre_failure_window must be >= 1")
        if not events:
            return []

        parts = partition(events)
        if parts["compare"] or parts["exam"]:
            raise ValueError("sealed compare/exam splits cannot be sampled for DAgger")

        for e in events:
            if e["meta"].get("mode") in ("compare", "exam"):
                raise ValueError("sealed compare/exam modes cannot be sampled for DAgger")
            errors = validate_event(e)
            if errors:
                raise ValueError(f"invalid event: {errors}")

        if limit == 0:
            return []

        candidates: list[tuple[int, dict[str, Any]]] = [
            (idx, e)
            for idx, e in enumerate(events)
            if e["meta"]["mode"] in ("rollout", "demo")
        ]
        if not candidates:
            return []

        pre_failure_indices: set[int] = set()
        if include_pre_failure:
            by_episode: dict[str, list[tuple[int, dict[str, Any]]]] = {}
            for idx, e in candidates:
                by_episode.setdefault(e["meta"]["episode_id"], []).append((idx, e))
            for ep_rows in by_episode.values():
                ep_rows.sort(key=lambda pair: pair[1]["meta"]["step"])
                last_res = ep_rows[-1][1]["result"]
                term = last_res.get("terminal")
                failed = (
                    (term is not None and term.get("outcome") == "lost")
                    or last_res.get("status") in ("interrupted", "unknown")
                )
                if failed:
                    for idx, _ in ep_rows[-pre_failure_window:]:
                        pre_failure_indices.add(idx)

        encodable: list[tuple[int, dict[str, Any], dict[str, Any]]] = []
        for idx, e in candidates:
            enc = encode(e["input"])
            if enc.get("status") == "refresh":
                continue
            encodable.append((idx, e, enc))

        if not encodable:
            return []

        was_training = model.training
        model.eval()
        try:
            batch = collate([enc for _, _, enc in encodable])
            device = next(model.parameters()).device
            out = model({k: v.to(device) for k, v in batch.items()})
            all_logits = out["logits"].float().cpu()
            all_legal = batch["legal"].cpu()
        finally:
            if was_training:
                model.train()

        best_by_obs: dict[str, dict[str, Any]] = {}
        for row_i, (orig_idx, e, _) in enumerate(encodable):
            legal_mask = all_legal[row_i]
            num_legal = int(legal_mask.sum().item())
            if num_legal == 0:
                continue

            logits_i = all_logits[row_i].masked_fill(~legal_mask, -torch.inf)
            log_probs = logits_i.log_softmax(-1)
            legal_logp = log_probs[legal_mask]
            legal_probs = legal_logp.exp()

            if num_legal >= 2:
                top2 = torch.topk(legal_probs, k=2).values
                margin = float((top2[0] - top2[1]).item())
                entropy = float(
                    torch.where(
                        legal_probs > 0,
                        -legal_probs * legal_logp,
                        torch.zeros_like(legal_probs),
                    )
                    .sum()
                    .item()
                )
                norm_entropy = entropy / math.log(num_legal)
            else:
                margin = 1.0
                entropy = 0.0
                norm_entropy = 0.0

            is_low_margin = num_legal >= 2 and margin <= margin_threshold
            is_high_entropy = num_legal >= 2 and (
                entropy >= entropy_threshold
                if entropy_threshold is not None
                else norm_entropy >= 0.85
            )
            is_rejected = e["result"]["status"] == "rejected"
            is_pre_failure = orig_idx in pre_failure_indices

            if not (is_low_margin or is_high_entropy or is_rejected or is_pre_failure):
                continue

            priority = (
                (4.0 if is_rejected else 0.0)
                + (3.0 if is_pre_failure else 0.0)
                + ((1.0 + (1.0 - margin)) if is_low_margin else 0.0)
                + (0.5 * norm_entropy if is_high_entropy else 0.0)
            )
            obs_id = e["input"]["state"]["obs_id"]
            # Clean packet: built strictly from input only — strips result/terminal/meta/decision.
            clean_packet = packet(e["input"])
            rank = (priority, -margin, norm_entropy)
            prev = best_by_obs.get(obs_id)
            if prev is None or rank > prev["rank"]:
                best_by_obs[obs_id] = {
                    "obs_id": obs_id,
                    "rank": rank,
                    "packet": clean_packet,
                }

        ordered = sorted(
            best_by_obs.values(),
            key=lambda item: (-item["rank"][0], -item["rank"][1], -item["rank"][2], item["obs_id"]),
        )
        return [item["packet"] for item in ordered[:limit]]
