"""Standalone HTML and JSON. Only consumes judge results."""

from html import escape
from pathlib import Path
import json, argparse
from .api import compare

LABELS = {
    "maps": "登记地图",
    "expected_games": "应打局数",
    "received": "收到记录",
    "eligible_games": "已核验终局",
    "wins": "候选获胜",
    "parent_wins": "父版获胜",
    "losses": "全批负局",
    "incomplete": "中断",
    "interventions": "人工介入",
    "recoveries": "恢复",
    "plan_completed": "计划完成",
    "seconds": "耗时（秒）",
    "net": "净提升",
    "p": "单侧 p",
    "alpha": "统计门槛",
    "better": "仅候选胜",
    "worse": "仅父版胜",
    "both_won": "两版同胜",
    "both_lost": "两版同负",
    "groups": "分组胜局",
    "wilson": "95% Wilson 区间",
    "completion": "完成率",
}


def render(report, directory):
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
    data = report["metrics"]
    title = "合成验证 · 无晋级资格" if report["synthetic"] else "正式评测记录"
    status = (
        "无效" if not report["valid"] else ("通过" if report["passed"] else "未通过")
    )

    def display(value):
        return "未测" if value is None else escape(str(value))

    def field(k):
        v = data.get(k)
        return display(
            f"{v:.1%}" if v is not None and k in ("net", "completion") else v
        )

    rows = "".join(
        f"<tr><th>{label}</th><td>{field(k)}</td></tr>" for k, label in LABELS.items()
    )
    html = f"""<!doctype html><html lang="zh"><meta charset="utf-8"><title>{title}</title>
    <style>body{{max-width:780px;margin:3rem auto;color:#172f46;font:16px/1.6 sans-serif;padding:1rem}}
    h1{{color:#995527}}table{{width:100%;border-collapse:collapse}}td,th{{padding:.45rem;text-align:left;border-bottom:1px solid #c4d8db}}
    pre{{white-space:pre-wrap;overflow-wrap:anywhere}}summary{{cursor:pointer}}</style>
    <h1>{title}</h1><h2>{display(report['mode'])} · {status}</h2>
    <p>{display(report.get('parent'))} → {display(report.get('candidate'))}</p>
    <p>{display(' / '.join(report['reasons']))}</p><table>{rows}</table>
    <details><summary>终局证据与原始判定</summary><pre>{escape(payload)}</pre></details></html>"""
    (root / "report.json").write_text(payload + "\n", encoding="utf-8")
    (root / "report.html").write_text(html, encoding="utf-8")


def fixture(n=20, mode="compare", attempt=1):
    maps = [f"map-{i}" for i in range(n)]
    m = dict(
        schema="xw.agent.v1.0",
        mode=mode,
        attempt=attempt,
        synthetic=True,
        maps=maps,
        environment="sim",
        difficulty="deity",
        candidate="new",
        parent="old" if mode == "compare" else None,
        max_recoveries=1,
        start_ids={f: "T1-" + f for f in maps},
    )

    def game(f, model):
        return dict(
            map_family=f,
            start_id=m["start_ids"][f],
            model=model,
            environment="sim",
            difficulty="deity",
            outcome="lost",
            terminal_id=f + "-" + model,
            intervention=False,
            recoveries=0,
            teacher_calls=0,
            rule_actions=0,
            synthetic=True,
        )

    rows = [
        dict(map_family=f, parent=game(f, "old"), candidate=game(f, "new"))
        for f in maps
    ]
    return m, rows if mode == "compare" else [r["candidate"] for r in rows]


def paired(n, b, w, attempt=1):
    m, pairs = fixture(n, attempt=attempt)
    for i, p in enumerate(pairs):
        if i < b:
            p["candidate"]["outcome"] = "won"
        elif i < b + w:
            p["parent"]["outcome"] = "won"
    return m, pairs


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory")
    args = parser.parse_args()
    m, pairs = paired(20, 8, 1)
    render(compare(pairs, m), args.directory)
