"""Durable single-domain demonstrations. A reserved request can only be reconciled."""

from contextlib import closing
from uuid import uuid4
import json
from agent_v1.data.api import validate_event
from agent_v1.world.api import advance
from ..session import exclusive
from .bridge import preflight, confirm
from .store import dump


def submit(store, bridge, qid, source):
    if store.synthetic or source not in ("teacher", "human"):
        raise ValueError("live teaching requires a development workspace")
    with exclusive(store.root, "game"):
        row = store.get(qid)
        if row["scope"] == "attack":
            raise ValueError("attack requires combat event evidence")
        if row["split"] != "train":
            raise ValueError("only training maps allow demonstrations")
        with closing(store.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute(
                """SELECT 1 FROM submissions s LEFT JOIN receipts r ON r.q=s.q
                             WHERE r.q IS NULL"""
            ).fetchone():
                raise ValueError("unresolved request, reconcile before submitting")
            answer = db.execute(
                "SELECT answer FROM proposals WHERE q=? AND source=?", (qid, source)
            ).fetchone()
            if not answer:
                raise ValueError("missing proposal")
            decision = json.loads(answer[0])
            previous = [
                json.loads(body)
                for body, in db.execute("SELECT record FROM receipts ORDER BY rowid")
                if json.loads(body)["meta"]["episode_id"] == row["episode_id"]
            ]
            if previous:
                last = previous[-1]
                if row["input"]["memory"] != advance(last["input"]["memory"], last):
                    raise ValueError("stale episode memory")
                if row["input"]["state"]["turn"] < last["input"]["state"]["turn"]:
                    raise ValueError("turn moved backwards")
            item = next(
                x
                for x in row["input"]["actions"]["items"]
                if x["key"] == decision["key"]
            )
            if row["scope"] == "unit" and item["verb"] not in (
                "move_unit",
                "found_city",
            ):
                raise ValueError("该动作需要额外的实机回执支持")
            rid = uuid4().hex
            payload = preflight(bridge, row, decision, rid)
            db.execute(
                "INSERT INTO submissions VALUES(?,?,?)",
                (
                    qid,
                    rid,
                    dump(dict(decision=decision, payload=payload, status="unknown")),
                ),
            )
        # An exception after this point leaves a durable unresolved request.
        status = bridge.submit(payload)
        with closing(store.connect()) as db, db:
            db.execute(
                "UPDATE submissions SET body=? WHERE q=?",
                (dump(dict(decision=decision, payload=payload, status=status)), qid),
            )
        return dict(request_id=rid, status=status)


def reconcile(store, bridge, qid):
    with exclusive(store.root, "game"):
        row = store.get(qid)
        with closing(store.connect()) as db, db:
            prior = db.execute(
                "SELECT record FROM receipts WHERE q=?", (qid,)
            ).fetchone()
            if prior:
                return json.loads(prior[0])
            rid, body = db.execute(
                "SELECT request_id,body FROM submissions WHERE q=?", (qid,)
            ).fetchone()
            submission = json.loads(body)
            decision = submission["decision"]
            inp = row["input"]
            item = next(
                a for a in inp["actions"]["items"] if a["key"] == decision["key"]
            )
            status = submission["status"]
            if status in ("blocked", "rejected"):
                evidence = dict(after_obs_id=None, evidence=dict(native_status=status))
                status = "rejected"
            elif status == "submitted":
                evidence = confirm(bridge.inspect(), row, item)
                if not evidence:
                    return dict(status="pending", request_id=rid)
                status = "confirmed"
            else:
                return dict(status="unknown", request_id=rid)
            meta = dict(
                schema="xw.agent.v1.0",
                mode="demo",
                synthetic=False,
                split="train",
                model=decision.get("model", "human"),
                environment=row["environment"],
                map_family=row["map_family"],
                episode_id=row["episode_id"],
                step=inp["memory"]["through_step"] + 1,
            )
            result = dict(
                obs_id=decision["obs_id"],
                key=decision["key"],
                request_id=rid,
                status=status,
                terminal=None,
                intervention=False,
                recovered=False,
                **evidence
            )
            event = dict(meta=meta, input=inp, decision=decision, result=result)
            errors = validate_event(event)
            if errors:
                raise ValueError(errors)
            advance(inp["memory"], event)
            db.execute("INSERT INTO receipts VALUES(?,?)", (qid, dump(event)))
            return event


def receipts(store):
    with closing(store.connect()) as db:
        return [
            json.loads(body)
            for body, in db.execute("SELECT record FROM receipts ORDER BY rowid")
        ]


def confirmed(store):
    return [e for e in receipts(store) if e["result"]["status"] == "confirmed"]
