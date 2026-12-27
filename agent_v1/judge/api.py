"""No access to training or game state. Pure, fail-closed assessment."""

import math
from collections import Counter
from statistics import NormalDist


def _check(ok, why):
    if not ok:
        raise ValueError(why)


def validate_manifest(m):
    mode = m["mode"]
    _check(
        m["schema"] == "xw.agent.v1.0" and mode in ("compare", "exam", "autonomy"),
        "protocol",
    )
    _check(
        type(m["synthetic"]) == bool
        and all(m[k] for k in ("candidate", "environment", "difficulty")),
        "manifest",
    )
    _check(type(m["attempt"]) == int and m["attempt"] >= 1, "attempt")
    _check(type(m["max_recoveries"]) == int and m["max_recoveries"] >= 0, "budget")
    maps = m["maps"]
    _check(
        isinstance(maps, list)
        and maps
        and all(isinstance(f, str) and f for f in maps)
        and len(maps) == len(set(maps)) == len(m["start_ids"]),
        "map_list",
    )
    starts = [m["start_ids"][f] for f in maps]
    _check(all(starts) and len(set(starts)) == len(starts), "duplicate_start")
    if mode == "exam":
        _check(len(maps) == 60 and m["difficulty"] == "deity", "exam_design")
    if mode == "autonomy":
        _check(len(maps) == 10, "autonomy_design")
    if mode == "compare":
        _check(m["parent"] and m["parent"] != m["candidate"], "same_model")
    else:
        _check(m["parent"] is None, "unexpected_parent")
    if not m["synthetic"]:
        _check(
            m["settings_digest"]
            and 0 < m["time_budget_s"]
            and m["registered_at"] < m["deadline"],
            "formal_budget",
        )


def wilson(wins, n):
    z = NormalDist().inv_cdf(0.975)
    p = wins / n
    center = p + z * z / (2 * n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    den = 1 + z * z / n
    return [max(0.0, (center - half) / den), min(1.0, (center + half) / den)]


def _inspect_game(g, family, model, m, seen):
    _check(
        g["map_family"] == family and g["start_id"] == m["start_ids"][family],
        "start_mismatch",
    )
    _check(
        g["model"] == model
        and g["environment"] == m["environment"]
        and g["difficulty"] == m["difficulty"],
        "version_mismatch",
    )
    _check(g["synthetic"] is m["synthetic"], "mixed_evidence")
    _check(g["intervention"] is False, "intervention")
    for k in ("recoveries", "teacher_calls", "rule_actions"):
        _check(type(g[k]) == int and g[k] >= 0, k)
    _check(g["teacher_calls"] == 0 and g["rule_actions"] == 0, "assistance")
    _check(g["recoveries"] <= m["max_recoveries"], "recovery_budget")
    _check(g["outcome"] in ("won", "lost"), "incomplete")
    _check(g["terminal_id"] and g["terminal_id"] not in seen, "terminal_evidence")
    seen.add(g["terminal_id"])
    if not m["synthetic"]:
        _check(g["settings_digest"] == m["settings_digest"], "settings_mismatch")
        _check(
            m["registered_at"] <= g["started_at"] <= g["ended_at"] <= m["deadline"]
            and g["ended_at"] - g["started_at"] <= m["time_budget_s"],
            "time_budget",
        )


def _evaluate(items, m, mode):
    report = dict(
        valid=False, passed=False, reasons=[], metrics={}, mode=mode, synthetic=True
    )
    reasons = report["reasons"]
    stats = report["metrics"]
    try:
        validate_manifest(m)
        _check(m["mode"] == mode, "wrong_mode")
        report.update(
            synthetic=m["synthetic"],
            candidate=m["candidate"],
            parent=m["parent"],
            attempt=m["attempt"],
        )
        paired = mode == "compare"
        n = len(m["maps"])
        stats.update(
            maps=n, expected_games=n * (2 if paired else 1), received=len(items)
        )
        if len(items) != n:
            reasons.append("count_mismatch")
        seen = set()
        games = []
        wins = []
        table = Counter()
        for i, family in enumerate(m["maps"]):
            if i >= len(items):
                reasons.append("missing_map:" + family)
                wins.append(False)
                continue
            row = items[i]
            try:
                _check(row["map_family"] == family, "order")
                sides = ("parent", "candidate") if paired else ("candidate",)
                for side in sides:
                    g = row[side] if paired else row
                    games.append(g)
                    _inspect_game(g, family, m[side], m, seen)
                if paired:
                    new = row["candidate"]
                    old = row["parent"]
                    if not m["synthetic"] or "started_at" in old or "started_at" in new:
                        first, second = (old, new) if i % 2 == 0 else (new, old)
                        _check(first["ended_at"] <= second["started_at"], "pair_order")
                    table[(new["outcome"] == "won", old["outcome"] == "won")] += 1
                wins.append((row["candidate"] if paired else row)["outcome"] == "won")
            except (KeyError, ValueError, TypeError) as exc:
                reasons.append(f"{family}:{exc}")
                wins.append(False)
        stats.update(
            wins=sum(wins),
            eligible_games=len(seen),
            evidence=[g.get("terminal_id") for g in games],
            losses=sum(g.get("outcome") == "lost" for g in games),
            incomplete=sum(g.get("outcome") == "incomplete" for g in games),
            interventions=sum(g.get("intervention") is True for g in games),
            recoveries=sum(g.get("recoveries", 0) for g in games),
            seconds=(
                sum(g["seconds"] for g in games)
                if games and all("seconds" in g for g in games)
                else None
            ),
            plan_completed=(
                sum(g["plan_completed"] for g in games)
                if games and all("plan_completed" in g for g in games)
                else None
            ),
        )
        if reasons:
            return report
        if paired:
            b, w = table[True, False], table[False, True]
            k = m["attempt"]
            p = sum(math.comb(b + w, j) for j in range(b, b + w + 1)) / 2 ** (b + w)
            alpha = 0.05 / (k * (k + 1))
            stats.update(
                better=b,
                worse=w,
                both_won=table[True, True],
                both_lost=table[False, False],
                parent_wins=w + table[True, True],
                net=(b - w) / n,
                p=p,
                alpha=alpha,
            )
            if 20 * (b - w) < n:
                reasons.append("net_below_5pp")
            if p > alpha:
                reasons.append("insufficient_evidence")
        else:
            stats.update(wilson=wilson(sum(wins), n), completion=1.0)
            if mode == "exam":
                groups = [sum(wins[i : i + 20]) for i in range(0, 60, 20)]
                stats.update(groups=groups)
                if min(groups) < 16:
                    reasons.append("group_below_16")
        report.update(valid=True, passed=not reasons)
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        reasons.append("invalid:" + str(exc))
    return report


def compare(pairs: list[dict], manifest: dict) -> dict:
    return _evaluate(pairs, manifest, "compare")


def exam(games: list[dict], manifest: dict) -> dict:
    return _evaluate(games, manifest, "exam")


def autonomy(games: list[dict], manifest: dict) -> dict:
    return _evaluate(games, manifest, "autonomy")
