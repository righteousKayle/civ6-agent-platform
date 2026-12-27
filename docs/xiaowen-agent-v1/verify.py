"""Offline preflight for the V1 worktrees. No model, service or game access."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TAG = "xiaowen-agent-v1-plan-1"
ROLES = dict(A="world", B="player", C="data", D="trainer", E="judge", I="integration")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def branch_checks(role, manifest):
    lane = ROLES[role]
    branch = git("symbolic-ref", "--short", "HEAD").decode().strip()
    require(branch == f"agent-v1/{lane}", f"{role} expects agent-v1/{lane}, got {branch}")
    git("merge-base", "--is-ancestor", f"refs/tags/{TAG}", "HEAD")
    original = git("show", f"refs/tags/{TAG}:docs/xiaowen-agent-v1/SHA256SUMS")
    require(original == manifest, "manifest differs from frozen tag")
    if role == "I":
        return
    changes = set()
    commands = [
        ("diff", "--name-only", "--no-renames", "-z", TAG, "HEAD"),
        ("diff", "--name-only", "--no-renames", "-z", "--cached", "HEAD"),
        ("diff", "--name-only", "--no-renames", "-z"),
        ("ls-files", "-z", "--others", "--exclude-standard"),
    ]
    for command in commands:
        changes.update(git(*command).decode("utf-8", "surrogateescape").split("\0"))
    outside = sorted(p for p in changes if p and not p.startswith(f"agent_v1/{lane}/"))
    require(not outside, f"outside agent_v1/{lane}/: {outside!r}")


def file_checks(manifest):
    names = set()
    for line in manifest.decode().splitlines():
        digest, name = line.split("  ", 1)
        path = (HERE / name).resolve()
        require(path.is_relative_to(HERE), "invalid checksum path")
        require(hashlib.sha256(path.read_bytes()).hexdigest() == digest, f"changed: {name}")
        names.add(path)
    required = ["README.md", "START.md", "CONTRACT.md", "checks.py", "verify.py",
                "examples/batch.py", "examples/turn.json", "benchmark.py",
                *(f"tasks/{role}.md" for role in [*ROLES, "P0"])]
    require(names == {HERE / name for name in required}, "unexpected checksum inventory")
    for path in names:
        if path.suffix != ".md":
            continue
        for link in re.findall(r"\]\(([^)]+)\)", path.read_text(encoding="utf-8")):
            if link.startswith(("#", "https://", "http://")):
                continue
            target = (path.parent / link.split("#")[0]).resolve()
            require(target in names, f"missing link in {path.name}: {link}")
    return len(names)


def fixtures():
    sample = runpy.run_path(str(HERE / "examples/batch.py"))
    record = sample["row"]()
    meta, inp, dec, res = (record[k] for k in ("meta", "input", "decision", "result"))
    require(meta["schema"] == "xw.agent.v1.0" and meta["synthetic"] is True, "fixture label")
    require(set(inp) == {"state", "memory", "actions"}, "input boundary")
    require(inp["memory"]["through_step"] < meta["step"], "future memory")
    require(all(e["as_of"] <= inp["state"]["turn"] for e in inp["state"]["entities"]),
            "future observation")
    require(len({o["obs_id"] for o in (inp["state"], inp["actions"], dec, res)}) == 1,
            "observation mismatch")
    items = inp["actions"]["items"]
    require(len({i["key"] for i in items}) == len(items), "duplicate key")
    require(dec["key"] == res["key"] in {i["key"] for i in items if i["legal"]},
            "invalid decision")
    require(res["request_id"] and res["status"] == "confirmed", "missing receipt")
    require(dec["source"] == "teacher" and dec["logp"] is None, "teacher provenance")
    for n in (3, 129):
        batch = sample["encoded"](n)
        require(batch == sample["encoded"](n), "non-reproducible fixture")
        s = len(batch["states"])
        require(s == len(batch["entity_ids"]) > 0, "entity references")
        require(all(len(batch[k]) == n for k in
                    ("action_keys", "actions", "legal", "actor_index", "verb_index")), "K")
        require(all(len(r) == 96 for r in batch["states"]), "S x 96")
        require(all(len(r) == 64 for r in batch["actions"]), "K x 64")
        require(len(set(batch["action_keys"])) == n and
                all(0 <= i < s for i in batch["actor_index"]), "indices")
        require(not batch["legal"][2] and (n == 3 or batch["legal"][-1]), "mask")
        json.dumps(batch, allow_nan=False)
    tiny = sample["tiny_batch"]()
    require(tiny["legal"][0] == [True, True, False] and tiny["chosen_index"][0] == 1
            and tiny["logits"][0] == [0.0, 0.0, 100.0], "training fixture")
    passes = runpy.run_path(str(HERE / "checks.py"))["passes"]
    for n, b, w, k, expected in [(6, 5, 0, 1, False), (6, 6, 0, 1, True),
                                  (6, 6, 0, 2, False), (20, 8, 1, 1, True),
                                  (20, 7, 1, 1, False)]:
        require(passes(n, b, w, k) == expected, f"paired check {n=} {b=} {w=} {k=}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", nargs="?", choices=sorted(ROLES))
    role = parser.parse_args().role
    manifest = (HERE / "SHA256SUMS").read_bytes()
    if role:
        branch_checks(role, manifest)
    count = file_checks(manifest)
    fixtures()
    print(f"PASS {role or 'docs'} | {count} files | synthetic fixtures | 5 paired checks")
    print("Preflight only. No module tests or real games ran.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(f"FAIL: {exc}")
