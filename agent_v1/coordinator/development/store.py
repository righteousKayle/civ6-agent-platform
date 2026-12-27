"""Fresh, isolated lesson workspaces. Immutable examples; no legacy DB connection."""

import json, sqlite3
from contextlib import closing
from pathlib import Path
from agent_v1.data.teacher import feedback
from .adapter import digest, SCOPES
from .coach import task


def dump(d):
    return json.dumps(d, ensure_ascii=False, sort_keys=True, allow_nan=False)


class Lessons:
    def __init__(self, root):
        self.root = Path(root)
        self.file = self.root / "lessons.sqlite"
        if not self.file.is_file():
            raise FileNotFoundError("initialize a new lesson workspace first")
        with closing(self.connect()) as db:
            meta = dict(db.execute("SELECT k,v FROM settings"))
        if meta.get("schema") != "xw.lessons.1" or meta.get("channel") not in (
            "synthetic",
            "development",
        ):
            raise ValueError("unknown lesson store")
        self.synthetic = meta["channel"] == "synthetic"

    def connect(self):
        return sqlite3.connect(self.file, timeout=5)

    @classmethod
    def create(cls, root, *, synthetic):
        path = Path(root)
        path.mkdir(mode=0o700, parents=True, exist_ok=False)
        with closing(sqlite3.connect(path / "lessons.sqlite")) as db, db:
            db.executescript(
                """
            CREATE TABLE settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
            CREATE TABLE maps(family TEXT PRIMARY KEY,split TEXT NOT NULL CHECK(split IN ('train','dev')));
            CREATE TABLE episodes(id TEXT PRIMARY KEY, family TEXT, session TEXT UNIQUE, environment TEXT);
            CREATE TABLE questions(id TEXT PRIMARY KEY,family TEXT NOT NULL,scope TEXT NOT NULL,payload TEXT NOT NULL);
            CREATE TABLE proposals(q TEXT NOT NULL,source TEXT NOT NULL,answer TEXT NOT NULL,PRIMARY KEY(q,source));
            CREATE TABLE notes(q TEXT NOT NULL,body TEXT NOT NULL);
            CREATE TABLE submissions(q TEXT PRIMARY KEY,request_id TEXT UNIQUE,body TEXT NOT NULL);
            CREATE TABLE receipts(q TEXT PRIMARY KEY,record TEXT NOT NULL);
            """
            )
            db.executemany(
                "INSERT INTO settings VALUES(?,?)",
                [
                    ("schema", "xw.lessons.1"),
                    ("channel", "synthetic" if synthetic else "development"),
                ],
            )
        return cls(path)

    def add(self, row):
        if row["synthetic"] is not self.synthetic or row["split"] not in (
            "train",
            "dev",
        ):
            raise ValueError("wrong data partition")
        family = row["map_family"]
        if not isinstance(family, str) or not family or row["scope"] not in SCOPES:
            raise ValueError("invalid map or scope")
        task(row["input"])
        qid = digest(row["input"])
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not self.synthetic:
                identity = (
                    row["episode_id"],
                    family,
                    row["session"],
                    row["environment"],
                )
                if any(not x for x in identity):
                    raise ValueError("missing episode identity")
                db.execute(
                    "CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, family TEXT, session TEXT UNIQUE, environment TEXT)"
                )
                db.execute("INSERT OR IGNORE INTO episodes VALUES(?,?,?,?)", identity)
                if (
                    db.execute(
                        "SELECT * FROM episodes WHERE id=?", (identity[0],)
                    ).fetchone()
                    != identity
                ):
                    raise ValueError("episode or session reused")
            db.execute("INSERT OR IGNORE INTO maps VALUES(?,?)", (family, row["split"]))
            if (
                db.execute(
                    "SELECT split FROM maps WHERE family=?", (family,)
                ).fetchone()[0]
                != row["split"]
            ):
                raise ValueError("map family crosses partitions")
            db.execute(
                "INSERT OR IGNORE INTO questions VALUES(?,?,?,?)",
                (qid, family, row["scope"], dump(row)),
            )
            if db.execute(
                "SELECT payload FROM questions WHERE id=?", (qid,)
            ).fetchone()[0] != dump(row):
                raise ValueError("observation reused under a different identity")
        return qid

    def get(self, qid):
        with closing(self.connect()) as db:
            record = db.execute(
                "SELECT payload FROM questions WHERE id=?", (qid,)
            ).fetchone()
        if not record:
            raise KeyError(qid)
        return json.loads(record[0])

    def annotate(self, qid, reply):
        row = self.get(qid)
        inp = row["input"]
        if reply.get("kind") != "proposal" or reply["obs_id"] != inp["state"]["obs_id"]:
            raise ValueError("wrong observation")
        source = reply["source"]
        if source == "teacher" and not (
            reply.get("model") and reply.get("prompt_version")
        ):
            raise ValueError("missing teacher identity")
        validated = feedback(inp, reply, source=source)
        for name in ("model", "prompt_version"):
            if name in reply:
                validated[name] = reply[name]
        with closing(self.connect()) as db, db:
            db.execute(
                "INSERT INTO proposals VALUES(?,?,?)", (qid, source, dump(validated))
            )

    def comment(self, qid, note):
        self.get(qid)
        with closing(self.connect()) as db, db:
            db.execute(
                "INSERT INTO notes VALUES(?,?)",
                (qid, dump(dict(kind="hypothesis", note=note))),
            )

    def records(self):
        with closing(self.connect()) as db:
            rows = db.execute(
                """SELECT q.id,q.payload,p.source,p.answer FROM questions q
                LEFT JOIN proposals p ON p.q=q.id ORDER BY q.id,p.source"""
            ).fetchall()
        observations = {}
        for qid, payload, source, answer in rows:
            record = observations.setdefault(
                qid, dict(id=qid, **json.loads(payload), proposals={})
            )
            if source:
                record["proposals"][source] = json.loads(answer)
        return list(observations.values())

    def teach(self, coach, limit):
        if limit <= 0:
            raise ValueError("invalid teaching budget")
        coach.verify()
        report = dict(attempted=0, added=0, rejected=[])
        for row in self.records():
            if report["attempted"] >= limit:
                break
            if "teacher" in row["proposals"]:
                continue
            report["attempted"] += 1
            try:
                answer = coach.propose(row["input"])
                self.annotate(row["id"], answer)
                report["added"] += 1
            except (KeyError, ValueError, TypeError, RuntimeError, OSError) as error:
                report["rejected"].append(
                    dict(
                        id=row["id"],
                        reason=type(error).__name__ + ": " + str(error)[:100],
                    )
                )
        return report
