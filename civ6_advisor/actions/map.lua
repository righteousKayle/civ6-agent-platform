-- Capture a compact 2D Strategic View snapshot of all revealed tiles, cities, and visible units.
local function inspectMap()
    local vis = PlayersVisibility and PlayersVisibility[me]
    if not vis or not Map or not Map.GetGridSize or not Map.GetPlotCount then
        return "error|Map or visibility API unavailable"
    end

    local width, height = Map.GetGridSize()
    local wrapX = (Map.IsWrapX and Map.IsWrapX()) and "1" or "0"

    local function cleanTok(v)
        local s = tostring(v or "")
        if Locale and Locale.Lookup and s:match("^LOC_") then
            local okL, looked = pcall(Locale.Lookup, s)
            if okL and looked and looked ~= "" then s = looked end
        end
        return (s:gsub("[|;,:~\r\n]", " "))
    end

    local function safeNum(fn, obj, ...)
        if not obj or not fn then return 0 end
        local okN, val = pcall(fn, obj, ...)
        if okN and type(val) == "number" and val == val then
            return math.floor(val + 0.5)
        end
        return 0
    end

    local function colorToHex(packed)
        if type(packed) ~= "number" then return "" end
        if UI and UI.GetColorValues then
            local okC, r, g, b = pcall(UI.GetColorValues, packed)
            if okC and type(r) == "number" and type(g) == "number" and type(b) == "number" then
                if r <= 1 and g <= 1 and b <= 1 then
                    r, g, b = math.floor(r * 255 + 0.5), math.floor(g * 255 + 0.5), math.floor(b * 255 + 0.5)
                else
                    r, g, b = math.floor(r + 0.5), math.floor(g + 0.5), math.floor(b + 0.5)
                end
                r = math.max(0, math.min(255, r))
                g = math.max(0, math.min(255, g))
                b = math.max(0, math.min(255, b))
                return string.format("#%02X%02X%02X", r, g, b)
            end
        end
        return ""
    end

    -- Short terrain codes
    local TERRAIN_MAP = {
        TERRAIN_GRASS = "g",
        TERRAIN_GRASS_HILLS = "gh",
        TERRAIN_GRASS_MOUNTAIN = "gm",
        TERRAIN_PLAINS = "p",
        TERRAIN_PLAINS_HILLS = "ph",
        TERRAIN_PLAINS_MOUNTAIN = "pm",
        TERRAIN_DESERT = "d",
        TERRAIN_DESERT_HILLS = "dh",
        TERRAIN_DESERT_MOUNTAIN = "dm",
        TERRAIN_TUNDRA = "t",
        TERRAIN_TUNDRA_HILLS = "th",
        TERRAIN_TUNDRA_MOUNTAIN = "tm",
        TERRAIN_SNOW = "s",
        TERRAIN_SNOW_HILLS = "sh",
        TERRAIN_SNOW_MOUNTAIN = "sm",
        TERRAIN_COAST = "c",
        TERRAIN_OCEAN = "o",
    }

    local FEATURE_MAP = {
        FEATURE_FOREST = "for",
        FEATURE_JUNGLE = "jun",
        FEATURE_MARSH = "mar",
        FEATURE_FLOODPLAINS = "fp",
        FEATURE_FLOODPLAINS_GRASSLAND = "fp",
        FEATURE_FLOODPLAINS_PLAINS = "fp",
        FEATURE_OASIS = "oas",
        FEATURE_REEF = "ree",
        FEATURE_ICE = "ice",
        FEATURE_GEOTHERMAL_FISSURE = "geo",
        FEATURE_VOLCANO = "vol",
        FEATURE_VOLCANIC_SOIL = "vso",
    }

    local terrainByIdx = {}
    if GameInfo and GameInfo.Terrains then
        for row in GameInfo.Terrains() do
            terrainByIdx[row.Index] = TERRAIN_MAP[row.TerrainType] or row.TerrainType
        end
    end

    local featureByIdx = {}
    if GameInfo and GameInfo.Features then
        for row in GameInfo.Features() do
            if row.NaturalWonder == true or row.NaturalWonder == 1 then
                featureByIdx[row.Index] = "nw:" .. tostring(row.FeatureType)
            else
                featureByIdx[row.Index] = FEATURE_MAP[row.FeatureType] or ""
            end
        end
    end

    local resByIdx = {}
    local resObj = player.GetResources and player:GetResources() or nil
    local techs = player.GetTechs and player:GetTechs() or nil
    if GameInfo and GameInfo.Resources then
        for row in GameInfo.Resources() do
            local visible = false
            if resObj and resObj.IsResourceVisible then
                local okV, v = pcall(resObj.IsResourceVisible, resObj, row.Index)
                visible = okV and v == true
            elseif not row.PrereqTech or row.PrereqTech == "" then
                visible = true
            elseif techs and GameInfo.Technologies then
                local tr = GameInfo.Technologies[row.PrereqTech]
                visible = tr ~= nil and techs:HasTech(tr.Index)
            end
            if visible then
                local cls = "B"
                if row.ResourceClassType == "RESOURCECLASS_STRATEGIC" then cls = "S"
                elseif row.ResourceClassType == "RESOURCECLASS_LUXURY" then cls = "L" end
                resByIdx[row.Index] = tostring(row.ResourceType) .. ":" .. cls
            end
        end
    end

    local impByIdx = {}
    if GameInfo and GameInfo.Improvements then
        for row in GameInfo.Improvements() do
            impByIdx[row.Index] = tostring(row.ImprovementType)
        end
    end

    local distByIdx = {}
    if GameInfo and GameInfo.Districts then
        for row in GameInfo.Districts() do
            distByIdx[row.Index] = tostring(row.DistrictType)
        end
    end

    local bldByIdx = {}
    if GameInfo and GameInfo.Buildings then
        for row in GameInfo.Buildings() do
            if row.IsWonder == true or row.IsWonder == 1 then
                bldByIdx[row.Index] = tostring(row.BuildingType)
            end
        end
    end

    -- Collect player metadata
    local dip = player.GetDiplomacy and player:GetDiplomacy() or nil
    local playersList = {}
    local playerSeen = {}
    local function addPlayer(oid)
        if playerSeen[oid] then return end
        playerSeen[oid] = true
        local other = Players and Players[oid] or nil
        if not other then return end
        local cfg = PlayerConfigurations and PlayerConfigurations[oid] or nil
        local isMajor = other.IsMajor and other:IsMajor()
        local isBarb = other.IsBarbarian and other:IsBarbarian()
        local kind = "city_state"
        local relation = "neutral"
        local category = ""
        local name = ""
        local leader = ""

        if oid == me then
            kind = "me"
            relation = "me"
            name = cfg and cfg.GetCivilizationShortDescription and cleanTok(cfg:GetCivilizationShortDescription()) or "我方"
            leader = cfg and cfg.GetLeaderName and cleanTok(cfg:GetLeaderName()) or ""
        elseif isBarb or oid == 63 then
            kind = "barbarian"
            relation = "barbarian"
            name = "蛮族"
        elseif oid == 62 then
            kind = "free_city"
            relation = "war"
            name = "自由城市"
        elseif isMajor then
            kind = "major"
            name = cfg and cfg.GetCivilizationShortDescription and cleanTok(cfg:GetCivilizationShortDescription()) or ("文明#" .. oid)
            leader = cfg and cfg.GetLeaderName and cleanTok(cfg:GetLeaderName()) or ""
            local atWar = dip and dip.IsAtWarWith and dip:IsAtWarWith(oid)
            local isFriend = false
            if other.GetDiplomaticAI and GameInfo.DiplomaticStates then
                local okAi, ai = pcall(other.GetDiplomaticAI, other)
                if okAi and ai and ai.GetDiplomaticStateIndex then
                    local okS, s = pcall(ai.GetDiplomaticStateIndex, ai, me)
                    local stRow = okS and s ~= nil and GameInfo.DiplomaticStates[s] or nil
                    if stRow and (stRow.StateType == "DIPLO_STATE_DECLARED_FRIEND" or stRow.StateType == "DIPLO_STATE_ALLIED") then
                        isFriend = true
                    end
                end
            end
            if not isFriend and dip and dip.HasDeclaredFriendship then
                local okF, f = pcall(dip.HasDeclaredFriendship, dip, oid)
                isFriend = okF and f == true
            end
            if not isFriend and dip and dip.HasAllied then
                local okA, a = pcall(dip.HasAllied, dip, oid)
                isFriend = okA and a == true
            end
            relation = atWar and "war" or (isFriend and "friend" or "neutral")
        else
            kind = "city_state"
            name = cfg and cfg.GetCivilizationShortDescription and cleanTok(cfg:GetCivilizationShortDescription()) or ("城邦#" .. oid)
            local ltype = cfg and cfg.GetLeaderTypeName and cfg:GetLeaderTypeName() or ""
            local lrow = ltype ~= "" and GameInfo.Leaders and GameInfo.Leaders[ltype] or nil
            local inh = lrow and lrow.InheritFrom or ""
            if inh:find("SCIENTIFIC") then category = "scientific"
            elseif inh:find("CULTURAL") then category = "cultural"
            elseif inh:find("INDUSTRIAL") then category = "industrial"
            elseif inh:find("MILITARISTIC") then category = "militaristic"
            elseif inh:find("RELIGIOUS") then category = "religious"
            elseif inh:find("TRADE") then category = "trade"
            else category = "minor" end
            local atWar = dip and dip.IsAtWarWith and dip:IsAtWarWith(oid)
            local oInf = other.GetInfluence and other:GetInfluence() or nil
            local isSuz = oInf and oInf.GetSuzerain and oInf:GetSuzerain() == me
            relation = atWar and "war" or (isSuz and "suzerain" or "neutral")
        end

        local primaryHex, secondaryHex = "", ""
        if UI and UI.GetPlayerColors then
            local okCol, pCol, sCol = pcall(UI.GetPlayerColors, oid)
            if okCol then
                primaryHex = colorToHex(pCol)
                secondaryHex = colorToHex(sCol)
            end
        end

        table.insert(playersList, table.concat({
            oid, kind, relation, category, name, leader, primaryHex, secondaryHex
        }, ","))
    end

    addPlayer(me)

    -- Collect revealed tiles
    local tilesList = {}
    local plotCount = Map.GetPlotCount()
    local yFood = YieldTypes and YieldTypes.FOOD or 0
    local yProd = YieldTypes and YieldTypes.PRODUCTION or 1
    local yGold = YieldTypes and YieldTypes.GOLD or 2
    local ySci = YieldTypes and YieldTypes.SCIENCE or 3
    local yCul = YieldTypes and YieldTypes.CULTURE or 4
    local yFaith = YieldTypes and YieldTypes.FAITH or 5

    for idx = 0, plotCount - 1 do
        local plot = Map.GetPlotByIndex(idx)
        if plot then
            local px, py = plot:GetX(), plot:GetY()
            local okRev, revealed = pcall(vis.IsRevealed, vis, px, py)
            if okRev and revealed then
                local okVis, visibleNow = pcall(vis.IsVisible, vis, px, py)
                local vFlag = (okVis and visibleNow) and "2" or "1"

                local tIdx = plot.GetTerrainType and plot:GetTerrainType() or -1
                local terr = terrainByIdx[tIdx] or "g"

                local fIdx = plot.GetFeatureType and plot:GetFeatureType() or -1
                local feat = (fIdx >= 0 and featureByIdx[fIdx]) or ""

                local riv = 0
                if plot.IsWOfRiver and plot:IsWOfRiver() then riv = riv + 1 end
                if plot.IsNWOfRiver and plot:IsNWOfRiver() then riv = riv + 2 end
                if plot.IsNEOfRiver and plot:IsNEOfRiver() then riv = riv + 4 end

                local owner = plot.GetOwner and plot:GetOwner() or -1
                local ownStr = ""
                if type(owner) == "number" and owner >= 0 then
                    ownStr = tostring(owner)
                    addPlayer(owner)
                end

                local rIdx = plot.GetResourceType and plot:GetResourceType() or -1
                local resStr = (rIdx >= 0 and resByIdx[rIdx]) or ""

                local iIdx = plot.GetImprovementType and plot:GetImprovementType() or -1
                local impStr = (iIdx >= 0 and impByIdx[iIdx]) or ""
                if impStr ~= "" and plot.IsImprovementPillaged and plot:IsImprovementPillaged() then
                    impStr = impStr .. "!"
                end

                local dIdx = plot.GetDistrictType and plot:GetDistrictType() or -1
                local distStr = (dIdx >= 0 and distByIdx[dIdx]) or ""

                local wIdx = plot.GetWonderType and plot:GetWonderType() or -1
                local wondStr = (wIdx >= 0 and bldByIdx[wIdx]) or ""

                local routeType = plot.GetRouteType and plot:GetRouteType() or -1
                local routeStr = (type(routeType) == "number" and routeType >= 0) and tostring(routeType) or ""

                local fwStr = (plot.IsFreshWater and plot:IsFreshWater()) and "1" or ""

                local yldStr = ""
                if plot.GetYield then
                    local fY = safeNum(plot.GetYield, plot, yFood)
                    local pY = safeNum(plot.GetYield, plot, yProd)
                    local gY = safeNum(plot.GetYield, plot, yGold)
                    local sY = safeNum(plot.GetYield, plot, ySci)
                    local cY = safeNum(plot.GetYield, plot, yCul)
                    local aY = safeNum(plot.GetYield, plot, yFaith)
                    if fY ~= 0 or pY ~= 0 or gY ~= 0 or sY ~= 0 or cY ~= 0 or aY ~= 0 then
                        yldStr = fY .. "." .. pY .. "." .. gY .. "." .. sY .. "." .. cY .. "." .. aY
                    end
                end

                table.insert(tilesList, table.concat({
                    px, py, vFlag, terr, feat, riv > 0 and tostring(riv) or "",
                    ownStr, resStr, impStr, distStr, wondStr, routeStr, fwStr, yldStr
                }, ","))
            end
        end
    end

    -- Collect all revealed cities (own + foreign + city-states)
    local citiesList = {}
    if Players then
        for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
            local other = Players[oid]
            if other and other:IsAlive() and other.GetCities then
                for _, city in other:GetCities():Members() do
                    local cx, cy = city:GetX(), city:GetY()
                    local okRev, rev = pcall(vis.IsRevealed, vis, cx, cy)
                    if oid == me or (okRev and rev) then
                        addPlayer(oid)
                        local cname = cleanTok(city:GetName())
                        local pop = safeNum(city.GetPopulation, city)
                        local isCap = (city.IsOriginalCapital and city:IsOriginalCapital()) or (city.IsCapital and city:IsCapital())
                        local def = safeNum(city.GetDefenseStrength, city)
                        local hpPct = 100
                        local wallsPct = 0
                        pcall(function()
                            local plot = Map.GetPlot(cx, cy)
                            local dist = plot and CityManager and CityManager.GetDistrictAt and CityManager.GetDistrictAt(plot) or nil
                            if dist and DefenseTypes then
                                local maxG = safeNum(dist.GetMaxDamage, dist, DefenseTypes.DISTRICT_GARRISON)
                                local dmgG = safeNum(dist.GetDamage, dist, DefenseTypes.DISTRICT_GARRISON)
                                if maxG > 0 then hpPct = math.max(0, math.floor(((maxG - dmgG) / maxG) * 100 + 0.5)) end
                                local maxW = safeNum(dist.GetMaxDamage, dist, DefenseTypes.DISTRICT_OUTER)
                                local dmgW = safeNum(dist.GetDamage, dist, DefenseTypes.DISTRICT_OUTER)
                                if maxW > 0 then wallsPct = math.max(0, math.floor(((maxW - dmgW) / maxW) * 100 + 0.5)) end
                            end
                        end)
                        table.insert(citiesList, table.concat({
                            oid, city:GetID(), cname, cx, cy, pop, isCap and "1" or "0", def, hpPct, wallsPct
                        }, ","))
                    end
                end
            end
        end
    end

    -- Collect all visible units (own + foreign + barbarians + city-states)
    local unitsList = {}
    if Players then
        for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
            local other = Players[oid]
            if other and other:IsAlive() and other.GetUnits then
                for _, unit in other:GetUnits():Members() do
                    local ux, uy = unit:GetX(), unit:GetY()
                    local okVis = false
                    if oid == me then
                        okVis = true
                    else
                        local okV, v = pcall(function()
                            return vis:IsVisible(ux, uy) and vis:IsUnitVisible(unit) and not unit:IsDelayedDeath()
                        end)
                        okVis = okV and v == true
                    end
                    if okVis then
                        addPlayer(oid)
                        local uRow = GameInfo and GameInfo.Units and GameInfo.Units[unit:GetType()] or nil
                        local uType = uRow and uRow.UnitType or "UNIT_UNKNOWN"
                        local uName = uRow and cleanTok(uRow.Name) or uType
                        local form = "combat"
                        if uRow then
                            if uRow.FormationClass == "FORMATION_CLASS_CIVILIAN" then form = "civilian"
                            elseif uRow.FormationClass == "FORMATION_CLASS_SUPPORT" then form = "support"
                            elseif uRow.FormationClass == "FORMATION_CLASS_NAVAL" then form = "naval"
                            elseif uRow.FormationClass == "FORMATION_CLASS_AIR" then form = "air"
                            elseif uRow.PromotionClass == "PROMOTION_CLASS_RECON" then form = "recon"
                            elseif uRow.PromotionClass == "PROMOTION_CLASS_RANGED" or uRow.PromotionClass == "PROMOTION_CLASS_SIEGE" then form = "ranged"
                            elseif uRow.PromotionClass == "PROMOTION_CLASS_LIGHT_CAVALRY" or uRow.PromotionClass == "PROMOTION_CLASS_HEAVY_CAVALRY" then form = "cavalry"
                            end
                        end
                        local hp = math.max(0, 100 - safeNum(unit.GetDamage, unit))
                        local moves = safeNum(unit.GetMovesRemaining, unit)
                        table.insert(unitsList, table.concat({
                            oid, unit:GetID(), uType, uName, ux, uy, hp, moves, form
                        }, ","))
                    end
                end
            end
        end
    end

    return table.concat({
        "map",
        tostring(width),
        tostring(height),
        wrapX,
        tostring(me),
        table.concat(playersList, ";"),
        table.concat(tilesList, ";"),
        table.concat(citiesList, ";"),
        table.concat(unitsList, ";"),
    }, "|")
end
local ok, result = pcall(inspectMap)
if ok then respond(result) else respond("error|" .. tostring(result)) end
