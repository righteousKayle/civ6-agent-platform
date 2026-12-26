"""Local bridge adapter for Xiaowen single-player campaigns. No caller-provided Lua or paths."""
import base64
import re
import subprocess
import time

from civ6_advisor.actions.service import lua_literal
from civ6_advisor.settings import WINDOWS_HOST

SLOT = re.compile(r"XW_[0-9a-f]{24}")
SAVE_ID = re.compile(r"[0-9a-fA-F-]{3,96}")
CODES = {
    "difficulty": r"DIFFICULTY_(?:SETTLER|CHIEFTAIN|WARLORD|PRINCE|KING|EMPEROR|IMMORTAL|DEITY)",
    "leader": r"(?:LEADER_[A-Z0-9_]{1,60}|RANDOM)",
    "speed": r"GAMESPEED_(?:ONLINE|QUICK|STANDARD|EPIC|MARATHON)",
    "map": r"(?:Continents|Pangaea|Archipelago|Fractal|Island_Plates|Lakes)\.lua",
    "size": r"MAPSIZE_(?:DUEL|TINY|SMALL|STANDARD|LARGE|HUGE)",
}
PLAYER_COUNTS = dict(zip(("DUEL", "TINY", "SMALL", "STANDARD", "LARGE", "HUGE"), (2, 4, 6, 8, 10, 12)))


def validate(request):
    if not isinstance(request, dict) or request.get("op") not in ("save", "load", "open", "activate", "menu", "resume"):
        raise ValueError("Unknown lifecycle operation")
    op = request["op"]
    if op in ("save", "load", "resume") and not SLOT.fullmatch(str(request.get("slot", ""))):
        raise ValueError("Only private campaign slots can be used")
    if op in ("save", "menu") and (not SAVE_ID.fullmatch(str(request.get("identity", "")))
                                   or type(request.get("turn")) is not int or request["turn"] < 1):
        raise ValueError("Expected a loaded game identity and turn")
    if op == "open":
        for key, pattern in CODES.items():
            if not re.fullmatch(pattern, str(request.get(key, ""))):
                raise ValueError(f"Invalid {key}")
        if type(request.get("seed")) is not int or not 0 < request["seed"] < 2147483646:
            raise ValueError("Invalid seed")


def windows(script, host):
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    result = subprocess.run(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4",
                             "--", host, "powershell.exe", "-NoProfile", "-NonInteractive",
                             "-EncodedCommand", encoded], capture_output=True, timeout=12, check=True)
    return result.stdout.decode("ascii", "replace").strip()


def slot_size(slot, host=WINDOWS_HOST):
    if not SLOT.fullmatch(slot):
        raise ValueError("Invalid slot")
    command = r"""
$root = Join-Path ([Environment]::GetFolderPath('MyDocuments')) "My Games\Sid Meier's Civilization VI\Saves\Single"
$path = Join-Path $root '%s.Civ6Save'
if (Test-Path -LiteralPath $path) { (Get-Item -LiteralPath $path).Length } else { -1 }
""" % slot
    return int(windows(command, host))


def script_for(req):
    validate(req)
    op = req["op"]
    if op == "activate":
        return """
if ContextPtr:IsHidden() then respond("ready"); return end
if not Controls.ActivateButton or Controls.ActivateButton:IsHidden()
    or Controls.ActivateButton:IsDisabled() or type(OnActivateButtonClicked) ~= "function" then
    respond("waiting"); return
end
respond("requested")
OnActivateButtonClicked()
"""
    if op in ("save", "menu"):
        guard = """
if GameConfiguration.IsAnyMultiplayer() or Game.GetLocalPlayer() < 0
   or Game.GetCurrentGameTurn() ~= %d or Game:GetProperty("Civ6Advisor_SaveIdentity") ~= %s then
    respond("wrong_game"); return
end
""" % (req["turn"], lua_literal(req["identity"]))
        if op == "menu":
            return guard + 'if UI and UI.ReleasePauseEvent then pcall(UI.ReleasePauseEvent) end\nrespond("requested")\nEvents.ExitToMainMenu()'
        return guard + """
local file = { Name = %s, Location = SaveLocations.LOCAL_STORAGE, Type = SaveTypes.SINGLE_PLAYER,
    IsAutosave = false, IsQuicksave = false }
respond(Network.SaveGame(file) == false and "failed" or "requested")
""" % lua_literal(req["slot"])
    guard = """
if ContextPtr:IsHidden() or GameConfiguration.IsAnyMultiplayer() then respond("not_main_menu"); return end
"""
    if op in ("load", "resume"):
        return guard + """
local file = { Name = %s, Location = SaveLocations.LOCAL_STORAGE, Type = SaveTypes.SINGLE_PLAYER,
    Directory = SaveDirectories.DEFAULT, IsAutosave = false, IsQuicksave = false }
if Automation and Automation.SetAutoStartEnabled then Automation.SetAutoStartEnabled(true) end
respond("requested")
Network.LoadGame(file, ServerType.SERVER_TYPE_NONE)
""" % lua_literal(req["slot"])
    params = {k: req[k] for k in CODES}
    params.update(seed=req["seed"], count=PLAYER_COUNTS[req["size"][8:]])
    return guard + "local cfg = " + lua_literal(params) + """
GameConfiguration.SetToDefaults()
GameConfiguration.SetRuleSet("RULESET_EXPANSION_2")
pcall(function()
    if DB and DB.ConfigurationQuery then
        for _, row in ipairs(DB.ConfigurationQuery("SELECT DISTINCT ConfigurationId FROM Parameters WHERE ConfigurationGroup='Game' AND ConfigurationId LIKE 'GAMEMODE_%'") or {}) do
            if row.ConfigurationId then GameConfiguration.SetValue(row.ConfigurationId, false) end
        end
    end
end)
if BuildHeadlessGameSetup then BuildHeadlessGameSetup() end
MapConfiguration.SetScript(cfg.map)
MapConfiguration.SetMapSize(cfg.size)
MapConfiguration.SetMaxMajorPlayers(cfg.count)
GameConfiguration.SetParticipatingPlayerCount(cfg.count + GameConfiguration.GetHiddenPlayerCount())
GameConfiguration.SetHandicapType(cfg.difficulty)
GameConfiguration.SetGameSpeedType(cfg.speed)
if cfg.leader ~= "RANDOM" then PlayerConfigurations[0]:SetLeaderTypeName(cfg.leader) end
if RebuildPlayerParameters then RebuildPlayerParameters(true) end
if GameSetup_RefreshParameters then GameSetup_RefreshParameters() end
if ReleasePlayerParameters then ReleasePlayerParameters() end
if HideGameSetup then HideGameSetup() end
MapConfiguration.SetValue("RANDOM_SEED", cfg.seed)
GameConfiguration.SetValue("GAME_SYNC_RANDOM_SEED", cfg.seed + 1)
if Automation and Automation.SetAutoStartEnabled then Automation.SetAutoStartEnabled(true) end
respond("requested")
Network.HostGame(ServerType.SERVER_TYPE_NONE)
"""


def contexts(connection, target):
    deadline = time.monotonic() + 4
    connection.send(4, "LSQ:", deadline)
    found = {}
    soft_deadline = None
    while True:
        try:
            msg = connection.receive(soft_deadline if soft_deadline is not None else deadline)
        except TimeoutError:
            if found:
                return found
            raise
        parts = re.split(r"[:\0\r\n]+", msg)
        found.update({name.strip(): int(n) for n, name in zip(parts, parts[1:]) if n.strip().isdigit()})
        if target == "MainMenu" and ("MainMenu" in found or "InGame" in found):
            return found
        if target == "InGame" and "InGame" in found:
            return found
        if target == "LoadScreen":
            if "LoadScreen" in found:
                return found
            if soft_deadline is None and ("InGame" in found or "MainMenu" in found):
                soft_deadline = min(deadline, time.monotonic() + 1.5)


def operate(req, tuner, host=WINDOWS_HOST):
    """Called under the same ActionService lock as inspect and execute."""

    code = script_for(req)
    op = req["op"]
    if op in ("load", "resume") and slot_size(req["slot"], host) <= 0:
        raise RuntimeError("Missing campaign save")
    if op == "save" and slot_size(req["slot"], host) != -1:
        raise RuntimeError("Refusing to overwrite a save")
    if op in ("open", "resume"):
        # Never terminate a running game. A missing process may be started through Steam.
        windows("""if (-not (Get-Process -Name 'CivilizationVI*' -ErrorAction SilentlyContinue)) {
 Start-Process 'steam://rungameid/289070'
}""", host)
    target = {"activate": "LoadScreen", "save": "InGame", "menu": "InGame"}.get(op, "MainMenu")
    try:
        deadline = time.monotonic() + (100 if target == "MainMenu" else 6)
        while True:
            try:
                connection = tuner._ensure_connection()
                lookup = contexts(connection, target)
                if target == "MainMenu" and "InGame" in lookup:
                    raise RuntimeError("An active game is already loaded")
                if target in lookup:
                    break
                if op == "activate":
                    return "ready" if "InGame" in lookup else "waiting"
            except OSError:
                tuner.close()
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Game not ready in {target}")
            time.sleep(1)
        if op == "save" and hasattr(tuner, "dismiss_info_popups"):
            if tuner.dismiss_info_popups():
                time.sleep(0.25)
                connection = tuner._ensure_connection()
                lookup = contexts(connection, target)
        reply = tuner._run_index(connection, lookup[target], code, timeout=10)
        if reply != "requested":
            if op == "activate":
                return "ready" if reply == "ready" else "waiting"
            raise RuntimeError(f"Operation {op} refused ({reply})")
        if op == "save":
            last = -1
            for _ in range(12):
                time.sleep(0.5)
                size = slot_size(req["slot"], host)
                if size > 0 and size == last:
                    return "saved"
                last = size
            raise TimeoutError("Save was not confirmed on disk")
        if op in ("open", "load", "resume", "menu"):
            tuner.close()
        return reply
    except OSError:
        tuner.close()
        raise
