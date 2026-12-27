from copy import deepcopy
from pathlib import Path
import tempfile, unittest, sqlite3, runpy
from agent_v1.judge.api import compare, exam, autonomy
from agent_v1.judge.registry import Ledger
from agent_v1.judge.report import fixture, paired, render


class Judge(unittest.TestCase):
    def test_thresholds(self):
        passes = runpy.run_path("docs/xiaowen-agent-v1/checks.py")["passes"]
        for n, b, w, k in [
            (6, 5, 0, 1),
            (6, 6, 0, 1),
            (6, 6, 0, 2),
            (20, 8, 1, 1),
            (20, 7, 1, 1),
            (20, 0, 0, 1),
            (200, 6, 0, 1),
        ]:
            m, p = paired(n, b, w, k)
            r = compare(p, m)
            self.assertTrue(r["valid"])
            self.assertEqual(r["passed"], passes(n, b, w, k))

    def test_tampering(self):
        m, p = paired(6, 6, 0)
        for key, value in [
            ("teacher_calls", 1),
            ("rule_actions", 1),
            ("intervention", True),
            ("recoveries", 2),
            ("outcome", "incomplete"),
            ("model", "old"),
            ("environment", "changed"),
            ("start_id", "wrong"),
            ("synthetic", False),
            ("terminal_id", "map-1-new"),
        ]:
            rows = deepcopy(p)
            rows[0]["candidate"][key] = value
            report = compare(rows, m)
            self.assertFalse(report["valid"], key)
            self.assertEqual(report["metrics"]["expected_games"], 12)
        for rows in [p[:-1], p + p[:1], p[::-1]]:
            self.assertFalse(compare(rows, m)["passed"])

    def test_exam(self):
        for scores in ((16, 16, 16), (20, 15, 13)):
            m, games = fixture(60, "exam")
            for i, g in enumerate(games):
                if i % 20 < scores[i // 20]:
                    g["outcome"] = "won"
            result = exam(games, m)
            self.assertEqual(result["passed"], min(scores) >= 16)
            self.assertEqual(result["metrics"]["groups"], list(scores))
            games[3]["outcome"] = "incomplete"
            self.assertFalse(exam(games, m)["valid"])
            self.assertEqual(exam(games, m)["metrics"]["expected_games"], 60)

    def test_autonomy(self):
        m, g = fixture(10, "autonomy")
        self.assertTrue(autonomy(g, m)["passed"])
        g[0]["intervention"] = True
        self.assertFalse(autonomy(g, m)["passed"])

    def test_registry(self):
        ledger = Ledger()
        ledger.baseline("old")
        m, p = paired(6, 6, 0)
        tid = ledger.register(m)
        m["candidate"] = "changed"
        self.assertTrue(ledger.settle(tid, p)["passed"])
        with self.assertRaises(ValueError):
            ledger.promote(tid)
        with self.assertRaises(ValueError):
            ledger.settle(tid, p)
        with self.assertRaises(ValueError):
            ledger.register(m)
        m["attempt"] = 2
        with self.assertRaises(sqlite3.IntegrityError):
            ledger.register(m)
        with self.assertRaises(ValueError):
            ledger.rollback("changed")
        ledger.rollback("old")
        self.assertEqual(ledger.current(), "old")
        ledger.db.close()

    def test_html(self):
        m, p = paired(20, 8, 1)
        report = compare(p, m)
        report["reasons"].append("<script>alert(1)</script>")
        with tempfile.TemporaryDirectory() as folder:
            render(report, folder)
            html = (Path(folder) / "report.html").read_text()
            self.assertIn("合成验证", html)
            self.assertNotIn("<script>", html)
            self.assertIn("未测", html)
