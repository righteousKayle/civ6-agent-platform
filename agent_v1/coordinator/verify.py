"""Offline acceptance entrypoint, fail if any lane or any tests are missing."""

import subprocess, sys, unittest
from pathlib import Path


def main():
    subprocess.run([sys.executable, "docs/xiaowen-agent-v1/verify.py", "I"], check=True)
    total = 0
    for lane in ("world", "player", "data", "trainer", "judge", "coordinator"):
        tests = Path("agent_v1", lane, "tests")
        if not tests.is_dir():
            raise SystemExit(f"missing {lane}")
        suite = unittest.TestLoader().discover(str(tests), pattern="test_*.py")
        print(f"Checking {lane}", flush=True)
        result = unittest.TextTestRunner().run(suite)
        if not result.wasSuccessful() or not result.testsRun or result.skipped:
            raise SystemExit(f"failed: {lane}")
        total += result.testsRun
    print(f"PASS {total} tests. Synthetic offline acceptance only.")


if __name__ == "__main__":
    main()
