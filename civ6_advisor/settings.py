"""Workstation paths and local bridge service addresses."""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _parse_env_file(path: Path) -> None:
    if not path.is_file():
        return
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        os.environ.setdefault(key, value)


def load_env_files() -> None:
    """Load repository .env files without overriding existing process env vars."""
    candidates: list[Path] = []
    explicit = os.environ.get("CIV6_ADVISOR_ENV_FILE", "").strip()
    if explicit:
        candidates.append(Path(explicit).expanduser())
    candidates.append(ROOT / ".env")
    candidates.append(ROOT / ".civ6-ai" / "advisor.env")
    for candidate in candidates:
        _parse_env_file(candidate)


def _env_str(name: str, default: str) -> str:
    value = os.environ.get(name)
    if value is None or not value.strip():
        return default
    return value.strip()


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _resolve_db_path() -> Path:
    raw = os.environ.get("CIV6_ADVISOR_DB", "").strip()
    if not raw:
        return ROOT / ".civ6-ai" / "advisor.sqlite3"
    path = Path(raw).expanduser()
    return path if path.is_absolute() else ROOT / path


load_env_files()

DATABASE = _resolve_db_path()
WINDOWS_HOST = _env_str("CIV6_ADVISOR_WINDOWS_HOST", "civ6-windows")
MCP_HOST = _env_str("CIV6_ADVISOR_MCP_HOST", "127.0.0.1")
MCP_PORT = _env_int("CIV6_ADVISOR_MCP_PORT", 8766)
FIRETUNER_HOST = _env_str("CIV6_ADVISOR_FIRETUNER_HOST", "127.0.0.1")
FIRETUNER_PORT = _env_int("CIV6_ADVISOR_FIRETUNER_PORT", 4318)
LUA_LOG_PATH = os.environ.get("CIV6_ADVISOR_LUA_LOG_PATH", "").strip()
LOG_CHUNK_SIZE = _env_int("CIV6_ADVISOR_LOG_CHUNK_SIZE", 262144)
CIV6_INSTALL_DIR = _env_str(
    "CIV6_INSTALL_DIR",
    r"C:\Program Files (x86)\Steam\steamapps\common\Sid Meier's Civilization VI",
)
CIV6_CACHE_DIR = os.environ.get("CIV6_CACHE_DIR", "").strip()
