"""Read the saved event stream without acquiring a write connection."""

import json
import sqlite3
from contextlib import closing


def read_events(database, host, *, after=None, event_type=None, limit=10):
    filters = ["host = ?"]
    values = [host]
    if after is not None:
        filters.append("(generation, offset) > (?, ?)")
        values.extend(after)
    if event_type is not None:
        filters.append("json_extract(payload, '$.event') = ?")
        values.append(event_type)

    order = "ASC" if after is not None else "DESC"
    sql = (
        "SELECT generation, offset, payload FROM event WHERE "
        + " AND ".join(filters)
        + f" ORDER BY generation {order}, offset {order} LIMIT ?"
    )
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute(sql, (*values, limit)).fetchall()
    if after is None:
        rows.reverse()
    return [
        {"cursor": f"{generation}:{offset}", "event": json.loads(payload)}
        for generation, offset, payload in rows
    ]
