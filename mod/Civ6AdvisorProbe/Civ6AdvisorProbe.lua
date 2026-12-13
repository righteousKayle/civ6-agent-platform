local PREFIX = "CIV6_ADVISOR_V1 "
local MAX_INLINE_BYTES = 1800
local MAX_VISIBLE_FOREIGN_UNITS = 64
local MAX_VISIBLE_FOREIGN_CITIES = 48

local sessionReady = false
local loadIdentity = {}
local controlToken = ""
local eventSequence = 0

local lastCitiesJson = nil
local unitSnapshotTurn = nil
local observedUnitIDs = {}
local lastGoldJson = nil
local lastStrategicJson = nil
local lastTechJson = nil
local lastCivicJson = nil
local lastEnvoysJson = nil

local lastGoldData = nil
local lastStrategicData = nil
local lastWorkingDeals = {}
local openQuotesByPartner = {}
local dealQuoteCounter = 0

local upgradeByUnit = nil
local xp2ResourceCost = nil
local strategicResourcesCatalog = nil

local function SafeCall(fn, ...)
    if type(fn) ~= "function" then
        return false, nil
    end
    return pcall(fn, ...)
end

local function SafeMethod(obj, methodName, ...)
    if obj == nil then
        return false, nil
    end
    local fn = obj[methodName]
    if type(fn) ~= "function" then
        return false, nil
    end
    return pcall(fn, obj, ...)
end

local function CleanNumber(value)
    if type(value) ~= "number" then
        return nil
    end
    if value ~= value or value == math.huge or value == -math.huge then
        return nil
    end
    local rounded = math.floor(value + 0.5)
    if math.abs(value - rounded) < 0.0001 then
        return rounded
    end
    return math.floor(value * 100 + 0.5) / 100
end

local function Quote(text)
    return '"' .. tostring(text):gsub('[%z\1-\31\\"]', function(character)
        return string.format("\\u%04x", character:byte())
    end) .. '"'
end

local function IsArray(tbl)
    if type(tbl) ~= "table" then
        return false
    end
    local count = 0
    for k, _ in pairs(tbl) do
        if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
            return false
        end
        count = count + 1
    end
    return count == #tbl
end

local function EncodeJson(value)
    local valueType = type(value)
    if value == nil then
        return "null"
    elseif valueType == "boolean" then
        return value and "true" or "false"
    elseif valueType == "number" then
        local cleaned = CleanNumber(value)
        if cleaned == nil then
            return "null"
        end
        if cleaned == 0 then
            return "0"
        end
        if math.floor(cleaned) == cleaned then
            return string.format("%.0f", cleaned)
        end
        return tostring(cleaned)
    elseif valueType == "string" then
        return Quote(value)
    elseif valueType == "table" then
        if value.__json_null then
            return "null"
        end
        if value.__empty_object then
            return "{}"
        end
        if value.__empty_array then
            return "[]"
        end
        if IsArray(value) then
            local items = {}
            for i = 1, #value do
                items[i] = EncodeJson(value[i])
            end
            return "[" .. table.concat(items, ",") .. "]"
        end
        local keys = {}
        for k, _ in pairs(value) do
            if type(k) == "string" then
                keys[#keys + 1] = k
            end
        end
        table.sort(keys)
        local parts = {}
        for i = 1, #keys do
            local k = keys[i]
            local v = value[k]
            if v ~= nil then
                parts[#parts + 1] = Quote(k) .. ":" .. EncodeJson(v)
            end
        end
        return "{" .. table.concat(parts, ",") .. "}"
    end
    return "null"
end

local JSON_NULL = {__json_null = true}

local function EmptyObject()
    return {__empty_object = true}
end

local function EmptyArray()
    return {__empty_array = true}
end

local function Localize(text)
    if text == nil or text == "" then
        return nil
    end
    if Locale ~= nil and type(Locale.Lookup) == "function" then
        local ok, result = pcall(Locale.Lookup, text)
        if ok and type(result) == "string" and result ~= "" then
            return result
        end
    end
    return tostring(text)
end

local function NextSequence()
    eventSequence = eventSequence + 1
    return eventSequence
end

local function ResetControlToken()
    loadIdentity = {}
    local sequence = (ExposedMembers.Civ6AdvisorControlSequence or 0) + 1
    controlToken = tostring(loadIdentity):match("[0-9a-fA-F]+$") .. ":" .. tostring(sequence)
    ExposedMembers.Civ6AdvisorControlSequence = sequence
    ExposedMembers.Civ6AdvisorControlToken = controlToken
    eventSequence = 0
    lastWorkingDeals = {}
    openQuotesByPartner = {}
end

local function EnsureControlToken()
    if controlToken == "" then
        ResetControlToken()
    end
end

local function EmitPayload(payload)
    local raw = EncodeJson(payload)
    if #raw <= MAX_INLINE_BYTES then
        print(PREFIX .. raw)
        return
    end
    -- Offsets and lengths are bytes. Never split a UTF-8 character between prints.
    local pos = 1
    while pos <= #raw do
        local stop = math.min(pos + MAX_INLINE_BYTES, #raw + 1)
        while stop <= #raw and raw:byte(stop) >= 128 and raw:byte(stop) < 192 do
            stop = stop - 1
        end
        print("CIV6_ADVISOR_PART " .. tostring(payload.seq or 0) .. ":" ..
            tostring(#raw) .. ":" .. tostring(pos - 1) .. ":" .. raw:sub(pos, stop - 1))
        pos = stop
    end
end

local function EnsureCatalogCaches()
    if upgradeByUnit == nil then
        upgradeByUnit = {}
        if GameInfo ~= nil and GameInfo.UnitUpgrades ~= nil then
            local ok = pcall(function()
                for row in GameInfo.UnitUpgrades() do
                    if row.Unit ~= nil and row.UpgradeUnit ~= nil then
                        upgradeByUnit[row.Unit] = row.UpgradeUnit
                    end
                end
            end)
            if not ok then
                upgradeByUnit = {}
            end
        end
    end

    if xp2ResourceCost == nil then
        xp2ResourceCost = {}
        if GameInfo ~= nil and GameInfo.Units_XP2 ~= nil then
            local ok = pcall(function()
                for row in GameInfo.Units_XP2() do
                    if row.UnitType ~= nil and row.ResourceCost ~= nil and row.ResourceCost > 0 then
                        xp2ResourceCost[row.UnitType] = row.ResourceCost
                    end
                end
            end)
            if not ok then
                xp2ResourceCost = {}
            end
        end
    end

    if strategicResourcesCatalog == nil then
        strategicResourcesCatalog = {}
        if GameInfo ~= nil and GameInfo.Resources ~= nil then
            local ok = pcall(function()
                for row in GameInfo.Resources() do
                    if row.ResourceClassType == "RESOURCECLASS_STRATEGIC" then
                        local prereqIndex = nil
                        if row.PrereqTech ~= nil and GameInfo.Technologies ~= nil then
                            local techRow = GameInfo.Technologies[row.PrereqTech]
                            if techRow ~= nil then
                                prereqIndex = techRow.Index
                            end
                        end
                        strategicResourcesCatalog[#strategicResourcesCatalog + 1] = {
                            index = row.Index,
                            resource_type = row.ResourceType,
                            prereq_tech = row.PrereqTech,
                            prereq_tech_index = prereqIndex,
                        }
                    end
                end
            end)
            if not ok then
                strategicResourcesCatalog = {}
            end
        end
    end
end

local function CollectGameVersion()
    local raw = nil
    if UI ~= nil then
        local ok, value = SafeCall(UI.GetAppVersion)
        if ok and type(value) == "string" and value ~= "" then
            raw = value
        end
    end
    if raw == nil and GameConfiguration ~= nil then
        local ok, value = SafeCall(GameConfiguration.GetAppVersion)
        if ok and type(value) == "string" and value ~= "" then
            raw = value
        end
    end
    if raw == nil and Modding ~= nil then
        local ok, value = SafeCall(Modding.GetGameVersion)
        if ok and type(value) == "string" and value ~= "" then
            raw = value
        end
    end
    if raw == nil then
        return nil
    end
    local clean = raw:match("(%d+%.%d+[%.%d]*)")
    if clean ~= nil and clean ~= raw then
        return {version = clean, raw = raw}
    end
    return raw
end

local function CollectMatchMeta(playerID)
    local meta = {
        ruleset = GameConfiguration ~= nil and GameConfiguration.GetRuleSet and (GameConfiguration.GetRuleSet() or "") or "",
        game_modes = {},
    }

    local pc = PlayerConfigurations ~= nil and PlayerConfigurations[playerID] or nil
    if pc ~= nil then
        local ok, v = SafeMethod(pc, "GetCivilizationTypeName")
        if ok and type(v) == "string" and v ~= "" then meta.civilization_type = v end
        ok, v = SafeMethod(pc, "GetCivilizationShortDescription")
        if ok and v ~= nil then meta.civilization_name = Localize(v) end
        ok, v = SafeMethod(pc, "GetLeaderTypeName")
        if ok and type(v) == "string" and v ~= "" then meta.leader_type = v end
        ok, v = SafeMethod(pc, "GetLeaderName")
        if ok and v ~= nil then meta.leader_name = Localize(v) end
        ok, v = SafeMethod(pc, "GetHandicapTypeID")
        if ok and v ~= nil and GameInfo ~= nil and GameInfo.Difficulties ~= nil then
            local row = GameInfo.Difficulties[v]
            if row ~= nil then
                meta.difficulty_type = row.DifficultyType
                meta.difficulty_name = Localize(row.Name)
            end
        end
    end

    if GameConfiguration ~= nil then
        if meta.difficulty_type == nil then
            local ok, v = SafeCall(GameConfiguration.GetValue, "GAME_HANDICAP")
            if ok and v ~= nil then
                local row = GameInfo ~= nil and GameInfo.Difficulties ~= nil and GameInfo.Difficulties[v] or nil
                if row ~= nil then
                    meta.difficulty_type = row.DifficultyType
                    meta.difficulty_name = Localize(row.Name)
                elseif type(v) == "string" then
                    meta.difficulty_type = v
                end
            end
        end

        local okSp, sp = SafeCall(GameConfiguration.GetGameSpeedType)
        if not okSp or sp == nil then
            okSp, sp = SafeCall(GameConfiguration.GetValue, "GAME_SPEED_TYPE")
        end
        if okSp and sp ~= nil then
            local row = GameInfo ~= nil and GameInfo.GameSpeeds ~= nil and GameInfo.GameSpeeds[sp] or nil
            if row ~= nil then
                meta.game_speed_type = row.GameSpeedType
                meta.game_speed_name = Localize(row.Name)
            elseif type(sp) == "string" then
                meta.game_speed_type = sp
            end
        end
    end

    if MapConfiguration ~= nil then
        local okSc, sc = SafeCall(MapConfiguration.GetScript)
        if not okSc or sc == nil or sc == "" then
            okSc, sc = SafeCall(MapConfiguration.GetValue, "MAP_SCRIPT")
        end
        if okSc and type(sc) == "string" and sc ~= "" then
            meta.map_script = sc
        end
        local okMs, ms = SafeCall(MapConfiguration.GetMapSize)
        if not okMs or ms == nil then
            okMs, ms = SafeCall(MapConfiguration.GetValue, "MAP_SIZE")
        end
        if okMs and ms ~= nil then
            local row = GameInfo ~= nil and GameInfo.Maps ~= nil and GameInfo.Maps[ms] or nil
            if row ~= nil then
                meta.map_size_type = row.MapSizeType
                meta.map_size_name = Localize(row.Name)
            elseif type(ms) == "string" then
                meta.map_size_type = ms
            end
        end
    end

    local candidates = {}
    local seen = {}
    local function addMode(cfgId, locName)
        if type(cfgId) ~= "string" or cfgId == "" or seen[cfgId] then return end
        seen[cfgId] = true
        candidates[#candidates + 1] = {id = cfgId, name = locName}
    end
    local known = {
        {"GAMEMODE_APOCALYPSE", "LOC_GAMEMODE_APOCALYPSE_NAME"},
        {"GAMEMODE_DRAMATICAGES", "LOC_GAMEMODE_DRAMATICAGES_NAME"},
        {"GAMEMODE_MONOPOLIES", "LOC_GAMEMODE_MONOPOLIES_NAME"},
        {"GAMEMODE_SECRETSOCIETIES", "LOC_GAMEMODE_SECRETSOCIETIES_NAME"},
        {"GAMEMODE_HEROES", "LOC_GAMEMODE_HEROES_NAME"},
        {"GAMEMODE_TOWERDEFENSE", "LOC_GAMEMODE_TOWERDEFENSE_NAME"},
        {"GAMEMODE_BARBARIANCLANS", "LOC_GAMEMODE_BARBARIANCLANS_NAME"},
        {"GAMEMODE_BARBARIAN_CLANS", "LOC_GAMEMODE_BARBARIAN_CLANS_NAME"},
        {"GAMEMODE_TREE_RANDOMIZER", "LOC_GAMEMODE_TREE_RANDOMIZER_NAME"},
    }
    for i = 1, #known do addMode(known[i][1], known[i][2]) end
    if DB ~= nil and type(DB.ConfigurationQuery) == "function" then
        local okP, rows = pcall(DB.ConfigurationQuery,
            "SELECT DISTINCT ConfigurationId, Name FROM Parameters WHERE GroupId = 'GameModes' AND ConfigurationGroup = 'Game'")
        if okP and type(rows) == "table" then
            for _, r in ipairs(rows) do addMode(r.ConfigurationId, r.Name) end
        end
        local okG, grows = pcall(DB.ConfigurationQuery, "SELECT DISTINCT GameModeType, Name FROM GameModeItems")
        if okG and type(grows) == "table" then
            for _, r in ipairs(grows) do addMode(r.GameModeType, r.Name) end
        end
    end
    if GameConfiguration ~= nil and type(GameConfiguration.GetValue) == "function" then
        for i = 1, #candidates do
            local cand = candidates[i]
            local okV, val = pcall(GameConfiguration.GetValue, cand.id)
            if okV and (val == true or val == 1 or val == "1" or val == "true" or (type(val) == "number" and val > 0)) then
                local loc = Localize(cand.name)
                if type(loc) == "string" and loc:match("^LOC_") then loc = nil end
                meta.game_modes[#meta.game_modes + 1] = {id = cand.id, name = loc or cand.id}
            end
        end
    end
    if #meta.game_modes == 0 then
        meta.game_modes = EmptyArray()
    end
    return meta
end

local function UnitBaseStrength(unitRow)
    if unitRow == nil then
        return nil
    end
    local combat = tonumber(unitRow.Combat) or 0
    local ranged = tonumber(unitRow.RangedCombat) or 0
    local best = combat > ranged and combat or ranged
    if best > 0 then
        return best
    end
    return nil
end

local function CollectUnitUpgrade(unit, unitRow)
    EnsureCatalogCaches()
    if unitRow == nil or unitRow.UnitType == nil then
        return nil, nil, nil
    end
    local toType = upgradeByUnit[unitRow.UnitType]
    if toType == nil then
        return false, false, nil
    end

    local toRow = GameInfo ~= nil and GameInfo.Units ~= nil and GameInfo.Units[toType] or nil
    local canUpgradeNow = nil
    if UnitManager ~= nil and UnitCommandTypes ~= nil and UnitCommandTypes.UPGRADE ~= nil then
        local ok, allowed = SafeCall(UnitManager.CanStartCommand, unit, UnitCommandTypes.UPGRADE, nil, true)
        if ok and type(allowed) == "boolean" then
            canUpgradeNow = allowed
        end
    end

    local goldCost = nil
    local okGold, gCost = SafeMethod(unit, "GetUpgradeCost")
    if okGold and type(gCost) == "number" and gCost >= 0 then
        goldCost = CleanNumber(gCost)
    end

    local strategic = nil
    if toRow ~= nil and toRow.StrategicResource ~= nil and toRow.StrategicResource ~= "" then
        local amount = nil
        local okRes, rCost = SafeMethod(unit, "GetUpgradeResourceCost")
        if okRes and type(rCost) == "number" and rCost > 0 then
            amount = CleanNumber(rCost)
        end
        if amount == nil then
            amount = xp2ResourceCost[toType]
        end
        if amount ~= nil and amount > 0 then
            strategic = {[toRow.StrategicResource] = amount}
        end
    end

    local spec = {
        from_type = unitRow.UnitType,
        to_type = toType,
        gold = goldCost,
        strategic = strategic or EmptyObject(),
        tech = toRow and toRow.PrereqTech or nil,
        from_strength = UnitBaseStrength(unitRow),
        to_strength = UnitBaseStrength(toRow),
        can_upgrade_now = canUpgradeNow,
    }
    return true, canUpgradeNow, spec
end

local function BuildUnitData(playerID, unit)
    local x = unit:GetX()
    local y = unit:GetY()
    local data = {
        id = unit:GetID(),
        x = x,
        y = y,
    }

    local unitRow = nil
    local okType, typeIndex = SafeMethod(unit, "GetType")
    if okType and typeIndex ~= nil and GameInfo ~= nil and GameInfo.Units ~= nil then
        unitRow = GameInfo.Units[typeIndex]
    end
    if unitRow ~= nil then
        data.type = unitRow.UnitType
        data.name = Localize(unitRow.Name)
    else
        local okName, rawName = SafeMethod(unit, "GetName")
        if okName and rawName ~= nil then
            data.name = Localize(rawName)
        end
    end

    local okMaxDmg, maxDamage = SafeMethod(unit, "GetMaxDamage")
    local okDmg, damage = SafeMethod(unit, "GetDamage")
    if okMaxDmg and okDmg and type(maxDamage) == "number" and type(damage) == "number" and maxDamage > 0 then
        data.hp = CleanNumber(maxDamage - damage)
    end

    local okMoves, moves = SafeMethod(unit, "GetMovesRemaining")
    if okMoves and type(moves) == "number" then
        data.moves = CleanNumber(moves)
    end

    if Map ~= nil and type(Map.GetPlot) == "function" then
        local okPlot, plot = SafeCall(Map.GetPlot, x, y)
        if okPlot and plot ~= nil then
            local okOwner, owner = SafeMethod(plot, "GetOwner")
            if okOwner and type(owner) == "number" then
                data.in_territory = (owner == playerID)
            end
        end
    end

    local canUpgrade, canUpgradeNow, upgradeSpec = CollectUnitUpgrade(unit, unitRow)
    if canUpgrade ~= nil then
        data.can_upgrade = canUpgrade
    end
    if canUpgradeNow ~= nil then
        data.can_upgrade_now = canUpgradeNow
    end
    if upgradeSpec ~= nil then
        data.upgrade = upgradeSpec
    end

    return data
end

local function BuildUnitsAndUpgrades(player, playerID)
    local units = {}
    local upgrades = {}
    local hasUpgrades = false
    for _, unit in player:GetUnits():Members() do
        local u = BuildUnitData(playerID, unit)
        units[#units + 1] = u
        if u.upgrade ~= nil then
            hasUpgrades = true
            upgrades[tostring(u.id)] = {
                from_type = u.upgrade.from_type,
                to_type = u.upgrade.to_type,
                gold = u.upgrade.gold,
                strategic = u.upgrade.strategic,
                tech = u.upgrade.tech,
                from_strength = u.upgrade.from_strength,
                to_strength = u.upgrade.to_strength,
                can_upgrade = u.can_upgrade,
                can_upgrade_now = u.can_upgrade_now,
                in_territory = u.in_territory,
                moves = u.moves,
            }
            u.upgrade = nil
        end
    end
    if #units == 0 then
        units = EmptyArray()
    end
    return units, (hasUpgrades and upgrades or EmptyObject())
end

local function BuildProductionData(city)
    local queue = city:GetBuildQueue()
    if queue == nil then
        return nil
    end
    local hash = queue:GetCurrentProductionTypeHash()
    if hash == nil or hash == 0 then
        return nil
    end

    local item = nil
    local itemType = nil
    if GameInfo ~= nil then
        if GameInfo.Units ~= nil and GameInfo.Units[hash] ~= nil then
            item = GameInfo.Units[hash]
            itemType = item.UnitType
        elseif GameInfo.Buildings ~= nil and GameInfo.Buildings[hash] ~= nil then
            item = GameInfo.Buildings[hash]
            itemType = item.BuildingType
        elseif GameInfo.Districts ~= nil and GameInfo.Districts[hash] ~= nil then
            item = GameInfo.Districts[hash]
            itemType = item.DistrictType
        elseif GameInfo.Projects ~= nil and GameInfo.Projects[hash] ~= nil then
            item = GameInfo.Projects[hash]
            itemType = item.ProjectType
        end
    end

    local prod = {
        hash = hash,
        name = (item and Localize(item.Name)) or JSON_NULL,
        type = itemType,
    }
    local okTurns, turnsLeft = SafeMethod(queue, "GetTurnsLeft")
    if okTurns and type(turnsLeft) == "number" and turnsLeft >= 0 then
        prod.turns_left = CleanNumber(turnsLeft)
    end
    return prod
end

local function BuildCitiesData(player)
    local cities = {}
    for _, city in player:GetCities():Members() do
        local entry = {
            id = city:GetID(),
            name = Localize(city:GetName()) or "",
            production = BuildProductionData(city) or JSON_NULL,
        }
        local okX, cx = SafeMethod(city, "GetX")
        local okY, cy = SafeMethod(city, "GetY")
        if okX and okY and type(cx) == "number" and type(cy) == "number" then
            entry.x = cx
            entry.y = cy
        end
        local okPop, pop = SafeMethod(city, "GetPopulation")
        if okPop and type(pop) == "number" then
            entry.population = CleanNumber(pop)
        end
        cities[#cities + 1] = entry
    end
    if #cities == 0 then
        return EmptyArray()
    end
    return cities
end

local function BuildGoldData(player)
    local okTreasury, treasury = SafeMethod(player, "GetTreasury")
    if not okTreasury or treasury == nil then
        return nil
    end
    local okBal, balance = SafeMethod(treasury, "GetGoldBalance")
    if not okBal or type(balance) ~= "number" then
        return nil
    end
    local gold = {treasury = CleanNumber(balance)}
    local okYield, yieldVal = SafeMethod(treasury, "GetGoldYield")
    local okMaint, maintVal = SafeMethod(treasury, "GetTotalMaintenance")
    if okYield and type(yieldVal) == "number" then
        gold.yield = CleanNumber(yieldVal)
    end
    if okMaint and type(maintVal) == "number" then
        gold.maintenance = CleanNumber(maintVal)
    end
    if gold.yield ~= nil and gold.maintenance ~= nil then
        gold.per_turn = CleanNumber(gold.yield - gold.maintenance)
    end
    return gold
end

local function BuildStrategicResourcesData(player)
    EnsureCatalogCaches()
    local okRes, pRes = SafeMethod(player, "GetResources")
    if not okRes or pRes == nil then
        return nil
    end
    local okTechs, pTechs = SafeMethod(player, "GetTechs")
    local result = {}
    local anyIncluded = false

    for i = 1, #strategicResourcesCatalog do
        local info = strategicResourcesCatalog[i]
        local okAmt, amount = SafeMethod(pRes, "GetResourceAmount", info.index)
        local okAcc, perTurn = SafeMethod(pRes, "GetResourceAccumulationPerTurn", info.index)
        local okCap, cap = SafeMethod(pRes, "GetResourceStockpileCap", info.index)
        local unlocked = false
        if info.prereq_tech_index == nil then
            unlocked = true
        elseif okTechs and pTechs ~= nil then
            local okHas, hasTech = SafeMethod(pTechs, "HasTech", info.prereq_tech_index)
            if okHas and hasTech then
                unlocked = true
            end
        end

        local numAmt = okAmt and CleanNumber(amount) or nil
        local numPerTurn = okAcc and CleanNumber(perTurn) or nil
        local numCap = okCap and CleanNumber(cap) or nil

        if unlocked or (numAmt ~= nil and numAmt > 0) or (numPerTurn ~= nil and numPerTurn ~= 0) then
            if numAmt ~= nil then
                anyIncluded = true
                local entry = {stockpile = numAmt}
                if numPerTurn ~= nil then
                    entry.per_turn = numPerTurn
                end
                if numCap ~= nil and numCap > 0 then
                    entry.cap = numCap
                end
                result[info.resource_type] = entry
            end
        end
    end

    if not anyIncluded then
        return EmptyObject()
    end
    return result
end

local function BuildTechData(player)
    local okTechs, techs = SafeMethod(player, "GetTechs")
    if not okTechs or techs == nil then
        return nil
    end
    local data = {}
    local okCur, curIndex = SafeMethod(techs, "GetResearchingTech")
    if okCur and type(curIndex) == "number" and curIndex >= 0 and GameInfo ~= nil and GameInfo.Technologies ~= nil then
        local row = GameInfo.Technologies[curIndex]
        if row ~= nil then
            data.current = row.TechnologyType
        end
        local okTurns, turnsLeft = SafeMethod(techs, "GetTurnsLeft")
        if okTurns and type(turnsLeft) == "number" and turnsLeft >= 0 then
            data.turns_left = CleanNumber(turnsLeft)
        end
    end

    local okSci, sciYield = SafeMethod(techs, "GetScienceYield")
    if okSci and type(sciYield) == "number" then
        data.science_per_turn = CleanNumber(sciYield)
    end

    local completed = {}
    if GameInfo ~= nil and GameInfo.Technologies ~= nil then
        pcall(function()
            for row in GameInfo.Technologies() do
                local okHas, hasTech = SafeMethod(techs, "HasTech", row.Index)
                if okHas and hasTech then
                    completed[#completed + 1] = row.TechnologyType
                end
            end
        end)
    end
    data.completed = #completed > 0 and completed or EmptyArray()
    return data
end

local function BuildCivicData(player)
    local okCulture, culture = SafeMethod(player, "GetCulture")
    if not okCulture or culture == nil then
        return nil
    end
    local data = {}
    local okCur, curIndex = SafeMethod(culture, "GetProgressingCivic")
    if okCur and type(curIndex) == "number" and curIndex >= 0 and GameInfo ~= nil and GameInfo.Civics ~= nil then
        local row = GameInfo.Civics[curIndex]
        if row ~= nil then
            data.current = row.CivicType
        end
        local okTurns, turnsLeft = SafeMethod(culture, "GetTurnsLeft")
        if okTurns and type(turnsLeft) == "number" and turnsLeft >= 0 then
            data.turns_left = CleanNumber(turnsLeft)
        end
    end

    local okCulYield, culYield = SafeMethod(culture, "GetCultureYield")
    if okCulYield and type(culYield) == "number" then
        data.culture_per_turn = CleanNumber(culYield)
    end

    local okGov, govIndex = SafeMethod(culture, "GetCurrentGovernment")
    if okGov and type(govIndex) == "number" and govIndex >= 0 and GameInfo ~= nil and GameInfo.Governments ~= nil then
        local govRow = GameInfo.Governments[govIndex]
        if govRow ~= nil then
            data.government = govRow.GovernmentType
        end
    end

    local policies = {}
    local okSlots, slotCount = SafeMethod(culture, "GetNumPolicySlots")
    if okSlots and type(slotCount) == "number" and slotCount > 0 and GameInfo ~= nil and GameInfo.Policies ~= nil then
        for slot = 0, slotCount - 1 do
            local okPol, polIndex = SafeMethod(culture, "GetSlotPolicy", slot)
            if okPol and type(polIndex) == "number" and polIndex >= 0 then
                local polRow = GameInfo.Policies[polIndex]
                if polRow ~= nil and polRow.PolicyType ~= nil then
                    policies[#policies + 1] = polRow.PolicyType
                end
            end
        end
    end
    data.policies = #policies > 0 and policies or EmptyArray()

    local completed = {}
    if GameInfo ~= nil and GameInfo.Civics ~= nil then
        pcall(function()
            for row in GameInfo.Civics() do
                local okHas, hasCivic = SafeMethod(culture, "HasCivic", row.Index)
                if okHas and hasCivic then
                    completed[#completed + 1] = row.CivicType
                end
            end
        end)
    end
    data.completed = #completed > 0 and completed or EmptyArray()
    return data
end

local function PlayerDisplayName(otherID)
    if PlayerConfigurations ~= nil and PlayerConfigurations[otherID] ~= nil then
        local cfg = PlayerConfigurations[otherID]
        local okLeader, leaderName = SafeMethod(cfg, "GetLeaderName")
        if okLeader and leaderName ~= nil and leaderName ~= "" then
            return Localize(leaderName)
        end
        local okCiv, civName = SafeMethod(cfg, "GetCivilizationShortDescription")
        if okCiv and civName ~= nil and civName ~= "" then
            return Localize(civName)
        end
    end
    return "Player " .. tostring(otherID)
end

local function ResolveCityStateCategory(otherID)
    if PlayerConfigurations == nil or PlayerConfigurations[otherID] == nil or GameInfo == nil then
        return nil
    end
    local cfg = PlayerConfigurations[otherID]
    local okLeader, leaderType = SafeMethod(cfg, "GetLeaderTypeName")
    if not okLeader or leaderType == nil or GameInfo.Leaders == nil then
        return nil
    end
    local leaderRow = GameInfo.Leaders[leaderType]
    local inherit = leaderRow and leaderRow.InheritFrom or ""
    if inherit:find("SCIENTIFIC") then
        return "scientific"
    elseif inherit:find("CULTURAL") then
        return "cultural"
    elseif inherit:find("INDUSTRIAL") then
        return "industrial"
    elseif inherit:find("MILITARISTIC") then
        return "militaristic"
    elseif inherit:find("RELIGIOUS") then
        return "religious"
    elseif inherit:find("TRADE") then
        return "trade"
    end
    return nil
end

local function BuildEnvoysData(player, playerID)
    local okInf, influence = SafeMethod(player, "GetInfluence")
    if not okInf or influence == nil then
        return nil
    end
    local okAvail, available = SafeMethod(influence, "GetTokensToGive")
    if not okAvail or type(available) ~= "number" then
        return nil
    end
    local okDip, diplomacy = SafeMethod(player, "GetDiplomacy")
    local cityStates = {}
    if Players ~= nil then
        for otherID = 0, 63 do
            local other = Players[otherID]
            if other ~= nil and otherID ~= playerID then
                local okAlive, alive = SafeMethod(other, "IsAlive")
                local okMajor, isMajor = SafeMethod(other, "IsMajor")
                local okBarb, isBarb = SafeMethod(other, "IsBarbarian")
                if okAlive and alive and okMajor and not isMajor and (not okBarb or not isBarb) then
                    local met = false
                    if okDip and diplomacy ~= nil then
                        local okMet, hasMet = SafeMethod(diplomacy, "HasMet", otherID)
                        met = okMet and hasMet == true
                    end
                    if met then
                        local okOtherInf, otherInf = SafeMethod(other, "GetInfluence")
                        local sent = 0
                        local isSuzerain = false
                        if okOtherInf and otherInf ~= nil then
                            local okSent, tokens = SafeMethod(otherInf, "GetTokensReceived", playerID)
                            if okSent and type(tokens) == "number" then
                                sent = CleanNumber(tokens)
                            end
                            local okSuz, suzID = SafeMethod(otherInf, "GetSuzerain")
                            if okSuz and suzID == playerID then
                                isSuzerain = true
                            end
                        end
                        local okCan, canGive = SafeMethod(influence, "CanGiveTokensToPlayer", otherID)
                        local okWar, atWar = SafeMethod(diplomacy, "IsAtWarWith", otherID)
                        cityStates[#cityStates + 1] = {
                            player_id = otherID,
                            name = PlayerDisplayName(otherID),
                            type = ResolveCityStateCategory(otherID),
                            sent = sent,
                            suzerain = isSuzerain,
                            can_give = okCan and canGive == true or false,
                            at_war = okWar and atWar == true or false,
                        }
                    end
                end
            end
        end
    end
    return {
        available = CleanNumber(available),
        city_states = #cityStates > 0 and cityStates or EmptyArray(),
    }
end

local function BuildVisibilityData(player, playerID)
    local vis = PlayersVisibility ~= nil and PlayersVisibility[playerID] or nil
    local okDip, diplomacy = SafeMethod(player, "GetDiplomacy")

    local metPlayers = {}
    local visibleForeignUnits = {}
    local visibleForeignCities = {}

    if Players ~= nil then
        for otherID = 0, 63 do
            local other = Players[otherID]
            if other ~= nil and otherID ~= playerID then
                local okAlive, alive = SafeMethod(other, "IsAlive")
                if okAlive and alive then
                    local okMajor, isMajor = SafeMethod(other, "IsMajor")
                    local okBarb, isBarb = SafeMethod(other, "IsBarbarian")
                    local atWar = false
                    local met = false
                    local isAllied = false

                    if okDip and diplomacy ~= nil then
                        local okMet, hasMet = SafeMethod(diplomacy, "HasMet", otherID)
                        met = okMet and hasMet == true
                        local okWar, warFlag = SafeMethod(diplomacy, "IsAtWarWith", otherID)
                        atWar = okWar and warFlag == true
                        local okAlly, allyFlag = SafeMethod(diplomacy, "HasAllied", otherID)
                        if okAlly and allyFlag == true then
                            isAllied = true
                        end
                    end
                    if okBarb and isBarb then
                        atWar = true
                    end

                    local ownerName = (okBarb and isBarb) and "Barbarians" or PlayerDisplayName(otherID)
                    if met and (not okBarb or not isBarb) then
                        metPlayers[#metPlayers + 1] = {
                            player_id = otherID,
                            name = ownerName,
                            is_major = okMajor and isMajor == true or false,
                            at_war = atWar,
                            is_allied = isAllied,
                        }
                    end

                    if vis ~= nil then
                        -- Only inspect units on currently visible tiles (strict fog-of-war compliance)
                        local okUnits, otherUnits = SafeMethod(other, "GetUnits")
                        if okUnits and otherUnits ~= nil then
                            pcall(function()
                                for _, u in otherUnits:Members() do
                                    if #visibleForeignUnits >= MAX_VISIBLE_FOREIGN_UNITS then
                                        break
                                    end
                                    local ux, uy = u:GetX(), u:GetY()
                                    local okVis, isVis = SafeMethod(vis, "IsVisible", ux, uy)
                                    if okVis and isVis then
                                        local uRow = nil
                                        local okUT, uTypeIdx = SafeMethod(u, "GetType")
                                        if okUT and uTypeIdx ~= nil and GameInfo ~= nil and GameInfo.Units ~= nil then
                                            uRow = GameInfo.Units[uTypeIdx]
                                        end
                                        local entry = {
                                            owner = otherID,
                                            owner_name = ownerName,
                                            id = u:GetID(),
                                            type = uRow and uRow.UnitType or nil,
                                            x = ux,
                                            y = uy,
                                            at_war = atWar,
                                            is_barbarian = okBarb and isBarb == true or false,
                                            strength = UnitBaseStrength(uRow),
                                        }
                                        local okMaxD, maxD = SafeMethod(u, "GetMaxDamage")
                                        local okD, dmg = SafeMethod(u, "GetDamage")
                                        if okMaxD and okD and type(maxD) == "number" and type(dmg) == "number" and maxD > 0 then
                                            entry.hp = CleanNumber(maxD - dmg)
                                        end
                                        visibleForeignUnits[#visibleForeignUnits + 1] = entry
                                    end
                                end
                            end)
                        end

                        -- Only inspect cities on revealed tiles (marking whether currently visible)
                        local okCities, otherCities = SafeMethod(other, "GetCities")
                        if okCities and otherCities ~= nil then
                            pcall(function()
                                for _, c in otherCities:Members() do
                                    if #visibleForeignCities >= MAX_VISIBLE_FOREIGN_CITIES then
                                        break
                                    end
                                    local cx, cy = c:GetX(), c:GetY()
                                    local okRev, isRev = SafeMethod(vis, "IsRevealed", cx, cy)
                                    if okRev and isRev then
                                        local okVis, isVis = SafeMethod(vis, "IsVisible", cx, cy)
                                        visibleForeignCities[#visibleForeignCities + 1] = {
                                            owner = otherID,
                                            owner_name = ownerName,
                                            id = c:GetID(),
                                            name = Localize(c:GetName()) or "",
                                            x = cx,
                                            y = cy,
                                            at_war = atWar,
                                            visible = okVis and isVis == true or false,
                                        }
                                    end
                                end
                            end)
                        end
                    end
                end
            end
        end
    end

    local visibility = {
        met_players = #metPlayers > 0 and metPlayers or EmptyArray(),
        visible_foreign_units = #visibleForeignUnits > 0 and visibleForeignUnits or EmptyArray(),
        visible_foreign_cities = #visibleForeignCities > 0 and visibleForeignCities or EmptyArray(),
    }

    if Map ~= nil and type(Map.GetGridSize) == "function" then
        local okGrid, w, h = SafeCall(Map.GetGridSize)
        if okGrid and type(w) == "number" and type(h) == "number" then
            visibility.map_width = w
            visibility.map_height = h
        end
    end

    if vis ~= nil then
        local okRevCnt, revCount = SafeMethod(vis, "GetRevealedPlotCount")
        if okRevCnt and type(revCount) == "number" then
            visibility.revealed_plots = CleanNumber(revCount)
        end
        local okVisCnt, visCount = SafeMethod(vis, "GetVisiblePlotCount")
        if okVisCnt and type(visCount) == "number" then
            visibility.visible_plots = CleanNumber(visCount)
        end
    end

    return visibility
end

local function DealItemKey(item)
    local okType, itemType = SafeMethod(item, "GetType")
    if not okType or itemType == nil then
        return nil, 0, 0
    end
    local okAmt, amount = SafeMethod(item, "GetAmount")
    local okDur, duration = SafeMethod(item, "GetDuration")
    local numAmount = (okAmt and type(amount) == "number") and CleanNumber(amount) or 1
    local numDuration = (okDur and type(duration) == "number") and CleanNumber(duration) or 0

    if DealItemTypes ~= nil then
        if itemType == DealItemTypes.GOLD then
            if numDuration > 0 then
                return "gold_per_turn", numAmount, numDuration
            end
            return "gold", numAmount, 0
        elseif itemType == DealItemTypes.RESOURCES then
            local okVal, valueType = SafeMethod(item, "GetValueType")
            if okVal and valueType ~= nil and GameInfo ~= nil and GameInfo.Resources ~= nil then
                local row = GameInfo.Resources[valueType]
                if row ~= nil and row.ResourceType ~= nil then
                    return row.ResourceType, numAmount, numDuration
                end
            end
            return "resource_" .. tostring(valueType), numAmount, numDuration
        elseif DealItemTypes.FAVOR ~= nil and itemType == DealItemTypes.FAVOR then
            return "favor", numAmount, numDuration
        elseif DealItemTypes.AGREEMENTS ~= nil and itemType == DealItemTypes.AGREEMENTS then
            local okSub, subType = SafeMethod(item, "GetSubType")
            return "agreement_" .. tostring(subType), numAmount, numDuration
        elseif DealItemTypes.GREATWORKS ~= nil and itemType == DealItemTypes.GREATWORKS then
            return "great_work", numAmount, numDuration
        elseif DealItemTypes.CITIES ~= nil and itemType == DealItemTypes.CITIES then
            return "city", numAmount, numDuration
        end
    end
    return "item_" .. tostring(itemType), numAmount, numDuration
end

local function ExtractDealSummary(deal, localPlayerID, otherPlayerID, dealId, direction)
    if deal == nil then
        return nil
    end
    local give = {}
    local receive = {}
    local durations = {}
    local itemCount = 0

    local function ProcessItem(item)
        if item == nil then
            return
        end
        local key, amount, duration = DealItemKey(item)
        if key == nil or amount == nil or amount == 0 then
            return
        end
        local okFrom, fromID = SafeMethod(item, "GetFromPlayerID")
        if not okFrom or fromID == nil then
            return
        end
        itemCount = itemCount + 1
        local bucket = (fromID == localPlayerID) and give or receive
        bucket[key] = (bucket[key] or 0) + amount
        if duration ~= nil and duration > 0 then
            durations[key] = duration
        end
    end

    local iterated = false
    if type(deal.Items) == "function" then
        local ok = pcall(function()
            for item in deal:Items() do
                ProcessItem(item)
            end
        end)
        if ok then
            iterated = true
        end
    end
    if not iterated and type(deal.GetItems) == "function" then
        local ok, items = SafeMethod(deal, "GetItems")
        if ok and type(items) == "table" then
            for _, item in ipairs(items) do
                ProcessItem(item)
            end
        end
    end

    if itemCount == 0 then
        return nil
    end

    local hasGive = next(give) ~= nil
    local hasReceive = next(receive) ~= nil
    local summary = {
        id = dealId,
        partner_id = otherPlayerID,
        partner = PlayerDisplayName(otherPlayerID),
        give = hasGive and give or EmptyObject(),
        receive = hasReceive and receive or EmptyObject(),
    }
    if direction ~= nil then
        summary.direction = direction
    end
    if next(durations) ~= nil then
        summary.durations = durations
    end
    return summary
end

local function InspectWorkingDeal(localPlayerID, otherPlayerID)
    if DealManager == nil or DealDirection == nil or type(DealManager.GetWorkingDeal) ~= "function" then
        return nil, nil
    end
    local directions = {
        {code = DealDirection.OUTGOING, name = "outgoing"},
        {code = DealDirection.INCOMING, name = "incoming"},
    }
    for i = 1, #directions do
        local dir = directions[i]
        if dir.code ~= nil then
            local ok, deal = SafeCall(DealManager.GetWorkingDeal, dir.code, localPlayerID, otherPlayerID)
            if ok and deal ~= nil then
                local existing = openQuotesByPartner[otherPlayerID]
                local dealId = existing and existing.id or nil
                if dealId == nil then
                    dealQuoteCounter = dealQuoteCounter + 1
                    dealId = string.format("quote-%d-%d-%d", Game.GetCurrentGameTurn(), otherPlayerID, dealQuoteCounter)
                end
                local summary = ExtractDealSummary(deal, localPlayerID, otherPlayerID, dealId, dir.name)
                if summary ~= nil then
                    return summary, EncodeJson({
                        partner_id = summary.partner_id,
                        give = summary.give,
                        receive = summary.receive,
                        direction = summary.direction,
                    })
                end
            end
        end
    end
    return nil, nil
end

local function ComputeResourceCostDelta(prevGold, currGold, prevStrategic, currStrategic)
    local cost = {}
    local hasCost = false
    if prevGold ~= nil and currGold ~= nil and prevGold.treasury ~= nil and currGold.treasury ~= nil then
        local spent = CleanNumber(prevGold.treasury - currGold.treasury)
        if spent ~= nil and spent > 0 then
            cost.gold = spent
            hasCost = true
        end
    end
    if type(prevStrategic) == "table" and type(currStrategic) == "table" then
        local stratSpent = {}
        for key, prevEntry in pairs(prevStrategic) do
            if type(key) == "string" and type(prevEntry) == "table" and prevEntry.stockpile ~= nil then
                local currEntry = currStrategic[key]
                local currStock = (type(currEntry) == "table" and currEntry.stockpile) or 0
                local diff = CleanNumber(prevEntry.stockpile - currStock)
                if diff ~= nil and diff > 0 then
                    stratSpent[key] = diff
                end
            end
        end
        if next(stratSpent) ~= nil then
            cost.strategic = stratSpent
            hasCost = true
        end
    end
    return hasCost and cost or nil
end

local function ComputeDealDeltaFallback(prevGold, currGold, prevStrategic, currStrategic, otherPlayerID, dealId)
    local give = {}
    local receive = {}
    if prevGold ~= nil and currGold ~= nil and prevGold.treasury ~= nil and currGold.treasury ~= nil then
        local diff = CleanNumber(currGold.treasury - prevGold.treasury)
        if diff ~= nil and diff > 0 then
            receive.gold = diff
        elseif diff ~= nil and diff < 0 then
            give.gold = -diff
        end
    end
    local keys = {}
    if type(prevStrategic) == "table" then
        for k, _ in pairs(prevStrategic) do
            if type(k) == "string" and k:sub(1, 9) == "RESOURCE_" then
                keys[k] = true
            end
        end
    end
    if type(currStrategic) == "table" then
        for k, _ in pairs(currStrategic) do
            if type(k) == "string" and k:sub(1, 9) == "RESOURCE_" then
                keys[k] = true
            end
        end
    end
    for k, _ in pairs(keys) do
        local prevAmt = (type(prevStrategic) == "table" and type(prevStrategic[k]) == "table" and prevStrategic[k].stockpile) or 0
        local currAmt = (type(currStrategic) == "table" and type(currStrategic[k]) == "table" and currStrategic[k].stockpile) or 0
        local diff = CleanNumber(currAmt - prevAmt)
        if diff ~= nil and diff > 0 then
            receive[k] = diff
        elseif diff ~= nil and diff < 0 then
            give[k] = -diff
        end
    end
    return {
        id = dealId,
        partner_id = otherPlayerID,
        partner = PlayerDisplayName(otherPlayerID),
        give = next(give) ~= nil and give or EmptyObject(),
        receive = next(receive) ~= nil and receive or EmptyObject(),
    }
end

local function UpdateCaches(cities, gold, strategic, tech, civic, envoys)
    if cities ~= nil then
        lastCitiesJson = EncodeJson(cities)
    end
    if gold ~= nil then
        lastGoldData = gold
        lastGoldJson = EncodeJson(gold)
    end
    if strategic ~= nil then
        lastStrategicData = strategic
        lastStrategicJson = EncodeJson(strategic)
    end
    if tech ~= nil then
        lastTechJson = EncodeJson(tech)
    end
    if civic ~= nil then
        lastCivicJson = EncodeJson(civic)
    end
    if envoys ~= nil then
        lastEnvoysJson = EncodeJson(envoys)
    end
end

local function WriteSnapshot(event, reason)
    local playerID = Game.GetLocalPlayer()
    local player = Players[playerID]
    if player == nil or playerID < 0 then
        return false
    end

    EnsureControlToken()
    local turn = Game.GetCurrentGameTurn()
    local ruleset = GameConfiguration.GetRuleSet() or ""
    local gameVersion = CollectGameVersion()
    local matchMeta = CollectMatchMeta(playerID)
    local units, unitUpgrades = BuildUnitsAndUpgrades(player, playerID)
    unitSnapshotTurn = turn
    observedUnitIDs = {}
    for _, unit in ipairs(units) do
        observedUnitIDs[unit.id] = true
    end
    local cities = BuildCitiesData(player)
    local gold = BuildGoldData(player)
    local strategic = BuildStrategicResourcesData(player)
    local tech = BuildTechData(player)
    local civic = BuildCivicData(player)
    local envoys = BuildEnvoysData(player, playerID)
    local visibility = BuildVisibilityData(player, playerID)

    UpdateCaches(cities, gold, strategic, tech, civic, envoys)
    sessionReady = true

    local core = {
        event = event,
        seq = NextSequence(),
        ruleset = ruleset,
        game_version = gameVersion,
        turn = turn,
        player = playerID,
        units = units,
        cities = cities,
        gold = gold,
        strategic_resources = strategic,
        control_token = controlToken,
    }
    if type(reason) == "string" and reason ~= "" then
        core.reason = reason
    end

    core.tech = tech
    core.civic = civic
    core.envoys = envoys
    core.unit_upgrades = unitUpgrades
    core.visibility = visibility
    local identityOK, saveIdentity = SafeMethod(Game, "GetProperty", "Civ6Advisor_SaveIdentity")
    if identityOK and type(saveIdentity) == "string" then
        core.save_identity = saveIdentity
    end
    core.match_meta = matchMeta
    core.game_modes = matchMeta.game_modes
    EmitPayload(core)
    return true
end

ExposedMembers.Civ6AdvisorRequestSnapshot = function(reason)
    return WriteSnapshot("snapshot", reason or "requested")
end

local function EmitResourcesDelta(playerID, fields)
    local payload = {
        event = "resources_updated",
        seq = NextSequence(),
        turn = Game.GetCurrentGameTurn(),
        player = playerID,
    }
    local any = false
    for k, v in pairs(fields) do
        if v ~= nil then
            payload[k] = v
            any = true
        end
    end
    if any then
        EmitPayload(payload)
    end
end

local function RefreshResourcesIfChanged(playerID, includeGold, includeStrategic, includeTech, includeCivic, includeEnvoys)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() then
        return
    end
    local player = Players[playerID]
    if player == nil then
        return
    end

    local changed = {}
    local any = false
    if includeGold then
        local gold = BuildGoldData(player)
        if gold ~= nil then
            local encoded = EncodeJson(gold)
            if encoded ~= lastGoldJson then
                lastGoldData = gold
                lastGoldJson = encoded
                changed.gold = gold
                any = true
            end
        end
    end
    if includeStrategic then
        local strategic = BuildStrategicResourcesData(player)
        if strategic ~= nil then
            local encoded = EncodeJson(strategic)
            if encoded ~= lastStrategicJson then
                lastStrategicData = strategic
                lastStrategicJson = encoded
                changed.strategic_resources = strategic
                any = true
            end
        end
    end
    if includeTech then
        local tech = BuildTechData(player)
        if tech ~= nil then
            local encoded = EncodeJson(tech)
            if encoded ~= lastTechJson then
                lastTechJson = encoded
                changed.tech = tech
                any = true
            end
        end
    end
    if includeCivic then
        local civic = BuildCivicData(player)
        if civic ~= nil then
            local encoded = EncodeJson(civic)
            if encoded ~= lastCivicJson then
                lastCivicJson = encoded
                changed.civic = civic
                any = true
            end
        end
    end
    if includeEnvoys then
        local envoys = BuildEnvoysData(player, playerID)
        if envoys ~= nil then
            local encoded = EncodeJson(envoys)
            if encoded ~= lastEnvoysJson then
                lastEnvoysJson = encoded
                changed.envoys = envoys
                any = true
            end
        end
    end

    if any then
        EmitResourcesDelta(playerID, changed)
    end
end

local function AddEventIfPresent(eventObj, handler)
    if eventObj ~= nil and type(eventObj.Add) == "function" then
        eventObj.Add(handler)
    end
end

AddEventIfPresent(Events.LoadGameViewStateDone, function()
    ResetControlToken()
    WriteSnapshot("loaded")
end)

AddEventIfPresent(Events.LocalPlayerTurnBegin, function()
    WriteSnapshot("turn")
end)

local function EmitUnitAdded(playerID, data)
    observedUnitIDs[data.id] = true
    EmitPayload({
        event = "unit_added",
        seq = NextSequence(),
        turn = unitSnapshotTurn,
        player = playerID,
        unit = data,
    })
end

AddEventIfPresent(Events.UnitMoveComplete, function(playerID, unitID)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() or unitSnapshotTurn ~= Game.GetCurrentGameTurn() then
        return
    end
    local player = Players[playerID]
    local unit = player and player:GetUnits():FindID(unitID) or nil
    if unit == nil then
        return
    end
    local data = BuildUnitData(playerID, unit)
    if not observedUnitIDs[unitID] then
        -- Production can resolve after the turn snapshot or before UnitAddedToMap can find the unit.
        EmitUnitAdded(playerID, data)
    else
        EmitPayload({
            event = "unit_moved",
            seq = NextSequence(),
            turn = unitSnapshotTurn,
            player = playerID,
            unit = data,
        })
    end
end)

AddEventIfPresent(Events.UnitUpgraded, function(playerID, unitID)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() or unitSnapshotTurn ~= Game.GetCurrentGameTurn() then
        return
    end
    local player = Players[playerID]
    if player == nil then
        return
    end
    local unit = player:GetUnits():FindID(unitID)
    if unit == nil and UnitManager ~= nil and type(UnitManager.GetUnit) == "function" then
        local ok, found = SafeCall(UnitManager.GetUnit, playerID, unitID)
        if ok then
            unit = found
        end
    end
    if unit == nil then
        return
    end

    local prevGold = lastGoldData
    local prevStrategic = lastStrategicData
    local currGold = BuildGoldData(player)
    local currStrategic = BuildStrategicResourcesData(player)
    local cost = ComputeResourceCostDelta(prevGold, currGold, prevStrategic, currStrategic)
    UpdateCaches(nil, currGold, currStrategic, nil, nil, nil)

    local data = BuildUnitData(playerID, unit)
    if not observedUnitIDs[unitID] then
        EmitUnitAdded(playerID, data)
    end
    local payload = {
        event = "unit_upgraded",
        seq = NextSequence(),
        turn = unitSnapshotTurn,
        player = playerID,
        unit = data,
        gold = currGold,
        strategic_resources = currStrategic,
    }
    if cost ~= nil then
        payload.cost = cost
    end
    EmitPayload(payload)
end)

AddEventIfPresent(Events.UnitAddedToMap, function(playerID, unitID)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() or unitSnapshotTurn ~= Game.GetCurrentGameTurn() then
        return
    end
    local player = Players[playerID]
    local unit = player and player:GetUnits():FindID(unitID) or nil
    if unit ~= nil and not observedUnitIDs[unitID] then
        EmitUnitAdded(playerID, BuildUnitData(playerID, unit))
    end
end)

AddEventIfPresent(Events.UnitRemovedFromMap, function(playerID, unitID)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() or unitSnapshotTurn ~= Game.GetCurrentGameTurn() then
        return
    end
    observedUnitIDs[unitID] = nil
    EmitPayload({
        event = "unit_removed",
        seq = NextSequence(),
        turn = unitSnapshotTurn,
        player = playerID,
        unit_id = unitID,
    })
end)

local function OnCityChanged(playerID)
    if not sessionReady or playerID ~= Game.GetLocalPlayer() then
        return
    end
    local player = Players[playerID]
    if player == nil then
        return
    end
    local cities = BuildCitiesData(player)
    local encoded = EncodeJson(cities)
    if encoded ~= lastCitiesJson then
        lastCitiesJson = encoded
        EmitPayload({
            event = "cities_updated",
            seq = NextSequence(),
            turn = Game.GetCurrentGameTurn(),
            player = playerID,
            cities = cities,
        })
    end
end

AddEventIfPresent(Events.CityProductionChanged, OnCityChanged)
AddEventIfPresent(Events.CityAddedToMap, OnCityChanged)
AddEventIfPresent(Events.CityRemovedFromMap, OnCityChanged)

AddEventIfPresent(Events.TreasuryChanged, function(playerID)
    RefreshResourcesIfChanged(playerID, true, false, false, false, false)
end)

AddEventIfPresent(Events.PlayerResourceChanged, function(playerID)
    RefreshResourcesIfChanged(playerID, false, true, false, false, false)
end)

local function OnTechChanged(playerID)
    RefreshResourcesIfChanged(playerID, false, true, true, false, false)
end

AddEventIfPresent(Events.ResearchChanged, OnTechChanged)
AddEventIfPresent(Events.ResearchCompleted, OnTechChanged)

local function OnCivicChanged(playerID)
    RefreshResourcesIfChanged(playerID, false, false, false, true, false)
end

AddEventIfPresent(Events.CivicChanged, OnCivicChanged)
AddEventIfPresent(Events.CivicCompleted, OnCivicChanged)
AddEventIfPresent(Events.GovernmentChanged, OnCivicChanged)
AddEventIfPresent(Events.GovernmentPolicyChanged, OnCivicChanged)

local function OnInfluenceChanged(playerID)
    local targetPlayer = playerID
    if targetPlayer == nil or targetPlayer ~= Game.GetLocalPlayer() then
        targetPlayer = Game.GetLocalPlayer()
    end
    RefreshResourcesIfChanged(targetPlayer, false, false, false, false, true)
end

AddEventIfPresent(Events.InfluenceGiven, OnInfluenceChanged)
AddEventIfPresent(Events.InfluenceChanged, OnInfluenceChanged)

local function CheckDealQuoteWithPartner(localPlayerID, otherPlayerID)
    if not sessionReady or otherPlayerID == nil or otherPlayerID == localPlayerID or otherPlayerID < 0 then
        return
    end
    local summary, signature = InspectWorkingDeal(localPlayerID, otherPlayerID)
    if summary ~= nil and signature ~= lastWorkingDeals[otherPlayerID] then
        lastWorkingDeals[otherPlayerID] = signature
        openQuotesByPartner[otherPlayerID] = summary
        EmitPayload({
            event = "deal_quoted",
            seq = NextSequence(),
            turn = Game.GetCurrentGameTurn(),
            player = localPlayerID,
            deal = summary,
        })
    end
end

AddEventIfPresent(Events.DiplomacyStatement, function(player1ID, player2ID)
    if not sessionReady then
        return
    end
    local localID = Game.GetLocalPlayer()
    local otherID = nil
    if player1ID == localID then
        otherID = player2ID
    elseif player2ID == localID then
        otherID = player1ID
    end
    if otherID ~= nil then
        CheckDealQuoteWithPartner(localID, otherID)
    end
end)

AddEventIfPresent(Events.DealChanged, function(player1ID, player2ID)
    if not sessionReady then
        return
    end
    local localID = Game.GetLocalPlayer()
    local otherID = nil
    if player1ID == localID then
        otherID = player2ID
    elseif player2ID == localID then
        otherID = player1ID
    end
    if otherID ~= nil then
        CheckDealQuoteWithPartner(localID, otherID)
    end
end)

AddEventIfPresent(Events.DiplomacyDealEnacted, function(player1ID, player2ID)
    if not sessionReady then
        return
    end
    local localID = Game.GetLocalPlayer()
    local otherID = nil
    if player1ID == localID then
        otherID = player2ID
    elseif player2ID == localID then
        otherID = player1ID
    else
        return
    end

    local player = Players[localID]
    if player == nil then
        return
    end

    local prevGold = lastGoldData
    local prevStrategic = lastStrategicData
    local currGold = BuildGoldData(player)
    local currStrategic = BuildStrategicResourcesData(player)
    UpdateCaches(nil, currGold, currStrategic, nil, nil, nil)

    local cached = openQuotesByPartner[otherID]
    local dealId = cached and cached.id or nil
    if dealId == nil then
        dealQuoteCounter = dealQuoteCounter + 1
        dealId = string.format("deal-%d-%d-%d", Game.GetCurrentGameTurn(), otherID, dealQuoteCounter)
    end

    local dealSummary = nil
    if DealManager ~= nil and type(DealManager.GetPlayerDeals) == "function" then
        local okDeals, deals = SafeCall(DealManager.GetPlayerDeals, localID, otherID)
        if okDeals and type(deals) == "table" and #deals > 0 then
            local latestDeal = deals[#deals]
            dealSummary = ExtractDealSummary(latestDeal, localID, otherID, dealId, "enacted")
        end
    end
    if dealSummary == nil and cached ~= nil then
        dealSummary = cached
    end
    if dealSummary == nil then
        dealSummary = ComputeDealDeltaFallback(prevGold, currGold, prevStrategic, currStrategic, otherID, dealId)
    end

    lastWorkingDeals[otherID] = nil
    openQuotesByPartner[otherID] = nil

    EmitPayload({
        event = "deal_settled",
        seq = NextSequence(),
        turn = Game.GetCurrentGameTurn(),
        player = localID,
        deal = dealSummary,
        gold = currGold,
        strategic_resources = currStrategic,
    })
end)

AddEventIfPresent(Events.DiplomacySessionClosed, function()
    if not sessionReady then
        return
    end
    local localID = Game.GetLocalPlayer()
    local toClose = {}
    for otherID, quote in pairs(openQuotesByPartner) do
        local stillOpen = false
        if DiplomacyManager ~= nil and type(DiplomacyManager.FindOpenSessionID) == "function" then
            local okSess, sessID = SafeCall(DiplomacyManager.FindOpenSessionID, localID, otherID)
            if okSess and type(sessID) == "number" and sessID >= 0 then
                stillOpen = true
            end
        end
        if not stillOpen then
            toClose[#toClose + 1] = {otherID = otherID, quote = quote}
        end
    end
    for i = 1, #toClose do
        local item = toClose[i]
        openQuotesByPartner[item.otherID] = nil
        lastWorkingDeals[item.otherID] = nil
        EmitPayload({
            event = "deal_cancelled",
            seq = NextSequence(),
            turn = Game.GetCurrentGameTurn(),
            player = localID,
            deal = {
                id = item.quote.id,
                partner_id = item.otherID,
                partner = item.quote.partner,
            },
        })
    end
end)
