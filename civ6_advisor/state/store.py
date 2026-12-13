"""Parse collector events, track sync health, and persist the current game in SQLite."""

import json
import sqlite3

from civ6_advisor.settings import LOG_CHUNK_SIZE


PART = b"CIV6_ADVISOR_PART "
MARKER = b"CIV6_ADVISOR_V1 "
SNAPSHOT_EVENTS = ("loaded", "turn", "snapshot")
EXTENDED_OBSERVATION_FIELDS = (
    "game_version",
    "game_modes",
    "match_meta",
    "save_identity",
    "tech",
    "civic",
    "gold",
    "strategic_resources",
    "deals",
    "unit_upgrades",
    "envoys",
    "visibility",
)
RESOURCE_DELTA_FIELDS = (
    "game_version",
    "game_modes",
    "match_meta",
    "gold",
    "strategic_resources",
    "tech",
    "civic",
    "envoys",
    "unit_upgrades",
    "visibility",
    "deals",
)
SCHEMA = """
CREATE TABLE IF NOT EXISTS pending_event (
    host TEXT PRIMARY KEY, seq INTEGER, size INTEGER, data BLOB, updated INTEGER
);
CREATE TABLE IF NOT EXISTS checkpoint (
    host TEXT PRIMARY KEY,
    identity TEXT NOT NULL,
    generation INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    anchor BLOB NOT NULL,
    state TEXT
);
CREATE TABLE IF NOT EXISTS event (
    host TEXT NOT NULL,
    generation INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (host, generation, offset)
);
CREATE TABLE IF NOT EXISTS sync_status (
    host TEXT PRIMARY KEY,
    needs_snapshot INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    discarding_line INTEGER NOT NULL DEFAULT 0,
    malformed_count INTEGER NOT NULL DEFAULT 0,
    gap_count INTEGER NOT NULL DEFAULT 0,
    last_snapshot_cursor TEXT,
    last_recovered_cursor TEXT,
    last_recovered_reason TEXT,
    recovery_count INTEGER NOT NULL DEFAULT 0
);
"""


def default_sync_status():
    return {
        "needs_snapshot": False,
        "reason": None,
        "discarding_line": False,
        "malformed_count": 0,
        "gap_count": 0,
        "last_snapshot_cursor": None,
        "last_recovered_cursor": None,
        "last_recovered_reason": None,
        "recovery_count": 0,
    }


def load_sync_status(db, host):
    try:
        row = db.execute("SELECT * FROM sync_status WHERE host = ?", (host,)).fetchone()
    except sqlite3.OperationalError:
        return default_sync_status()
    if row is None:
        return default_sync_status()
    return {
        "needs_snapshot": bool(row["needs_snapshot"]),
        "reason": row["reason"],
        "discarding_line": bool(row["discarding_line"]),
        "malformed_count": row["malformed_count"],
        "gap_count": row["gap_count"],
        "last_snapshot_cursor": row["last_snapshot_cursor"],
        "last_recovered_cursor": row["last_recovered_cursor"],
        "last_recovered_reason": row["last_recovered_reason"],
        "recovery_count": row["recovery_count"],
    }


def save_sync_status(db, host, sync):
    db.execute(
        """INSERT OR REPLACE INTO sync_status (
               host, needs_snapshot, reason, discarding_line, malformed_count, gap_count,
               last_snapshot_cursor, last_recovered_cursor, last_recovered_reason, recovery_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            host,
            int(bool(sync["needs_snapshot"])),
            sync["reason"],
            int(bool(sync["discarding_line"])),
            sync["malformed_count"],
            sync["gap_count"],
            sync["last_snapshot_cursor"],
            sync["last_recovered_cursor"],
            sync["last_recovered_reason"],
            sync["recovery_count"],
        ),
    )


def valid_cities(cities):
    if not isinstance(cities, list):
        return False
    for city in cities:
        if type(city["id"]) is not int or not isinstance(city["name"], str):
            return False
        production = city["production"]
        if production is not None and (
            type(production["hash"]) is not int
            or (production["name"] is not None and not isinstance(production["name"], str))
        ):
            return False
    return True


def valid_state(state):
    return (
        isinstance(state, dict)
        and isinstance(state.get("session"), str)
        and isinstance(state.get("ruleset"), str)
        and type(state.get("turn")) is int
        and type(state.get("player")) is int
        and isinstance(state.get("units"), dict)
        and isinstance(state.get("latest"), dict)
    )


def has_marker(line):
    return MARKER in line or PART in line


def _append_part(db, host, body):
    """Persist partial bytes with the log cursor. Only return complete events."""
    try:
        seq, size, start, chunk = body.removesuffix(b"\r").split(b":", 3)
        seq, size, start = int(seq), int(size), int(start)
    except (ValueError, OverflowError):
        return False
    if not (0 <= seq < 2**63 and 0 <= start < size <= 8 * 1024 * 1024
            and chunk and start + len(chunk) <= size):
        return False
    if start:
        row = db.execute("SELECT seq, size, data FROM pending_event WHERE host=?", (host,)).fetchone()
        if not row or tuple(row[:2]) != (seq, size) or len(row[2]) != start:
            return False
        chunk = row[2] + chunk
    if len(chunk) == size:
        db.execute("DELETE FROM pending_event WHERE host=?", (host,))
        return MARKER + chunk
    db.execute("INSERT OR REPLACE INTO pending_event VALUES (?, ?, ?, ?, CAST(strftime('%s','now') AS INTEGER))", (host, seq, size, chunk))
    return None


def parse_event(line):
    _, marker, payload = line.partition(MARKER)
    if not marker:
        return None
    try:
        event = json.loads(payload)
        kind = event["event"]
        if any(type(event[key]) is not int for key in ("player", "turn")):
            return None
        if "seq" in event and (type(event["seq"]) is not int or event["seq"] < 1):
            return None
        if kind in SNAPSHOT_EVENTS:
            if not isinstance(event["ruleset"], str) or not isinstance(event["units"], list):
                return None
            if "cities" in event and not valid_cities(event["cities"]):
                return None
            if "control_token" in event and not isinstance(event["control_token"], str):
                return None
            if "reason" in event and event["reason"] is not None and not isinstance(event["reason"], str):
                return None
            units = event["units"]
        elif kind in ("unit_moved", "unit_upgraded", "unit_added"):
            units = [event["unit"]]
        elif kind == "unit_removed":
            return event if type(event["unit_id"]) is int else None
        elif kind == "cities_updated":
            return event if valid_cities(event["cities"]) else None
        elif kind in ("deal_quoted", "deal_settled", "deal_cancelled"):
            return event if isinstance(event.get("deal"), dict) else None
        elif kind == "resources_updated":
            return event if any(field in event and event[field] is not None for field in RESOURCE_DELTA_FIELDS) else None
        else:
            return None
        if all(type(unit[key]) is int for unit in units for key in ("id", "x", "y")):
            return event
    except (KeyError, TypeError, ValueError):
        return None
    return None


def _same_session(state, event):
    if state is None:
        return False
    prev_token = state.get("control_token")
    next_token = event.get("control_token")
    if prev_token and next_token:
        return prev_token == next_token
    if event["event"] == "snapshot":
        return state["player"] == event["player"] and state["ruleset"] == event["ruleset"]
    return True


def _update_observed(observed, event, cursor):
    turn = event["turn"]
    kind = event["event"]
    entry = {"turn": turn, "cursor": cursor, "source": "observed"}
    if kind in SNAPSHOT_EVENTS:
        observed["snapshot"] = dict(entry)
        observed["units"] = dict(entry)
        if event.get("cities") is not None:
            observed["cities"] = dict(entry)
            observed["production"] = dict(entry)
        for field in EXTENDED_OBSERVATION_FIELDS:
            if field in event and event[field] is not None:
                observed[field] = dict(entry)
    elif kind in ("unit_moved", "unit_added", "unit_removed"):
        observed["units"] = dict(entry)
    elif kind == "cities_updated":
        observed["cities"] = dict(entry)
        observed["production"] = dict(entry)
    elif kind in ("deal_quoted", "deal_cancelled"):
        observed["deals"] = dict(entry)
    elif kind == "deal_settled":
        observed["deals"] = dict(entry)
        if "gold" in event or (isinstance(event.get("deal"), dict) and ("gold" in (event["deal"].get("give") or {}) or "gold" in (event["deal"].get("receive") or {}))):
            observed["gold"] = dict(entry)
        if "strategic_resources" in event or (isinstance(event.get("deal"), dict) and any(
            str(k).startswith("RESOURCE_")
            for side in (event["deal"].get("give") or {}, event["deal"].get("receive") or {})
            for k in side
        )):
            observed["strategic_resources"] = dict(entry)
    elif kind == "unit_upgraded":
        observed["units"] = dict(entry)
        observed["unit_upgrades"] = dict(entry)
        if "gold" in event or (isinstance(event.get("cost"), dict) and "gold" in event["cost"]):
            observed["gold"] = dict(entry)
        if "strategic_resources" in event or (isinstance(event.get("cost"), dict) and event["cost"].get("strategic")):
            observed["strategic_resources"] = dict(entry)
    elif kind == "resources_updated":
        for field in RESOURCE_DELTA_FIELDS:
            if field in event and event[field] is not None:
                observed[field] = dict(entry)
    return observed


def _apply_resource_delta(state, give, receive):
    if isinstance(state.get("gold"), dict):
        treasury = state["gold"].get("treasury")
        if isinstance(treasury, (int, float)):
            delta = float((receive or {}).get("gold", 0) or 0) - float((give or {}).get("gold", 0) or 0)
            new_val = max(0.0, treasury + delta)
            state["gold"] = {**state["gold"], "treasury": int(new_val) if new_val.is_integer() else new_val}
    elif isinstance(state.get("gold"), (int, float)):
        delta = float((receive or {}).get("gold", 0) or 0) - float((give or {}).get("gold", 0) or 0)
        new_val = max(0.0, state["gold"] + delta)
        state["gold"] = int(new_val) if new_val.is_integer() else new_val

    strategic = state.get("strategic_resources")
    if isinstance(strategic, dict):
        updated = dict(strategic)
        for side, sign in ((give or {}, -1), (receive or {}, 1)):
            for key, amount in side.items():
                if not str(key).startswith("RESOURCE_") or not isinstance(amount, (int, float)):
                    continue
                existing = updated.get(key)
                if isinstance(existing, dict):
                    stock = float(existing.get("stockpile", existing.get("amount", 0)) or 0)
                    new_stock = max(0.0, stock + sign * float(amount))
                    updated[key] = {**existing, "stockpile": int(new_stock) if new_stock.is_integer() else new_stock}
                else:
                    stock = float(existing or 0)
                    new_stock = max(0.0, stock + sign * float(amount))
                    updated[key] = int(new_stock) if new_stock.is_integer() else new_stock
        state["strategic_resources"] = updated


def apply_event(state, event, generation, position, sync=None):
    kind = event["event"]
    cursor = f"{generation}:{position}"
    if kind in SNAPSHOT_EVENTS:
        preserve = kind in ("turn", "snapshot") and _same_session(state, event)
        session = state["session"] if preserve else cursor
        observed = dict(state.get("observed") or {}) if preserve else {}
        _update_observed(observed, event, cursor)
        next_version = (state.get("state_version", 0) + 1) if preserve else 1
        next_state = {
            "session": session,
            "ruleset": event["ruleset"],
            "turn": event["turn"],
            "player": event["player"],
            "units": {str(unit["id"]): unit for unit in event["units"]},
            "cities": event.get("cities"),
            "control_token": event.get("control_token"),
            "state_version": next_version,
            "observed": observed,
            "latest": event,
        }
        if preserve:
            if "match_id" in state:
                next_state["match_id"] = state["match_id"]
            if "branch_id" in state:
                next_state["branch_id"] = state["branch_id"]
        for field in EXTENDED_OBSERVATION_FIELDS:
            if field in event and event[field] is not None:
                next_state[field] = event[field]
            elif preserve and field in state and state[field] is not None:
                next_state[field] = state[field]
        if "seq" in event:
            next_state["seq"] = event["seq"]
        if sync is not None:
            if sync["needs_snapshot"]:
                sync["recovery_count"] += 1
                sync["last_recovered_cursor"] = cursor
                sync["last_recovered_reason"] = sync["reason"]
            sync["needs_snapshot"] = False
            sync["reason"] = None
            sync["malformed_count"] = 0
            sync["gap_count"] = 0
            sync["last_snapshot_cursor"] = cursor
        return next_state

    if state is None:
        if sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "delta_without_snapshot"
        return None

    if event["player"] != state["player"]:
        if sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "player_mismatch"
        return state

    if event["turn"] != state["turn"]:
        if sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "turn_mismatch"
        return state

    if "seq" in event:
        prev_seq = state.get("seq")
        if prev_seq is not None and event["seq"] != prev_seq + 1 and sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "sequence_gap"
        state["seq"] = event["seq"]

    if kind == "unit_moved":
        unit = event["unit"]
        key = str(unit["id"])
        if key not in state["units"] and sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "unknown_unit"
        existing = state["units"].get(key)
        if isinstance(existing, dict):
            state["units"][key] = {**existing, **unit}
        else:
            state["units"][key] = unit
        if isinstance(state.get("unit_upgrades"), dict) and key in state["unit_upgrades"]:
            updated_up = dict(state["unit_upgrades"][key])
            for ufield in ("moves", "in_territory", "can_upgrade", "can_upgrade_now"):
                if ufield in unit:
                    updated_up[ufield] = unit[ufield]
            state["unit_upgrades"] = {**state["unit_upgrades"], key: updated_up}
    elif kind == "unit_added":
        unit = event["unit"]
        key = str(unit["id"])
        state["units"][key] = unit
        if isinstance(unit.get("upgrade"), dict):
            upgrades = dict(state.get("unit_upgrades") or {})
            upgrades[key] = {
                **unit["upgrade"],
                "can_upgrade": unit.get("can_upgrade"),
                "in_territory": unit.get("in_territory"),
                "moves": unit.get("moves"),
            }
            state["unit_upgrades"] = upgrades
    elif kind == "unit_removed":
        key = str(event["unit_id"])
        state["units"].pop(key, None)
        if isinstance(state.get("unit_upgrades"), dict) and key in state["unit_upgrades"]:
            upgrades = dict(state["unit_upgrades"])
            upgrades.pop(key, None)
            state["unit_upgrades"] = upgrades
    elif kind == "unit_upgraded":
        unit = event["unit"]
        key = str(unit["id"])
        if key not in state["units"] and sync is not None:
            sync["needs_snapshot"] = True
            sync["gap_count"] += 1
            sync["reason"] = "unknown_unit"
        existing = state["units"].get(key)
        merged = {**(existing if isinstance(existing, dict) else {}), **unit}
        if "can_upgrade" not in unit:
            merged["can_upgrade"] = False
        merged.pop("upgrade", None)
        state["units"][key] = merged
        if "gold" in event and event["gold"] is not None:
            state["gold"] = event["gold"]
        if "strategic_resources" in event and event["strategic_resources"] is not None:
            state["strategic_resources"] = event["strategic_resources"]
        elif isinstance(event.get("cost"), dict):
            cost = event["cost"]
            give = {}
            if "gold" in cost and "gold" not in event:
                give["gold"] = cost["gold"]
            for res_key, amt in (cost.get("strategic") or {}).items():
                give[res_key] = amt
            if give:
                _apply_resource_delta(state, give, {})
        if isinstance(state.get("unit_upgrades"), dict):
            upgrades = dict(state["unit_upgrades"])
            upgrades.pop(key, None)
            state["unit_upgrades"] = upgrades
    elif kind == "cities_updated":
        state["cities"] = event["cities"]
    elif kind == "deal_quoted":
        deals = dict(state.get("deals") or {})
        open_quotes = [
            q for q in (deals.get("open_quotes") or [])
            if not (event["deal"].get("id") and q.get("id") == event["deal"].get("id"))
        ]
        open_quotes.append({**event["deal"], "turn": event["turn"], "status": "quoted"})
        deals["open_quotes"] = open_quotes
        deals.setdefault("settled", list(deals.get("settled") or []))
        state["deals"] = deals
    elif kind == "deal_cancelled":
        deal = event["deal"]
        deals = dict(state.get("deals") or {})
        open_quotes = [
            q for q in (deals.get("open_quotes") or [])
            if not (
                (deal.get("id") and q.get("id") == deal.get("id"))
                or (deal.get("partner_id") is not None and q.get("partner_id") == deal.get("partner_id"))
            )
        ]
        deals["open_quotes"] = open_quotes
        deals.setdefault("settled", list(deals.get("settled") or []))
        state["deals"] = deals
    elif kind == "deal_settled":
        deal = event["deal"]
        deals = dict(state.get("deals") or {})
        open_quotes = [
            q for q in (deals.get("open_quotes") or [])
            if not (deal.get("id") and q.get("id") == deal.get("id"))
        ]
        settled = list(deals.get("settled") or [])
        settled.append({**deal, "turn": event["turn"], "status": "settled"})
        deals["open_quotes"] = open_quotes
        deals["settled"] = settled
        state["deals"] = deals
        if "gold" in event and event["gold"] is not None:
            state["gold"] = event["gold"]
        if "strategic_resources" in event and event["strategic_resources"] is not None:
            state["strategic_resources"] = event["strategic_resources"]
        if "gold" not in event or "strategic_resources" not in event:
            give = dict(deal.get("give") or {})
            receive = dict(deal.get("receive") or {})
            if "gold" in event:
                give.pop("gold", None)
                receive.pop("gold", None)
            if "strategic_resources" in event:
                give = {k: v for k, v in give.items() if not str(k).startswith("RESOURCE_")}
                receive = {k: v for k, v in receive.items() if not str(k).startswith("RESOURCE_")}
            if give or receive:
                _apply_resource_delta(state, give, receive)
    elif kind == "resources_updated":
        for field in RESOURCE_DELTA_FIELDS:
            if field in event and event[field] is not None:
                state[field] = event[field]
    state["state_version"] = state.get("state_version", 0) + 1
    state["observed"] = _update_observed(dict(state.get("observed") or {}), event, cursor)
    state["latest"] = event
    return state


def load_checkpoint(db, host):
    return db.execute("SELECT * FROM checkpoint WHERE host = ?", (host,)).fetchone()


def rebuild_state(db, host, *, generation=None, up_to=None):
    filters = ["host = ?"]
    values = [host]
    if generation is not None:
        filters.append("generation = ?")
        values.append(generation)
    if up_to is not None:
        filters.append("(generation, offset) <= (?, ?)")
        values.extend(up_to)

    where = " AND ".join(filters)
    if generation is None:
        latest = db.execute(
            f"SELECT generation FROM event WHERE {where} ORDER BY generation DESC, offset DESC LIMIT 1",
            values,
        ).fetchone()
        if latest is None:
            return None, default_sync_status()
        generation = latest[0]
        filters.append("generation = ?")
        values.append(generation)
        where = " AND ".join(filters)

    loaded = db.execute(
        f"""SELECT offset FROM event WHERE {where}
            AND json_extract(payload, '$.event') = 'loaded'
            ORDER BY offset DESC LIMIT 1""",
        values,
    ).fetchone()
    if loaded is not None:
        start_offset = loaded[0]
    else:
        snapshot = db.execute(
            f"""SELECT offset FROM event WHERE {where}
                AND json_extract(payload, '$.event') IN ('turn', 'snapshot')
                ORDER BY offset DESC LIMIT 1""",
            values,
        ).fetchone()
        start_offset = snapshot[0] if snapshot is not None else 0

    rows = db.execute(
        f"SELECT generation, offset, payload FROM event WHERE {where} AND offset >= ? ORDER BY offset ASC",
        (*values, start_offset),
    ).fetchall()

    state = None
    sync = default_sync_status()
    for row_gen, row_offset, payload in rows:
        event = json.loads(payload)
        state = apply_event(state, event, row_gen, row_offset, sync)
    return state, sync


def recover_checkpoint(db, host):
    with db:
        db.execute("BEGIN IMMEDIATE")
        checkpoint = load_checkpoint(db, host)
        if checkpoint is None:
            state, sync = rebuild_state(db, host)
            if state is not None or sync["needs_snapshot"]:
                save_sync_status(db, host, sync)
            return state, sync
        state, sync = rebuild_state(
            db, host, generation=checkpoint["generation"], up_to=(checkpoint["generation"], checkpoint["offset"])
        )
        if state is None and not sync["needs_snapshot"] and checkpoint["state"] is not None:
            sync["needs_snapshot"] = True
            sync["reason"] = "corrupt_checkpoint"
        db.execute(
            "UPDATE checkpoint SET state = ? WHERE host = ?",
            (json.dumps(state) if state is not None else None, host),
        )
        save_sync_status(db, host, sync)
        return state, sync


def checkpoint_state(db, checkpoint):
    if checkpoint is None or checkpoint["state"] is None:
        return None
    try:
        state = json.loads(checkpoint["state"])
    except (TypeError, ValueError):
        state = None
    if not valid_state(state):
        state, _ = rebuild_state(
            db, checkpoint["host"], generation=checkpoint["generation"],
            up_to=(checkpoint["generation"], checkpoint["offset"]),
        )
        if state is None:
            return None
    if "control_token" not in state:
        snapshot = state["latest"]
        if snapshot["event"] not in SNAPSHOT_EVENTS:
            _, start = map(int, state["session"].split(":"))
            row = db.execute(
                """SELECT payload FROM event WHERE host = ? AND generation = ? AND offset >= ? AND offset < ?
                   AND json_extract(payload, '$.event') IN ('loaded', 'turn', 'snapshot')
                   ORDER BY offset DESC LIMIT 1""",
                (checkpoint["host"], checkpoint["generation"], start, checkpoint["offset"]),
            ).fetchone()
            snapshot = json.loads(row["payload"]) if row else {}
        state["control_token"] = snapshot.get("control_token")
    if "observed" not in state:
        state["observed"] = {}
    if "state_version" not in state:
        state["state_version"] = 1
    if "match_id" not in state or "branch_id" not in state:
        try:
            row = db.execute(
                "SELECT match_id, branch_id, state_version FROM load_session WHERE host = ? AND session = ?",
                (checkpoint["host"], state["session"]),
            ).fetchone()
            if row is not None:
                state["match_id"] = row["match_id"]
                state["branch_id"] = row["branch_id"]
                state["state_version"] = row["state_version"]
        except sqlite3.OperationalError:
            pass
    return state


def ingest(db, host, checkpoint, response, *, chunk_size=LOG_CHUNK_SIZE, on_step=None):
    generation = checkpoint["generation"] if checkpoint else 0
    offset = response["offset"]
    sync = load_sync_status(db, host)
    had_game = checkpoint is not None and checkpoint["state"] is not None
    if response["reset"] or checkpoint is None:
        generation += 1
        state, anchor = None, b""
        sync["discarding_line"] = False
    else:
        state = checkpoint_state(db, checkpoint)
        anchor = checkpoint["anchor"]

    data = response["data"]
    consumed = b""
    lines_data = data
    oversized_noticed = False
    if sync["discarding_line"]:
        first_newline = data.find(b"\n")
        if first_newline < 0:
            if len(data) < chunk_size:
                return state
            if has_marker(data):
                sync["needs_snapshot"] = True
                sync["malformed_count"] += 1
                sync["reason"] = "oversized_line"
                oversized_noticed = True
            consumed = data
            lines_data = b""
        else:
            discarded = data[:first_newline + 1]
            if has_marker(discarded):
                sync["needs_snapshot"] = True
                sync["malformed_count"] += 1
                sync["reason"] = "oversized_line"
                oversized_noticed = True
            consumed = discarded
            lines_data = data[first_newline + 1:]
            sync["discarding_line"] = False

    complete = b""
    if lines_data:
        last_newline = lines_data.rfind(b"\n")
        if last_newline < 0 and len(data) >= chunk_size and not consumed:
            if has_marker(lines_data):
                sync["needs_snapshot"] = True
                sync["malformed_count"] += 1
                sync["reason"] = "oversized_line"
                oversized_noticed = True
            consumed = lines_data
            sync["discarding_line"] = True
        elif last_newline >= 0:
            complete = lines_data[:last_newline + 1]

    advanced = consumed + complete
    if not advanced and checkpoint is not None and not response["reset"]:
        with db:
            expired = db.execute(
                "DELETE FROM pending_event WHERE host=? AND updated < CAST(strftime('%s','now') AS INTEGER)-10", (host,)
            )
            if expired.rowcount:
                sync["needs_snapshot"] = True
                sync["reason"] = "incomplete_event"
                save_sync_status(db, host, sync)
        return state

    with db:
        db.execute("BEGIN IMMEDIATE")
        latest = load_checkpoint(db, host)
        if latest != checkpoint:
            return checkpoint_state(db, latest)
        if response["reset"] or oversized_noticed:
            db.execute("DELETE FROM pending_event WHERE host=?", (host,))
        if oversized_noticed and on_step is not None:
            on_step("oversized_line", f"{generation}:{offset}", None, state, sync)
        offset += len(consumed)
        if complete:
            for line in complete.split(b"\n")[:-1]:
                line_size = len(line) + 1
                if PART in line and (MARKER not in line or line.index(PART) < line.index(MARKER)):
                    line = _append_part(db, host, line.partition(PART)[2])
                    if line is None:
                        offset += line_size
                        continue
                    if line is False:
                        db.execute("DELETE FROM pending_event WHERE host=?", (host,))
                        line = MARKER
                event = parse_event(line)
                if event:
                    row = db.execute(
                        "INSERT OR IGNORE INTO event VALUES (?, ?, ?, ?)",
                        (host, generation, offset, json.dumps(event)),
                    )
                    if row.rowcount:
                        state = apply_event(state, event, generation, offset, sync)
                        if on_step is not None:
                            on_step(event["event"], f"{generation}:{offset}", event, state, sync)
                elif has_marker(line):
                    # Optional resources_updated enrichment lines (e.g. visibility with many foreign units)
                    # can exceed Civ VI's Lua.log single-line print buffer and get truncated by the engine.
                    # Requesting a new snapshot would immediately re-emit the same oversized line in a loop;
                    # real-time combat/visibility is already probed directly via FireTuner inspect_game.
                    is_optional_enrichment = (
                        state is not None
                        and b'"event":"resources_updated"' in line
                        and (b'"visibility":' in line or b'"unit_upgrades":' in line)
                    )
                    sync["malformed_count"] += 1
                    if not is_optional_enrichment:
                        sync["needs_snapshot"] = True
                        sync["reason"] = "malformed_event"
                    if on_step is not None:
                        on_step("malformed_event", f"{generation}:{offset}", None, state, sync)
                offset += line_size
        if response["reset"] and had_game and state is None and not sync["needs_snapshot"]:
            sync["needs_snapshot"] = True
            sync["reason"] = "log_reset"
            if on_step is not None:
                on_step("log_reset", f"{generation}:{offset}", None, state, sync)
        db.execute(
            """INSERT OR REPLACE INTO checkpoint (host, identity, generation, offset, anchor, state)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (host, response["identity"], generation, offset, (anchor + advanced)[-64:],
             json.dumps(state) if state is not None else None),
        )
        save_sync_status(db, host, sync)
    return state
