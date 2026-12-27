"""Self-contained unit tests for EpisodeRunner, BridgeTransport, AdapterBundle, and DaggerSampler."""

from __future__ import annotations

from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import tempfile
import unittest

import torch

from agent_v1.coordinator.pipeline import fit
from agent_v1.coordinator.runner import (
    AdapterBundle,
    BridgeTransport,
    DaggerSampler,
    EpisodeRunner,
    make_save_slot,
)
from agent_v1.data.api import validate_event
from agent_v1.data.teacher import FORBIDDEN, feedback, validate_input
from agent_v1.data.testing import examples as synthetic_examples
from agent_v1.judge.api import autonomy as judge_autonomy
from agent_v1.judge.api import compare as judge_compare
from agent_v1.player.api import build_model
from agent_v1.trainer.runner import digest as model_digest
from agent_v1.world.api import empty_memory, encode, make_actions

SMALL_MODEL = dict(width=32, heads=4, ff=64, layers=1)
SLOT_PATTERN = re.compile(r"^XW_[0-9a-f]{24}$")


def _digest(obj) -> str:
    return hashlib.sha256(
        json.dumps(obj, sort_keys=True, ensure_ascii=False, allow_nan=False).encode()
    ).hexdigest()


class ScriptedBridge:
    """Self-contained in-memory Civ VI bridge double (zero Track 1 / network dependencies)."""

    def __init__(
        self,
        *,
        session: str = "1:100",
        save_id: str | None = None,
        terminal_after_steps: int | None = 3,
        outcome: str = "won",
        outcome_by_first_item: dict[str, str] | None = None,
        crash_on_submit_indices: set[int] | None = None,
        reject_on_submit_indices: set[int] | None = None,
        queued_polls_before_confirm: int = 0,
        enable_query: bool = False,
        evidence_prefix: str = "end",
    ):
        self.initial_state = {
            "session": session,
            "save_id": save_id,
            "turn": 1,
            "phase": "production",
            "active": True,
            "finished": False,
            "production_type": None,
            "research": None,
            "population": 3,
            "gold": 50,
            "science": 4,
            "culture": 2,
            "applied_steps": 0,
            "first_item": None,
            "terminal": None,
            "enable_query": enable_query,
            "query_served": False,
        }
        self.state = deepcopy(self.initial_state)
        self.terminal_after_steps = terminal_after_steps
        self.default_outcome = outcome
        self.outcome_by_first_item = dict(outcome_by_first_item or {})
        self.crash_on_submit_indices = set(crash_on_submit_indices or set())
        self.reject_on_submit_indices = set(reject_on_submit_indices or set())
        self.queued_polls_before_confirm = queued_polls_before_confirm
        self.evidence_prefix = evidence_prefix

        self.saves: dict[str, dict] = {}
        if save_id:
            self.saves[save_id] = deepcopy(self.initial_state)

        self.events: list[dict] = []
        self.checks: list[dict] = []
        self.submissions: list[dict] = []
        self.lifecycle_calls: list[dict] = []
        self.query_calls = 0
        self._poll_counts: dict[str, int] = {}
        self._rejected_ids: set[str] = set()

    def inspect(self) -> dict:
        s = deepcopy(self.state)
        s["cities"] = {
            "7": {
                "x": 3,
                "y": 5,
                "population": s["population"],
                "production": 8.0,
                "production_type": s["production_type"],
            }
        }
        s["units"] = {
            "1": {
                "x": 4,
                "y": 5,
                "moves": 2,
                "type": "UNIT_WARRIOR",
            }
        }
        s["economy"] = {
            "gold": s["gold"],
            "science": s["science"],
            "culture": s["culture"],
            "city_count": 1,
        }
        return s

    def inspect_map(self) -> dict:
        return {
            "session": self.state["session"],
            "turn": self.state["turn"],
            "tiles": [
                {"x": 3, "y": 5, "v": 2, "t": "TERRAIN_PLAINS", "ylds": [2, 1, 0, 0, 0, 0]},
                {"x": 4, "y": 5, "v": 2, "t": "TERRAIN_GRASS", "ylds": [2, 0, 0, 0, 0, 0]},
            ],
        }

    def check(self, snapshot: dict, item: dict, request_id: str) -> dict:
        req = make_turn_request(item)
        payload = {
            **req,
            "session": snapshot["session"],
            "turn": snapshot["turn"],
            "request_id": request_id,
            "check_only": True,
        }
        self.checks.append(deepcopy(payload))
        return payload

    def submit(self, payload: dict) -> str:
        idx = len(self.submissions)
        self.submissions.append(deepcopy(payload))
        rid = payload["request_id"]

        if idx in self.reject_on_submit_indices:
            self._rejected_ids.add(rid)
            self.events.append(
                {
                    "cursor": f"1:{len(self.events) + 1}",
                    "type": "action_rejected",
                    "request_id": rid,
                }
            )
            return "rejected"

        action = payload["action"]
        params = payload.get("parameters", {})

        if self.state["first_item"] is None:
            self.state["first_item"] = params.get("item", action)

        if action == "set_production":
            self.state["production_type"] = params["item"]
            self.state["phase"] = "research"
        elif action == "research":
            self.state["research"] = params["item"]
            self.state["turn"] += 1
            self.state["phase"] = "production"
            self.state["production_type"] = None
            self.state["gold"] += 5
            self.state["science"] += 2
        elif action == "end_turn":
            self.state["turn"] += 1
            self.state["phase"] = "production"
            self.state["production_type"] = None
            self.state["gold"] += 5
        else:
            raise ValueError(f"unsupported scripted action: {action!r}")

        self.state["applied_steps"] += 1
        self.state["query_served"] = False

        self.events.append(
            {
                "cursor": f"1:{len(self.events) + 1}",
                "type": "action_applied",
                "request_id": rid,
                "action": action,
                "turn": self.state["turn"],
            }
        )

        if (
            self.terminal_after_steps is not None
            and self.state["applied_steps"] >= self.terminal_after_steps
        ):
            outcome = self.outcome_by_first_item.get(
                self.state["first_item"], self.default_outcome
            )
            self.state["finished"] = True
            self.state["active"] = False
            self.state["terminal"] = {
                "outcome": outcome,
                "victory_type": "science",
                "evidence_id": (
                    f"{self.evidence_prefix}-{self.state['first_item']}-"
                    f"{outcome}-{rid[:8]}"
                ),
            }
            self.events.append(
                {
                    "cursor": f"1:{len(self.events) + 1}",
                    "type": "game_terminal",
                    "terminal": deepcopy(self.state["terminal"]),
                }
            )

        if idx in self.crash_on_submit_indices:
            raise ConnectionError("simulated connection lost right after submit")

        return "submitted"

    def events_after(self, cursor: str | None = None) -> dict:
        if cursor is None:
            start = 0
        else:
            start = int(cursor.split(":")[1])
        out = self.events[start:]
        next_cursor = f"1:{len(self.events)}"
        return {"events": deepcopy(out), "next_cursor": next_cursor}

    def lifecycle(self, req: dict) -> dict:
        self.lifecycle_calls.append(deepcopy(req))
        op = req["op"]
        if op == "status":
            return {"status": "ok", "turn": self.state["turn"]}
        if op == "save":
            slot = req["slot"]
            self.saves[slot] = deepcopy(self.state)
            self.saves[slot]["save_id"] = slot
            return {"status": "saved", "slot": slot}
        if op in ("load", "resume"):
            slot = req["slot"]
            if slot not in self.saves:
                raise RuntimeError(f"missing save slot {slot!r}")
            self.state = deepcopy(self.saves[slot])
            self.state["save_id"] = slot
            return {"status": "loaded", "slot": slot}
        return {"status": "ok", "op": op}

    def poll_should_queue(self, request_id: str) -> bool:
        seen = self._poll_counts.get(request_id, 0)
        self._poll_counts[request_id] = seen + 1
        return seen < self.queued_polls_before_confirm


def make_observe_turn(
    snapshot: dict,
    *,
    map_snapshot: dict | None = None,
    memory: dict | None = None,
    query_results: dict | None = None,
) -> dict:
    turn = snapshot["turn"]
    phase = snapshot["phase"]
    city = snapshot["cities"]["7"]
    unit = snapshot["units"]["1"]
    eco = dict(snapshot["economy"])
    eco["tech"] = snapshot.get("research")

    entities = [
        {
            "id": "city:7",
            "kind": "city",
            "visible": True,
            "as_of": turn,
            "values": {
                "x": city["x"],
                "y": city["y"],
                "population": city["population"],
                "production": city["production"],
                "item": city["production_type"],
            },
        },
        {
            "id": "unit:1",
            "kind": "unit",
            "visible": True,
            "as_of": turn,
            "values": {
                "x": unit["x"],
                "y": unit["y"],
                "moves": unit["moves"],
                "type": unit["type"],
            },
        },
    ]

    if query_results:
        entities.append(
            {
                "id": "tile:3:5",
                "kind": "tile",
                "visible": True,
                "as_of": turn,
                "values": {"x": 3, "y": 5, "food": 2, "production": 1, "terrain": "TERRAIN_PLAINS"},
            }
        )

    items = []
    if snapshot.get("enable_query") and not query_results:
        items.append(
            {
                "actor": "player:self",
                "verb": "query",
                "args": {"topic": "tiles"},
                "legal": True,
                "reason": None,
            }
        )
    elif phase == "production":
        items.extend(
            [
                {
                    "actor": "city:7",
                    "verb": "set_production",
                    "args": {"item": "UNIT_BUILDER"},
                    "legal": True,
                    "reason": None,
                },
                {
                    "actor": "city:7",
                    "verb": "set_production",
                    "args": {"item": "UNIT_SCOUT"},
                    "legal": True,
                    "reason": None,
                },
                {
                    "actor": "player:self",
                    "verb": "end_turn",
                    "args": {},
                    "legal": False,
                    "reason": "required_production",
                },
            ]
        )
    else:
        items.extend(
            [
                {
                    "actor": "player:self",
                    "verb": "research",
                    "args": {"item": "TECH_MINING"},
                    "legal": True,
                    "reason": None,
                },
                {
                    "actor": "player:self",
                    "verb": "research",
                    "args": {"item": "TECH_POTTERY"},
                    "legal": True,
                    "reason": None,
                },
                {
                    "actor": "player:self",
                    "verb": "end_turn",
                    "args": {},
                    "legal": True,
                    "reason": None,
                },
            ]
        )

    state = {
        "turn": turn,
        "active": True,
        "blocker": "choose_production" if phase == "production" else None,
        "entities": entities,
        "values": eco,
    }
    obs_id = _digest([state, items, snapshot["applied_steps"]])
    state["obs_id"] = obs_id
    return {
        "state": state,
        "actions": make_actions(obs_id, items, complete=True),
        "memory": empty_memory() if memory is None else deepcopy(memory),
    }


def make_turn_request(item: dict) -> dict:
    params = dict(item["args"])
    if item["verb"] == "set_production":
        params["city_id"] = int(item["actor"].split(":")[1])
    return {"action": item["verb"], "parameters": params}


def make_adapter(bridge: ScriptedBridge) -> AdapterBundle:
    def verify_receipt(
        before_snapshot: dict,
        after_snapshot: dict,
        item: dict,
        *,
        events: list[dict] | None = None,
        submit_status=None,
        request_id: str | None = None,
    ) -> dict:
        if submit_status in ("rejected", "blocked") or (
            request_id and request_id in bridge._rejected_ids
        ):
            return {
                "status": "rejected",
                "after_obs_id": None,
                "evidence": {"native_status": "rejected"},
                "terminal": extract_terminal(after_snapshot, events),
            }
        if request_id and bridge.poll_should_queue(request_id):
            return {
                "status": "queued",
                "after_obs_id": None,
                "evidence": {"polling": True},
                "terminal": None,
            }
        verb = item["verb"]
        args = item["args"]
        confirmed = False
        if verb == "set_production":
            confirmed = (
                after_snapshot["cities"]["7"]["production_type"] == args["item"]
                or after_snapshot["applied_steps"] > before_snapshot["applied_steps"]
            )
        elif verb == "research":
            confirmed = (
                after_snapshot.get("research") == args["item"]
                and after_snapshot["turn"] > before_snapshot["turn"]
            )
        elif verb == "end_turn":
            confirmed = after_snapshot["turn"] > before_snapshot["turn"]

        if not confirmed:
            return {
                "status": "unknown",
                "after_obs_id": None,
                "evidence": {},
                "terminal": extract_terminal(after_snapshot, events),
            }
        return {
            "status": "confirmed",
            "after_obs_id": _digest(
                [after_snapshot["turn"], after_snapshot["applied_steps"], after_snapshot["phase"]]
            ),
            "evidence": {"confirmed_verb": verb},
            "terminal": extract_terminal(after_snapshot, events),
        }

    def extract_terminal(snapshot: dict, events: list[dict] | None = None) -> dict | None:
        return deepcopy(snapshot.get("terminal"))

    def handle_query(transport: BridgeTransport, snapshot: dict, item: dict) -> dict:
        bridge.query_calls += 1
        return {"tiles": transport.inspect_map()["tiles"]}

    return AdapterBundle(
        observe_turn=make_observe_turn,
        turn_request=make_turn_request,
        verify_receipt=verify_receipt,
        extract_terminal=extract_terminal,
        handle_query=handle_query,
    )


class ScriptedCoach:
    """Offline teacher double returning valid xw.coach.v1 proposals."""

    model = "qwen-scripted-coach"

    def __init__(self):
        self.calls = 0

    def propose(self, inp: dict) -> dict:
        self.calls += 1
        legal = [a for a in inp["actions"]["items"] if a["legal"]]
        choice = legal[0]
        plan = {
            "id": "coach-" + inp["state"]["obs_id"][:12],
            "op": "create" if not inp["memory"].get("plan") else "revise",
            "target": "city:7",
            "metric": "production_finished",
            "review_turn": inp["state"]["turn"] + 4,
        }
        return feedback(
            inp,
            {
                "key": choice["key"],
                "plan": plan,
                "expectation": f"execute {choice['verb']}",
                "condition": "next turn review",
            },
            source="teacher",
        )


def _walk_keys(obj, out: set[str]) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            out.add(k)
            _walk_keys(v, out)
    elif isinstance(obj, list):
        for item in obj:
            _walk_keys(item, out)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work_dir = Path(tmp.name)
        self.model = build_model(13, **SMALL_MODEL)
        self.model_id = model_digest(self.model)

    def test_make_save_slot_format(self):
        slots = {make_save_slot() for _ in range(32)}
        self.assertEqual(len(slots), 32)
        for slot in slots:
            self.assertRegex(slot, SLOT_PATTERN)

    def test_1_full_rollout_won_and_lost_produces_valid_ppo_examples(self):
        all_events = []
        summaries = {}
        for idx, outcome in enumerate(("won", "lost")):
            bridge = ScriptedBridge(
                session=f"1:{200 + idx}",
                terminal_after_steps=3,
                outcome=outcome,
                evidence_prefix=f"rollout-{idx}",
            )
            transport = BridgeTransport(bridge, synthetic=True)
            runner = EpisodeRunner(
                self.work_dir,
                transport=transport,
                mode="rollout",
                split="train",
                map_family=f"family-rollout-{idx}",
                episode_id=f"ep-rollout-{outcome}",
                environment="env-v1",
                difficulty="DIFFICULTY_PRINCE",
                model=self.model,
                model_id=self.model_id,
                adapter=make_adapter(bridge),
                seed=100 + idx,
                max_steps=10,
            )
            summary = runner.run()
            summaries[outcome] = summary
            events = runner.events()
            self.assertEqual(len(events), 3)
            self.assertEqual(summary["outcome"], outcome)
            self.assertIsNotNone(summary["terminal_id"])
            self.assertFalse(summary["intervention"])
            self.assertEqual(summary["teacher_calls"], 0)
            self.assertEqual(summary["rule_actions"], 0)
            self.assertEqual(summary["recoveries"], 0)
            self.assertTrue(summary["synthetic"])
            self.assertEqual(summary["steps"], 3)
            self.assertIsNone(summary["interrupted_reason"])
            self.assertTrue(Path(summary["trajectory_path"]).is_file())

            # episode_start=True ONLY on step 0.
            self.assertIs(events[0]["meta"].get("episode_start"), True)
            for step_i, ev in enumerate(events):
                self.assertEqual(validate_event(ev), [])
                self.assertEqual(ev["meta"]["step"], step_i)
                self.assertEqual(ev["decision"]["source"], "student")
                self.assertIsNotNone(ev["decision"]["logp"])
                self.assertIsNotNone(ev["decision"]["value"])
                if step_i > 0:
                    self.assertNotIn("episode_start", ev["meta"])
            all_events.extend(events)

        ppo_rows = synthetic_examples(
            all_events, objective="ppo", model=self.model_id
        )
        self.assertEqual(len(ppo_rows), 6)
        self.assertEqual({r["outcome"] for r in ppo_rows}, {0.0, 1.0})

        # Verify end-to-end compatibility with the PPO trainer update!
        candidate, info = fit(
            self.model, all_events, "ppo", synthetic=True, seed=7, epochs=1
        )
        self.assertIsNotNone(candidate)
        self.assertEqual(info["status"], "candidate")

    def test_2_crash_after_submit_reconciles_without_resubmit(self):
        save_slot = make_save_slot()
        bridge = ScriptedBridge(
            session="1:301",
            save_id=save_slot,
            terminal_after_steps=3,
            outcome="won",
            crash_on_submit_indices={0},
            queued_polls_before_confirm=1,
            evidence_prefix="crash",
        )
        transport = BridgeTransport(bridge, synthetic=True)
        kwargs = dict(
            work_dir=self.work_dir,
            transport=transport,
            mode="rollout",
            split="train",
            map_family="family-crash",
            episode_id="ep-crash-1",
            environment="env-v1",
            save_id=save_slot,
            model=self.model,
            model_id=self.model_id,
            adapter=make_adapter(bridge),
            seed=21,
            max_steps=10,
            max_recoveries=2,
            max_reconcile_polls=3,
        )
        runner1 = EpisodeRunner(**kwargs)
        with self.assertRaises(ConnectionError):
            runner1.run()

        # Exactly 1 submit happened before crash; pending is durably persisted.
        self.assertEqual(len(bridge.submissions), 1)
        first_req_id = bridge.submissions[0]["request_id"]
        self.assertEqual(runner1.events(), [])

        # Reopen fresh runner on same work_dir: must reconcile without resubmitting!
        runner2 = EpisodeRunner(**kwargs)
        summary = runner2.run()

        self.assertEqual(summary["outcome"], "won")
        self.assertEqual(summary["steps"], 3)
        self.assertEqual(summary["recoveries"], 1)
        # Exactly 3 total submissions for 3 steps — ZERO duplicate submit!
        self.assertEqual(len(bridge.submissions), 3)
        events = runner2.events()
        self.assertEqual(len(events), 3)
        self.assertEqual(events[0]["result"]["request_id"], first_req_id)
        self.assertTrue(events[0]["result"]["recovered"])
        self.assertFalse(events[1]["result"]["recovered"])
        for ev in events:
            self.assertEqual(validate_event(ev), [])

    def test_3_wrong_save_or_session_mismatch_on_resume_raises(self):
        save_slot = make_save_slot()
        bridge = ScriptedBridge(
            session="1:401",
            save_id=save_slot,
            terminal_after_steps=4,
            crash_on_submit_indices={0},
        )
        transport = BridgeTransport(bridge, synthetic=True)
        base = dict(
            work_dir=self.work_dir,
            transport=transport,
            mode="rollout",
            split="train",
            map_family="family-id",
            episode_id="ep-id-check",
            environment="env-v1",
            save_id=save_slot,
            model=self.model,
            model_id=self.model_id,
            adapter=make_adapter(bridge),
        )
        r1 = EpisodeRunner(**base)
        with self.assertRaises(ConnectionError):
            r1.run()

        # Wrong save_id on reopen -> ValueError.
        with self.assertRaises(ValueError):
            EpisodeRunner(**{**base, "save_id": make_save_slot()})

        # Wrong session_id on reopen -> ValueError.
        with self.assertRaises(ValueError):
            EpisodeRunner(**{**base, "session_id": "9:999"})

        # Bridge returns a different live session during resume -> ValueError.
        r2 = EpisodeRunner(**base)
        bridge.state["session"] = "9:888"
        with self.assertRaises(ValueError):
            r2.run()
        # Still never resubmitted.
        self.assertEqual(len(bridge.submissions), 1)

    def test_4_budget_exhaustion_marks_incomplete_and_terminal_none(self):
        # 4a. max_steps budget exhausted before terminal.
        bridge = ScriptedBridge(session="1:501", terminal_after_steps=10)
        transport = BridgeTransport(bridge, synthetic=True)
        runner = EpisodeRunner(
            self.work_dir,
            transport=transport,
            mode="rollout",
            split="train",
            map_family="family-budget-steps",
            episode_id="ep-budget-steps",
            environment="env-v1",
            model=self.model,
            adapter=make_adapter(bridge),
            max_steps=2,
        )
        summary = runner.run()
        self.assertEqual(summary["outcome"], "incomplete")
        self.assertEqual(summary["interrupted_reason"], "budget_exhausted")
        self.assertIsNone(summary["terminal_id"])
        self.assertIsNone(runner.state["terminal"])
        self.assertEqual(summary["steps"], 2)

        # 4b. time_budget_s exhausted before terminal.
        ticks = iter([0.0, 0.5, 5.0, 10.0])
        bridge2 = ScriptedBridge(session="1:502", terminal_after_steps=10)
        runner2 = EpisodeRunner(
            self.work_dir,
            transport=BridgeTransport(bridge2, synthetic=True),
            mode="rollout",
            split="train",
            map_family="family-budget-time",
            episode_id="ep-budget-time",
            environment="env-v1",
            model=self.model,
            adapter=make_adapter(bridge2),
            max_steps=20,
            time_budget_s=2.0,
            clock=lambda: next(ticks, 10.0),
        )
        summary2 = runner2.run()
        self.assertEqual(summary2["outcome"], "incomplete")
        self.assertEqual(summary2["interrupted_reason"], "budget_exhausted")
        self.assertIsNone(summary2["terminal_id"])
        self.assertIsNone(runner2.state["terminal"])

    def test_5_live_write_safety_gate_blocks_writes(self):
        slot = make_save_slot()
        bridge = ScriptedBridge(session="1:601", save_id=slot, terminal_after_steps=2)
        transport = BridgeTransport(bridge, synthetic=False, allow_live_writes=False)

        # Read-only calls still work.
        snap = transport.inspect()
        self.assertEqual(snap["session"], "1:601")
        self.assertIsNotNone(transport.inspect_map())
        self.assertEqual(transport.events_after(None)["events"], [])
        self.assertEqual(transport.lifecycle({"op": "status"})["status"], "ok")

        # Direct submit and mutating lifecycle calls raise PermissionError.
        with self.assertRaisesRegex(PermissionError, "live game writes disabled"):
            transport.submit({"action": "end_turn", "parameters": {}, "request_id": "r1"})
        for op in ("save", "load", "open", "menu", "resume", "activate"):
            req = {"op": op, "slot": slot} if op in ("save", "load", "resume") else {"op": op}
            with self.assertRaisesRegex(PermissionError, "live game writes disabled"):
                transport.lifecycle(req)

        # Runner execution also fails closed with PermissionError and 0 bridge writes.
        runner = EpisodeRunner(
            self.work_dir,
            transport=transport,
            mode="eval",
            split="dev",
            map_family="family-live-guard",
            episode_id="ep-live-guard",
            environment="env-v1",
            save_id=slot,
            model=self.model,
            adapter=make_adapter(bridge),
        )
        with self.assertRaisesRegex(PermissionError, "live game writes disabled"):
            runner.run()
        self.assertEqual(len(bridge.submissions), 0)
        self.assertIsNone(runner.state["pending"])

    def test_6_demo_mode_with_scripted_coach_produces_confirmed_bc_examples(self):
        bridge = ScriptedBridge(session="1:701", terminal_after_steps=3, outcome="won")
        transport = BridgeTransport(bridge, synthetic=True)
        coach = ScriptedCoach()

        # Demo mode strictly rejects compare/exam splits.
        for forbidden_split in ("compare", "exam"):
            with self.assertRaises(ValueError):
                EpisodeRunner(
                    self.work_dir,
                    transport=transport,
                    mode="demo",
                    split=forbidden_split,
                    map_family="family-bad-demo",
                    episode_id=f"ep-bad-{forbidden_split}",
                    environment="env-v1",
                    coach=coach,
                    adapter=make_adapter(bridge),
                )

        runner = EpisodeRunner(
            self.work_dir,
            transport=transport,
            mode="demo",
            split="train",
            map_family="family-demo",
            episode_id="ep-demo-1",
            environment="env-v1",
            coach=coach,
            adapter=make_adapter(bridge),
            max_steps=10,
        )
        summary = runner.run()
        events = runner.events()

        self.assertEqual(summary["outcome"], "won")
        self.assertEqual(summary["steps"], 3)
        self.assertEqual(summary["teacher_calls"], 3)
        self.assertEqual(summary["rule_actions"], 0)
        self.assertEqual(coach.calls, 3)

        for ev in events:
            self.assertEqual(validate_event(ev), [])
            self.assertEqual(ev["meta"]["mode"], "demo")
            self.assertEqual(ev["decision"]["source"], "teacher")
            self.assertIsNone(ev["decision"]["logp"])
            self.assertEqual(ev["result"]["status"], "confirmed")

        bc_rows = synthetic_examples(events, objective="bc", model=self.model_id)
        self.assertEqual(len(bc_rows), 3)
        self.assertTrue(all(r["source"] == "teacher" for r in bc_rows))

    def test_7_branch_mode_forced_arms_produce_valid_pair_examples(self):
        save_slot = make_save_slot()
        bridge = ScriptedBridge(
            session="1:801",
            save_id=save_slot,
            terminal_after_steps=3,
            outcome_by_first_item={"UNIT_BUILDER": "won", "UNIT_SCOUT": "lost"},
            evidence_prefix="branch",
        )
        transport = BridgeTransport(bridge, synthetic=True)
        adapter = make_adapter(bridge)

        # Read the initial legal action keys from the saved state.
        initial_inp = make_observe_turn(bridge.inspect(), memory=empty_memory())
        legal_by_item = {
            a["args"]["item"]: a["key"]
            for a in initial_inp["actions"]["items"]
            if a["legal"]
        }
        key_a = legal_by_item["UNIT_BUILDER"]
        key_b = legal_by_item["UNIT_SCOUT"]

        pair_events = []
        for arm, forced_key, expected_outcome in (
            ("A", key_a, "won"),
            ("B", key_b, "lost"),
        ):
            runner = EpisodeRunner(
                self.work_dir,
                transport=transport,
                mode="branch",
                split="train",
                map_family="family-branch",
                episode_id=f"ep-branch-{arm}",
                environment="env-v1",
                save_id=save_slot,
                pair_id="pair-001",
                arm=arm,
                forced_key=forced_key,
                continuation_model=self.model_id,
                model=self.model,
                adapter=adapter,
                max_steps=10,
            )
            summary = runner.run()
            self.assertEqual(summary["outcome"], expected_outcome)
            self.assertEqual(summary["steps"], 3)

            events = runner.events()
            self.assertEqual(len(events), 3)
            self.assertEqual(events[0]["decision"]["source"], "branch")
            self.assertEqual(events[0]["decision"]["key"], forced_key)
            self.assertIsNone(events[0]["decision"]["logp"])
            for i, ev in enumerate(events):
                self.assertEqual(validate_event(ev), [])
                self.assertEqual(ev["meta"]["mode"], "branch")
                self.assertEqual(ev["meta"]["pair_id"], "pair-001")
                self.assertEqual(ev["meta"]["save_id"], save_slot)
                self.assertEqual(ev["meta"]["arm"], arm)
                self.assertEqual(ev["meta"]["continuation_model"], self.model_id)
                if i > 0:
                    self.assertEqual(ev["decision"]["source"], "student")
            pair_events.extend(events)

        # Lifecycle load was invoked once per arm with the identical save_id.
        load_ops = [c for c in bridge.lifecycle_calls if c["op"] == "load"]
        self.assertEqual([c["slot"] for c in load_ops], [save_slot, save_slot])

        # Pair selector accepts arm A vs arm B directly!
        pair_rows = synthetic_examples(
            pair_events, objective="pair", model=self.model_id
        )
        self.assertEqual(len(pair_rows), 1)
        self.assertEqual(pair_rows[0]["chosen_key"], key_a)
        self.assertEqual(pair_rows[0]["other_key"], key_b)
        self.assertEqual(pair_rows[0]["pair_id"], "pair-001")

    def test_8_dagger_sampler_selection_dedup_split_guard_and_no_leakage(self):
        # Craft a tiny deterministic model that is confident on one state and uncertain on another.
        class ControlledModel(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.dummy = torch.nn.Parameter(torch.zeros(1))

            def forward(self, batch):
                bsz, k = batch["legal"].shape
                logits = torch.full((bsz, k), -torch.inf)
                for i in range(bsz):
                    legal_idx = torch.where(batch["legal"][i])[0]
                    # Encode population (in states[:, 1, 4]) to toggle confident vs uncertain.
                    # city:7 is row 1; population is FIELDS index 2 -> feature index 4.
                    pop_feat = float(batch["states"][i, 1, 4].item())
                    if pop_feat > 0.25:
                        # High population -> confident (margin > 0.98, low entropy)
                        scores = torch.tensor([6.0] + [0.0] * (len(legal_idx) - 1))
                    else:
                        # Low population -> uncertain (margin = 0.0, max entropy)
                        scores = torch.zeros(len(legal_idx))
                    logits[i, legal_idx] = scores
                return {
                    "logits": logits,
                    "value_logits": torch.zeros(bsz),
                }

        def make_rollout_event(
            *,
            episode_id: str,
            map_family: str,
            split: str,
            step: int,
            turn: int,
            population: int,
            status: str = "confirmed",
            terminal: dict | None = None,
            obs_override: str | None = None,
        ) -> dict:
            snap = ScriptedBridge(session="1:900").inspect()
            snap["turn"] = turn
            snap["cities"]["7"]["population"] = population
            inp = make_observe_turn(snap, memory=empty_memory())
            inp["memory"]["through_step"] = step - 1
            if obs_override is not None:
                inp["state"]["obs_id"] = obs_override
                inp["actions"]["obs_id"] = obs_override
            key = next(a["key"] for a in inp["actions"]["items"] if a["legal"])
            return {
                "meta": {
                    "schema": "xw.agent.v1.0",
                    "synthetic": True,
                    "map_family": map_family,
                    "episode_id": episode_id,
                    "split": split,
                    "mode": "rollout",
                    "model": self.model_id,
                    "environment": "env-v1",
                    "step": step,
                    **({"episode_start": True} if step == 0 else {}),
                },
                "input": inp,
                "decision": {
                    "obs_id": inp["state"]["obs_id"],
                    "key": key,
                    "source": "student",
                    "plan": None,
                    "logp": -0.69,
                    "value": 0.5,
                },
                "result": {
                    "obs_id": inp["state"]["obs_id"],
                    "key": key,
                    "request_id": f"req-{episode_id}-{step}",
                    "status": status,
                    "after_obs_id": "after-1" if status == "confirmed" else None,
                    "evidence": {},
                    "terminal": terminal,
                    "intervention": False,
                    "recovered": False,
                },
            }

        model = ControlledModel().eval()

        # 1. Confident winning state -> should NOT be selected!
        ev_confident_win = make_rollout_event(
            episode_id="ep-win",
            map_family="fam-train-1",
            split="train",
            step=0,
            turn=1,
            population=12,
            terminal={"outcome": "won", "victory_type": "science", "evidence_id": "end-w"},
        )
        # 2. Uncertain state (low margin + high entropy) on dev split + duplicate obs_id!
        ev_uncertain_1 = make_rollout_event(
            episode_id="ep-unc-1",
            map_family="fam-dev-1",
            split="dev",
            step=0,
            turn=1,
            population=1,
            obs_override="obs-shared-uncertain",
        )
        ev_uncertain_dup = make_rollout_event(
            episode_id="ep-unc-2",
            map_family="fam-dev-1",
            split="dev",
            step=0,
            turn=1,
            population=1,
            obs_override="obs-shared-uncertain",
        )
        # 3. Confident state in a LOST episode -> selected ONLY when include_pre_failure=True!
        ev_pre_fail = make_rollout_event(
            episode_id="ep-loss",
            map_family="fam-train-2",
            split="train",
            step=0,
            turn=2,
            population=15,
            terminal={"outcome": "lost", "victory_type": "domination", "evidence_id": "end-l"},
        )
        # 4. Confident state with REJECTED receipt -> highest priority!
        ev_rejected = make_rollout_event(
            episode_id="ep-rej",
            map_family="fam-train-3",
            split="train",
            step=0,
            turn=3,
            population=20,
            status="rejected",
        )

        pool = [ev_confident_win, ev_uncertain_1, ev_uncertain_dup, ev_pre_fail, ev_rejected]
        packets = DaggerSampler.select_uncertain(
            pool, model, limit=10, margin_threshold=0.15, include_pre_failure=True
        )
        obs_ids = [p["input"]["state"]["obs_id"] for p in packets]

        # Confident win excluded; duplicate uncertain obs_id deduplicated; rejected + pre_fail + uncertain included.
        self.assertEqual(len(packets), 3)
        self.assertEqual(len(obs_ids), len(set(obs_ids)))
        self.assertNotIn(ev_confident_win["input"]["state"]["obs_id"], obs_ids)
        self.assertIn("obs-shared-uncertain", obs_ids)
        self.assertIn(ev_pre_fail["input"]["state"]["obs_id"], obs_ids)
        self.assertEqual(obs_ids[0], ev_rejected["input"]["state"]["obs_id"])

        # Without pre-failure, confident lost state is NOT selected.
        packets_no_pf = DaggerSampler.select_uncertain(
            pool, model, limit=10, margin_threshold=0.15, include_pre_failure=False
        )
        obs_no_pf = [p["input"]["state"]["obs_id"] for p in packets_no_pf]
        self.assertNotIn(ev_pre_fail["input"]["state"]["obs_id"], obs_no_pf)
        self.assertEqual(len(obs_no_pf), 2)

        # Anti-leakage: every packet strictly matches xw.coach.v1 and has ZERO forbidden/future keys!
        for pkt in packets:
            self.assertEqual(set(pkt.keys()), {"protocol", "input", "prompt"})
            self.assertEqual(pkt["protocol"], "xw.coach.v1")
            validate_input(pkt["input"])
            all_keys: set[str] = set()
            _walk_keys(pkt, all_keys)
            self.assertFalse(all_keys & FORBIDDEN, f"leaked forbidden keys: {all_keys & FORBIDDEN}")
            self.assertNotIn("seen", pkt["input"]["memory"])

        # Sealed splits compare and exam MUST be refused!
        for sealed in ("compare", "exam"):
            bad_ev = make_rollout_event(
                episode_id=f"ep-{sealed}",
                map_family=f"fam-{sealed}",
                split=sealed,
                step=0,
                turn=1,
                population=1,
            )
            with self.assertRaises(ValueError):
                DaggerSampler.select_uncertain([bad_ev], model)

    def test_9_periodic_checkpoints_queries_and_eval_judge_compatibility(self):
        # 9a. QueryCache + max_queries_per_step + periodic save_every checkpoints.
        bridge = ScriptedBridge(
            session="1:950",
            terminal_after_steps=3,
            outcome="won",
            enable_query=True,
        )
        runner = EpisodeRunner(
            self.work_dir,
            transport=BridgeTransport(bridge, synthetic=True),
            mode="eval",
            split="dev",
            map_family="family-query-save",
            episode_id="ep-query-save",
            environment="env-v1",
            difficulty="DIFFICULTY_PRINCE",
            model=self.model,
            model_id=self.model_id,
            adapter=make_adapter(bridge),
            save_every=1,
            max_queries_per_step=2,
            max_steps=10,
        )
        summary = runner.run()
        self.assertEqual(summary["outcome"], "won")
        self.assertEqual(summary["teacher_calls"], 0)
        self.assertEqual(summary["rule_actions"], 0)
        # Queries ran read-only and were not recorded as submitted actions.
        self.assertGreaterEqual(bridge.query_calls, 1)
        self.assertEqual(len(runner.events()), 3)
        for ev in runner.events():
            self.assertEqual(validate_event(ev), [])
            self.assertIsNone(ev["decision"]["logp"])
        # Periodic checkpoints used valid XW_<24 hex> slots.
        save_ops = [c for c in bridge.lifecycle_calls if c["op"] == "save"]
        self.assertGreaterEqual(len(save_ops), 1)
        for op in save_ops:
            self.assertRegex(op["slot"], SLOT_PATTERN)

        # 9b. Query budget exhaustion stops cleanly when max_queries_per_step=0.
        bridge_q0 = ScriptedBridge(
            session="1:951", terminal_after_steps=3, enable_query=True
        )
        runner_q0 = EpisodeRunner(
            self.work_dir,
            transport=BridgeTransport(bridge_q0, synthetic=True),
            mode="eval",
            split="dev",
            map_family="family-q0",
            episode_id="ep-q0",
            environment="env-v1",
            model=self.model,
            adapter=make_adapter(bridge_q0),
            max_queries_per_step=0,
        )
        summary_q0 = runner_q0.run()
        self.assertEqual(summary_q0["outcome"], "incomplete")
        self.assertEqual(summary_q0["interrupted_reason"], "query_budget_exhausted")

        # 9c. Eval summary passes Judge autonomy() directly!
        maps = [f"auto-map-{i}" for i in range(10)]
        start_ids = {m: f"start-{i}" for i, m in enumerate(maps)}
        games = []
        for i, m in enumerate(maps):
            b = ScriptedBridge(
                session=f"1:{1000 + i}",
                terminal_after_steps=2,
                outcome="won" if i < 7 else "lost",
                evidence_prefix=f"auto-{i}",
            )
            r = EpisodeRunner(
                self.work_dir,
                transport=BridgeTransport(b, synthetic=True),
                mode="autonomy",
                split="dev",
                map_family=m,
                start_id=start_ids[m],
                episode_id=f"ep-auto-{i}",
                environment="env-v1",
                difficulty="DIFFICULTY_PRINCE",
                model=self.model,
                model_id=self.model_id,
                adapter=make_adapter(b),
            )
            games.append(r.run())
        manifest = {
            "schema": "xw.agent.v1.0",
            "mode": "autonomy",
            "maps": maps,
            "start_ids": start_ids,
            "environment": "env-v1",
            "difficulty": "DIFFICULTY_PRINCE",
            "candidate": self.model_id,
            "parent": None,
            "attempt": 1,
            "max_recoveries": 2,
            "synthetic": True,
        }
        report = judge_autonomy(games, manifest)
        self.assertTrue(report["valid"], report["reasons"])
        self.assertTrue(report["passed"], report["reasons"])
        self.assertEqual(report["metrics"]["wins"], 7)

        # 9d. Compare mode summaries pass Judge compare() directly!
        parent_model = build_model(17, **SMALL_MODEL)
        parent_id = model_digest(parent_model)
        cmp_maps = ["cmp-map-0", "cmp-map-1"]
        cmp_starts = {m: f"cmp-start-{i}" for i, m in enumerate(cmp_maps)}
        pairs = []
        for i, m in enumerate(cmp_maps):
            b_par = ScriptedBridge(
                session=f"2:{i}", terminal_after_steps=2, outcome="lost", evidence_prefix=f"p-{i}"
            )
            b_cand = ScriptedBridge(
                session=f"3:{i}", terminal_after_steps=2, outcome="won", evidence_prefix=f"c-{i}"
            )
            g_par = EpisodeRunner(
                self.work_dir,
                transport=BridgeTransport(b_par, synthetic=True),
                mode="compare",
                split="compare",
                map_family=m,
                start_id=cmp_starts[m],
                episode_id=f"ep-cmp-par-{i}",
                environment="env-v1",
                difficulty="DIFFICULTY_PRINCE",
                model=parent_model,
                model_id=parent_id,
                adapter=make_adapter(b_par),
            ).run()
            g_cand = EpisodeRunner(
                self.work_dir,
                transport=BridgeTransport(b_cand, synthetic=True),
                mode="compare",
                split="compare",
                map_family=m,
                start_id=cmp_starts[m],
                episode_id=f"ep-cmp-cand-{i}",
                environment="env-v1",
                difficulty="DIFFICULTY_PRINCE",
                model=self.model,
                model_id=self.model_id,
                adapter=make_adapter(b_cand),
            ).run()
            pairs.append({"map_family": m, "parent": g_par, "candidate": g_cand})
        cmp_manifest = {
            "schema": "xw.agent.v1.0",
            "mode": "compare",
            "maps": cmp_maps,
            "start_ids": cmp_starts,
            "environment": "env-v1",
            "difficulty": "DIFFICULTY_PRINCE",
            "candidate": self.model_id,
            "parent": parent_id,
            "attempt": 1,
            "max_recoveries": 2,
            "synthetic": True,
        }
        cmp_report = judge_compare(pairs, cmp_manifest)
        self.assertTrue(cmp_report["valid"], cmp_report["reasons"])
        self.assertEqual(cmp_report["metrics"]["better"], 2)

    def test_10_rejected_receipt_recovery_budget_and_lazy_default_adapter(self):
        # 10a. Rejected receipt on first submit is recorded, then subsequent steps confirm.
        bridge = ScriptedBridge(
            session="1:1100",
            terminal_after_steps=2,
            outcome="won",
            reject_on_submit_indices={0},
        )
        runner = EpisodeRunner(
            self.work_dir,
            transport=BridgeTransport(bridge, synthetic=True),
            mode="rollout",
            split="train",
            map_family="family-rej-step",
            episode_id="ep-rej-step",
            environment="env-v1",
            model=self.model,
            adapter=make_adapter(bridge),
            max_steps=10,
            max_recoveries=2,
        )
        summary = runner.run()
        events = runner.events()
        self.assertEqual(summary["outcome"], "won")
        self.assertEqual(len(events), 3)
        self.assertEqual(events[0]["result"]["status"], "rejected")
        self.assertEqual(events[1]["result"]["status"], "confirmed")
        self.assertEqual(events[2]["result"]["status"], "confirmed")
        for ev in events:
            self.assertEqual(validate_event(ev), [])

        # 10b. Crash with max_recoveries=0 exhausts recovery budget on reopen without resubmit.
        bridge_rec0 = ScriptedBridge(
            session="1:1101",
            terminal_after_steps=3,
            crash_on_submit_indices={0},
        )
        r_kwargs = dict(
            work_dir=self.work_dir,
            transport=BridgeTransport(bridge_rec0, synthetic=True),
            mode="rollout",
            split="train",
            map_family="family-rec0",
            episode_id="ep-rec0",
            environment="env-v1",
            model=self.model,
            adapter=make_adapter(bridge_rec0),
            max_recoveries=0,
        )
        r1 = EpisodeRunner(**r_kwargs)
        with self.assertRaises(ConnectionError):
            r1.run()
        self.assertEqual(len(bridge_rec0.submissions), 1)
        r2 = EpisodeRunner(**r_kwargs)
        rec0_summary = r2.run()
        self.assertEqual(rec0_summary["outcome"], "incomplete")
        self.assertEqual(rec0_summary["interrupted_reason"], "recovery_budget_exhausted")
        self.assertEqual(len(bridge_rec0.submissions), 1)

        # 10c. AdapterBundle.default() lazily resolves callbacks from full_adapter module.
        import sys
        import types
        from unittest.mock import patch

        stub_mod = types.ModuleType("agent_v1.coordinator.development.full_adapter")
        stub_adapter = make_adapter(bridge)
        stub_mod.observe_turn = stub_adapter.observe_turn
        stub_mod.turn_request = stub_adapter.turn_request
        stub_mod.verify_receipt = stub_adapter.verify_receipt
        stub_mod.extract_terminal = stub_adapter.extract_terminal
        stub_mod.handle_query = stub_adapter.handle_query
        with patch.dict(
            sys.modules, {"agent_v1.coordinator.development.full_adapter": stub_mod}
        ):
            bundle = AdapterBundle.default()
            self.assertIs(bundle.observe_turn, stub_adapter.observe_turn)
            self.assertIs(bundle.turn_request, stub_adapter.turn_request)
            self.assertIs(bundle.verify_receipt, stub_adapter.verify_receipt)
            self.assertIs(bundle.extract_terminal, stub_adapter.extract_terminal)
            self.assertIs(bundle.handle_query, stub_adapter.handle_query)

        # 10d. full_adapter-style verify_receipt (None / {after_obs_id, evidence}) & handle_query(snapshot, item, *, map_snapshot=None).
        def fa_verify(before, after, item, *, events=None):
            if after.get("confirmed"):
                return {"after_obs_id": "after-fa", "evidence": {"ok": True}}
            return None

        def fa_query(snapshot, item, *, map_snapshot=None):
            return {"turn": snapshot["turn"], "has_map": map_snapshot is not None}

        fa_bundle = AdapterBundle(verify_receipt=fa_verify, handle_query=fa_query)
        self.assertEqual(
            fa_bundle.call_verify_receipt({}, {"confirmed": True}, {})["status"],
            "confirmed",
        )
        self.assertEqual(
            fa_bundle.call_verify_receipt({}, {}, {}, submit_status="submitted")["status"],
            "queued",
        )
        self.assertEqual(
            fa_bundle.call_verify_receipt({}, {}, {}, submit_status="rejected")["status"],
            "rejected",
        )
        self.assertEqual(
            fa_bundle.call_verify_receipt({}, {}, {}, submit_status=None)["status"],
            "unknown",
        )
        q_out = fa_bundle.call_handle_query(
            BridgeTransport(bridge, synthetic=True),
            {"turn": 3},
            {"verb": "query", "legal": True, "args": {}},
            map_snapshot={"tiles": []},
        )
        self.assertEqual(q_out, {"turn": 3, "has_map": True})


if __name__ == "__main__":
    unittest.main()
