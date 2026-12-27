"""Append-only, local evaluation ledger. Never moves production weights."""

import json, sqlite3
from .api import validate_manifest, compare, exam, autonomy


class Ledger:
    def __init__(self, path=":memory:"):
        self.db = sqlite3.connect(path)
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS registration(
             id INTEGER PRIMARY KEY, mode TEXT, attempt INTEGER, manifest TEXT, result TEXT,
             UNIQUE(mode,attempt));
            CREATE TABLE IF NOT EXISTS reserved(family TEXT PRIMARY KEY, start_id TEXT UNIQUE);
            CREATE TABLE IF NOT EXISTS transition(id INTEGER PRIMARY KEY, model TEXT, action TEXT, trial INTEGER);
        """
        )

    def register(self, manifest):
        validate_manifest(manifest)
        m = manifest
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            k = (
                self.db.execute(
                    "SELECT COUNT(*) FROM registration WHERE mode=?", (m["mode"],)
                ).fetchone()[0]
                + 1
            )
            if m["attempt"] != k:
                raise ValueError("attempt cannot be reset or skipped")
            if m["mode"] == "compare" and self.current() != m["parent"]:
                raise ValueError("unexpected parent")
            self.db.executemany(
                "INSERT INTO reserved VALUES (?,?)", m["start_ids"].items()
            )
            trial = self.db.execute(
                "INSERT INTO registration(mode,attempt,manifest) VALUES(?,?,?)",
                (m["mode"], k, json.dumps(m, sort_keys=True, allow_nan=False)),
            ).lastrowid
            self.db.execute(
                "INSERT INTO transition(model,action,trial) VALUES(?,?,?)",
                (m["candidate"], "candidate", trial),
            )
            return trial

    def current(self):
        row = self.db.execute(
            "SELECT model FROM transition WHERE action in ('stable','rollback') ORDER BY id DESC LIMIT 1"
        ).fetchone()
        return row[0] if row else None

    def baseline(self, model):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if not model or self.current() is not None:
                raise ValueError("already initialized")
            self.db.execute(
                "INSERT INTO transition(model,action) VALUES(?,'stable')", (model,)
            )

    def settle(self, trial, games):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT manifest FROM registration WHERE id=? AND result IS NULL",
                (trial,),
            ).fetchone()
            if not row:
                raise ValueError("unknown or closed")
            m = json.loads(row[0])
            report = {"compare": compare, "exam": exam, "autonomy": autonomy}[
                m["mode"]
            ](games, m)
            self.db.execute(
                "UPDATE registration SET result=? WHERE id=?",
                (json.dumps(report, allow_nan=False), trial),
            )
            state = (
                "eligible"
                if report["passed"] and not m["synthetic"] and m["mode"] == "compare"
                else "rejected"
            )
            self.db.execute(
                "INSERT INTO transition(model,action,trial) VALUES(?,?,?)",
                (m["candidate"], state, trial),
            )
            return report

    def promote(self, trial):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                """SELECT manifest FROM registration r WHERE id=? AND
            (SELECT action FROM transition WHERE trial=r.id ORDER BY id DESC LIMIT 1)='eligible'""",
                (trial,),
            ).fetchone()
            if not row or json.loads(row[0])["parent"] != self.current():
                raise ValueError("not eligible")
            model = json.loads(row[0])["candidate"]
            self.db.execute(
                "INSERT INTO transition(model,action,trial) VALUES(?,'stable',?)",
                (model, trial),
            )

    def rollback(self, model):
        with self.db:
            if not self.db.execute(
                "SELECT 1 FROM transition WHERE model=? AND action='stable'", (model,)
            ).fetchone():
                raise ValueError("unknown stable")
            self.db.execute(
                "INSERT INTO transition(model,action) VALUES(?,'rollback')", (model,)
            )
