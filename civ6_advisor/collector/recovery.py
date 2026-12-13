"""Trigger read-only on-demand snapshot recovery through FireTuner when available."""

import re
import threading

from civ6_advisor.actions.tuner import Tuner, TunerScriptError


SNAPSHOT_SCRIPT = """
local me = Game.GetLocalPlayer()
if me == nil or me < 0 or Players[me] == nil then
    respond("blocked|No local player")
    return
end
if GameConfiguration.IsAnyMultiplayer() then
    respond("blocked|Single-player games only")
    return
end
if type(ExposedMembers.Civ6AdvisorRequestSnapshot) == "function" then
    local ok = ExposedMembers.Civ6AdvisorRequestSnapshot(reason)
    if ok == false then
        respond("blocked|Mod declined snapshot request")
    else
        respond("requested|mod")
    end
    return
end

local function Quote(text)
    return '"' .. text:gsub('[%z\\1-\\31\\\\"]', function(character)
        return string.format("\\\\u%04x", character:byte())
    end) .. '"'
end

local function EncodeProduction(city)
    local hash = city:GetBuildQueue():GetCurrentProductionTypeHash()
    if hash == nil or hash == 0 then
        return "null"
    end
    local item = GameInfo.Units[hash] or GameInfo.Buildings[hash]
        or GameInfo.Districts[hash] or GameInfo.Projects[hash]
    local name = item and item.Name and Locale.Lookup(item.Name)
    return string.format('{"hash":%d,"name":%s}', hash, name and Quote(name) or "null")
end

local player = Players[me]
local units = {}
for _, unit in player:GetUnits():Members() do
    units[#units + 1] = string.format('{"id":%d,"x":%d,"y":%d}', unit:GetID(), unit:GetX(), unit:GetY())
end
local cities = {}
for _, city in player:GetCities():Members() do
    cities[#cities + 1] = string.format('{"id":%d,"name":%s,"production":%s}',
        city:GetID(), Quote(Locale.Lookup(city:GetName())), EncodeProduction(city))
end
local ruleset = Quote(GameConfiguration.GetRuleSet() or "")
local token = tostring(ExposedMembers.Civ6AdvisorControlToken or "")
local payload = string.format(
    '{"event":"snapshot","ruleset":%s,"turn":%d,"player":%d,"units":[%s],"cities":[%s],"control_token":%s,"reason":%s}',
    ruleset, Game.GetCurrentGameTurn(), me, table.concat(units, ","), table.concat(cities, ","),
    Quote(token), Quote(reason)
)
print("CIV6_ADVISOR_V1 " .. payload)
respond("requested|fallback")
"""


def _safe_reason(reason):
    text = str(reason or "recovery")
    cleaned = re.sub(r"[^a-zA-Z0-9_.:-]", "_", text)[:64]
    return cleaned or "recovery"


def request_snapshot(tuner, reason="recovery"):
    safe = _safe_reason(reason)
    script = f'local reason = "{safe}"\n' + SNAPSHOT_SCRIPT
    try:
        outcome = tuner.run(script)
    except (OSError, TunerScriptError) as error:
        return {"status": "error", "detail": str(error), "reason": safe}
    status, _, detail = outcome.partition("|")
    return {"status": status, "detail": detail or None, "reason": safe}


class TunerSnapshotRequester:
    def __init__(self, host, tuner=None):
        self.tuner = tuner or Tuner(host)
        self.lock = threading.Lock()

    def __call__(self, reason="recovery"):
        with self.lock:
            return request_snapshot(self.tuner, reason)

    def close(self):
        with self.lock:
            self.tuner.close()
