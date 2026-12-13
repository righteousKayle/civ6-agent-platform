"""Extract complete Civilization VI (Gathering Storm + DLCs) encyclopedia data
from official local SQLite caches and translation XMLs.

Outputs:
  1. Structured wiki entries JSON (default: .civ6-ai/cache/official_wiki_entries.json)
  2. Complete Chinese enum translation catalog JSON (optional: --i18n-out)
"""

from __future__ import annotations

import argparse
import base64
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from civ6_advisor.settings import CIV6_CACHE_DIR, CIV6_INSTALL_DIR, WINDOWS_HOST

DEFAULT_CACHE_DIR = REPO_ROOT / ".civ6-ai" / "cache"
DEFAULT_OUT_PATH = DEFAULT_CACHE_DIR / "official_wiki_entries.json"
DEFAULT_I18N_OUT = REPO_ROOT / "xiaowen" / "server" / "src" / "domain" / "civ6Catalog.generated.json"
DEFAULT_WINDOWS_HOST = WINDOWS_HOST
DEFAULT_CIV6_INSTALL = CIV6_INSTALL_DIR
DEFAULT_WINDOWS_CACHE_DIR = CIV6_CACHE_DIR

YIELD_ZH = {
    "YIELD_FOOD": "食物",
    "YIELD_PRODUCTION": "生产力",
    "YIELD_GOLD": "金币",
    "YIELD_SCIENCE": "科技值",
    "YIELD_CULTURE": "文化值",
    "YIELD_FAITH": "信仰值",
}

DOMAIN_ZH = {
    "DOMAIN_LAND": "陆地",
    "DOMAIN_SEA": "海军",
    "DOMAIN_AIR": "空军",
}

FORMATION_ZH = {
    "FORMATION_CLASS_LAND_COMBAT": "陆地战斗单位",
    "FORMATION_CLASS_NAVAL": "海军战斗单位",
    "FORMATION_CLASS_AIR": "空中战斗单位",
    "FORMATION_CLASS_CIVILIAN": "平民单位",
    "FORMATION_CLASS_SUPPORT": "支援单位",
}

PROMOTION_CLASS_ZH = {
    "PROMOTION_CLASS_RECON": "侦察",
    "PROMOTION_CLASS_MELEE": "近战",
    "PROMOTION_CLASS_RANGED": "远程",
    "PROMOTION_CLASS_SIEGE": "攻城",
    "PROMOTION_CLASS_ANTI_CAVALRY": "抗骑兵",
    "PROMOTION_CLASS_LIGHT_CAVALRY": "轻骑兵",
    "PROMOTION_CLASS_HEAVY_CAVALRY": "重骑兵",
    "PROMOTION_CLASS_NAVAL_MELEE": "海军近战",
    "PROMOTION_CLASS_NAVAL_RANGED": "海军远程",
    "PROMOTION_CLASS_NAVAL_RAIDER": "海军袭击",
    "PROMOTION_CLASS_NAVAL_CARRIER": "航空母舰",
    "PROMOTION_CLASS_AIR_FIGHTER": "战斗机",
    "PROMOTION_CLASS_AIR_BOMBER": "轰炸机",
    "PROMOTION_CLASS_APOSTLE": "使徒",
    "PROMOTION_CLASS_SPY": "间谍",
    "PROMOTION_CLASS_ROCK_BAND": "摇滚乐队",
    "PROMOTION_CLASS_GIANT_DEATH_ROBOT": "末日机甲",
    "PROMOTION_CLASS_INQUISITOR": "审判官",
    "PROMOTION_CLASS_MONK": "武僧",
    "PROMOTION_CLASS_NIHANG": "尼杭战士",
    "PROMOTION_CLASS_SOOTHSAYER": "预言家",
}

SLOT_ZH = {
    "SLOT_MILITARY": "军事政策",
    "SLOT_ECONOMIC": "经济政策",
    "SLOT_DIPLOMATIC": "外交政策",
    "SLOT_WILDCARD": "通配符政策",
    "SLOT_GREAT_PERSON": "伟人槽位",
}

RESOURCE_CLASS_ZH = {
    "RESOURCECLASS_BONUS": "加成资源",
    "RESOURCECLASS_LUXURY": "奢侈品资源",
    "RESOURCECLASS_STRATEGIC": "战略资源",
    "RESOURCECLASS_ARTIFACT": "文物资源",
}

BELIEF_CLASS_ZH = {
    "BELIEF_CLASS_PANTHEON": "万神殿",
    "BELIEF_CLASS_FOLLOWER": "追随者信条",
    "BELIEF_CLASS_WORSHIP": "祭祀建筑",
    "BELIEF_CLASS_FOUNDER": "创立者信条",
    "BELIEF_CLASS_ENHANCER": "强化信条",
}

CITY_STATE_TYPE_ZH = {
    "LEADER_MINOR_CIV_SCIENTIFIC": ("科技城邦", "首都 +1 科技值；3 使者所有图书馆/一级建筑 +2 科技值；6 使者所有大学/二级建筑 +2 科技值。"),
    "LEADER_MINOR_CIV_CULTURAL": ("文化城邦", "首都 +1 文化值；3 使者所有古罗马剧场 +2 文化值；6 使者所有博物馆 +2 文化值。"),
    "LEADER_MINOR_CIV_INDUSTRIAL": ("工业城邦", "首都建造奇观/建筑/区域时 +1 生产力；3 使者所有工坊 +2 生产力；6 使者所有工厂 +2 生产力。"),
    "LEADER_MINOR_CIV_TRADE": ("商业城邦", "首都 +2 金币；3 使者所有市场与灯塔 +2 金币；6 使者所有银行与造船厂 +2 金币。"),
    "LEADER_MINOR_CIV_RELIGIOUS": ("宗教城邦", "首都 +1 信仰值；3 使者所有神社 +2 信仰值；6 使者所有寺庙 +2 信仰值。"),
    "LEADER_MINOR_CIV_MILITARISTIC": ("军事城邦", "首都生产单位时 +1 生产力；3 使者所有兵营/马厩 +2 单位生产力；6 使者所有兵工厂 +2 单位生产力。"),
}

GREAT_WORK_SLOT_ZH = {
    "GREATWORKSLOT_WRITING": "著作",
    "GREATWORKSLOT_ART": "艺术",
    "GREATWORKSLOT_ARTIFACT": "文物",
    "GREATWORKSLOT_MUSIC": "音乐",
    "GREATWORKSLOT_RELIC": "遗物",
    "GREATWORKSLOT_PALACE": "通用巨作",
    "GREATWORKSLOT_CATHEDRAL": "宗教艺术",
    "GREATWORKSLOT_PRODUCT": "产品",
}

# For icon cleanup: when Civ6 writes "+1 [ICON_Science] 科技值", removing the icon tag
# cleanly yields "+1 科技值" without duplicating words. When an icon stands alone without
# the Chinese label after it, we map it to a concise readable label.
ICON_FALLBACK_LABEL = {
    "ICON_Food": "食物",
    "ICON_Production": "生产力",
    "ICON_Gold": "金币",
    "ICON_Science": "科技值",
    "ICON_Culture": "文化值",
    "ICON_Faith": "信仰值",
    "ICON_Strength": "战斗力",
    "ICON_Ranged": "远程攻击力",
    "ICON_Bombard": "轰炸攻击力",
    "ICON_AntiAir_Large": "防空战斗力",
    "ICON_Religion": "宗教战斗力",
    "ICON_Movement": "移动力",
    "ICON_Range": "射程",
    "ICON_Housing": "住房",
    "ICON_Amenities": "宜居度",
    "ICON_Tourism": "旅游业绩",
    "ICON_TOURISM": "旅游业绩",
    "ICON_Envoy": "使者",
    "ICON_TradeRoute": "贸易路线",
    "ICON_Citizen": "人口",
    "ICON_Capital": "首都",
    "ICON_District": "区域",
    "ICON_Charges": "次数",
    "ICON_Turn": "回合",
    "ICON_Power": "电力",
    "ICON_Favor": "外交支持",
    "ICON_VisLimited": "外交能见度",
    "ICON_TechBoosted": "尤里卡",
    "ICON_CivicBoosted": "鼓舞",
    "ICON_GreatPerson": "伟人",
    "ICON_GreatGeneral": "大将军",
    "ICON_GreatAdmiral": "海军统帅",
    "ICON_GreatEngineer": "大工程师",
    "ICON_GreatMerchant": "大商人",
    "ICON_GreatProphet": "大预言家",
    "ICON_GreatScientist": "大科学家",
    "ICON_GreatWriter": "大作家",
    "ICON_GreatArtist": "大艺术家",
    "ICON_GreatMusician": "大音乐家",
    "ICON_GreatWork_Writing": "著作",
    "ICON_GreatWork_Sculpture": "雕塑",
    "ICON_GreatWork_Portrait": "肖像画",
    "ICON_GreatWork_Landscape": "风景画",
    "ICON_GreatWork_Religious": "宗教艺术",
    "ICON_GreatWork_Artifact": "文物",
    "ICON_GreatWork_Music": "音乐",
    "ICON_GreatWork_Relic": "遗物",
    "ICON_TradingPost": "贸易站",
    "ICON_Governor": "总督",
    "ICON_Glory_Golden_Age": "黄金时代",
    "ICON_Glory_Dark_Age": "黑暗时代",
    "ICON_Glory_Normal_Age": "普通时代",
    "ICON_Resource_Horses": "马",
    "ICON_Resource_Iron": "铁",
    "ICON_Resource_Niter": "硝石",
    "ICON_Resource_Coal": "煤",
    "ICON_Resource_Oil": "石油",
    "ICON_Resource_Aluminum": "铝",
    "ICON_Resource_Uranium": "铀",
}


def run_ps_tar_pull(host: str, ps_script: str, dest_dir: Path) -> None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
    p1 = subprocess.Popen(
        [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            host,
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            encoded,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    p2 = subprocess.Popen(
        ["tar", "-xzf", "-", "-C", str(dest_dir)],
        stdin=p1.stdout,
        stderr=subprocess.PIPE,
    )
    assert p1.stdout is not None
    p1.stdout.close()
    _, err2 = p2.communicate()
    _, err1 = p1.communicate()
    if p1.returncode != 0 or p2.returncode != 0:
        raise RuntimeError(
            f"SSH/tar pull failed (ssh={p1.returncode}, tar={p2.returncode}): "
            f"{err1.decode('utf-8', 'replace')[:300]} {err2.decode('utf-8', 'replace')[:300]}"
        )


def pull_remote_cache(
    cache_dir: Path,
    host: str,
    install_dir: str,
    windows_cache_dir: str = "",
) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    if windows_cache_dir:
        ps_db = rf'''
$p = "{windows_cache_dir}"
& tar.exe -czf - -C $p DebugGameplay.sqlite DebugLocalization.sqlite DebugConfiguration.sqlite
'''
    else:
        ps_db = r'''
$p = Join-Path $env:LOCALAPPDATA "Firaxis Games\Sid Meier's Civilization VI\Cache"
& tar.exe -czf - -C $p DebugGameplay.sqlite DebugLocalization.sqlite DebugConfiguration.sqlite
'''
    run_ps_tar_pull(host, ps_db, cache_dir)

    loc_dir = cache_dir / "loc_xml"
    ps_xml = rf'''
$root = "{install_dir}"
$files = @()
$files += Get-ChildItem (Join-Path $root "Base\Assets\Text") -Recurse -Filter "*zh_Hans_CN*.xml"
$files += Get-ChildItem (Join-Path $root "DLC") -Recurse -Filter "*Translation*.xml"
$rels = $files | ForEach-Object {{ $_.FullName.Substring($root.Length + 1).Replace('\', '/') }}
$tmp = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($tmp, ($rels -join "`n"), [System.Text.Encoding]::ASCII)
& tar.exe -czf - -C $root -T $tmp
Remove-Item $tmp -Force
'''
    run_ps_tar_pull(host, ps_xml, loc_dir)


def load_localization(cache_dir: Path) -> dict[str, str]:
    loc: dict[str, str] = {}
    loc_db = cache_dir / "DebugLocalization.sqlite"
    if loc_db.exists():
        conn = sqlite3.connect(str(loc_db))
        for tag, text in conn.execute(
            "SELECT Tag, Text FROM LocalizedText WHERE Language='zh_Hans_CN'"
        ):
            if tag and text:
                loc[tag] = text
        conn.close()

    loc_xml_dir = cache_dir / "loc_xml"
    if loc_xml_dir.exists():
        # Exclude standalone scenario packs (e.g. CivRoyaleScenario, BlackDeathScenario)
        # so scenario text overrides do not pollute standard Gathering Storm terrain/unit names.
        xml_files = [
            p
            for p in glob.glob(str(loc_xml_dir / "**" / "*.xml"), recursive=True)
            if "Scenario/" not in p.replace("\\", "/") and "Scenario_" not in Path(p).name
        ]

        def sort_key(p: str) -> tuple[int, str]:
            norm = p.replace("\\", "/")
            if "/Base/" in norm:
                return (0, norm)
            if "/DLC/Expansion1/" in norm:
                return (1, norm)
            if "/DLC/Expansion2/" in norm:
                return (2, norm)
            return (3, norm)

        xml_files.sort(key=sort_key)
        for path in xml_files:
            try:
                tree = ET.parse(path)
                root = tree.getroot()
                for elem in root.iter():
                    if elem.tag in ("Row", "Replace"):
                        if elem.attrib.get("Language") == "zh_Hans_CN":
                            tag = elem.attrib.get("Tag", "")
                            if tag:
                                txt_el = elem.find("Text")
                                if txt_el is not None and txt_el.text:
                                    loc[tag] = txt_el.text
            except Exception:
                continue
    return loc


def clean_text(
    raw: str | None,
    args: dict[str, Any] | None = None,
    loc: dict[str, str] | None = None,
) -> str:
    if not raw:
        return ""
    s = raw

    # Expand nested {LOC_...} references (up to 3 levels deep)
    if loc:
        for _ in range(3):
            if "{LOC_" not in s:
                break
            s = re.sub(
                r"\{(LOC_[A-Za-z0-9_]+)\}",
                lambda m: loc.get(m.group(1), m.group(1)),
                s,
            )

    # Resolve {1_Amount}, {Amount}, {Amount : number #}, {Amount : plural 1?foo; other?bar;}
    if args:
        def _plural_repl(m: re.Match[str]) -> str:
            key = m.group(1).strip()
            body = m.group(2)
            val = args.get(key) or args.get(re.sub(r"^\d+_", "", key))
            try:
                n = int(float(val)) if val is not None else 1
            except Exception:
                n = 1
            m1 = re.search(r"1\?([^;]+);", body)
            m_other = re.search(r"other\?([^;]+);", body)
            if n == 1 and m1:
                return m1.group(1)
            if m_other:
                return m_other.group(1)
            return m1.group(1) if m1 else ""

        s = re.sub(r"\{([A-Za-z0-9_]+)\s*:\s*plural\s+([^}]+)\}", _plural_repl, s)

        def _val_repl(m: re.Match[str]) -> str:
            key = m.group(1).strip()
            val = args.get(key)
            if val is None:
                val = args.get(re.sub(r"^\d+_", "", key))
            return str(val) if val is not None else m.group(0)

        s = re.sub(r"\{([A-Za-z0-9_]+)(?:\s*:[^}]+)?\}", _val_repl, s)
    else:
        # Clean leftover plural templates gracefully even without args
        def _plural_fallback(m: re.Match[str]) -> str:
            body = m.group(2)
            m_other = re.search(r"other\?([^;]+);", body)
            m1 = re.search(r"1\?([^;]+);", body)
            return (m_other or m1).group(1) if (m_other or m1) else ""

        s = re.sub(r"\{([A-Za-z0-9_]+)\s*:\s*plural\s+([^}]+)\}", _plural_fallback, s)

    # Formatting tokens
    s = s.replace("[NEWLINE][ICON_Bullet]", "\n- ")
    s = s.replace("[NEWLINE]", "\n")
    s = s.replace("[ICON_Bullet]", "- ")
    s = re.sub(r"\[COLOR_[^\]]+\]|\[ENDCOLOR\]|\[SIZE_\d+\]|\[/?i\]", "", s)

    # Smart [ICON_*] replacement: avoid duplicating adjacent Chinese word
    def _icon_repl(m: re.Match[str]) -> str:
        token = m.group(1)
        after = s[m.end() : m.end() + 8].lstrip()
        label = ICON_FALLBACK_LABEL.get(token)
        if not label:
            return ""
        # If the following text already begins with the label or its first 2 chars (e.g. "科技值" / "科技"), drop icon
        if after.startswith(label) or (len(label) >= 2 and after.startswith(label[:2])):
            return ""
        return label

    # Iterate replacements cleanly from left to right
    out_parts: list[str] = []
    last = 0
    for m in re.finditer(r"\[(ICON_[A-Za-z0-9_]+)\]", s):
        out_parts.append(s[last : m.start()])
        token = m.group(1)
        after = s[m.end() : m.end() + 10].lstrip()
        label = ICON_FALLBACK_LABEL.get(token, "")
        if label:
            short = label[:2] if len(label) >= 2 else label
            if after.startswith(label) or after.startswith(short):
                pass
            else:
                out_parts.append(label)
        last = m.end()
    out_parts.append(s[last:])
    s = "".join(out_parts)

    # Tidy spaces around CJK and punctuation
    s = re.sub(r"[ \t]{2,}", " ", s)
    s = re.sub(r" ?\n ?", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    # Remove redundant spaces between +number and Chinese label, and collapse accidental ++
    s = re.sub(r"\+\+(\d)", r"+\1", s)
    s = re.sub(r"([+\-]?\d+%?)\s+([\u4e00-\u9fff])", r"\1 \2", s)
    return s.strip()


def slugify(prefix: str, code: str) -> str:
    body = re.sub(r"[^a-z0-9]+", "-", code.lower()).strip("-")
    return f"official-{prefix}-{body}"


def make_summary(text: str, fallback: str, limit: int = 160) -> str:
    base = re.sub(r"\s+", " ", (text or "").replace("\n", " ")).strip()
    if not base:
        base = fallback
    if len(base) > limit:
        return base[: limit - 1].rstrip("，、；。 ") + "…"
    return base


def extract_all(cache_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    gp_db = cache_dir / "DebugGameplay.sqlite"
    if not gp_db.exists():
        raise FileNotFoundError(f"DebugGameplay.sqlite not found at {gp_db}")

    loc = load_localization(cache_dir)
    g = sqlite3.connect(str(gp_db))
    g.row_factory = sqlite3.Row

    def tr(tag: str | None, args: dict[str, Any] | None = None) -> str:
        if not tag:
            return ""
        val = loc.get(tag)
        if val is None:
            return "" if tag.startswith("LOC_") else clean_text(tag, args=args, loc=loc)
        return clean_text(val, args=args, loc=loc)

    def tr_name(tag: str | None, fallback_code: str = "") -> str:
        if not tag:
            return fallback_code
        val = loc.get(tag)
        if not val:
            return fallback_code or tag
        return clean_text(val, loc=loc)

    # Helper maps
    eras: dict[str, str] = {}
    era_order: dict[str, int] = {}
    for r in g.execute("SELECT EraType, Name, ChronologyIndex FROM Eras ORDER BY ChronologyIndex"):
        eras[r["EraType"]] = tr_name(r["Name"], r["EraType"])
        era_order[r["EraType"]] = r["ChronologyIndex"] or 99

    tech_names: dict[str, str] = {}
    tech_era: dict[str, str] = {}
    for r in g.execute("SELECT TechnologyType, Name, EraType FROM Technologies"):
        tech_names[r["TechnologyType"]] = tr_name(r["Name"], r["TechnologyType"])
        tech_era[r["TechnologyType"]] = eras.get(r["EraType"], "")

    civic_names: dict[str, str] = {}
    civic_era: dict[str, str] = {}
    for r in g.execute("SELECT CivicType, Name, EraType FROM Civics"):
        civic_names[r["CivicType"]] = tr_name(r["Name"], r["CivicType"])
        civic_era[r["CivicType"]] = eras.get(r["EraType"], "")

    district_names: dict[str, str] = {}
    for r in g.execute("SELECT DistrictType, Name FROM Districts"):
        district_names[r["DistrictType"]] = tr_name(r["Name"], r["DistrictType"])

    building_names: dict[str, str] = {}
    building_is_wonder: dict[str, bool] = {}
    for r in g.execute("SELECT BuildingType, Name, IsWonder FROM Buildings"):
        building_names[r["BuildingType"]] = tr_name(r["Name"], r["BuildingType"])
        building_is_wonder[r["BuildingType"]] = bool(r["IsWonder"])

    unit_names: dict[str, str] = {}
    for r in g.execute("SELECT UnitType, Name FROM Units"):
        unit_names[r["UnitType"]] = tr_name(r["Name"], r["UnitType"])

    resource_names: dict[str, str] = {}
    for r in g.execute("SELECT ResourceType, Name FROM Resources"):
        resource_names[r["ResourceType"]] = tr_name(r["Name"], r["ResourceType"])

    terrain_names: dict[str, str] = {}
    for r in g.execute("SELECT TerrainType, Name FROM Terrains"):
        terrain_names[r["TerrainType"]] = tr_name(r["Name"], r["TerrainType"])

    feature_names: dict[str, str] = {}
    for r in g.execute("SELECT FeatureType, Name FROM Features"):
        feature_names[r["FeatureType"]] = tr_name(r["Name"], r["FeatureType"])

    improvement_names: dict[str, str] = {}
    for r in g.execute("SELECT ImprovementType, Name FROM Improvements"):
        improvement_names[r["ImprovementType"]] = tr_name(r["Name"], r["ImprovementType"])

    policy_names: dict[str, str] = {}
    for r in g.execute("SELECT PolicyType, Name FROM Policies"):
        policy_names[r["PolicyType"]] = tr_name(r["Name"], r["PolicyType"])

    gov_names: dict[str, str] = {}
    for r in g.execute("SELECT GovernmentType, Name FROM Governments"):
        gov_names[r["GovernmentType"]] = tr_name(r["Name"], r["GovernmentType"])

    civ_names: dict[str, str] = {}
    civ_levels: dict[str, str] = {}
    for r in g.execute("SELECT CivilizationType, Name, StartingCivilizationLevelType FROM Civilizations"):
        civ_names[r["CivilizationType"]] = tr_name(r["Name"], r["CivilizationType"])
        civ_levels[r["CivilizationType"]] = r["StartingCivilizationLevelType"] or ""

    leader_names: dict[str, str] = {}
    for r in g.execute("SELECT LeaderType, Name FROM Leaders"):
        if r["Name"] and r["Name"] != "LOC_EMPTY":
            leader_names[r["LeaderType"]] = tr_name(r["Name"], r["LeaderType"])

    gp_class_names: dict[str, str] = {}
    for r in g.execute("SELECT GreatPersonClassType, Name FROM GreatPersonClasses"):
        gp_class_names[r["GreatPersonClassType"]] = tr_name(r["Name"], r["GreatPersonClassType"])

    # Trait -> owner mapping (Civilization or Leader)
    trait_owners: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT CivilizationType, TraitType FROM CivilizationTraits"):
        if civ_levels.get(r["CivilizationType"]) in (
            "CIVILIZATION_LEVEL_FULL_CIV",
            "CIVILIZATION_LEVEL_CITY_STATE",
        ):
            trait_owners[r["TraitType"]].append(civ_names.get(r["CivilizationType"], r["CivilizationType"]))
    for r in g.execute("SELECT LeaderType, TraitType FROM LeaderTraits"):
        lname = leader_names.get(r["LeaderType"])
        if lname:
            trait_owners[r["TraitType"]].append(lname)

    traits_info: dict[str, tuple[str, str]] = {}
    for r in g.execute("SELECT TraitType, Name, Description FROM Traits"):
        traits_info[r["TraitType"]] = (
            tr_name(r["Name"], "") if r["Name"] else "",
            tr(r["Description"]) if r["Description"] else "",
        )

    # Reverse unlock index for Techs and Civics
    tech_unlocks: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    civic_unlocks: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))

    # Build modifier arguments map for resolving {Amount} in GreatPerson/etc.
    mod_args: dict[str, dict[str, str]] = defaultdict(dict)
    for r in g.execute("SELECT ModifierId, Name, Value FROM ModifierArguments"):
        mod_args[r["ModifierId"]][r["Name"]] = str(r["Value"])

    mod_strings: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ModifierId, Text FROM ModifierStrings WHERE Context IN ('Summary', 'Preview') OR Context IS NULL"):
        if r["Text"]:
            mod_strings[r["ModifierId"]].append(r["Text"])

    entries: list[dict[str, Any]] = []

    # ------------------------------------------------------------------
    # 1. UNITS (144)
    # ------------------------------------------------------------------
    unit_xp2 = {
        r["UnitType"]: dict(r)
        for r in g.execute("SELECT * FROM Units_XP2")
    }
    unit_upgrades_to: dict[str, list[str]] = defaultdict(list)
    unit_upgrades_from: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT Unit, UpgradeUnit FROM UnitUpgrades"):
        unit_upgrades_to[r["Unit"]].append(r["UpgradeUnit"])
        unit_upgrades_from[r["UpgradeUnit"]].append(r["Unit"])

    unit_replaces: dict[str, str] = {}
    for r in g.execute("SELECT CivUniqueUnitType, ReplacesUnitType FROM UnitReplaces"):
        unit_replaces[r["CivUniqueUnitType"]] = r["ReplacesUnitType"]

    for r in g.execute("SELECT * FROM Units ORDER BY Cost ASC, Combat ASC, UnitType ASC"):
        utype = r["UnitType"]
        name = tr_name(r["Name"], utype)
        desc = tr(r["Description"])
        xp2 = unit_xp2.get(utype, {})

        domain_zh = DOMAIN_ZH.get(r["Domain"], r["Domain"] or "")
        form_zh = FORMATION_ZH.get(r["FormationClass"], r["FormationClass"] or "")
        promo_zh = PROMOTION_CLASS_ZH.get(r["PromotionClass"], "")
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        obsolete_tech = tech_names.get(r["ObsoleteTech"], "") if r["ObsoleteTech"] else ""
        obsolete_civic = civic_names.get(r["ObsoleteCivic"], "") if r["ObsoleteCivic"] else ""
        era_label = tech_era.get(r["PrereqTech"], "") or civic_era.get(r["PrereqCivic"], "") or "远古时代"

        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["单位"].append(name)
        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["单位"].append(name)

        strat_res = resource_names.get(r["StrategicResource"], "") if r["StrategicResource"] else ""
        res_cost = xp2.get("ResourceCost") or 0
        res_maint_type = resource_names.get(xp2.get("ResourceMaintenanceType"), "") if xp2.get("ResourceMaintenanceType") else ""
        res_maint_amt = xp2.get("ResourceMaintenanceAmount") or 0

        replaces_name = unit_names.get(unit_replaces[utype], "") if utype in unit_replaces else ""
        owners = sorted(set(trait_owners.get(r["TraitType"], []))) if r["TraitType"] else []
        up_to = [unit_names.get(u, u) for u in unit_upgrades_to.get(utype, [])]
        up_from = [unit_names.get(u, u) for u in unit_upgrades_from.get(utype, [])]

        stats_rows = [
            f"| 生产力造价 | {r['Cost']} | 每回合维护费 | {r['Maintenance']} 金币 |",
            f"| 移动力 / 视野 | {r['BaseMoves']} / {r['BaseSightRange']} | 兵种分类 | {promo_zh or form_zh}（{domain_zh}） |",
        ]
        combat_bits = []
        if r["Combat"]:
            combat_bits.append(f"近战 {r['Combat']}")
        if r["RangedCombat"]:
            combat_bits.append(f"远程 {r['RangedCombat']}（射程 {r['Range']}）")
        if r["Bombard"]:
            combat_bits.append(f"轰炸 {r['Bombard']}（射程 {r['Range']}）")
        if r["AntiAirCombat"]:
            combat_bits.append(f"防空 {r['AntiAirCombat']}")
        if r["ReligiousStrength"]:
            combat_bits.append(f"宗教 {r['ReligiousStrength']}")
        combat_str = " / ".join(combat_bits) if combat_bits else "非战斗单位"
        stats_rows.append(f"| 战斗力 | {combat_str} | 所属时代 | {era_label} |")

        prereq_str = " / ".join(x for x in [prereq_tech, prereq_civic] if x) or "初始可用"
        res_str = f"{res_cost} {strat_res}" if (strat_res and res_cost) else (strat_res or "无")
        if res_maint_type and res_maint_amt:
            res_str += f"（每回合消耗 {res_maint_amt} {res_maint_type}）"
        stats_rows.append(f"| 解锁前置 | {prereq_str} | 战略资源 | {res_str} |")

        lines = [
            "## 基础数值",
            "",
            "| 属性 | 数值 | 属性 | 数值 |",
            "| --- | --- | --- | --- |",
            *stats_rows,
            "",
            "## 单位说明与规则",
            "",
            desc or f"{era_label}{promo_zh or form_zh}。",
        ]
        extra_bullets = []
        if owners:
            extra_bullets.append(f"- **专属文明/领袖**：{'、'.join(owners)}")
        if replaces_name:
            extra_bullets.append(f"- **替代基础单位**：{replaces_name}")
        if up_from:
            extra_bullets.append(f"- **由以下单位升级**：{'、'.join(up_from)}")
        if up_to:
            extra_bullets.append(f"- **可升级为**：{'、'.join(up_to)}")
        if obsolete_tech or obsolete_civic:
            extra_bullets.append(f"- **过时节点**：{' / '.join(x for x in [obsolete_tech, obsolete_civic] if x)}")
        if r["BuildCharges"]:
            extra_bullets.append(f"- **建造/改良次数**：{r['BuildCharges']}")
        if r["SpreadCharges"]:
            extra_bullets.append(f"- **传教次数**：{r['SpreadCharges']}")
        if r["AirSlots"]:
            extra_bullets.append(f"- **载机容量**：{r['AirSlots']}")
        if r["PrereqDistrict"]:
            extra_bullets.append(f"- **前置区域**：{district_names.get(r['PrereqDistrict'], r['PrereqDistrict'])}")
        if extra_bullets:
            lines.extend(["", "## 升级与特色关联", "", *extra_bullets])

        tags = [x for x in [era_label, promo_zh or domain_zh, "特色单位" if owners else "", *owners[:2]] if x]
        summary_bits = [f"{era_label}{promo_zh or form_zh}", f"造价 {r['Cost']}"]
        if combat_bits:
            summary_bits.append(" / ".join(combat_bits))
        if owners:
            summary_bits.append(f"{owners[0]}特色")
        summary_prefix = " · ".join(summary_bits)
        summary = make_summary(f"{summary_prefix}。{desc}", summary_prefix)

        entries.append({
            "slug": slugify("unit", utype),
            "category": "units",
            "entity_type": "UNIT",
            "entity_code": utype,
            "title": f"{name}（{owners[0]}特色）" if owners else name,
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": tags,
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": utype,
                "name": name,
                "era": era_label,
                "domain": r["Domain"],
                "formation_class": r["FormationClass"],
                "promotion_class": r["PromotionClass"],
                "cost": r["Cost"],
                "maintenance": r["Maintenance"],
                "combat": r["Combat"],
                "ranged_combat": r["RangedCombat"],
                "bombard": r["Bombard"],
                "range": r["Range"],
                "base_moves": r["BaseMoves"],
                "base_sight": r["BaseSightRange"],
                "prereq_tech": r["PrereqTech"],
                "prereq_civic": r["PrereqCivic"],
                "strategic_resource": r["StrategicResource"],
                "resource_cost": res_cost,
                "upgrades_to": unit_upgrades_to.get(utype, []),
                "replaces": unit_replaces.get(utype),
                "owners": owners,
            },
        })

    # ------------------------------------------------------------------
    # 2. BUILDINGS & WORLD WONDERS (53 wonders + 85 normal buildings)
    # ------------------------------------------------------------------
    b_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, YieldType, YieldChange FROM Building_YieldChanges"):
        if r["YieldChange"]:
            b_yields[r["BuildingType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    b_power_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, YieldType, YieldChange FROM Building_YieldChangesBonusWithPower"):
        if r["YieldChange"]:
            b_power_yields[r["BuildingType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    b_gp: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, GreatPersonClassType, PointsPerTurn FROM Building_GreatPersonPoints"):
        if r["PointsPerTurn"]:
            b_gp[r["BuildingType"]].append((gp_class_names.get(r["GreatPersonClassType"], r["GreatPersonClassType"]), r["PointsPerTurn"]))

    b_gw: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, GreatWorkSlotType, NumSlots FROM Building_GreatWorks"):
        if r["NumSlots"]:
            b_gw[r["BuildingType"]].append((GREAT_WORK_SLOT_ZH.get(r["GreatWorkSlotType"], r["GreatWorkSlotType"]), r["NumSlots"]))

    b_terrains: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, TerrainType FROM Building_ValidTerrains"):
        b_terrains[r["BuildingType"]].append(terrain_names.get(r["TerrainType"], r["TerrainType"]))

    b_features: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, FeatureType FROM Building_ValidFeatures"):
        b_features[r["BuildingType"]].append(feature_names.get(r["FeatureType"], r["FeatureType"]))

    b_replaces: dict[str, str] = {}
    for r in g.execute("SELECT CivUniqueBuildingType, ReplacesBuildingType FROM BuildingReplaces"):
        b_replaces[r["CivUniqueBuildingType"]] = r["ReplacesBuildingType"]

    district_buildings_map: dict[str, list[str]] = defaultdict(list)

    for r in g.execute("SELECT * FROM Buildings WHERE InternalOnly = 0 ORDER BY IsWonder DESC, Cost ASC, BuildingType ASC"):
        btype = r["BuildingType"]
        name = tr_name(r["Name"], btype)
        desc = tr(r["Description"])
        quote = tr(r["Quote"])
        is_wonder = bool(r["IsWonder"])

        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        era_label = tech_era.get(r["PrereqTech"], "") or civic_era.get(r["PrereqCivic"], "") or "远古时代"
        prereq_dist = district_names.get(r["PrereqDistrict"], "") if r["PrereqDistrict"] else ""
        adj_dist = district_names.get(r["AdjacentDistrict"], "") if r["AdjacentDistrict"] else ""
        owners = sorted(set(trait_owners.get(r["TraitType"], []))) if r["TraitType"] else []
        replaces_name = building_names.get(b_replaces[btype], "") if btype in b_replaces else ""

        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["奇观" if is_wonder else "建筑"].append(name)
        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["奇观" if is_wonder else "建筑"].append(name)
        if r["PrereqDistrict"] and not is_wonder:
            district_buildings_map[r["PrereqDistrict"]].append(name)

        yield_str = "、".join(f"+{v} {k}" for k, v in b_yields.get(btype, [])) or "见特殊效果"
        power_str = "、".join(f"+{v} {k}" for k, v in b_power_yields.get(btype, []))
        gp_str = "、".join(f"+{v} {k}点数" for k, v in b_gp.get(btype, []))
        gw_str = "、".join(f"{v}×{k}槽位" for k, v in b_gw.get(btype, []))
        prereq_str = " / ".join(x for x in [prereq_tech, prereq_civic] if x) or "初始可用"

        placement_reqs = []
        if b_terrains.get(btype):
            placement_reqs.append(f"地形：{' / '.join(b_terrains[btype])}")
        if b_features.get(btype):
            placement_reqs.append(f"地貌：{' / '.join(b_features[btype])}")
        if r["RequiresRiver"] or r["RequiresAdjacentRiver"]:
            placement_reqs.append("必须临河")
        if r["Coast"]:
            placement_reqs.append("必须沿海")
        if r["AdjacentToMountain"]:
            placement_reqs.append("必须相邻山脉")
        if adj_dist:
            placement_reqs.append(f"必须相邻「{adj_dist}」")
        if r["MustBeLake"]:
            placement_reqs.append("必须建在湖泊上")
        if r["AdjacentCapital"]:
            placement_reqs.append("必须相邻首都")

        lines = [
            "## 基础属性",
            "",
            "| 属性 | 数值 | 属性 | 数值 |",
            "| --- | --- | --- | --- |",
            f"| 生产力造价 | {r['Cost']} | 维护费 | {r['Maintenance']} 金币 |",
            f"| 所属时代 | {era_label} | 解锁前置 | {prereq_str} |",
            f"| 基础产出 | {yield_str} | {'所属区域' if not is_wonder else '类型'} | {prereq_dist or ('世界奇观' if is_wonder else '市中心/通用')} |",
        ]
        if r["Housing"] or r["Entertainment"] or r["CitizenSlots"] or r["OuterDefenseHitPoints"]:
            misc = []
            if r["Housing"]:
                misc.append(f"+{r['Housing']} 住房")
            if r["Entertainment"]:
                misc.append(f"+{r['Entertainment']} 宜居度")
            if r["CitizenSlots"]:
                misc.append(f"{r['CitizenSlots']} 公民专家槽")
            if r["OuterDefenseHitPoints"]:
                misc.append(f"城防 +{r['OuterDefenseHitPoints']} HP")
            regional_str = f"{r['RegionalRange']} 格" if r["RegionalRange"] else "本城"
            lines.append(f"| 城市增益 | {'、'.join(misc)} | 辐射范围 | {regional_str} |")

        lines.extend(["", "## 详细效果", "", desc or yield_str])

        bullets = []
        if power_str:
            bullets.append(f"- **供电额外产出**：{power_str}")
        if gp_str:
            bullets.append(f"- **伟人点数**：{gp_str}")
        if gw_str:
            bullets.append(f"- **巨作槽位**：{gw_str}")
        if placement_reqs:
            bullets.append(f"- **建造与选址条件**：{'；'.join(placement_reqs)}")
        if owners:
            bullets.append(f"- **专属文明**：{'、'.join(owners)}")
        if replaces_name:
            bullets.append(f"- **替代基础建筑**：{replaces_name}")
        if bullets:
            lines.extend(["", "## 规则与附加收益", "", *bullets])
        if quote:
            lines.extend(["", "## 奇观铭文", "", quote])

        if is_wonder:
            tags = [x for x in ["世界奇观", era_label, prereq_tech or prereq_civic] if x]
            summary = make_summary(f"{era_label}世界奇观 · 造价 {r['Cost']} · {desc or yield_str}", name)
            entries.append({
                "slug": slugify("wonder", btype),
                "category": "wonders",
                "entity_type": "WONDER",
                "entity_code": btype,
                "title": name,
                "summary": summary,
                "content_md": "\n".join(lines),
                "tags": tags,
                "source_url": "",
                "source_kind": "official_sqlite",
                "ruleset": "RULESET_EXPANSION_2",
                "data_json": {
                    "code": btype,
                    "name": name,
                    "era": era_label,
                    "cost": r["Cost"],
                    "prereq_tech": r["PrereqTech"],
                    "prereq_civic": r["PrereqCivic"],
                    "yields": b_yields.get(btype, []),
                    "great_person_points": b_gp.get(btype, []),
                    "great_work_slots": b_gw.get(btype, []),
                    "placement": placement_reqs,
                },
            })
        else:
            tags = [x for x in ["建筑", prereq_dist or "市中心", era_label, "特色建筑" if owners else ""] if x]
            summary = make_summary(
                f"{prereq_dist or '城市'}建筑 · 造价 {r['Cost']} · {yield_str}" + (f" · {desc}" if desc else ""),
                name,
            )
            entries.append({
                "slug": slugify("building", btype),
                "category": "districts",
                "entity_type": "BUILDING",
                "entity_code": btype,
                "title": f"{name}（{owners[0]}特色）" if owners else name,
                "summary": summary,
                "content_md": "\n".join(lines),
                "tags": tags,
                "source_url": "",
                "source_kind": "official_sqlite",
                "ruleset": "RULESET_EXPANSION_2",
                "data_json": {
                    "code": btype,
                    "name": name,
                    "era": era_label,
                    "cost": r["Cost"],
                    "maintenance": r["Maintenance"],
                    "prereq_district": r["PrereqDistrict"],
                    "prereq_tech": r["PrereqTech"],
                    "prereq_civic": r["PrereqCivic"],
                    "housing": r["Housing"],
                    "entertainment": r["Entertainment"],
                    "yields": b_yields.get(btype, []),
                    "powered_yields": b_power_yields.get(btype, []),
                    "owners": owners,
                    "replaces": b_replaces.get(btype),
                },
            })

    # ------------------------------------------------------------------
    # 3. NATURAL WONDERS (34)
    # ------------------------------------------------------------------
    f_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT FeatureType, YieldType, YieldChange FROM Feature_YieldChanges"):
        if r["YieldChange"]:
            f_yields[r["FeatureType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    f_adj_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT FeatureType, YieldType, YieldChange FROM Feature_AdjacentYields"):
        if r["YieldChange"]:
            f_adj_yields[r["FeatureType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    for r in g.execute("SELECT * FROM Features WHERE NaturalWonder = 1 ORDER BY FeatureType ASC"):
        ftype = r["FeatureType"]
        name = tr_name(r["Name"], ftype)
        desc = tr(r["Description"])
        quote = tr(r["Quote"])
        own_y = "、".join(f"+{v} {k}" for k, v in f_yields.get(ftype, []))
        adj_y = "、".join(f"+{v} {k}" for k, v in f_adj_yields.get(ftype, []))

        lines = [
            "## 基础属性",
            "",
            "| 属性 | 数值 | 属性 | 数值 |",
            "| --- | --- | --- | --- |",
            f"| 占地格数 | {r['Tiles']} 格 | 魅力加成 | +{r['Appeal']} |",
            f"| 可通行性 | {'不可通行' if r['Impassable'] else '可通行'} | 淡水供应 | {'提供淡水' if r['AddsFreshWater'] else '不直接提供'} |",
        ]
        if own_y:
            lines.append(f"| 自身地块产出 | {own_y} | 相邻地块加成 | {adj_y or '无'} |")
        elif adj_y:
            lines.append(f"| 相邻地块加成 | {adj_y} | 自身地块产出 | 不可工作/无额外 |")

        lines.extend(["", "## 奇观效果", "", desc or "发现可获得时代分，相邻区域（如圣地）可获 +2 相邻加成。"])
        if quote:
            lines.extend(["", "## 奇观铭文", "", quote])

        summary = make_summary(f"自然奇观（{r['Tiles']} 格）· {desc or own_y or adj_y}", name)
        entries.append({
            "slug": slugify("natural-wonder", ftype),
            "category": "wonders",
            "entity_type": "NATURAL_WONDER",
            "entity_code": ftype,
            "title": f"{name}（自然奇观）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["自然奇观", f"{r['Tiles']}格", "魅力" if r["Appeal"] else ""][:3],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ftype,
                "name": name,
                "tiles": r["Tiles"],
                "impassable": bool(r["Impassable"]),
                "appeal": r["Appeal"],
                "adds_fresh_water": bool(r["AddsFreshWater"]),
                "yields": f_yields.get(ftype, []),
                "adjacent_yields": f_adj_yields.get(ftype, []),
            },
        })

    # ------------------------------------------------------------------
    # 4. DISTRICTS (36)
    # ------------------------------------------------------------------
    adj_defs = {
        r["ID"]: dict(r)
        for r in g.execute("SELECT * FROM Adjacency_YieldChanges")
    }
    dist_adjs: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT DistrictType, YieldChangeId FROM District_Adjacencies"):
        ad = adj_defs.get(r["YieldChangeId"])
        if ad:
            yc = ad.get("YieldChange") or 0
            adj_args = {
                "1_num": f"+{yc}" if yc > 0 else str(yc),
                "1_Num": str(yc),
                "num": f"+{yc}" if yc > 0 else str(yc),
            }
            desc_t = tr(ad["Description"], args=adj_args)
            if desc_t and desc_t not in dist_adjs[r["DistrictType"]]:
                dist_adjs[r["DistrictType"]].append(desc_t)

    dist_replaces: dict[str, str] = {}
    for r in g.execute("SELECT CivUniqueDistrictType, ReplacesDistrictType FROM DistrictReplaces"):
        dist_replaces[r["CivUniqueDistrictType"]] = r["ReplacesDistrictType"]

    for r in g.execute("SELECT * FROM Districts WHERE InternalOnly = 0 ORDER BY Cost ASC, DistrictType ASC"):
        dtype = r["DistrictType"]
        name = tr_name(r["Name"], dtype)
        desc = tr(r["Description"])
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        era_label = tech_era.get(r["PrereqTech"], "") or civic_era.get(r["PrereqCivic"], "") or "远古时代"
        owners = sorted(set(trait_owners.get(r["TraitType"], []))) if r["TraitType"] else []
        replaces_name = district_names.get(dist_replaces[dtype], "") if dtype in dist_replaces else ""
        child_buildings = district_buildings_map.get(dtype, [])

        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["区域"].append(name)
        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["区域"].append(name)

        prereq_str = " / ".join(x for x in [prereq_tech, prereq_civic] if x) or "初始可用"
        lines = [
            "## 基础属性",
            "",
            "| 属性 | 数值 | 属性 | 数值 |",
            "| --- | --- | --- | --- |",
            f"| 基础造价 | {r['Cost']} | 维护费 | {r['Maintenance']} 金币 |",
            f"| 解锁前置 | {prereq_str} | 占用人口槽 | {'是（专业区域）' if r['RequiresPopulation'] else '否'} |",
            f"| 住房 / 宜居度 | +{r['Housing']} / +{r['Entertainment']} | 魅力影响 | {r['Appeal']:+d} |",
            "",
            "## 区域说明",
            "",
            desc or f"{name}区域。",
        ]
        if dist_adjs.get(dtype):
            lines.extend(["", "## 相邻加成规则", ""])
            for item in dist_adjs[dtype]:
                lines.append(f"- {item}")
        extra = []
        if owners:
            extra.append(f"- **专属文明**：{'、'.join(owners)}")
        if replaces_name:
            extra.append(f"- **替代基础区域**：{replaces_name}")
        if child_buildings:
            extra.append(f"- **区域内建筑**：{'、'.join(child_buildings)}")
        if extra:
            lines.extend(["", "## 关联建筑与特色", "", *extra])

        tags = [x for x in ["区域", era_label, "特色区域" if owners else "", *owners[:1]] if x]
        summary = make_summary(f"区域 · 基础造价 {r['Cost']} · {desc}", name)
        entries.append({
            "slug": slugify("district", dtype),
            "category": "districts",
            "entity_type": "DISTRICT",
            "entity_code": dtype,
            "title": f"{name}（{owners[0]}特色区域）" if owners else f"{name}（区域）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": tags,
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": dtype,
                "name": name,
                "era": era_label,
                "cost": r["Cost"],
                "maintenance": r["Maintenance"],
                "requires_population": bool(r["RequiresPopulation"]),
                "housing": r["Housing"],
                "entertainment": r["Entertainment"],
                "appeal": r["Appeal"],
                "prereq_tech": r["PrereqTech"],
                "prereq_civic": r["PrereqCivic"],
                "adjacencies": dist_adjs.get(dtype, []),
                "buildings": child_buildings,
                "owners": owners,
                "replaces": dist_replaces.get(dtype),
            },
        })

    # ------------------------------------------------------------------
    # 5. POLICIES (140) & GOVERNMENTS (13) — collect before tech/civic so unlock reverse index is complete
    # ------------------------------------------------------------------
    obsolete_policies: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT PolicyType, ObsoletePolicy, RequiresAvailableGreatPersonClass FROM ObsoletePolicies"):
        if r["ObsoletePolicy"]:
            obsolete_policies[r["PolicyType"]].append(policy_names.get(r["ObsoletePolicy"], r["ObsoletePolicy"]))

    for r in g.execute("SELECT * FROM Policies ORDER BY GovernmentSlotType ASC, PolicyType ASC"):
        ptype = r["PolicyType"]
        name = tr_name(r["Name"], ptype)
        desc = tr(r["Description"])
        slot_zh = SLOT_ZH.get(r["GovernmentSlotType"], r["GovernmentSlotType"] or "")
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        era_label = civic_era.get(r["PrereqCivic"], "") or tech_era.get(r["PrereqTech"], "") or "远古时代"

        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["政策"].append(name)
        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["政策"].append(name)

        prereq_str = " / ".join(x for x in [prereq_civic, prereq_tech] if x) or "特殊/政体传承解锁"
        lines = [
            "## 政策属性",
            "",
            "| 属性 | 内容 |",
            "| --- | --- |",
            f"| 政策槽位 | {slot_zh} |",
            f"| 解锁前置 | {prereq_str} |",
            f"| 所属时代 | {era_label} |",
        ]
        if obsolete_policies.get(ptype):
            lines.append(f"| 被以下政策取代 | {'、'.join(obsolete_policies[ptype])} |")
        lines.extend(["", "## 政策效果", "", desc or name])

        summary = make_summary(f"{slot_zh} · {desc}", name)
        entries.append({
            "slug": slugify("policy", ptype),
            "category": "governments",
            "entity_type": "POLICY",
            "entity_code": ptype,
            "title": name,
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": [x for x in [slot_zh, era_label, prereq_civic or prereq_tech] if x],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ptype,
                "name": name,
                "slot": r["GovernmentSlotType"],
                "slot_zh": slot_zh,
                "prereq_civic": r["PrereqCivic"],
                "prereq_tech": r["PrereqTech"],
                "era": era_label,
                "obsoleted_by": obsolete_policies.get(ptype, []),
            },
        })

    gov_slots: dict[str, dict[str, int]] = defaultdict(dict)
    for r in g.execute("SELECT GovernmentType, GovernmentSlotType, NumSlots FROM Government_SlotCounts"):
        gov_slots[r["GovernmentType"]][SLOT_ZH.get(r["GovernmentSlotType"], r["GovernmentSlotType"])] = r["NumSlots"]

    for r in g.execute("SELECT * FROM Governments ORDER BY Tier ASC, GovernmentType ASC"):
        gtype = r["GovernmentType"]
        name = tr_name(r["Name"], gtype)
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else "初始政体"
        era_label = civic_era.get(r["PrereqCivic"], "") or "远古时代"
        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["政体"].append(name)

        slots = gov_slots.get(gtype, {})
        total_slots = sum(slots.values())
        slots_str = " · ".join(f"{k} {v}" for k, v in slots.items() if v) or "无"
        inherent = tr(r["InherentBonusDesc"])
        accumulated = tr(r["AccumulatedBonusDesc"]) or tr(r["AccumulatedBonusShortDesc"])
        tier_label = (r["Tier"] or "基础").replace("Tier", "第 ") + " 级政体" if r["Tier"] else "初始政体"

        lines = [
            "## 政体配置",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 政体等级 | {tier_label} |",
            f"| 解锁市政 | {prereq_civic}（{era_label}） |",
            f"| 政策槽位（共 {total_slots} 个） | {slots_str} |",
            f"| 使者影响力 | 每回合 +{r['InfluencePointsPerTurn']}，每 {r['InfluencePointsThreshold']} 点获 {r['InfluenceTokensPerThreshold']} 使者 |",
            "",
            "## 固有加成",
            "",
            inherent or "无额外固有加成。",
        ]
        if accumulated:
            lines.extend(["", "## 传承加成", "", accumulated])

        summary = make_summary(f"{tier_label}（{total_slots} 槽位：{slots_str}）· {inherent}", name)
        entries.append({
            "slug": slugify("government", gtype),
            "category": "governments",
            "entity_type": "GOVERNMENT",
            "entity_code": gtype,
            "title": f"{name}（政体）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["政体", tier_label, era_label],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": gtype,
                "name": name,
                "tier": r["Tier"],
                "prereq_civic": r["PrereqCivic"],
                "total_slots": total_slots,
                "slots": slots,
                "influence_per_turn": r["InfluencePointsPerTurn"],
            },
        })

    # ------------------------------------------------------------------
    # 6. RESOURCES (54) & IMPROVEMENTS (59) — also feed unlock reverse index
    # ------------------------------------------------------------------
    res_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT ResourceType, YieldType, YieldChange FROM Resource_YieldChanges"):
        if r["YieldChange"]:
            res_yields[r["ResourceType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    res_imps: dict[str, list[str]] = defaultdict(list)
    imp_res: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ImprovementType, ResourceType FROM Improvement_ValidResources"):
        res_imps[r["ResourceType"]].append(improvement_names.get(r["ImprovementType"], r["ImprovementType"]))
        imp_res[r["ImprovementType"]].append(resource_names.get(r["ResourceType"], r["ResourceType"]))

    res_terrains: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ResourceType, TerrainType FROM Resource_ValidTerrains"):
        res_terrains[r["ResourceType"]].append(terrain_names.get(r["TerrainType"], r["TerrainType"]))

    res_features: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ResourceType, FeatureType FROM Resource_ValidFeatures"):
        res_features[r["ResourceType"]].append(feature_names.get(r["FeatureType"], r["FeatureType"]))

    for r in g.execute("SELECT * FROM Resources ORDER BY ResourceClassType ASC, ResourceType ASC"):
        rtype = r["ResourceType"]
        name = tr_name(r["Name"], rtype)
        rclass_zh = RESOURCE_CLASS_ZH.get(r["ResourceClassType"], r["ResourceClassType"] or "")
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["揭示资源"].append(name)

        y_str = "、".join(f"+{v} {k}" for k, v in res_yields.get(rtype, [])) or "特殊/无直接地块加成"
        imps = sorted(set(res_imps.get(rtype, [])))
        lines = [
            "## 资源属性",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 资源类别 | {rclass_zh} |",
            f"| 地块产出加成 | {y_str} |",
            f"| 对应改良设施 | {'、'.join(imps) or '特殊/无法改良'} |",
            f"| 揭示前置科技 | {prereq_tech or '开局可见'} |",
        ]
        if r["Happiness"]:
            lines.append(f"| 宜居度贡献 | 提供 +{r['Happiness']} 宜居度（覆盖最多 4 座城市） |")
        if res_terrains.get(rtype) or res_features.get(rtype):
            spots = [*res_terrains.get(rtype, []), *res_features.get(rtype, [])]
            lines.append(f"| 分布地形/地貌 | {'、'.join(spots[:10])} |")

        summary = make_summary(f"{rclass_zh} · 地块 {y_str}" + (f" · 改良：{'/'.join(imps)}" if imps else ""), name)
        entries.append({
            "slug": slugify("resource", rtype),
            "category": "resources",
            "entity_type": "RESOURCE",
            "entity_code": rtype,
            "title": f"{name}（{rclass_zh}）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": [x for x in [rclass_zh, prereq_tech or "开局可见", *(imps[:1])] if x],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": rtype,
                "name": name,
                "resource_class": r["ResourceClassType"],
                "yields": res_yields.get(rtype, []),
                "improvements": imps,
                "prereq_tech": r["PrereqTech"],
                "happiness": r["Happiness"],
            },
        })

    imp_yields: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in g.execute("SELECT ImprovementType, YieldType, YieldChange FROM Improvement_YieldChanges"):
        if r["YieldChange"]:
            imp_yields[r["ImprovementType"]].append((YIELD_ZH.get(r["YieldType"], r["YieldType"]), r["YieldChange"]))

    imp_bonus_yields: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ImprovementType, YieldType, BonusYieldChange, PrereqTech, PrereqCivic FROM Improvement_BonusYieldChanges"):
        if r["BonusYieldChange"]:
            unlock = tech_names.get(r["PrereqTech"], "") or civic_names.get(r["PrereqCivic"], "")
            y = YIELD_ZH.get(r["YieldType"], r["YieldType"])
            imp_bonus_yields[r["ImprovementType"]].append(f"{unlock}：+{r['BonusYieldChange']} {y}")

    for r in g.execute("SELECT * FROM Improvements ORDER BY Buildable DESC, ImprovementType ASC"):
        itype = r["ImprovementType"]
        name = tr_name(r["Name"], itype)
        desc = tr(r["Description"])
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        owners = sorted(set(trait_owners.get(r["TraitType"], []))) if r["TraitType"] else []
        if r["PrereqTech"]:
            tech_unlocks[r["PrereqTech"]]["改良设施"].append(name)
        if r["PrereqCivic"]:
            civic_unlocks[r["PrereqCivic"]]["改良设施"].append(name)

        y_str = "、".join(f"+{v} {k}" for k, v in imp_yields.get(itype, [])) or "见详细说明"
        housing_val = (r["Housing"] or 0) / (r["TilesRequired"] or 1)
        prereq_str = " / ".join(x for x in [prereq_tech, prereq_civic] if x) or "初始可用"
        lines = [
            "## 改良属性",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 基础产出 | {y_str} |",
            f"| 解锁前置 | {prereq_str} |",
            f"| 住房 / 魅力 / 防御 | +{housing_val:g} / {r['Appeal']:+d} / +{r['DefenseModifier']} |",
        ]
        if owners:
            lines.append(f"| 专属文明/城邦 | {'、'.join(owners)} |")
        if imp_res.get(itype):
            lines.append(f"| 适用资源 | {'、'.join(imp_res[itype][:14])} |")
        lines.extend(["", "## 详细说明", "", desc or y_str])
        if imp_bonus_yields.get(itype):
            lines.extend(["", "## 后续科技/市政升级产出", ""])
            for b in imp_bonus_yields[itype]:
                lines.append(f"- {b}")

        tags = [x for x in ["改良设施", "特色改良" if owners else "", *owners[:1]] if x]
        summary = make_summary(f"改良设施 · {y_str}" + (f" · {desc}" if desc else ""), name)
        entries.append({
            "slug": slugify("improvement", itype),
            "category": "resources",
            "entity_type": "IMPROVEMENT",
            "entity_code": itype,
            "title": f"{name}（{owners[0]}特色改良）" if owners else f"{name}（改良设施）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": tags,
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": itype,
                "name": name,
                "buildable": bool(r["Buildable"]),
                "prereq_tech": r["PrereqTech"],
                "prereq_civic": r["PrereqCivic"],
                "yields": imp_yields.get(itype, []),
                "housing": housing_val,
                "appeal": r["Appeal"],
                "defense_modifier": r["DefenseModifier"],
                "owners": owners,
            },
        })

    # ------------------------------------------------------------------
    # 7. TECHNOLOGIES (77) & CIVICS (61)
    # ------------------------------------------------------------------
    tech_prereqs: dict[str, list[str]] = defaultdict(list)
    tech_leads_to: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT Technology, PrereqTech FROM TechnologyPrereqs"):
        tech_prereqs[r["Technology"]].append(tech_names.get(r["PrereqTech"], r["PrereqTech"]))
        tech_leads_to[r["PrereqTech"]].append(tech_names.get(r["Technology"], r["Technology"]))

    civic_prereqs: dict[str, list[str]] = defaultdict(list)
    civic_leads_to: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT Civic, PrereqCivic FROM CivicPrereqs"):
        civic_prereqs[r["Civic"]].append(civic_names.get(r["PrereqCivic"], r["PrereqCivic"]))
        civic_leads_to[r["PrereqCivic"]].append(civic_names.get(r["Civic"], r["Civic"]))

    tech_boost: dict[str, tuple[int, str]] = {}
    civic_boost: dict[str, tuple[int, str]] = {}
    for r in g.execute("SELECT TechnologyType, CivicType, Boost, TriggerDescription FROM Boosts"):
        bdesc = tr(r["TriggerDescription"])
        if r["TechnologyType"]:
            tech_boost[r["TechnologyType"]] = (r["Boost"], bdesc)
        if r["CivicType"]:
            civic_boost[r["CivicType"]] = (r["Boost"], bdesc)

    for r in g.execute("SELECT * FROM Technologies ORDER BY Cost ASC, TechnologyType ASC"):
        ttype = r["TechnologyType"]
        name = tr_name(r["Name"], ttype)
        desc = tr(r["Description"])
        era_label = eras.get(r["EraType"], r["EraType"] or "")
        boost_pct, boost_desc = tech_boost.get(ttype, (0, ""))
        prereqs = tech_prereqs.get(ttype, [])
        leads = tech_leads_to.get(ttype, [])
        unlocks = tech_unlocks.get(ttype, {})

        lines = [
            "## 科技属性",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 所属时代 | {era_label} |",
            f"| 标准速度科技点数 | {r['Cost']} |",
            f"| 前置科技 | {'、'.join(prereqs) or '初始无前置'} |",
            f"| 后续科技 | {'、'.join(leads) or '末端科技'} |",
            f"| 尤里卡触发（-{boost_pct or 40}%） | {boost_desc or '无尤里卡（需完整研究）'} |",
        ]
        if desc:
            lines.extend(["", "## 科技效果", "", desc])
        if unlocks:
            lines.extend(["", "## 解锁内容", ""])
            for k, vals in unlocks.items():
                lines.append(f"- **{k}**：{'、'.join(vals)}")

        unlock_flat = [v for vals in unlocks.values() for v in vals]
        summary = make_summary(
            f"{era_label}科技（{r['Cost']} 点）"
            + (f"· 尤里卡：{boost_desc}" if boost_desc else "")
            + (f" · 解锁：{'、'.join(unlock_flat[:5])}" if unlock_flat else ""),
            name,
        )
        entries.append({
            "slug": slugify("tech", ttype),
            "category": "tech_civic",
            "entity_type": "TECH",
            "entity_code": ttype,
            "title": f"{name}（科技）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["科技树", era_label],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ttype,
                "name": name,
                "era": era_label,
                "cost": r["Cost"],
                "prereqs": prereqs,
                "leads_to": leads,
                "boost_percent": boost_pct,
                "boost_trigger": boost_desc,
                "unlocks": dict(unlocks),
            },
        })

    for r in g.execute("SELECT * FROM Civics ORDER BY Cost ASC, CivicType ASC"):
        ctype = r["CivicType"]
        name = tr_name(r["Name"], ctype)
        desc = tr(r["Description"])
        era_label = eras.get(r["EraType"], r["EraType"] or "")
        boost_pct, boost_desc = civic_boost.get(ctype, (0, ""))
        prereqs = civic_prereqs.get(ctype, [])
        leads = civic_leads_to.get(ctype, [])
        unlocks = civic_unlocks.get(ctype, {})

        lines = [
            "## 市政属性",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 所属时代 | {era_label} |",
            f"| 标准速度文化点数 | {r['Cost']} |",
            f"| 前置市政 | {'、'.join(prereqs) or '初始无前置'} |",
            f"| 后续市政 | {'、'.join(leads) or '末端市政'} |",
            f"| 鼓舞触发（-{boost_pct or 40}%） | {boost_desc or '无鼓舞（需完整研究）'} |",
        ]
        if desc:
            lines.extend(["", "## 市政效果", "", desc])
        if unlocks:
            lines.extend(["", "## 解锁内容", ""])
            for k, vals in unlocks.items():
                lines.append(f"- **{k}**：{'、'.join(vals)}")

        unlock_flat = [v for vals in unlocks.values() for v in vals]
        summary = make_summary(
            f"{era_label}市政（{r['Cost']} 点）"
            + (f"· 鼓舞：{boost_desc}" if boost_desc else "")
            + (f" · 解锁：{'、'.join(unlock_flat[:5])}" if unlock_flat else ""),
            name,
        )
        entries.append({
            "slug": slugify("civic", ctype),
            "category": "tech_civic",
            "entity_type": "CIVIC",
            "entity_code": ctype,
            "title": f"{name}（市政）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["市政树", era_label],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ctype,
                "name": name,
                "era": era_label,
                "cost": r["Cost"],
                "prereqs": prereqs,
                "leads_to": leads,
                "boost_percent": boost_pct,
                "boost_trigger": boost_desc,
                "unlocks": dict(unlocks),
            },
        })

    # ------------------------------------------------------------------
    # 8. MAJOR CIVILIZATIONS & LEADERS (76)
    # ------------------------------------------------------------------
    civ_traits_map: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT CivilizationType, TraitType FROM CivilizationTraits"):
        civ_traits_map[r["CivilizationType"]].append(r["TraitType"])

    leader_traits_map: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT LeaderType, TraitType FROM LeaderTraits"):
        leader_traits_map[r["LeaderType"]].append(r["TraitType"])

    trait_to_units: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT UnitType, TraitType FROM Units WHERE TraitType IS NOT NULL"):
        trait_to_units[r["TraitType"]].append(unit_names.get(r["UnitType"], r["UnitType"]))

    trait_to_districts: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT DistrictType, TraitType FROM Districts WHERE TraitType IS NOT NULL"):
        trait_to_districts[r["TraitType"]].append(district_names.get(r["DistrictType"], r["DistrictType"]))

    trait_to_buildings: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT BuildingType, TraitType FROM Buildings WHERE TraitType IS NOT NULL"):
        trait_to_buildings[r["TraitType"]].append(building_names.get(r["BuildingType"], r["BuildingType"]))

    trait_to_improvements: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT ImprovementType, TraitType FROM Improvements WHERE TraitType IS NOT NULL"):
        trait_to_improvements[r["TraitType"]].append(improvement_names.get(r["ImprovementType"], r["ImprovementType"]))

    for r in g.execute("""
        SELECT c.CivilizationType, c.Name AS CivName, cl.LeaderType, l.Name AS LeaderName, cl.CapitalName
        FROM Civilizations c
        JOIN CivilizationLeaders cl ON cl.CivilizationType = c.CivilizationType
        JOIN Leaders l ON l.LeaderType = cl.LeaderType
        WHERE c.StartingCivilizationLevelType = 'CIVILIZATION_LEVEL_FULL_CIV'
        ORDER BY c.CivilizationType ASC, cl.LeaderType ASC
    """):
        ctype = r["CivilizationType"]
        ltype = r["LeaderType"]
        cname = tr_name(r["CivName"], ctype)
        lname = tr_name(r["LeaderName"], ltype)
        capital = tr_name(r["CapitalName"], "")

        c_traits = civ_traits_map.get(ctype, [])
        l_traits = leader_traits_map.get(ltype, [])
        all_traits = c_traits + l_traits

        civ_abilities = []
        for tt in c_traits:
            tn, td = traits_info.get(tt, ("", ""))
            if tn and td:
                civ_abilities.append((tn, td))
        leader_abilities = []
        for tt in l_traits:
            tn, td = traits_info.get(tt, ("", ""))
            if tn and td:
                leader_abilities.append((tn, td))

        u_units = sorted({u for tt in all_traits for u in trait_to_units.get(tt, [])})
        u_dists = sorted({d for tt in all_traits for d in trait_to_districts.get(tt, [])})
        u_blds = sorted({b for tt in all_traits for b in trait_to_buildings.get(tt, [])})
        u_imps = sorted({i for tt in all_traits for i in trait_to_improvements.get(tt, [])})

        lines = [
            "## 文明与领袖档案",
            "",
            "| 项目 | 内容 |",
            "| --- | --- |",
            f"| 文明 / 领袖 | {cname} · {lname} |",
            f"| 初始首都 | {capital or '默认'} |",
            f"| 特色单位 | {'、'.join(u_units) or '无'} |",
            f"| 特色区域 / 建筑 / 改良 | {'、'.join(u_dists + u_blds + u_imps) or '无'} |",
        ]
        if civ_abilities:
            lines.extend(["", "## 文明特色能力", ""])
            for tn, td in civ_abilities:
                lines.append(f"- **{tn}**：{td}")
        if leader_abilities:
            lines.extend(["", "## 领袖特色能力", ""])
            for tn, td in leader_abilities:
                lines.append(f"- **{tn}**：{td}")

        first_desc = (leader_abilities[0][1] if leader_abilities else "") or (civ_abilities[0][1] if civ_abilities else "")
        uniques_brief = "、".join(u_units + u_dists + u_blds + u_imps)
        summary = make_summary(
            (f"特色：{uniques_brief}。" if uniques_brief else "") + first_desc,
            f"{cname} · {lname}",
        )
        entries.append({
            "slug": slugify("leader", f"{ctype}-{ltype}"),
            "category": "civilizations",
            "entity_type": "LEADER",
            "entity_code": ltype,
            "title": f"{cname} · {lname}",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": [x for x in [cname, lname, *(u_units[:1]), *(u_dists[:1])] if x],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "civilization_code": ctype,
                "civilization_name": cname,
                "leader_code": ltype,
                "leader_name": lname,
                "capital": capital,
                "unique_units": u_units,
                "unique_districts": u_dists,
                "unique_buildings": u_blds,
                "unique_improvements": u_imps,
                "civ_abilities": [{"name": n, "description": d} for n, d in civ_abilities],
                "leader_abilities": [{"name": n, "description": d} for n, d in leader_abilities],
            },
        })

    # ------------------------------------------------------------------
    # 9. CITY-STATES (48)
    # ------------------------------------------------------------------
    for r in g.execute("""
        SELECT c.CivilizationType, c.Name AS CivName, l.LeaderType, l.InheritFrom
        FROM Civilizations c
        JOIN CivilizationLeaders cl ON cl.CivilizationType = c.CivilizationType
        JOIN Leaders l ON l.LeaderType = cl.LeaderType
        WHERE c.StartingCivilizationLevelType = 'CIVILIZATION_LEVEL_CITY_STATE'
        ORDER BY l.InheritFrom ASC, c.CivilizationType ASC
    """):
        ctype = r["CivilizationType"]
        ltype = r["LeaderType"]
        cname = tr_name(r["CivName"], ctype)
        cs_kind, envoy_desc = CITY_STATE_TYPE_ZH.get(r["InheritFrom"], ("城邦", ""))

        suzerain_descs = []
        for tt in leader_traits_map.get(ltype, []):
            tn, td = traits_info.get(tt, ("", ""))
            if td:
                suzerain_descs.append((tn, td))

        lines = [
            "## 城邦信息",
            "",
            "| 属性 | 内容 |",
            "| --- | --- |",
            f"| 城邦类型 | {cs_kind} |",
            f"| 通用使者加成（1 / 3 / 6） | {envoy_desc} |",
            "",
            "## 宗主国专属加成",
            "",
        ]
        if suzerain_descs:
            for tn, td in suzerain_descs:
                lines.append(f"- **{tn or '宗主国特效'}**：{td}")
        else:
            lines.append("成为宗主国后提供专属战略/区域加成。")

        suz_text = suzerain_descs[0][1] if suzerain_descs else envoy_desc
        summary = make_summary(f"{cs_kind} · 宗主国：{suz_text}", f"{cname}（{cs_kind}）")
        entries.append({
            "slug": slugify("city-state", ctype),
            "category": "diplomacy",
            "entity_type": "CITY_STATE",
            "entity_code": ctype,
            "title": f"{cname}（{cs_kind}）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["城邦", cs_kind, "宗主国"],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ctype,
                "leader_code": ltype,
                "name": cname,
                "city_state_type": r["InheritFrom"],
                "city_state_type_zh": cs_kind,
                "suzerain_bonus": suz_text,
            },
        })

    # ------------------------------------------------------------------
    # 10. GOVERNORS (8), BELIEFS (59), PROJECTS (38), GREAT PEOPLE (212)
    # ------------------------------------------------------------------
    gov_promos_info = {
        r["GovernorPromotionType"]: dict(r)
        for r in g.execute("SELECT * FROM GovernorPromotions")
    }
    gov_promo_sets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in g.execute("SELECT GovernorType, GovernorPromotion FROM GovernorPromotionSets"):
        p = gov_promos_info.get(r["GovernorPromotion"])
        if p:
            gov_promo_sets[r["GovernorType"]].append(p)

    for r in g.execute("SELECT * FROM Governors ORDER BY GovernorType ASC"):
        gvtype = r["GovernorType"]
        name = tr_name(r["Name"], gvtype)
        title = tr_name(r["Title"], "")
        desc = tr(r["Description"])
        promos = sorted(gov_promo_sets.get(gvtype, []), key=lambda x: (x["Level"], x["Column"]))
        est_turns = 3 if (r["TransitionStrength"] or 100) >= 150 else 5

        lines = [
            "## 总督档案",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 称号 | {title} |",
            f"| 就职回合 | {est_turns} 回合 |",
            f"| 忠诚度压力 | 每回合 +{r['IdentityPressure']} 忠诚度 |",
            "",
            "## 定位简介",
            "",
            desc or name,
            "",
            "## 完整晋升树",
            "",
        ]
        promo_list_json = []
        for p in promos:
            pname = tr_name(p["Name"], p["GovernorPromotionType"])
            pdesc = tr(p["Description"])
            lvl_label = "初始能力" if p["BaseAbility"] else f"第 {p['Level']} 级晋升"
            lines.append(f"- **{lvl_label} · {pname}**：{pdesc}")
            promo_list_json.append({
                "code": p["GovernorPromotionType"],
                "name": pname,
                "level": p["Level"],
                "base": bool(p["BaseAbility"]),
                "description": pdesc,
            })

        summary = make_summary(f"{title} · 就职 {est_turns} 回合 · {desc}", f"{name}（{title}）")
        entries.append({
            "slug": slugify("governor", gvtype),
            "category": "religion_gp",
            "entity_type": "GOVERNOR",
            "entity_code": gvtype,
            "title": f"{name} · {title}（总督）" if title else f"{name}（总督）",
            "summary": summary,
            "content_md": "\n".join(lines),
            "tags": ["总督", title or "晋升树"],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": gvtype,
                "name": name,
                "title": title,
                "transition_turns": est_turns,
                "loyalty_pressure": r["IdentityPressure"],
                "promotions": promo_list_json,
            },
        })

    for r in g.execute("SELECT * FROM Beliefs ORDER BY BeliefClassType ASC, BeliefType ASC"):
        btype = r["BeliefType"]
        name = tr_name(r["Name"], btype)
        desc = tr(r["Description"])
        bclass = BELIEF_CLASS_ZH.get(r["BeliefClassType"], r["BeliefClassType"] or "宗教信条")

        lines = [
            "## 信条类别",
            "",
            f"- **类型**：{bclass}",
            "",
            "## 信条效果",
            "",
            desc or name,
        ]
        entries.append({
            "slug": slugify("belief", btype),
            "category": "religion_gp",
            "entity_type": "BELIEF",
            "entity_code": btype,
            "title": f"{name}（{bclass}）",
            "summary": make_summary(f"{bclass} · {desc}", name),
            "content_md": "\n".join(lines),
            "tags": ["宗教", bclass],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": btype,
                "name": name,
                "belief_class": r["BeliefClassType"],
                "belief_class_zh": bclass,
                "description": desc,
            },
        })

    for r in g.execute("SELECT * FROM Projects ORDER BY SpaceRace DESC, Cost ASC, ProjectType ASC"):
        ptype = r["ProjectType"]
        name = tr_name(r["Name"], ptype)
        desc = tr(r["Description"])
        prereq_dist = district_names.get(r["PrereqDistrict"], "") if r["PrereqDistrict"] else ""
        prereq_tech = tech_names.get(r["PrereqTech"], "") if r["PrereqTech"] else ""
        prereq_civic = civic_names.get(r["PrereqCivic"], "") if r["PrereqCivic"] else ""
        prereq_str = " / ".join(x for x in [prereq_tech, prereq_civic] if x) or "拥有对应区域即可"

        lines = [
            "## 项目属性",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 基础生产力造价 | {r['Cost']} |",
            f"| 所需区域 | {prereq_dist or '市中心/任意'} |",
            f"| 解锁前置 | {prereq_str} |",
            f"| 太空竞赛项目 | {'是（科技胜利关键）' if r['SpaceRace'] else '否'} |",
            "",
            "## 项目效果",
            "",
            desc or name,
        ]
        tags = [x for x in ["城市项目", "科技胜利" if r["SpaceRace"] else "", prereq_dist] if x]
        entries.append({
            "slug": slugify("project", ptype),
            "category": "victory" if r["SpaceRace"] else "religion_gp",
            "entity_type": "PROJECT",
            "entity_code": ptype,
            "title": f"{name}（项目）",
            "summary": make_summary(f"城市项目 · 造价 {r['Cost']} · {desc}", name),
            "content_md": "\n".join(lines),
            "tags": tags,
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": ptype,
                "name": name,
                "cost": r["Cost"],
                "prereq_district": r["PrereqDistrict"],
                "prereq_tech": r["PrereqTech"],
                "prereq_civic": r["PrereqCivic"],
                "space_race": bool(r["SpaceRace"]),
            },
        })

    # Great People (212)
    gp_action_mods: dict[str, list[str]] = defaultdict(list)
    for r in g.execute("SELECT GreatPersonIndividualType, ModifierId FROM GreatPersonIndividualActionModifiers"):
        gp_action_mods[r["GreatPersonIndividualType"]].append(r["ModifierId"])

    gp_works: dict[str, list[str]] = defaultdict(list)
    try:
        for r in g.execute("SELECT GreatPersonIndividualType, Name, GreatWorkObjectType FROM GreatWorks WHERE GreatPersonIndividualType IS NOT NULL"):
            gp_works[r["GreatPersonIndividualType"]].append(tr_name(r["Name"], r["Name"]))
    except sqlite3.OperationalError:
        pass

    for r in g.execute("SELECT * FROM GreatPersonIndividuals ORDER BY GreatPersonClassType ASC, EraType ASC, GreatPersonIndividualType ASC"):
        gptype = r["GreatPersonIndividualType"]
        name = tr_name(r["Name"], gptype)
        cls_zh = gp_class_names.get(r["GreatPersonClassType"], r["GreatPersonClassType"] or "伟人")
        era_label = eras.get(r["EraType"], r["EraType"] or "")

        effects: list[str] = []
        if r["ActionEffectTextOverride"]:
            ov = tr(r["ActionEffectTextOverride"])
            if ov:
                effects.append(ov)
        if not effects:
            for mid in gp_action_mods.get(gptype, []):
                args = mod_args.get(mid, {})
                for st in mod_strings.get(mid, []):
                    txt = tr(st, args=args)
                    if txt and txt not in effects:
                        effects.append(txt)
        works = gp_works.get(gptype, [])
        if works and not effects:
            effects.append(f"创作巨作：{'、'.join(works)}")

        lines = [
            "## 伟人档案",
            "",
            "| 属性 | 数值 |",
            "| --- | --- |",
            f"| 伟人类别 | {cls_zh} |",
            f"| 所属时代 | {era_label} |",
            f"| 激活次数 | {r['ActionCharges']} 次 |",
            "",
            "## 隐退 / 激活效果",
            "",
        ]
        if effects:
            for ef in effects:
                lines.append(f"- {ef}")
        else:
            lines.append("- 提供该类别伟人常规能力（如战场光环/创立宗教/巨作创作）。")
        if works:
            lines.extend(["", "## 关联巨作", "", "、".join(works)])

        ef_brief = "；".join(effects) if effects else f"{era_label}{cls_zh}"
        entries.append({
            "slug": slugify("great-person", gptype),
            "category": "religion_gp",
            "entity_type": "GREAT_PERSON",
            "entity_code": gptype,
            "title": f"{name}（{cls_zh}）",
            "summary": make_summary(f"{era_label}{cls_zh} · {ef_brief}", f"{name}（{era_label}{cls_zh}）"),
            "content_md": "\n".join(lines),
            "tags": ["伟人", cls_zh, era_label],
            "source_url": "",
            "source_kind": "official_sqlite",
            "ruleset": "RULESET_EXPANSION_2",
            "data_json": {
                "code": gptype,
                "name": name,
                "class_code": r["GreatPersonClassType"],
                "class_zh": cls_zh,
                "era": era_label,
                "charges": r["ActionCharges"],
                "effects": effects,
                "great_works": works,
            },
        })

    # ------------------------------------------------------------------
    # Build complete enum -> Chinese i18n catalog for xiaowen server
    # ------------------------------------------------------------------
    units_catalog: dict[str, dict[str, str]] = {}
    for r in g.execute("SELECT UnitType, Name, PromotionClass, FormationClass, Domain FROM Units"):
        utype = r["UnitType"]
        cat = "military"
        if r["FormationClass"] == "FORMATION_CLASS_CIVILIAN":
            cat = "civilian"
        elif r["FormationClass"] == "FORMATION_CLASS_SUPPORT":
            cat = "support"
        elif r["Domain"] == "DOMAIN_SEA":
            cat = "naval"
        elif r["Domain"] == "DOMAIN_AIR":
            cat = "air"
        elif r["PromotionClass"]:
            cat = r["PromotionClass"].replace("PROMOTION_CLASS_", "").lower()
        units_catalog[utype] = {"name": tr_name(r["Name"], utype), "category": cat}

    codes_catalog: dict[str, str] = {}
    for mapping in (
        tech_names,
        civic_names,
        building_names,
        district_names,
        policy_names,
        gov_names,
        improvement_names,
        resource_names,
        feature_names,
        terrain_names,
        civ_names,
        leader_names,
        eras,
    ):
        codes_catalog.update(mapping)

    for r in g.execute("SELECT UnitPromotionType, Name FROM UnitPromotions"):
        codes_catalog[r["UnitPromotionType"]] = tr_name(r["Name"], r["UnitPromotionType"])
    for r in g.execute("SELECT GovernorType, Name FROM Governors"):
        codes_catalog[r["GovernorType"]] = tr_name(r["Name"], r["GovernorType"])
    for r in g.execute("SELECT BeliefType, Name FROM Beliefs"):
        codes_catalog[r["BeliefType"]] = tr_name(r["Name"], r["BeliefType"])
    for r in g.execute("SELECT ProjectType, Name FROM Projects"):
        codes_catalog[r["ProjectType"]] = tr_name(r["Name"], r["ProjectType"])
    for r in g.execute("SELECT GreatPersonIndividualType, Name FROM GreatPersonIndividuals"):
        codes_catalog[r["GreatPersonIndividualType"]] = tr_name(r["Name"], r["GreatPersonIndividualType"])

    g.close()
    catalog = {
        "units": units_catalog,
        "codes": codes_catalog,
    }
    return entries, catalog


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract Civ6 official encyclopedia data from SQLite caches.")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT_PATH)
    parser.add_argument("--i18n-out", type=Path, default=DEFAULT_I18N_OUT)
    parser.add_argument("--pull-remote", action="store_true", help="Refresh SQLite & XML caches from Windows host via SSH")
    parser.add_argument("--host", default=DEFAULT_WINDOWS_HOST)
    parser.add_argument("--install-dir", default=DEFAULT_CIV6_INSTALL)
    parser.add_argument("--windows-cache-dir", default=DEFAULT_WINDOWS_CACHE_DIR)
    args = parser.parse_args()

    gp_db = args.cache_dir / "DebugGameplay.sqlite"
    if args.pull_remote or not gp_db.exists():
        pull_remote_cache(args.cache_dir, args.host, args.install_dir, args.windows_cache_dir)

    entries, catalog = extract_all(args.cache_dir)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.i18n_out:
        args.i18n_out.parent.mkdir(parents=True, exist_ok=True)
        args.i18n_out.write_text(json.dumps(catalog, ensure_ascii=False, indent=2), encoding="utf-8")

    by_type: dict[str, int] = defaultdict(int)
    by_cat: dict[str, int] = defaultdict(int)
    for e in entries:
        by_type[e["entity_type"]] += 1
        by_cat[e["category"]] += 1

    print(
        json.dumps(
            {
                "total_entries": len(entries),
                "by_entity_type": dict(sorted(by_type.items())),
                "by_category": dict(sorted(by_cat.items())),
                "i18n_units": len(catalog["units"]),
                "i18n_codes": len(catalog["codes"]),
                "out": str(args.out),
                "i18n_out": str(args.i18n_out) if args.i18n_out else "",
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
