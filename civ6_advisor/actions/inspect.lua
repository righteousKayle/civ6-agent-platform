-- Sample each objective city-site category independently. Every selected tile
-- still passes the same native movement precheck and total inspection budget.
local function sampleSettlerSites(preCandidates, width, canMove)
    local function byDistance(a, b)
        if a.distance ~= b.distance then return a.distance < b.distance end
        if a.x ~= b.x then return a.x < b.x end
        return a.y < b.y
    end
    table.sort(preCandidates, byDistance)
    local buckets = { {}, {}, {}, {}, {}, {}, {}, {}, {}, {} }
    for _, s in ipairs(preCandidates) do
        table.insert(buckets[1], s)
        if s.water then table.insert(buckets[2], s) end
        if s.coastal and not s.water then table.insert(buckets[3], s) end
        -- Keep adjacent, second-ring and third-ring wonders in distinct
        -- categories so closer third-ring sites cannot exhaust this sample.
        if s.nwRing1 > 0 then
            table.insert(buckets[4], s)
        elseif s.nwCount > 0 then
            table.insert(buckets[5], s)
        elseif s.nwRing3 > 0 then
            table.insert(buckets[6], s)
        end
        if #s.luxuries > 0 then table.insert(buckets[7], s) end
        if #s.strategics > 0 then table.insert(buckets[8], s) end
        if s.plainsHill then table.insert(buckets[9], s) end
        if s.adjCount > 0 then table.insert(buckets[10], s) end
    end
    local bucketIdx = {}
    for b = 1, #buckets do bucketIdx[b] = 1 end
    local sites, tried = {}, {}
    local checked = 0
    while #sites < 20 and checked < 40 do
        local progressed = false
        for b = 1, #buckets do
            if #sites >= 20 or checked >= 40 then break end
            local list = buckets[b]
            while bucketIdx[b] <= #list do
                local s = list[bucketIdx[b]]
                bucketIdx[b] = bucketIdx[b] + 1
                local key = s.y * width + s.x
                if not tried[key] then
                    tried[key] = true
                    checked = checked + 1
                    progressed = true
                    if canMove(s) then table.insert(sites, s) end
                    break
                end
            end
        end
        if not progressed then break end
    end
    table.sort(sites, byDistance)
    return sites
end

local function inspect()
    local blocking = "UNKNOWN"
    if NotificationManager and NotificationManager.GetFirstEndTurnBlocking then
        local id = NotificationManager.GetFirstEndTurnBlocking(me)
        if id ~= nil then
            blocking = tostring(id)
            for name, value in pairs(EndTurnBlockingTypes or {}) do
                if value == id then blocking = name; break end
            end
        end
    end
    local winner, victory = Game.GetWinningTeam()
    local finished = (type(winner) == "number" and winner >= 0 and victory ~= nil and victory ~= -1 and victory ~= "") or not player:IsAlive()
    local techs, culture = player:GetTechs(), player:GetCulture()
    local tech = GameInfo.Technologies[techs:GetResearchingTech()]
    local civic = GameInfo.Civics[culture:GetProgressingCivic()]
    local research, civics, units, cities, policies, production, availablePolicies = {}, {}, {}, {}, {}, {}, {}
    local buildOptionRows = {}
    for row in GameInfo.Technologies() do
        if techs:CanResearch(row.Index) then table.insert(research, row.TechnologyType) end
    end
    for row in GameInfo.Civics() do
        if culture:CanProgress(row.Index) then table.insert(civics, row.CivicType) end
    end
    for _, unit in player:GetUnits():Members() do
        local row = GameInfo.Units[unit:GetType()]
        local activity = UnitManager.GetActivityType(unit) or -1
        table.insert(units, table.concat({unit:GetID(), row.UnitType, unit:GetX(), unit:GetY(),
            unit:GetMovesRemaining(), unit:GetDamage(), activity}, ","))
    end
    local function queueItemStats(queue, row, kind)
        local cost, prog = "", ""
        if not queue or not row then return cost, prog end
        local function numOf(fn, ...)
            if type(fn) ~= "function" then return "" end
            local ok, v = pcall(fn, ...)
            if ok and type(v) == "number" and v == v and v >= 0 and v < math.huge then
                return tostring(math.floor(v * 100 + 0.5) / 100)
            end
            return ""
        end
        local costMethod = kind == "unit" and "GetUnitCost"
            or kind == "building" and "GetBuildingCost"
            or kind == "district" and "GetDistrictCost"
            or kind == "project" and "GetProjectCost"
            or nil
        local progMethod = kind == "unit" and "GetUnitProgress"
            or kind == "building" and "GetBuildingProgress"
            or kind == "district" and "GetDistrictProgress"
            or kind == "project" and "GetProjectProgress"
            or nil
        if costMethod and row.Index ~= nil then cost = numOf(queue[costMethod], queue, row.Index) end
        if cost == "" and costMethod and row.Hash ~= nil then cost = numOf(queue[costMethod], queue, row.Hash) end
        if cost == "" and row.Hash ~= nil then cost = numOf(queue.GetProductionCost, queue, row.Hash) end
        if progMethod and row.Index ~= nil then prog = numOf(queue[progMethod], queue, row.Index) end
        if prog == "" and progMethod and row.Hash ~= nil then prog = numOf(queue[progMethod], queue, row.Hash) end
        if prog == "" and progMethod then prog = numOf(queue[progMethod], queue) end
        if prog == "" and row.Hash ~= nil then prog = numOf(queue.GetProductionProgress, queue, row.Hash) end
        return cost, prog
    end
    for _, city in player:GetCities():Members() do
        local queue = city:GetBuildQueue()
        local current = queue:GetCurrentProductionTypeHash() or 0
        local item = current ~= 0 and (GameInfo.Units[current] or GameInfo.Buildings[current] or GameInfo.Districts[current]
            or GameInfo.Projects[current]) or nil
        local itemType = item and (item.UnitType or item.BuildingType or item.DistrictType or item.ProjectType) or "-"
        table.insert(cities, table.concat({city:GetID(), city:GetX(), city:GetY(), city:GetPopulation(),
            current, itemType}, ","))
        local candidates = {city:GetID()}
        for _, pair in ipairs({
            {GameInfo.Units, "UnitType", "PARAM_UNIT_TYPE", "unit"},
            {GameInfo.Buildings, "BuildingType", "PARAM_BUILDING_TYPE", "building"},
            {GameInfo.Projects, "ProjectType", "PARAM_PROJECT_TYPE", "project"},
        }) do
            local paramKey = CityOperationTypes and CityOperationTypes[pair[3]]
            for row in pair[1]() do
                if row.IsWonder ~= true and row.IsWonder ~= 1 and row.Hash ~= current and queue:CanProduce(row.Hash, true) then
                    local okOp = true
                    if paramKey and CityManager and CityManager.CanStartOperation then
                        local params = {[paramKey] = row.Hash}
                        local okCall, allowed = pcall(CityManager.CanStartOperation, city, CityOperationTypes.BUILD, params, true)
                        if okCall then okOp = allowed == true end
                    end
                    if okOp then
                        table.insert(candidates, row[pair[2]])
                        -- Preserve costs only for operations already proven legal by the existing checks.
                        pcall(function()
                            local okT, turnsVal = pcall(queue.GetTurnsLeft, queue, row.Hash)
                            local turnsStr = okT and type(turnsVal) == "number" and turnsVal >= 0 and turnsVal < math.huge and tostring(turnsVal) or ""
                            local costStr, progStr = queueItemStats(queue, row, pair[4])
                            table.insert(buildOptionRows, table.concat({city:GetID(), row[pair[2]],
                                turnsStr, costStr, progStr}, ","))
                        end)
                    end
                end
            end
        end
        if #candidates > 1 then
            table.insert(production, table.concat(candidates, ","))
        end
    end
    if culture.GetSlotPolicy then
        for slot = 0, culture:GetNumPolicySlots() - 1 do
            local policy = GameInfo.Policies[culture:GetSlotPolicy(slot)]
            table.insert(policies, policy and policy.PolicyType or "-")
            if not policy and culture.CanSlotPolicy then
                local candidates = {slot}
                for item in GameInfo.Policies() do
                    if culture:CanSlotPolicy(item.Index, slot) then table.insert(candidates, item.PolicyType) end
                end
                table.insert(availablePolicies, table.concat(candidates, ","))
            end
        end
    end
    local dialog = pendingDialogue(me)
    local data = ""
    if dialog then
        data = table.concat({dialog.id, dialog.other, dialog.kind or "-", dialog.subtype or "-",
            dialog.serial, dialog.choices}, ",")
    elseif DiplomacyManager.FindOpenSessionID then
        -- An interaction may have opened before the observer was installed.
        for id = 0, GameDefines.MAX_PLAYERS - 1 do
            if id ~= me and Players[id] and player:GetDiplomacy():HasMet(id) then
                local sid = DiplomacyManager.FindOpenSessionID(me, id)
                if sid and sid >= 0 and DiplomacyManager.IsSessionIDOpen(sid) then
                    data = table.concat({sid, id, "UNKNOWN", "-", 0, ""}, ",")
                    break
                end
            end
        end
    end
    local function collectUnitActions(targetUnit)
        local acts = {}
        if not targetUnit then return acts end
        for _, entry in ipairs({{"skip_unit", "SKIP_TURN"},
                {"fortify_unit", "FORTIFY"}, {"alert_unit", "ALERT"}, {"heal_unit", "HEAL"},
                {"sleep_unit", "SLEEP"}, {"found_city", "FOUND_CITY"}}) do
            local operation = UnitOperationTypes[entry[2]]
            if not operation then
                local row = GameInfo.UnitOperations["UNITOPERATION_" .. entry[2]]
                operation = row and row.Hash
            end
            if operation then
                local okStart, canStart = pcall(UnitManager.CanStartOperation, targetUnit, operation, nil, {})
                if okStart and canStart then
                    table.insert(acts, entry[1])
                end
            end
        end
        for _, entry in ipairs({{"rush_wonder", "WONDER_PRODUCTION"}, {"rush_district", "DISTRICT_PRODUCTION"},
                {"activate_great_person", "ACTIVATE_GREAT_PERSON"}}) do
            local cmd = UnitCommandTypes and UnitCommandTypes[entry[2]]
            if not cmd and GameInfo.UnitCommands then
                local row = GameInfo.UnitCommands["UNITCOMMAND_" .. entry[2]]
                cmd = row and row.Hash
            end
            if cmd then
                local okCmd, canCmd = pcall(UnitManager.CanStartCommand, targetUnit, cmd, {}, true)
                if okCmd and canCmd then
                    table.insert(acts, entry[1])
                end
            end
        end
        local okCh, charges = pcall(targetUnit.GetBuildCharges, targetUnit)
        if okCh and type(charges) == "number" and charges > 0 then
            local ux, uy = targetUnit:GetX(), targetUnit:GetY()
            local xyParams = {}
            if UnitOperationTypes.PARAM_X ~= nil and UnitOperationTypes.PARAM_Y ~= nil then
                xyParams[UnitOperationTypes.PARAM_X] = ux
                xyParams[UnitOperationTypes.PARAM_Y] = uy
            end
            for _, entry in ipairs({{"remove_feature", "REMOVE_FEATURE"}, {"harvest_resource", "HARVEST_RESOURCE"}}) do
                local op = UnitOperationTypes[entry[2]]
                if not op and GameInfo.UnitOperations then
                    local row = GameInfo.UnitOperations["UNITOPERATION_" .. entry[2]]
                    op = row and row.Hash
                end
                if op then
                    local okOp, canOp = pcall(UnitManager.CanStartOperation, targetUnit, op, nil, xyParams)
                    if not (okOp and canOp) then
                        okOp, canOp = pcall(UnitManager.CanStartOperation, targetUnit, op, nil, {})
                    end
                    if okOp and canOp then
                        table.insert(acts, entry[1])
                    end
                end
            end
        end
        return acts
    end
    local readyUnit = player:GetUnits():GetFirstReadyUnit()
    local readyActions = collectUnitActions(readyUnit)
    local allUnitActions = {}
    local unitMoveRows = {}
    for _, unit in player:GetUnits():Members() do
        if (unit:GetMovesRemaining() or 0) > 0 then
            local acts = collectUnitActions(unit)
            table.insert(allUnitActions, tostring(unit:GetID()) .. ":" .. table.concat(acts, ","))
            -- Query the same native operation as move_unit, including this turn's remaining movement.
            if Map.GetGridSize and Map.GetPlotDistance and UnitOperationTypes.MOVE_TO then
                local okMoves, moves = pcall(function()
                    local available = {}
                    local width, height = Map.GetGridSize()
                    local wrap = Map.IsWrapX and Map.IsWrapX()
                    local ux, uy = unit:GetX(), unit:GetY()
                    for radius = 1, 3 do
                        if #available > 0 then break end
                        for dx = -radius, radius do
                            local x = ux + dx
                            if wrap then x = (x + width) % width end
                            for y = math.max(0, uy - radius), math.min(height - 1, uy + radius) do
                                if x >= 0 and x < width and Map.GetPlotDistance(ux, uy, x, y) == radius then
                                    local params = {[UnitOperationTypes.PARAM_X] = x, [UnitOperationTypes.PARAM_Y] = y}
                                    local canMove = UnitManager.CanStartOperation(unit, UnitOperationTypes.MOVE_TO, nil, params)
                                    if canMove and UnitManager.GetMoveToPath then
                                        local target = Map.GetPlot(x, y)
                                        if target and target.GetIndex then
                                            local okPath, path = pcall(UnitManager.GetMoveToPath, unit, target:GetIndex())
                                            if okPath and type(path) == "table" and #path == 0 then canMove = false end
                                        end
                                    end
                                    if canMove then
                                        table.insert(available, x .. ":" .. y)
                                    end
                                end
                            end
                        end
                    end
                    return table.concat(available, "/")
                end)
                if okMoves then table.insert(unitMoveRows, unit:GetID() .. "~" .. moves) end
            end
        end
    end
    local combatOK, combat, hostiles, attacks = pcall(inspectCombat, me, player)
    if not combatOK then
        combat, hostiles, attacks = tostring(combat):gsub("[|\r\n]", " "), "", ""
    end

    local function cleanStr(v)
        local s = tostring(v or "")
        if Locale and Locale.Lookup and s:match("^LOC_") then
            local okL, looked = pcall(Locale.Lookup, s)
            if okL and looked and looked ~= "" then s = looked end
        end
        return (s:gsub("[|;,\r\n]", " "))
    end

    local function safeNum(fn, obj, ...)
        if not obj or not fn then return 0 end
        local okN, val = pcall(fn, obj, ...)
        if okN and type(val) == "number" and val == val then
            return math.floor(val * 10 + 0.5) / 10
        end
        return 0
    end

    -- Empty fields travel through the wire as missing measurements.
    local function optionalNum(fn, obj, ...)
        if not fn then return "" end
        local ok, value = pcall(fn, obj, ...)
        if ok and type(value) == "number" and value == value and math.abs(value) < math.huge then
            return tostring(math.floor(value * 100 + 0.5) / 100)
        end
        return ""
    end
    local function cityGrowthValue(city, method)
        local ok, value = pcall(function()
            local growth = city:GetGrowth()
            return optionalNum(growth[method], growth)
        end)
        return ok and value or ""
    end

    local economyStr = ""
    local okEco, ecoVal = pcall(function()
        local treasury = player:GetTreasury()
        local goldBal = safeNum(treasury and treasury.GetGoldBalance, treasury)
        local goldYield = safeNum(treasury and treasury.GetGoldYield, treasury)
        local goldMaint = safeNum(treasury and treasury.GetTotalMaintenance, treasury)
        local goldNet = math.floor((goldYield - goldMaint) * 10 + 0.5) / 10
        local sciYield = safeNum(techs and techs.GetScienceYield, techs)
        local culYield = safeNum(culture and culture.GetCultureYield, culture)
        local rel = player.GetReligion and player:GetReligion() or nil
        local faithBal = safeNum(rel and rel.GetFaithBalance, rel)
        local faithYield = safeNum(rel and rel.GetFaithYield, rel)
        local resObj = player.GetResources and player:GetResources() or nil
        local ironRow = GameInfo.Resources and GameInfo.Resources["RESOURCE_IRON"] or nil
        local horseRow = GameInfo.Resources and GameInfo.Resources["RESOURCE_HORSES"] or nil
        local ironAmt = ironRow and safeNum(resObj and resObj.GetResourceAmount, resObj, ironRow.Index) or 0
        local ironPer = ironRow and safeNum(resObj and resObj.GetResourceAccumulationPerTurn, resObj, ironRow.Index) or 0
        local horseAmt = horseRow and safeNum(resObj and resObj.GetResourceAmount, resObj, horseRow.Index) or 0
        local horsePer = horseRow and safeNum(resObj and resObj.GetResourceAccumulationPerTurn, resObj, horseRow.Index) or 0
        local inf = player.GetInfluence and player:GetInfluence() or nil
        local envoysAvail = safeNum(inf and inf.GetTokensToGive, inf)
        local govIdx = culture and culture.GetCurrentGovernment and culture:GetCurrentGovernment() or -1
        local govRow = (govIdx and govIdx >= 0 and GameInfo.Governments) and GameInfo.Governments[govIdx] or nil
        local govName = govRow and cleanStr(govRow.Name or govRow.GovernmentType) or "酋邦制"
        local eraScore, goldenThreshold = "-", "-"
        if Game.GetEras then
            local okE, eras = pcall(Game.GetEras)
            if okE and eras and eras.GetPlayerCurrentScore then
                local okScore, score = pcall(eras.GetPlayerCurrentScore, eras, me)
                if okScore and type(score) == "number" then eraScore = score end
                local okThreshold, threshold = pcall(eras.GetPlayerGoldenAgeThreshold, eras, me)
                if okThreshold and type(threshold) == "number" and threshold > 0 then
                    goldenThreshold = threshold
                end
            end
        end
        return table.concat({
            goldBal, goldNet, sciYield, culYield, faithBal, faithYield,
            ironAmt, ironPer, horseAmt, horsePer, envoysAvail, govName, eraScore, goldenThreshold
        }, ",")
    end)
    if okEco and type(ecoVal) == "string" then economyStr = ecoVal end

    local cityStatesList, metCivsList, cityMetaList = {}, {}, {}
    pcall(function()
        local dip = player:GetDiplomacy()
        if not dip or not Players then return end
        for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
            local other = Players[oid]
            if oid ~= me and other and other:IsAlive() and dip:HasMet(oid) then
                local isMajor = other.IsMajor and other:IsMajor()
                local isBarb = other.IsBarbarian and other:IsBarbarian()
                local cfg = PlayerConfigurations and PlayerConfigurations[oid] or nil
                local atWar = dip.IsAtWarWith and dip:IsAtWarWith(oid) and "1" or "0"
                if not isMajor and not isBarb then
                    local cname = cfg and cfg.GetCivilizationShortDescription and cleanStr(cfg:GetCivilizationShortDescription()) or ("城邦#" .. oid)
                    local ltype = cfg and cfg.GetLeaderTypeName and cfg:GetLeaderTypeName() or ""
                    local lrow = ltype ~= "" and GameInfo.Leaders and GameInfo.Leaders[ltype] or nil
                    local inh = lrow and lrow.InheritFrom or ""
                    local cat = "minor"
                    if inh:find("SCIENTIFIC") then cat = "scientific"
                    elseif inh:find("CULTURAL") then cat = "cultural"
                    elseif inh:find("INDUSTRIAL") then cat = "industrial"
                    elseif inh:find("MILITARISTIC") then cat = "militaristic"
                    elseif inh:find("RELIGIOUS") then cat = "religious"
                    elseif inh:find("TRADE") then cat = "trade" end
                    local oInf = other.GetInfluence and other:GetInfluence() or nil
                    local sent = safeNum(oInf and oInf.GetTokensReceived, oInf, me)
                    local suz = (oInf and oInf.GetSuzerain and oInf:GetSuzerain() == me) and "1" or "0"
                    local civTypeName = cfg and cfg.GetCivilizationTypeName and cleanStr(cfg:GetCivilizationTypeName()) or ""
                    table.insert(cityStatesList, table.concat({oid, cname, cat, sent, suz, atWar, civTypeName}, ","))
                elseif isMajor then
                    local cname = cfg and cfg.GetCivilizationShortDescription and cleanStr(cfg:GetCivilizationShortDescription()) or ("文明#" .. oid)
                    local lname = cfg and cfg.GetLeaderName and cleanStr(cfg:GetLeaderName()) or ""
                    local civTypeName = cfg and cfg.GetCivilizationTypeName and cleanStr(cfg:GetCivilizationTypeName()) or ""
                    local leaderTypeName = cfg and cfg.GetLeaderTypeName and cleanStr(cfg:GetLeaderTypeName()) or ""
                    local stateVal = 0
                    if dip.GetRelationship then
                        local okR, r = pcall(dip.GetRelationship, dip, oid)
                        if okR and type(r) == "number" then stateVal = r end
                    end
                    table.insert(metCivsList, table.concat({oid, cname, lname, atWar, stateVal, civTypeName, leaderTypeName}, ","))
                end
            end
        end
    end)

    pcall(function()
        for _, city in player:GetCities():Members() do
            local queue = city:GetBuildQueue()
            local cname = cleanStr(city:GetName())
            local turnsLeft = safeNum(queue and queue.GetTurnsLeft, queue)
            local food = YieldTypes and safeNum(city.GetYield, city, YieldTypes.FOOD) or 0
            local prod = YieldTypes and safeNum(city.GetYield, city, YieldTypes.PRODUCTION) or 0
            local sci = YieldTypes and safeNum(city.GetYield, city, YieldTypes.SCIENCE) or 0
            local gold = YieldTypes and safeNum(city.GetYield, city, YieldTypes.GOLD) or 0
            local def = 0
            if city.GetDefenseStrength then def = safeNum(city.GetDefenseStrength, city) end
            local loy, loyaltyPerTurn = "", ""
            if city.GetCulturalIdentity then
                local okCI, ci = pcall(city.GetCulturalIdentity, city)
                if okCI and ci then
                    loy = optionalNum(ci.GetLoyalty, ci)
                    loyaltyPerTurn = optionalNum(ci.GetLoyaltyPerTurn, ci)
                end
            end
            local growth = {}
            for _, method in ipairs({"GetHousing", "GetAmenities", "GetAmenitiesNeeded", "GetFoodSurplus",
                "GetFood", "GetGrowthThreshold", "GetTurnsUntilGrowth", "GetTurnsUntilStarvation", "GetHappiness"}) do
                table.insert(growth, cityGrowthValue(city, method))
            end
            table.insert(growth, loyaltyPerTurn)
            local hash = queue and safeNum(queue.GetCurrentProductionTypeHash, queue) or 0
            local prodCost, prodProg = "", ""
            if hash ~= 0 then
                local curRow, curKind = nil, nil
                if GameInfo.Units[hash] then curRow, curKind = GameInfo.Units[hash], "unit"
                elseif GameInfo.Buildings[hash] then curRow, curKind = GameInfo.Buildings[hash], "building"
                elseif GameInfo.Districts[hash] then curRow, curKind = GameInfo.Districts[hash], "district"
                elseif GameInfo.Projects[hash] then curRow, curKind = GameInfo.Projects[hash], "project"
                end
                prodCost, prodProg = queueItemStats(queue, curRow, curKind)
            end
            table.insert(growth, prodCost)
            table.insert(growth, prodProg)
            local power = nil
            pcall(function() power = city:GetPower() end)
            table.insert(growth, optionalNum(power and power.GetRequiredPower, power))
            local powerSupplied = ""
            if power then
                powerSupplied = optionalNum(power.GetSuppliedPower, power)
                if powerSupplied == "" then
                    local sum, any = 0, false
                    for _, pm in ipairs({"GetFreePower", "GetGeneratedPower", "GetTransmittedPower", "GetTemporaryPower"}) do
                        local s = optionalNum(power[pm], power)
                        if s ~= "" then
                            sum = sum + tonumber(s)
                            any = true
                        end
                    end
                    if any then powerSupplied = tostring(sum) end
                end
                if powerSupplied == "" then
                    local okFP, fp = pcall(function() return power:IsFullyPowered() end)
                    if okFP and fp == true then
                        local req = optionalNum(power.GetRequiredPower, power)
                        if req ~= "" then powerSupplied = req end
                    end
                end
            end
            table.insert(growth, powerSupplied)
            table.insert(growth, YieldTypes and optionalNum(city.GetYield, city, YieldTypes.CULTURE) or "")
            table.insert(growth, YieldTypes and optionalNum(city.GetYield, city, YieldTypes.FAITH) or "")
            table.insert(cityMetaList, table.concat({city:GetID(), cname, turnsLeft, food, prod, sci, gold, def, loy,
                table.concat(growth, ",")}, ","))
        end
    end)

    local availGovsList = {}
    pcall(function()
        if culture and culture.IsGovernmentUnlocked and GameInfo.Governments then
            local curGov = culture.GetCurrentGovernment and culture:GetCurrentGovernment() or -1
            for row in GameInfo.Governments() do
                if row.Index ~= curGov and row.GovernmentType ~= "GOVERNMENT_CHIEFDOM"
                        and culture:IsGovernmentUnlocked(row.Index) then
                    table.insert(availGovsList, row.GovernmentType)
                end
            end
        end
    end)

    local builderTasksList = {}
    pcall(function()
        local builders = {}
        local ownCivilians = {}
        for _, unit in player:GetUnits():Members() do
            local urow = GameInfo.Units[unit:GetType()]
            if urow then
                if urow.FormationClass == "FORMATION_CLASS_CIVILIAN" then
                    ownCivilians[unit:GetX() .. "," .. unit:GetY()] = unit:GetID()
                end
                if urow.UnitType == "UNIT_BUILDER" then
                    local charges = unit.GetBuildCharges and unit:GetBuildCharges() or 0
                    if charges > 0 then
                        table.insert(builders, { unit = unit, charges = charges })
                    end
                end
            end
        end
        if #builders == 0 then return end

        local buildOp = UnitOperationTypes.BUILD_IMPROVEMENT
        if not buildOp then
            local opRow = GameInfo.UnitOperations and GameInfo.UnitOperations["UNITOPERATION_BUILD_IMPROVEMENT"]
            buildOp = opRow and opRow.Hash
        end
        local repairOp = UnitOperationTypes.REPAIR
        if not repairOp then
            local opRow = GameInfo.UnitOperations and GameInfo.UnitOperations["UNITOPERATION_REPAIR"]
            repairOp = opRow and opRow.Hash
        end

        local coreImps = {
            "IMPROVEMENT_PASTURE",
            "IMPROVEMENT_PLANTATION",
            "IMPROVEMENT_CAMP",
            "IMPROVEMENT_QUARRY",
            "IMPROVEMENT_FISHING_BOATS",
            "IMPROVEMENT_MINE",
            "IMPROVEMENT_LUMBER_MILL",
            "IMPROVEMENT_FARM",
            "IMPROVEMENT_OIL_WELL",
            "IMPROVEMENT_OFFSHORE_OIL_RIG",
        }
        local unlockedImp = {}
        for _, impType in ipairs(coreImps) do
            local impRow = GameInfo.Improvements and GameInfo.Improvements[impType]
            if impRow and impRow.Buildable ~= false and impRow.Buildable ~= 0 then
                local okTech = true
                if impRow.PrereqTech and impRow.PrereqTech ~= "" then
                    local tRow = GameInfo.Technologies and GameInfo.Technologies[impRow.PrereqTech]
                    okTech = tRow ~= nil and techs:HasTech(tRow.Index)
                end
                local okCivic = true
                if impRow.PrereqCivic and impRow.PrereqCivic ~= "" then
                    local cRow = GameInfo.Civics and GameInfo.Civics[impRow.PrereqCivic]
                    okCivic = cRow ~= nil and culture:HasCivic(cRow.Index)
                end
                if okTech and okCivic then unlockedImp[impType] = true end
            end
        end

        local resToImp = {}
        local resMustRemoveFeat = {}
        if GameInfo.Improvement_ValidResources then
            for rrow in GameInfo.Improvement_ValidResources() do
                if unlockedImp[rrow.ImprovementType] and not resToImp[rrow.ResourceType] then
                    resToImp[rrow.ResourceType] = rrow.ImprovementType
                    resMustRemoveFeat[rrow.ResourceType] = (rrow.MustRemoveFeature == true or rrow.MustRemoveFeature == 1)
                end
            end
        end

        local hostileCoords = {}
        local dip = player:GetDiplomacy()
        local vis = PlayersVisibility and PlayersVisibility[me]
        if dip and Players then
            for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                local other = Players[oid]
                if oid ~= me and other and other:IsAlive()
                        and (other:IsBarbarian() or dip:IsAtWarWith(oid)) then
                    for _, eu in other:GetUnits():Members() do
                        if not vis or (vis:IsVisible(eu:GetX(), eu:GetY()) and vis:IsUnitVisible(eu)) then
                            hostileCoords[eu:GetX() .. "," .. eu:GetY()] = true
                        end
                    end
                end
            end
        end

        local sailingRow = GameInfo.Technologies and GameInfo.Technologies["TECH_SAILING"]
        local canEmbarkBuilder = sailingRow ~= nil and techs:HasTech(sailingRow.Index)
        local resObj = player.GetResources and player:GetResources() or nil

        local mapW, mapH = Map.GetGridSize()
        local wrapX = Map.IsWrapX and Map.IsWrapX() or false
        local seenPlots = {}
        local candidatePlots = {}

        local function cleanTok(v)
            return (cleanStr(v):gsub("[/:]", " "))
        end

        local function canClearFeature(featRow)
            if not featRow then return true end
            if not featRow.Removable then return false end
            if featRow.RemoveTech and featRow.RemoveTech ~= "" then
                local tr = GameInfo.Technologies and GameInfo.Technologies[featRow.RemoveTech]
                return tr ~= nil and techs:HasTech(tr.Index)
            end
            return true
        end

        for _, city in player:GetCities():Members() do
            local cx, cy = city:GetX(), city:GetY()
            for dy = -3, 3 do
                local py = cy + dy
                if py >= 0 and py < mapH then
                    for dx = -3, 3 do
                        local px = cx + dx
                        if wrapX then
                            px = ((px % mapW) + mapW) % mapW
                        end
                        if px >= 0 and px < mapW and Map.GetPlotDistance(cx, cy, px, py) <= 3 then
                            local plot = Map.GetPlot(px, py)
                            if plot then
                                local pidx = plot:GetIndex()
                                if not seenPlots[pidx] then
                                    seenPlots[pidx] = true
                                    local owner = plot.GetOwner and plot:GetOwner() or -1
                                    local impTypeIdx = plot.GetImprovementType and plot:GetImprovementType() or -1
                                    local isPillaged = plot.IsImprovementPillaged and plot:IsImprovementPillaged() or false
                                    local distIdx = plot.GetDistrictType and plot:GetDistrictType() or -1
                                    local isCity = plot.IsCity and plot:IsCity() or false
                                    local isImpass = (plot.IsImpassable and plot:IsImpassable()) or (plot.IsMountain and plot:IsMountain()) or false
                                    local isWater = plot.IsWater and plot:IsWater() or false

                                    if owner == me and not isCity and distIdx == -1 and not isImpass
                                            and not hostileCoords[px .. "," .. py] then
                                        local resIdx = plot.GetResourceType and plot:GetResourceType() or -1
                                        local resRow = (resIdx >= 0 and GameInfo.Resources) and GameInfo.Resources[resIdx] or nil
                                        local resVisible = false
                                        if resRow then
                                            if resObj and resObj.IsResourceVisible then
                                                local okV, v = pcall(resObj.IsResourceVisible, resObj, resIdx)
                                                resVisible = okV and v == true
                                            elseif not resRow.PrereqTech or resRow.PrereqTech == "" then
                                                resVisible = true
                                            else
                                                local tr = GameInfo.Technologies and GameInfo.Technologies[resRow.PrereqTech]
                                                resVisible = tr ~= nil and techs:HasTech(tr.Index)
                                            end
                                        end
                                        local featIdx = plot.GetFeatureType and plot:GetFeatureType() or -1
                                        local featRow = (featIdx >= 0 and GameInfo.Features) and GameInfo.Features[featIdx] or nil
                                        local featType = featRow and featRow.FeatureType or ""
                                        local terrIdx = plot.GetTerrainType and plot:GetTerrainType() or -1
                                        local terrRow = (terrIdx >= 0 and GameInfo.Terrains) and GameInfo.Terrains[terrIdx] or nil
                                        local terrType = terrRow and terrRow.TerrainType or ""

                                        local suggestedImp = nil
                                        local resType = ""
                                        local resName = ""

                                        if impTypeIdx >= 0 and isPillaged and not isWater then
                                            suggestedImp = "REPAIR"
                                        elseif impTypeIdx == -1 then
                                            if resVisible and resRow then
                                                resType = resRow.ResourceType or ""
                                                resName = cleanTok(resRow.Name or resType)
                                                local mapped = resToImp[resType]
                                                local featOk = true
                                                if featRow and resMustRemoveFeat[resType] then
                                                    featOk = canClearFeature(featRow)
                                                end
                                                if mapped and featOk and (not isWater or (mapped == "IMPROVEMENT_FISHING_BOATS" and canEmbarkBuilder)) then
                                                    suggestedImp = mapped
                                                end
                                            end
                                            if not suggestedImp and not resVisible and not isWater then
                                                if featType == "FEATURE_FOREST" and unlockedImp["IMPROVEMENT_LUMBER_MILL"] then
                                                    suggestedImp = "IMPROVEMENT_LUMBER_MILL"
                                                elseif featType == "" or featType:find("FLOODPLAINS") or featType == "FEATURE_VOLCANIC_SOIL" then
                                                    if terrType:find("_HILLS") and unlockedImp["IMPROVEMENT_MINE"] then
                                                        suggestedImp = "IMPROVEMENT_MINE"
                                                    elseif (terrType == "TERRAIN_GRASS" or terrType == "TERRAIN_PLAINS" or featType:find("FLOODPLAINS"))
                                                            and unlockedImp["IMPROVEMENT_FARM"] then
                                                        suggestedImp = "IMPROVEMENT_FARM"
                                                    end
                                                end
                                            end
                                        end

                                        if suggestedImp then
                                            table.insert(candidatePlots, {
                                                x = px, y = py, imp = suggestedImp,
                                                resType = resType, resName = resName,
                                                terrain = terrType, feature = featType,
                                            })
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end

        for _, b in ipairs(builders) do
            local unit = b.unit
            local uid = unit:GetID()
            local ux, uy = unit:GetX(), unit:GetY()
            local canHere = {}
            local canHereSeen = {}
            local curPlot = Map.GetPlot(ux, uy)

            if curPlot and curPlot.IsImprovementPillaged and curPlot:IsImprovementPillaged() and repairOp then
                if UnitManager.CanStartOperation(unit, repairOp, nil, {}) then
                    table.insert(canHere, "REPAIR")
                    canHereSeen["REPAIR"] = true
                end
            end

            if curPlot and buildOp then
                local orderedImps = {}
                for _, impType in ipairs(coreImps) do
                    table.insert(orderedImps, impType)
                end
                table.sort(orderedImps)
                for _, impType in ipairs(orderedImps) do
                    if not canHereSeen[impType] then
                        local impRow = GameInfo.Improvements and GameInfo.Improvements[impType]
                        if impRow then
                            local opParams = {
                                [UnitOperationTypes.PARAM_IMPROVEMENT_TYPE] = impRow.Hash,
                                [UnitOperationTypes.PARAM_X] = ux,
                                [UnitOperationTypes.PARAM_Y] = uy,
                            }
                            if UnitManager.CanStartOperation(unit, buildOp, nil, opParams) then
                                table.insert(canHere, impType)
                                canHereSeen[impType] = true
                            end
                        end
                    end
                end
            end

            local ranked = {}
            for _, c in ipairs(candidatePlots) do
                local occ = ownCivilians[c.x .. "," .. c.y]
                if not (c.x == ux and c.y == uy) and (occ == nil or occ == uid) then
                    local dist = Map.GetPlotDistance(ux, uy, c.x, c.y)
                    table.insert(ranked, {
                        x = c.x, y = c.y, imp = c.imp,
                        resType = c.resType, resName = c.resName,
                        terrain = c.terrain, feature = c.feature,
                        dist = dist,
                    })
                end
            end
            table.sort(ranked, function(a, b)
                if a.dist ~= b.dist then return a.dist < b.dist end
                if a.x ~= b.x then return a.x < b.x end
                return a.y < b.y
            end)

            local targetStrs = {}
            for i = 1, #ranked do
                local t = ranked[i]
                table.insert(targetStrs, table.concat({
                    t.x, t.y, t.imp, t.resType, t.resName, t.terrain, t.feature, t.dist
                }, ":"))
            end

            table.insert(builderTasksList, table.concat({
                uid, ux, uy, b.charges,
                table.concat(canHere, "/"),
                table.concat(targetStrs, "/"),
            }, ","))
        end
    end)

    -- Extra[6]: Placement candidates for World Wonders & Districts with verified legal (x, y) tiles
    -- Extra[21]: Active (incomplete) world wonder sites owned by player (city_id:wonder:x:y;...)
    -- Extra[22]: Map grid metadata (width,height,wrap_x)
    -- Extra[23]: Active (incomplete) placed district sites owned by player (city_id:district:x:y;...)
    local placementCandidatesList = {}
    local activeWonderSitesList = {}
    local activeDistrictSitesList = {}
    local completedDistrictSitesList = {}
    local mapInfoStr = ""
    pcall(function()
        local mapW, mapH = Map.GetGridSize()
        local wrapX = Map.IsWrapX and Map.IsWrapX() or false
        mapInfoStr = table.concat({mapW or 0, mapH or 0, wrapX and "1" or "0"}, ",")
        local buildOp = CityOperationTypes and CityOperationTypes.BUILD or nil

        local wonderRows, districtRows = {}, {}
        local wonderByIdx, wonderByHash = {}, {}
        if GameInfo.Buildings then
            for row in GameInfo.Buildings() do
                if (row.IsWonder == true or row.IsWonder == 1) and row.InternalOnly ~= true and row.InternalOnly ~= 1 then
                    table.insert(wonderRows, row)
                    wonderByIdx[row.Index] = row
                    if row.Hash then wonderByHash[row.Hash] = row end
                end
            end
        end
        if GameInfo.Districts then
            for row in GameInfo.Districts() do
                if row.DistrictType ~= "DISTRICT_CITY_CENTER" and row.InternalOnly ~= true and row.InternalOnly ~= 1 then
                    table.insert(districtRows, row)
                end
            end
        end

        local placedWonderTypes = {}
        local seenWonderPlot = {}
        local cityCount = 0
        local ownedEmptyByCity = {}
        for _, city in player:GetCities():Members() do
            cityCount = cityCount + 1
            local cid = city:GetID()
            local queue = city:GetBuildQueue()
            local curHash = queue and queue:GetCurrentProductionTypeHash() or 0
            local curWonder = curHash ~= 0 and wonderByHash[curHash] or nil
            if curWonder then placedWonderTypes[curWonder.BuildingType] = true end

            local cx, cy = city:GetX(), city:GetY()
            local ownedTiles = {}
            for dy = -3, 3 do
                local py = cy + dy
                if py >= 0 and py < mapH then
                    for dx = -3, 3 do
                        local px = cx + dx
                        if wrapX then px = ((px % mapW) + mapW) % mapW end
                        if px >= 0 and px < mapW and Map.GetPlotDistance(cx, cy, px, py) <= 3 then
                            local plot = Map.GetPlot(px, py)
                            if plot then
                                local owner = plot.GetOwner and plot:GetOwner() or -1
                                if owner == me then
                                    local wIdx = plot.GetWonderType and plot:GetWonderType() or -1
                                    if wIdx >= 0 then
                                        local wRow = wonderByIdx[wIdx] or (GameInfo.Buildings and GameInfo.Buildings[wIdx])
                                        local pKey = px .. "," .. py
                                        if wRow and not seenWonderPlot[pKey] then
                                            local okComp, comp = pcall(function() return plot.IsWonderComplete and plot:IsWonderComplete() end)
                                            local isComplete = okComp and comp == true
                                            local ownerCity = city
                                            if Cities and Cities.GetPlotPurchaseCity then
                                                local okOC, oc = pcall(Cities.GetPlotPurchaseCity, plot)
                                                if okOC and oc and oc.GetOwner and oc:GetOwner() == me then ownerCity = oc end
                                            end
                                            local blds = ownerCity.GetBuildings and ownerCity:GetBuildings() or nil
                                            local hasBuilt = false
                                            if blds and blds.HasBuilding then
                                                local okH, hb = pcall(blds.HasBuilding, blds, wRow.Index)
                                                hasBuilt = okH and hb == true
                                            end
                                            if not isComplete and not hasBuilt then
                                                seenWonderPlot[pKey] = true
                                                placedWonderTypes[wRow.BuildingType] = true
                                                table.insert(activeWonderSitesList, table.concat({
                                                    tostring(ownerCity:GetID()), wRow.BuildingType, px, py
                                                }, ":"))
                                            end
                                        end
                                    end
                                    local isCity = plot.IsCity and plot:IsCity() or false
                                    local distIdx = plot.GetDistrictType and plot:GetDistrictType() or -1
                                    if not isCity and distIdx == -1 then
                                        table.insert(ownedTiles, {x = px, y = py})
                                    end
                                end
                            end
                        end
                    end
                end
            end
            ownedEmptyByCity[cid] = ownedTiles
        end

        if not buildOp then return end
        local districtPrimaryYield = {
            DISTRICT_CAMPUS = "YIELD_SCIENCE",
            DISTRICT_HOLY_SITE = "YIELD_FAITH",
            DISTRICT_COMMERCIAL_HUB = "YIELD_GOLD",
            DISTRICT_HARBOR = "YIELD_GOLD",
            DISTRICT_THEATER = "YIELD_CULTURE",
            DISTRICT_INDUSTRIAL_ZONE = "YIELD_PRODUCTION",
        }
        for _, city in player:GetCities():Members() do
            local queue = city:GetBuildQueue()
            local cx, cy = city:GetX(), city:GetY()
            local ownedTiles = ownedEmptyByCity[city:GetID()] or {}
            local cityItems = {}
            local function scanRows(rows, kind, paramKey, codeField)
                for _, row in ipairs(rows) do
                    local skipPlaced = (kind == "WONDER" and placedWonderTypes[row[codeField]])
                    if not skipPlaced then
                        local okCan, canProd = pcall(queue.CanProduce, queue, row.Hash, true)
                        if okCan and canProd then
                            local validTiles = {}
                            local yType = (kind == "DISTRICT") and districtPrimaryYield[row[codeField]] or nil
                            local yRow = (yType and GameInfo.Yields) and GameInfo.Yields[yType] or nil
                            for _, tile in ipairs(ownedTiles) do
                                local params = {
                                    [paramKey] = row.Hash,
                                    [CityOperationTypes.PARAM_X] = tile.x,
                                    [CityOperationTypes.PARAM_Y] = tile.y,
                                }
                                local okOp, allowed = pcall(CityManager.CanStartOperation, city, buildOp, params, true)
                                if okOp and allowed then
                                    local adj = nil
                                    if kind == "DISTRICT" and yRow and yRow.Index ~= nil and Map and Map.GetPlot then
                                        local plot = Map.GetPlot(tile.x, tile.y)
                                        if plot and plot.GetAdjacencyYield then
                                            local okAdj, val = pcall(plot.GetAdjacencyYield, plot, me, row.Index, yRow.Index)
                                            if okAdj and type(val) == "number" and val == val then
                                                adj = math.floor(val * 10 + 0.5) / 10
                                            end
                                        end
                                    end
                                    local dist = (Map and Map.GetPlotDistance) and safeNum(Map.GetPlotDistance, cx, cy, tile.x, tile.y) or 0
                                    table.insert(validTiles, {x = tile.x, y = tile.y, adj = adj, dist = dist})
                                end
                            end
                            if #validTiles > 0 then
                                table.sort(validTiles, function(a, b)
                                    if a.dist ~= b.dist then return a.dist < b.dist end
                                    if a.x ~= b.x then return a.x < b.x end
                                    return a.y < b.y
                                end)
                                local validCoords = {}
                                for _, vt in ipairs(validTiles) do
                                    if vt.adj ~= nil then
                                        table.insert(validCoords, vt.x .. "_" .. vt.y .. "_" .. tostring(vt.adj))
                                    else
                                        table.insert(validCoords, vt.x .. "_" .. vt.y)
                                    end
                                end
                                local okT, turns = pcall(queue.GetTurnsLeft, queue, row[codeField])
                                local tNum = (okT and type(turns) == "number" and turns >= 0) and math.floor(turns) or 0
                                table.insert(cityItems, table.concat({
                                    row[codeField], kind, tNum, table.concat(validCoords, "/")
                                }, ":"))
                            end
                        end
                    end
                end
            end

            scanRows(districtRows, "DISTRICT", CityOperationTypes.PARAM_DISTRICT_TYPE, "DistrictType")
            scanRows(wonderRows, "WONDER", CityOperationTypes.PARAM_BUILDING_TYPE, "BuildingType")

            if #cityItems > 0 then
                table.insert(placementCandidatesList, tostring(city:GetID()) .. "," .. table.concat(cityItems, ","))
            end
        end
    end)

    -- Extra[7]: Own city districts, built world wonders, and revealed natural wonders
    local worldWondersStr = ""
    pcall(function()
        local ownDistParts, builtWonderParts, natWonderParts = {}, {}, {}
        local seenActiveDist = {}
        local seenCompletedDist = {}

        for _, city in player:GetCities():Members() do
            local cid = city:GetID()
            local dists = {}
            local cDists = city.GetDistricts and city:GetDistricts() or nil
            if cDists and cDists.Members then
                for _, d in cDists:Members() do
                    local dRow = GameInfo.Districts and GameInfo.Districts[d:GetType()] or nil
                    if dRow and dRow.DistrictType ~= "DISTRICT_CITY_CENTER" then
                        table.insert(dists, dRow.DistrictType)
                        local okComp, comp = pcall(function() return d.IsComplete and d:IsComplete() end)
                        if okComp and comp == false then
                            local dx = d.GetX and d:GetX() or -1
                            local dy = d.GetY and d:GetY() or -1
                            local dKey = table.concat({tostring(cid), dRow.DistrictType, tostring(dx), tostring(dy)}, ":")
                            if dx >= 0 and dy >= 0 and not seenActiveDist[dKey] then
                                seenActiveDist[dKey] = true
                                table.insert(activeDistrictSitesList, dKey)
                            end
                        elseif okComp and comp == true then
                            local dx = d.GetX and d:GetX() or -1
                            local dy = d.GetY and d:GetY() or -1
                            local dKey = table.concat({tostring(cid), dRow.DistrictType, tostring(dx), tostring(dy)}, ":")
                            if dx >= 0 and dy >= 0 and not seenCompletedDist[dKey] then
                                seenCompletedDist[dKey] = true
                                table.insert(completedDistrictSitesList, dKey)
                            end
                        end
                    end
                end
            end
            if #dists > 0 then
                table.insert(ownDistParts, tostring(cid) .. ":" .. table.concat(dists, "/"))
            end
        end

        local wonderList = {}
        if GameInfo.Buildings then
            for row in GameInfo.Buildings() do
                if row.IsWonder == true or row.IsWonder == 1 then
                    table.insert(wonderList, row)
                end
            end
        end
        if Players and #wonderList > 0 then
            local seenW = {}
            for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                local other = Players[oid]
                if other and other:IsAlive() and other.GetCities then
                    for _, oCity in other:GetCities():Members() do
                        local blds = oCity.GetBuildings and oCity:GetBuildings() or nil
                        if blds and blds.HasBuilding then
                            for _, w in ipairs(wonderList) do
                                if not seenW[w.BuildingType] then
                                    local okH, hasB = pcall(blds.HasBuilding, blds, w.Index)
                                    if okH and hasB then
                                        seenW[w.BuildingType] = true
                                        table.insert(builtWonderParts, w.BuildingType .. ":" .. tostring(oid))
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end

        local vis = PlayersVisibility and PlayersVisibility[me] or nil
        if vis and Map and Map.GetPlotCount and GameInfo.Features then
            local seenNW = {}
            local count = Map.GetPlotCount()
            for idx = 0, count - 1 do
                local plot = Map.GetPlotByIndex(idx)
                if plot then
                    local fIdx = plot.GetFeatureType and plot:GetFeatureType() or -1
                    if fIdx >= 0 then
                        local fRow = GameInfo.Features[fIdx]
                        if fRow and (fRow.NaturalWonder == true or fRow.NaturalWonder == 1) and not seenNW[idx] then
                            local px, py = plot:GetX(), plot:GetY()
                            local okRev, rev = pcall(vis.IsRevealed, vis, px, py)
                            if okRev and rev then
                                seenNW[idx] = true
                                table.insert(natWonderParts, table.concat({fRow.FeatureType, px, py}, ":"))
                            end
                        end
                    end
                end
            end
        end

        worldWondersStr = table.concat({
            table.concat(ownDistParts, ","),
            table.concat(builtWonderParts, ","),
            table.concat(natWonderParts, ","),
        }, "~")
    end)

    -- Extra[8]: Deep diplomacy details (available actions, partner treasury, incoming deals, all 7 strategic & extra luxuries)
    local diplomacyDetailsStr = ""
    pcall(function()
        local dip = player:GetDiplomacy()
        local dipCivParts = {}
        local ownExtraRes, allStratParts, partnerLuxuries, partnerTradeItems = {}, {}, {}, {}

        local function luxuryInventory(owner, includeAccess)
            if not owner.GetResources then return nil end
            local okResources, resources = pcall(owner.GetResources, owner)
            if not okResources or not resources or not resources.GetResourceAmount or not GameInfo.Resources then return nil end
            local entries = {}
            for row in GameInfo.Resources() do
                if row.ResourceClassType == "RESOURCECLASS_LUXURY" then
                    local ok, amount = pcall(resources.GetResourceAmount, resources, row.Index)
                    if not ok or type(amount) ~= "number" then
                        ok, amount = pcall(resources.GetResourceAmount, resources, row.ResourceType)
                    end
                    if not ok or type(amount) ~= "number" then return nil end
                    -- Imported and city-state luxuries may already provide amenities even when not owned for resale.
                    if includeAccess and resources.HasResource then
                        local okAccess, hasAccess = pcall(resources.HasResource, resources, row.ResourceType)
                        if okAccess and hasAccess == true then amount = math.max(1, amount) end
                    end
                    if amount > 0 then
                        table.insert(entries, row.ResourceType .. "=" .. tostring(math.floor(amount)))
                    end
                end
            end
            return table.concat(entries, ",")
        end

        local ownTreas = player.GetTreasury and player:GetTreasury() or nil
        local ownGold = safeNum(ownTreas and ownTreas.GetGoldBalance, ownTreas)
        local ownCult = player.GetCulture and player:GetCulture() or nil
        local embRow = GameInfo.Civics and GameInfo.Civics["CIVIC_DIPLOMATIC_SERVICE"] or nil
        local hasEmbassyCivic = false
        if ownCult and embRow and ownCult.HasCivic then
            local okC, hc = pcall(ownCult.HasCivic, ownCult, embRow.Index)
            hasEmbassyCivic = okC and hc == true
        end

        local function getDiploStateType(oid, other)
            local idx = nil
            if other and other.GetDiplomaticAI then
                local okAi, ai = pcall(other.GetDiplomaticAI, other)
                if okAi and ai and ai.GetDiplomaticStateIndex then
                    local okS, s = pcall(ai.GetDiplomaticStateIndex, ai, me)
                    if okS and s ~= nil then idx = s end
                end
            end
            if idx == nil and player.GetDiplomaticAI then
                local okAi, ai = pcall(player.GetDiplomaticAI, player)
                if okAi and ai and ai.GetDiplomaticStateIndex then
                    local okS, s = pcall(ai.GetDiplomaticStateIndex, ai, oid)
                    if okS and s ~= nil then idx = s end
                end
            end
            if idx == nil and dip and dip.GetDiplomaticState then
                local okS, s = pcall(dip.GetDiplomaticState, dip, oid)
                if okS and s ~= nil then idx = s end
            end
            if idx ~= nil and GameInfo.DiplomaticStates then
                local row = GameInfo.DiplomaticStates[idx]
                if row and row.StateType then return row.StateType end
            end
            return ""
        end

        if dip and Players then
            for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                local other = Players[oid]
                if oid ~= me and other and other:IsAlive() and other.IsMajor and other:IsMajor() and dip:HasMet(oid) then
                    local cfg = PlayerConfigurations and PlayerConfigurations[oid] or nil
                    local civType = cfg and cfg.GetCivilizationTypeName and cleanStr(cfg:GetCivilizationTypeName()) or ""
                    local leaderType = cfg and cfg.GetLeaderTypeName and cleanStr(cfg:GetLeaderTypeName()) or ""
                    local atWar = dip.IsAtWarWith and dip:IsAtWarWith(oid) or false
                    local stateType = getDiploStateType(oid, other)
                    local isFriend = (stateType == "DIPLO_STATE_DECLARED_FRIEND" or stateType == "DIPLO_STATE_ALLIED")
                    local isDenounced = (stateType == "DIPLO_STATE_DENOUNCED")
                    if not isDenounced and dip.HasDenounced then
                        local okDn, dn = pcall(dip.HasDenounced, dip, oid)
                        isDenounced = okDn and dn == true
                    end
                    if not isDenounced and other.GetDiplomacy then
                        local oDip = other:GetDiplomacy()
                        if oDip and oDip.HasDenounced then
                            local okDn2, dn2 = pcall(oDip.HasDenounced, oDip, me)
                            if okDn2 and dn2 == true then isDenounced = true end
                        end
                    end
                    if not isFriend and dip.HasDeclaredFriendship then
                        local okF, f = pcall(dip.HasDeclaredFriendship, dip, oid)
                        isFriend = okF and f == true
                    end
                    if not isFriend and dip.HasAllied then
                        local okA, a = pcall(dip.HasAllied, dip, oid)
                        isFriend = okA and a == true
                    end
                    local hasDeleg = false
                    if dip.HasDelegationAt then
                        local okD, d = pcall(dip.HasDelegationAt, dip, oid)
                        hasDeleg = okD and d == true
                    end
                    local hasEmb = false
                    if dip.HasEmbassyAt then
                        local okE, e = pcall(dip.HasEmbassyAt, dip, oid)
                        hasEmb = okE and e == true
                    end
                    local canWar = false
                    if dip.CanDeclareWarOn then
                        local okW, w = pcall(dip.CanDeclareWarOn, dip, oid)
                        canWar = okW and w == true
                    end
                    local canPeace = false
                    if atWar and dip.CanMakePeaceWith then
                        local okP, p = pcall(dip.CanMakePeaceWith, dip, oid)
                        canPeace = okP and p == true
                    end
                    local availActs = {}
                    local canDelegApi = true
                    if dip.CanSendDelegationTo then
                        local okCD, cd = pcall(dip.CanSendDelegationTo, dip, oid)
                        if okCD and type(cd) == "boolean" then canDelegApi = cd end
                    end
                    local canFriendApi = true
                    if dip.CanDeclareFriendship then
                        local okCF, cf = pcall(dip.CanDeclareFriendship, dip, oid)
                        if okCF and type(cf) == "boolean" then canFriendApi = cf end
                    end
                    local canEmbApi = true
                    if dip.CanSendResidentEmbassy then
                        local okCE, ce = pcall(dip.CanSendResidentEmbassy, dip, oid)
                        if okCE and type(ce) == "boolean" then canEmbApi = ce end
                    end
                    local canDenounceApi = true
                    if dip.CanDenounce then
                        local okCDn, cdn = pcall(dip.CanDenounce, dip, oid)
                        if okCDn and type(cdn) == "boolean" then canDenounceApi = cdn end
                    end
                    if atWar then
                        if canPeace then table.insert(availActs, "MAKE_PEACE") end
                    else
                        if not hasDeleg and not hasEmb and not isDenounced and ownGold >= 25 and canDelegApi then
                            table.insert(availActs, "DIPLOMATIC_DELEGATION")
                        end
                        if not isFriend and not isDenounced and canFriendApi then
                            table.insert(availActs, "DECLARE_FRIEND")
                        end
                        if not hasEmb and not isDenounced and hasEmbassyCivic and ownGold >= 50 and canEmbApi then
                            table.insert(availActs, "RESIDENT_EMBASSY")
                        end
                        table.insert(availActs, "MAKE_DEAL")
                        if not isFriend and not isDenounced and canDenounceApi then
                            table.insert(availActs, "DENOUNCE")
                        end
                        if canWar and not isFriend then
                            table.insert(availActs, "DECLARE_SURPRISE_WAR")
                            table.insert(availActs, "DECLARE_FORMAL_WAR")
                        end
                    end

                    local oTreas = other.GetTreasury and other:GetTreasury() or nil
                    local oGold = safeNum(oTreas and oTreas.GetGoldBalance, oTreas)
                    local oGpt = safeNum(oTreas and oTreas.GetGoldYield, oTreas) - safeNum(oTreas and oTreas.GetTotalMaintenance, oTreas)
                    oGpt = math.floor(oGpt * 10 + 0.5) / 10

                    local dealSummary = ""
                    local hasPendingDeal = false
                    if DealManager and DealManager.HasPendingDeal then
                        local okPd, pd = pcall(DealManager.HasPendingDeal, me, oid)
                        hasPendingDeal = okPd and pd == true
                    end
                    local hasOpenSess = false
                    if DiplomacyManager and DiplomacyManager.FindOpenSessionID and DiplomacyManager.IsSessionIDOpen then
                        local okSid, sid = pcall(DiplomacyManager.FindOpenSessionID, me, oid)
                        hasOpenSess = okSid and sid ~= nil and sid >= 0 and DiplomacyManager.IsSessionIDOpen(sid) == true
                    end
                    if (hasPendingDeal or hasOpenSess) and DealManager and DealDirection and DealManager.GetWorkingDeal then
                        local okD, inc = pcall(DealManager.GetWorkingDeal, DealDirection.INCOMING, me, oid)
                        if okD and inc and inc.GetItemCount and inc:GetItemCount() > 0 then
                            local itemsDesc = {}
                            local okI = pcall(function()
                                for item in inc:Items() do
                                    local iType = item:GetType()
                                    local side = item:GetFromPlayerID() == me and "ME" or "THEM"
                                    local label = "ITEM_" .. tostring(iType)
                                    if iType == DealItemTypes.GOLD then
                                        label = "GOLD"
                                    elseif DealItemTypes.FAVOR and iType == DealItemTypes.FAVOR then
                                        label = "FAVOR"
                                    elseif iType == DealItemTypes.RESOURCES then
                                        local row = GameInfo.Resources[item:GetValueType()]
                                        if row then label = row.ResourceType end
                                    elseif item.GetValueTypeNameID then
                                        local okVal, valName = pcall(item.GetValueTypeNameID, item)
                                        if okVal and valName and valName ~= "" then label = cleanStr(valName) end
                                    end
                                    label = label:gsub("[:/~,;]", "_")
                                    table.insert(itemsDesc, side .. "=" .. label .. "*" .. tostring(item:GetAmount()) .. "@" .. tostring(item:GetDuration()))
                                end
                            end)
                            if okI then
                                dealSummary = table.concat(itemsDesc, "+")
                            end
                        end
                    end

                    table.insert(dipCivParts, table.concat({
                        oid, civType, leaderType,
                        table.concat(availActs, "/"),
                        isFriend and "1" or "0",
                        hasDeleg and "1" or "0",
                        hasEmb and "1" or "0",
                        oGold, oGpt, dealSummary
                    }, ":"))
                    if not atWar then
                        local inventory = luxuryInventory(other)
                        table.insert(partnerLuxuries, table.concat({oid, hasPendingDeal and "1" or "0", inventory or "unknown"}, ":"))
                        local ours = tradeableResources(me, oid)
                        local theirs = tradeableResources(oid, me)
                        if ours ~= nil or theirs ~= nil then
                            table.insert(partnerTradeItems, table.concat({oid, serializeTradeableResources(ours), serializeTradeableResources(theirs)}, ":"))
                        end
                    end
                end
            end
        end

        local resObj = player.GetResources and player:GetResources() or nil
        if resObj and GameInfo.Resources then
            for row in GameInfo.Resources() do
                local amt = safeNum(resObj.GetResourceAmount, resObj, row.Index)
                if row.ResourceClassType == "RESOURCECLASS_LUXURY" and amt >= 2 then
                    table.insert(ownExtraRes, row.ResourceType .. "=" .. tostring(math.floor(amt)))
                elseif row.ResourceClassType == "RESOURCECLASS_STRATEGIC" then
                    local per = safeNum(resObj.GetResourceAccumulationPerTurn, resObj, row.Index)
                    if amt > 0 or per > 0 then
                        table.insert(allStratParts, row.ResourceType .. "=" .. tostring(math.floor(amt)) .. "_" .. tostring(per))
                    end
                end
            end
        end

        local ownedLuxuryInventory = luxuryInventory(player, true)
        diplomacyDetailsStr = table.concat({
            table.concat(dipCivParts, ";"),
            table.concat(ownExtraRes, ","),
            table.concat(allStratParts, ","),
            ownedLuxuryInventory ~= nil and ("observed:" .. ownedLuxuryInventory) or "",
            table.concat(partnerLuxuries, ";"),
            table.concat(partnerTradeItems, ";"),
        }, "~")
    end)

    -- Extra[9]: Governors state (points available, appointable, appointed & promotable)
    local governorsStr = ""
    pcall(function()
        local govMgr = player.GetGovernors and player:GetGovernors() or nil
        if not govMgr then return end
        local ptsTotal = safeNum(govMgr.GetGovernorPoints, govMgr)
        local ptsSpent = safeNum(govMgr.GetGovernorPointsSpent, govMgr)
        local ptsAvail = math.max(0, math.floor(ptsTotal - ptsSpent))
        local appointedSet = {}
        local appointedParts = {}

        local promoByGov = {}
        if GameInfo.GovernorPromotionSets then
            for row in GameInfo.GovernorPromotionSets() do
                promoByGov[row.GovernorType] = promoByGov[row.GovernorType] or {}
                table.insert(promoByGov[row.GovernorType], row.GovernorPromotion)
            end
        end

        local okList, _, govList = pcall(govMgr.GetGovernorList, govMgr)
        local iterList = nil
        if okList then
            if type(govList) == "table" then iterList = govList
            elseif type(_) == "table" then iterList = _ end
        end
        if iterList then
            for _, gov in ipairs(iterList) do
                local okT, gIdx = pcall(gov.GetType, gov)
                local gRow = (okT and GameInfo.Governors) and GameInfo.Governors[gIdx] or nil
                if gRow then
                    appointedSet[gRow.GovernorType] = true
                    local okC, aCity = pcall(gov.GetAssignedCity, gov)
                    local cid = (okC and aCity and aCity.GetID) and aCity:GetID() or -1
                    local okEst, isEst = pcall(gov.IsEstablished, gov)
                    local ownedP, availP = {}, {}
                    for _, pCode in ipairs(promoByGov[gRow.GovernorType] or {}) do
                        local pRow = GameInfo.GovernorPromotions and GameInfo.GovernorPromotions[pCode] or nil
                        if pRow then
                            local okHas, hasP = pcall(gov.HasPromotion, gov, pRow.Hash)
                            if okHas and hasP then
                                table.insert(ownedP, pCode)
                            elseif ptsAvail > 0 then
                                table.insert(availP, pCode)
                            end
                        end
                    end
                    table.insert(appointedParts, table.concat({
                        gRow.GovernorType, cid, (okEst and isEst) and "1" or "0",
                        table.concat(ownedP, "/"), table.concat(availP, "/")
                    }, ":"))
                end
            end
        end

        local appointable = {}
        if ptsAvail > 0 and GameInfo.Governors then
            for row in GameInfo.Governors() do
                if not appointedSet[row.GovernorType] then
                    if not row.TraitType or row.TraitType == "" then
                        table.insert(appointable, row.GovernorType)
                    end
                end
            end
        end

        governorsStr = table.concat({
            tostring(ptsAvail),
            table.concat(appointable, ","),
            table.concat(appointedParts, ";"),
        }, "~")
    end)

    -- Extra[10]: Great People timeline & recruit/patronize eligibility
    local greatPeopleStr = ""
    pcall(function()
        local gp = Game.GetGreatPeople and Game.GetGreatPeople() or nil
        if not gp or not gp.GetTimeline then return end
        local okTl, timeline = pcall(gp.GetTimeline, gp)
        if not okTl or type(timeline) ~= "table" then return end
        local goldYield = GameInfo.Yields and GameInfo.Yields["YIELD_GOLD"] and GameInfo.Yields["YIELD_GOLD"].Index or nil
        local faithYield = GameInfo.Yields and GameInfo.Yields["YIELD_FAITH"] and GameInfo.Yields["YIELD_FAITH"].Index or nil
        local gpParts = {}
        for _, entry in ipairs(timeline) do
            local indId = entry.Individual
            local indRow = (indId ~= nil and GameInfo.GreatPersonIndividuals) and GameInfo.GreatPersonIndividuals[indId] or nil
            local clsRow = (entry.Class ~= nil and GameInfo.GreatPersonClasses) and GameInfo.GreatPersonClasses[entry.Class] or nil
            if indRow then
                local okRec, canRec = pcall(gp.CanRecruitPerson, gp, me, indId)
                local okRej, canRej = pcall(gp.CanRejectPerson, gp, me, indId)
                local canGold, goldCost = false, 0
                if goldYield ~= nil then
                    local okCG, cg = pcall(gp.CanPatronizePerson, gp, me, indId, goldYield)
                    canGold = okCG and cg == true
                    local okGC, gc = pcall(gp.GetPatronizeCost, gp, me, indId, goldYield)
                    if okGC and type(gc) == "number" then goldCost = math.floor(gc) end
                end
                local canFaith, faithCost = false, 0
                if faithYield ~= nil then
                    local okCF, cf = pcall(gp.CanPatronizePerson, gp, me, indId, faithYield)
                    canFaith = okCF and cf == true
                    local okFC, fc = pcall(gp.GetPatronizeCost, gp, me, indId, faithYield)
                    if okFC and type(fc) == "number" then faithCost = math.floor(fc) end
                end
                table.insert(gpParts, table.concat({
                    indId,
                    indRow.GreatPersonIndividualType,
                    clsRow and clsRow.GreatPersonClassType or "",
                    (okRec and canRec) and "1" or "0",
                    (okRej and canRej) and "1" or "0",
                    canGold and "1" or "0",
                    goldCost,
                    canFaith and "1" or "0",
                    faithCost,
                }, ","))
            end
        end
        greatPeopleStr = table.concat(gpParts, ";")
    end)

    -- Extra[11]: Religion pantheon/beliefs, Unit upgrades & promotions, Trade capacity & destinations
    local religionUpgradesTradeStr = ""
    pcall(function()
        -- Section 1: Religion
        local relPart = "0:"
        pcall(function()
            local rel = player.GetReligion and player:GetReligion() or nil
            if not rel then return end
            local okCanP, canP = pcall(rel.CanCreatePantheon, rel)
            local canPantheon = (okCanP and canP == true) or (blocking == "ENDTURN_BLOCKING_PANTHEON")
            local availPantheons = {}
            if canPantheon and GameInfo.Beliefs then
                local taken = {}
                local gRel = Game.GetReligion and Game.GetReligion() or nil
                if gRel and gRel.GetPantheons then
                    local okTaken, list = pcall(gRel.GetPantheons, gRel)
                    if okTaken and type(list) == "table" then
                        for _, bIdx in ipairs(list) do taken[bIdx] = true end
                    end
                end
                for row in GameInfo.Beliefs() do
                    if row.BeliefClassType == "BELIEF_CLASS_PANTHEON" and not taken[row.Index] then
                        table.insert(availPantheons, row.BeliefType)
                    end
                end
            end
            relPart = (canPantheon and "1" or "0") .. ":" .. table.concat(availPantheons, "/")
        end)

        -- Section 2: Unit upgrades & promotions
        local upgPromoParts = {}
        local function experienceValue(experience, method)
            if not experience or not experience[method] then return "" end
            local ok, value = pcall(experience[method], experience)
            return ok and type(value) == "number" and value == value and math.floor(value) or ""
        end
        pcall(function()
            local upgMap = {}
            local promotionRequirements = promotionPrerequisites()
            if GameInfo.UnitUpgrades then
                for row in GameInfo.UnitUpgrades() do upgMap[row.Unit] = row.UpgradeUnit end
            end
            local upgCmd = UnitCommandTypes and UnitCommandTypes.UPGRADE or nil
            local promoCmd = UnitCommandTypes and UnitCommandTypes.PROMOTE or nil
            for _, unit in player:GetUnits():Members() do
                local uRow = GameInfo.Units and GameInfo.Units[unit:GetType()] or nil
                if uRow then
                    local canUpg, toType, goldCost = false, "", 0
                    if upgCmd and upgMap[uRow.UnitType] then
                        local okU, allowed = pcall(UnitManager.CanStartCommand, unit, upgCmd, {}, false)
                        if okU and allowed then
                            canUpg = true
                            toType = upgMap[uRow.UnitType]
                            goldCost = math.floor(safeNum(unit.GetUpgradeCost, unit))
                        end
                    end
                    local availPromos = {}
                    local exp = unit.GetExperience and unit:GetExperience() or nil
                    local xp = experienceValue(exp, "GetExperiencePoints")
                    local nextXP = experienceValue(exp, "GetExperienceForNextLevel")
                    local level = experienceValue(exp, "GetLevel")
                    if promoCmd and GameInfo.UnitPromotions and uRow.PromotionClass then
                        for pRow in GameInfo.UnitPromotions() do
                            if promotionAvailable(unit, pRow, promotionRequirements) then
                                local okS, allowed = pcall(UnitManager.CanStartCommand, unit, promoCmd,
                                    {[UnitCommandTypes.PARAM_PROMOTION_TYPE] = pRow.Hash}, true)
                                if okS and allowed then
                                    table.insert(availPromos, pRow.UnitPromotionType)
                                end
                            end
                        end
                    end
                    if canUpg or #availPromos > 0 or xp ~= "" then
                        table.insert(upgPromoParts, table.concat({
                            unit:GetID(),
                            canUpg and "1" or "0",
                            toType,
                            goldCost,
                            table.concat(availPromos, "/"),
                            xp, nextXP, level,
                        }, ":"))
                    end
                end
            end
        end)

        -- Section 3: Trade capacity & validated idle trader targets
        local tradePart = "0:0:"
        pcall(function()
            local trade = player.GetTrade and player:GetTrade() or nil
            local cap = trade and math.floor(safeNum(trade.GetOutgoingRouteCapacity, trade)) or 0
            local used = trade and math.floor(safeNum(trade.GetNumOutgoingRoutes, trade)) or 0
            local targets = {}
            local idleTraders = {}
            for _, u in player:GetUnits():Members() do
                local uRow = GameInfo.Units and GameInfo.Units[u:GetType()] or nil
                if uRow and uRow.UnitType == "UNIT_TRADER" and u:GetMovesRemaining() > 0 then
                    table.insert(idleTraders, u)
                end
            end
            if #idleTraders > 0 and cap > used and Players then
                local dip = player:GetDiplomacy()
                local tradeMgr = Game and Game.GetTradeManager and Game.GetTradeManager() or nil
                local makeRouteOp = UnitOperationTypes and UnitOperationTypes.MAKE_TRADE_ROUTE or nil
                if not makeRouteOp and GameInfo.UnitOperations then
                    local opRow = GameInfo.UnitOperations["UNITOPERATION_MAKE_TRADE_ROUTE"]
                    makeRouteOp = opRow and opRow.Hash or nil
                end
                local yieldSpecs = {
                    {"YIELD_FOOD", "food"},
                    {"YIELD_PRODUCTION", "production"},
                    {"YIELD_GOLD", "gold"},
                    {"YIELD_SCIENCE", "science"},
                    {"YIELD_CULTURE", "culture"},
                    {"YIELD_FAITH", "faith"},
                }
                local function sanitizeTradeToken(v)
                    return (cleanStr(v):gsub("[/:~_|;,&=]", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", ""))
                end
                local function collectRouteYields(originCity, destOwner, destCityId, methodName)
                    local fn = tradeMgr and tradeMgr[methodName] or nil
                    if not (tradeMgr and originCity and GameInfo.Yields and fn) then
                        return ""
                    end
                    local out = {}
                    for _, spec in ipairs(yieldSpecs) do
                        local yRow = GameInfo.Yields[spec[1]]
                        if yRow and yRow.Index ~= nil then
                            local okY, val = pcall(
                                fn,
                                tradeMgr,
                                me,
                                originCity:GetID(),
                                destOwner,
                                destCityId,
                                yRow.Index
                            )
                            if okY and type(val) == "number" and val == val and val > 0 then
                                local rounded = math.floor(val * 10 + 0.5) / 10
                                if rounded > 0 then
                                    table.insert(out, spec[2] .. "=" .. tostring(rounded))
                                end
                            end
                        end
                    end
                    return table.concat(out, "&")
                end
                local minRouteTurns = 20
                pcall(function()
                    local baseTurns = 20
                    if GameInfo.GlobalParameters and GameInfo.GlobalParameters.TRADE_ROUTE_TURN_DURATION_BASE then
                        local bv = tonumber(GameInfo.GlobalParameters.TRADE_ROUTE_TURN_DURATION_BASE.Value)
                        if bv and bv > 0 then baseTurns = bv end
                    end
                    local speedMult = 100
                    if GameConfiguration and GameConfiguration.GetGameSpeedType and GameInfo.GameSpeeds then
                        local spRow = GameInfo.GameSpeeds[GameConfiguration.GetGameSpeedType()]
                        if spRow and tonumber(spRow.CostMultiplier) and tonumber(spRow.CostMultiplier) > 0 then
                            speedMult = tonumber(spRow.CostMultiplier)
                        end
                    end
                    minRouteTurns = math.max(1, math.floor(baseTurns * speedMult / 100 + 0.5))
                end)
                local function collectRouteDuration(originCity, destOwner, destCityId)
                    if not (tradeMgr and originCity and tradeMgr.GetTradeRoutePath) then
                        return "", "", ""
                    end
                    local okP, pathPlots = pcall(
                        tradeMgr.GetTradeRoutePath,
                        tradeMgr,
                        me,
                        originCity:GetID(),
                        destOwner,
                        destCityId
                    )
                    if not (okP and type(pathPlots) == "table" and #pathPlots > 1) then
                        return "", "", ""
                    end
                    local pathLen = #pathPlots - 1
                    local roundTrip = pathLen * 2
                    local trips = math.max(1, math.ceil(minRouteTurns / roundTrip))
                    local totalTurns = roundTrip * trips
                    return tostring(pathLen), tostring(trips), tostring(totalTurns)
                end

                local candidates = {}
                for _, trader in ipairs(idleTraders) do
                    local uid = trader:GetID()
                    local ux, uy = trader:GetX(), trader:GetY()
                    local originCity = CityManager and CityManager.GetCityAt and CityManager.GetCityAt(ux, uy) or nil
                    for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                        local other = Players[oid]
                        if other and other:IsAlive() and (oid == me or (dip and dip:HasMet(oid) and not dip:IsAtWarWith(oid))) then
                            for _, c in other:GetCities():Members() do
                                local cx, cy = c:GetX(), c:GetY()
                                if not (oid == me and cx == ux and cy == uy) then
                                    local canStart = nil
                                    if makeRouteOp and UnitManager and UnitManager.CanStartOperation then
                                        local params = {
                                            [UnitOperationTypes.PARAM_X0] = cx,
                                            [UnitOperationTypes.PARAM_Y0] = cy,
                                            [UnitOperationTypes.PARAM_X1] = ux,
                                            [UnitOperationTypes.PARAM_Y1] = uy,
                                        }
                                        local okOp, res = pcall(UnitManager.CanStartOperation, trader, makeRouteOp, nil, params)
                                        if okOp and type(res) == "boolean" then
                                            canStart = res
                                        end
                                    end
                                    if canStart == nil and tradeMgr and tradeMgr.CanStartRoute and originCity then
                                        local okRoute, res = pcall(tradeMgr.CanStartRoute, tradeMgr, me, originCity:GetID(), oid, c:GetID())
                                        if okRoute and type(res) == "boolean" then
                                            canStart = res
                                        end
                                    end
                                    if canStart ~= false then
                                        local dist = ""
                                        local distNum = 999
                                        if Map and Map.GetPlotDistance then
                                            local okD, d = pcall(Map.GetPlotDistance, ux, uy, cx, cy)
                                            if okD and type(d) == "number" and d == d then
                                                distNum = math.floor(d)
                                                dist = tostring(distNum)
                                            end
                                        end
                                        local cname = c.GetName and sanitizeTradeToken(c:GetName()) or ""
                                        local kind = (oid == me) and "domestic" or "foreign"
                                        local legalStr = (canStart == true) and "1" or ""
                                        local yieldsStr = collectRouteYields(originCity, oid, c:GetID(), "CalculateOriginYieldFromPotentialRoute")
                                        local destYieldsStr = collectRouteYields(originCity, oid, c:GetID(), "CalculateDestinationYieldFromPotentialRoute")
                                        local pathLenStr, tripsStr, turnsStr = collectRouteDuration(originCity, oid, c:GetID())
                                        table.insert(candidates, {
                                            legalRank = (canStart == true) and 0 or 1,
                                            distNum = distNum,
                                            encoded = table.concat({
                                                c:GetID(), cx, cy, oid, uid, cname, dist, kind, legalStr, yieldsStr,
                                                destYieldsStr, pathLenStr, tripsStr, turnsStr
                                            }, "_"),
                                        })
                                    end
                                end
                            end
                        end
                    end
                end
                table.sort(candidates, function(a, b)
                    if a.legalRank ~= b.legalRank then return a.legalRank < b.legalRank end
                    return a.distNum < b.distNum
                end)
                for i = 1, #candidates do
                    table.insert(targets, candidates[i].encoded)
                end
            end
            tradePart = table.concat({used, cap, table.concat(targets, "/")}, ":")
        end)

        religionUpgradesTradeStr = table.concat({
            relPart,
            table.concat(upgPromoParts, ";"),
            tradePart,
        }, "~")
    end)

    -- Candidate sites are heuristics from revealed terrain, not a promise that founding will succeed.
    local settlerSites = {}
    local settlerDetailsRows = {}
    local revealedResourceRows = {}
    local vis = PlayersVisibility and PlayersVisibility[me]
    if vis and Map.GetGridSize and Map.GetPlotDistance then
        local width, height = Map.GetGridSize()
        local wrapX = false
        if Map.IsWrapX then
            local okWX, wx = pcall(Map.IsWrapX)
            wrapX = okWX and wx == true
        end
        local function normX(x)
            if wrapX then return x % width end
            if x < 0 or x >= width then return nil end
            return x
        end
        local playerResources = player.GetResources and player:GetResources() or nil
        local function resourceVisible(rIdx)
            if not playerResources or not playerResources.IsResourceVisible then return true end
            local okV, v = pcall(playerResources.IsResourceVisible, playerResources, rIdx)
            return (not okV) or v == true
        end
        local yieldIdx = {
            FOOD = GameInfo.Yields and GameInfo.Yields.YIELD_FOOD and GameInfo.Yields.YIELD_FOOD.Index or 0,
            PROD = GameInfo.Yields and GameInfo.Yields.YIELD_PRODUCTION and GameInfo.Yields.YIELD_PRODUCTION.Index or 1,
        }
        local function plotYield(p, yIdx)
            if not p or not p.GetYield then return 0 end
            local okY, yv = pcall(p.GetYield, p, yIdx)
            return (okY and type(yv) == "number") and yv or 0
        end
        local function sortedKeys(tbl, limit)
            local keys = {}
            for k in pairs(tbl) do table.insert(keys, k) end
            table.sort(keys)
            if limit and #keys > limit then
                local out = {}
                for i = 1, limit do out[i] = keys[i] end
                return out
            end
            return keys
        end
        local function describeCitySite(cx, cy, centerPlot, dist)
            local water = centerPlot.IsFreshWater and centerPlot:IsFreshWater() or false
            local coastal = centerPlot.IsCoastalLand and centerPlot:IsCoastalLand() or false

            local cTerrIdx = centerPlot.GetTerrainType and centerPlot:GetTerrainType() or -1
            local cTerrRow = (cTerrIdx >= 0 and GameInfo.Terrains) and GameInfo.Terrains[cTerrIdx] or nil
            local cTerrType = cTerrRow and cTerrRow.TerrainType or ""
            local isPlainsHill = (cTerrType == "TERRAIN_PLAINS_HILLS")

            local foodR1, prodR1 = 0, 0
            local nwCount, nwRing1, nwRing3, adjCount, chopCount = 0, 0, 0, 0, 0
            local luxSet, stratSet, bonusSet, nwSet = {}, {}, {}, {}
            local seen = {}

            for ry = -3, 3 do
                local ty = cy + ry
                if ty >= 0 and ty < height then
                    for rx = -3, 3 do
                        local tx = normX(cx + rx)
                        if tx ~= nil then
                            local d = Map.GetPlotDistance(cx, cy, tx, ty)
                            if d >= 1 and d <= 3 then
                                local pIdx = ty * width + tx
                                if not seen[pIdx] then
                                    seen[pIdx] = true
                                    local okRev, rev = pcall(vis.IsRevealed, vis, tx, ty)
                                    local tp = okRev and rev and Map.GetPlot(tx, ty) or nil
                                    if tp then
                                        local tOwner = tp:GetOwner()
                                        local fIdx = tp.GetFeatureType and tp:GetFeatureType() or -1
                                        local fRow = (fIdx >= 0 and GameInfo.Features) and GameInfo.Features[fIdx] or nil
                                        local fType = fRow and fRow.FeatureType or ""
                                        local isNW = fRow and (fRow.NaturalWonder == true or fRow.NaturalWonder == 1)
                                        if isNW then
                                            nwSet[fType] = true
                                            if d <= 2 then
                                                nwCount = nwCount + 1
                                                if d == 1 then nwRing1 = nwRing1 + 1 end
                                            else
                                                nwRing3 = nwRing3 + 1
                                            end
                                        end

                                        if d <= 2 and (tOwner == -1 or tOwner == me) then
                                            if d == 1 then
                                                foodR1 = foodR1 + plotYield(tp, yieldIdx.FOOD)
                                                prodR1 = prodR1 + plotYield(tp, yieldIdx.PROD)
                                            end

                                            local isMtn = tp.IsMountain and tp:IsMountain() or false
                                            if isMtn or fType == "FEATURE_GEOTHERMAL_FISSURE" or fType == "FEATURE_REEF" then
                                                adjCount = adjCount + 1
                                            end
                                            if fType == "FEATURE_FOREST" or fType == "FEATURE_JUNGLE" then
                                                chopCount = chopCount + 1
                                            end

                                            local rIdx = tp.GetResourceType and tp:GetResourceType() or -1
                                            if rIdx >= 0 and GameInfo.Resources and resourceVisible(rIdx) then
                                                local rRow = GameInfo.Resources[rIdx]
                                                if rRow then
                                                    local rClass = rRow.ResourceClassType or ""
                                                    if rClass == "RESOURCECLASS_LUXURY" then
                                                        luxSet[rRow.ResourceType] = true
                                                    elseif rClass == "RESOURCECLASS_STRATEGIC" then
                                                        stratSet[rRow.ResourceType] = true
                                                    elseif rClass == "RESOURCECLASS_BONUS" then
                                                        bonusSet[rRow.ResourceType] = true
                                                    end
                                                end
                                            end
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
            end

            return {
                x = cx, y = cy, distance = dist,
                water = water, coastal = coastal, plainsHill = isPlainsHill,
                foodR1 = foodR1, prodR1 = prodR1,
                nwCount = nwCount, nwRing1 = nwRing1, nwRing3 = nwRing3, adjCount = adjCount, chopCount = chopCount,
                luxuries = sortedKeys(luxSet, 6),
                strategics = sortedKeys(stratSet, 6),
                bonuses = sortedKeys(bonusSet, 6),
                nwTypes = sortedKeys(nwSet, 4),
            }
        end

        local hostileCoords = {}
        for hostile in string.gmatch(hostiles or "", "[^;]+") do
            local _, _, _, hx, hy = string.match(hostile, "^([^,]+),([^,]+),([^,]+),([^,]+),([^,]+)")
            if hx and hy then table.insert(hostileCoords, {x = tonumber(hx), y = tonumber(hy)}) end
        end

        local anchors = {}
        for _, unit in player:GetUnits():Members() do
            local row = GameInfo.Units[unit:GetType()]
            if row and row.UnitType == "UNIT_SETTLER" then
                local ux, uy = unit:GetX(), unit:GetY()
                table.insert(anchors, {x = ux, y = uy})
                local preCandidates = {}
                local seenCell = {}
                for dy = -10, 10 do
                    local y = uy + dy
                    if y >= 0 and y < height then
                        for dx = -10, 10 do
                            local x = normX(ux + dx)
                            if x ~= nil then
                                local dist = Map.GetPlotDistance(ux, uy, x, y)
                                local cellKey = y * width + x
                                if dist <= 10 and not seenCell[cellKey] then
                                    seenCell[cellKey] = true
                                    local okV, revealed = pcall(vis.IsRevealed, vis, x, y)
                                    local p = okV and revealed and Map.GetPlot(x, y) or nil
                                    if p and not p:IsWater() and not p:IsImpassable() and not p:IsMountain() then
                                        local owner = p:GetOwner()
                                        local valid = owner == -1 or owner == me
                                        if valid then
                                            for _, city in player:GetCities():Members() do
                                                if Map.GetPlotDistance(x, y, city:GetX(), city:GetY()) < 4 then valid = false break end
                                            end
                                        end
                                        if valid then
                                            for cy = math.max(0, y - 3), math.min(height - 1, y + 3) do
                                                for cx = -3, 3 do
                                                    local tx = normX(x + cx)
                                                    if tx ~= nil and Map.GetPlotDistance(x, y, tx, cy) < 4 then
                                                        local seenR, isRev = pcall(vis.IsRevealed, vis, tx, cy)
                                                        local cp = seenR and isRev and Map.GetPlot(tx, cy) or nil
                                                        if cp and cp.IsCity and cp:IsCity() then valid = false break end
                                                    end
                                                end
                                                if not valid then break end
                                            end
                                        end
                                        if valid then
                                            for _, h in ipairs(hostileCoords) do
                                                if Map.GetPlotDistance(x, y, h.x, h.y) <= 2 then valid = false break end
                                            end
                                        end
                                        if valid then
                                            table.insert(preCandidates, describeCitySite(x, y, p, dist))
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
                local sites = sampleSettlerSites(preCandidates, width, function(s)
                    -- At the destination the relevant operation is founding, not moving to the same plot.
                    if s.distance == 0 then
                        for _, action in ipairs(collectUnitActions(unit)) do
                            if action == "found_city" then return true end
                        end
                        return false
                    end
                    local mArgs = {[UnitOperationTypes.PARAM_X] = s.x, [UnitOperationTypes.PARAM_Y] = s.y}
                    local okMove, canMove = pcall(UnitManager.CanStartOperation, unit, UnitOperationTypes.MOVE_TO, nil, mArgs)
                    return okMove and canMove
                end)
                for i = 1, #sites do
                    local s = sites[i]
                    table.insert(settlerSites, table.concat({unit:GetID(), s.x, s.y, s.distance, tostring(s.water)}, ","))
                    table.insert(settlerDetailsRows, table.concat({
                        unit:GetID(), s.x, s.y,
                        s.coastal and "1" or "0",
                        s.plainsHill and "1" or "0",
                        math.floor(s.foodR1 + 0.5),
                        math.floor(s.prodR1 + 0.5),
                        s.nwCount, s.adjCount, s.chopCount,
                        table.concat(s.luxuries, ","),
                        table.concat(s.strategics, ","),
                        table.concat(s.bonuses, ","),
                        table.concat(s.nwTypes, ","), s.nwRing1, s.nwRing3,
                    }, "~"))
                end
            end
        end

        if #anchors == 0 then
            for _, city in player:GetCities():Members() do
                table.insert(anchors, {x = city:GetX(), y = city:GetY()})
                break
            end
        end

        -- Extra[39]: Unclaimed/friendly revealed luxury & strategic resources for expansion direction
        pcall(function()
            if not Map.GetPlotCount or not GameInfo.Resources then return end
            local count = Map.GetPlotCount()
            local found = {}
            for idx = 0, count - 1 do
                local plot = Map.GetPlotByIndex(idx)
                if plot then
                    local owner = plot:GetOwner()
                    if owner == -1 then
                        local rIdx = plot.GetResourceType and plot:GetResourceType() or -1
                        if rIdx >= 0 and resourceVisible(rIdx) then
                            local rRow = GameInfo.Resources[rIdx]
                            if rRow then
                                local rClass = rRow.ResourceClassType or ""
                                if rClass == "RESOURCECLASS_LUXURY" or rClass == "RESOURCECLASS_STRATEGIC" then
                                    local px, py = plot:GetX(), plot:GetY()
                                    local okRev, rev = pcall(vis.IsRevealed, vis, px, py)
                                    if okRev and rev then
                                        local minDist = 999
                                        for _, a in ipairs(anchors) do
                                            local d = Map.GetPlotDistance(a.x, a.y, px, py)
                                            if d < minDist then minDist = d end
                                        end
                                        table.insert(found, {
                                            x = px, y = py,
                                            kind = rClass == "RESOURCECLASS_LUXURY" and "LUXURY" or "STRATEGIC",
                                            code = rRow.ResourceType, owner = owner, dist = minDist,
                                        })
                                    end
                                end
                            end
                        end
                    end
                end
            end
            table.sort(found, function(a, b)
                if a.dist ~= b.dist then return a.dist < b.dist end
                if a.kind ~= b.kind then return a.kind < b.kind end
                if a.x ~= b.x then return a.x < b.x end
                return a.y < b.y
            end)
            for i = 1, math.min(#found, 30) do
                local r = found[i]
                table.insert(revealedResourceRows, table.concat({r.x, r.y, r.kind, r.code, r.owner}, "~"))
            end
        end)
    end

    -- Extra[13]: Match metadata & enabled game modes
    local matchMetaStr = ""
    pcall(function()
        local function cleanMeta(v)
            local s = cleanStr(v)
            s = s:gsub("[~:]", " ")
            if s:match("^LOC_") then return "" end
            return s
        end

        local rulesetVal = ""
        if GameConfiguration and GameConfiguration.GetRuleSet then
            local okR, r = pcall(GameConfiguration.GetRuleSet)
            if okR and r then rulesetVal = cleanMeta(r) end
        end

        local civType, civName, leaderType, leaderName = "", "", "", ""
        local diffType, diffName = "", ""
        local pc = PlayerConfigurations and PlayerConfigurations[me] or nil
        if pc then
            if pc.GetCivilizationTypeName then
                local ok, v = pcall(pc.GetCivilizationTypeName, pc)
                if ok and v then civType = cleanMeta(v) end
            end
            if pc.GetCivilizationShortDescription then
                local ok, v = pcall(pc.GetCivilizationShortDescription, pc)
                if ok and v then civName = cleanMeta(v) end
            end
            if pc.GetLeaderTypeName then
                local ok, v = pcall(pc.GetLeaderTypeName, pc)
                if ok and v then leaderType = cleanMeta(v) end
            end
            if pc.GetLeaderName then
                local ok, v = pcall(pc.GetLeaderName, pc)
                if ok and v then leaderName = cleanMeta(v) end
            end
            if pc.GetHandicapTypeID then
                local ok, hId = pcall(pc.GetHandicapTypeID, pc)
                if ok and hId ~= nil and GameInfo and GameInfo.Difficulties then
                    local dRow = GameInfo.Difficulties[hId]
                    if dRow then
                        diffType = cleanMeta(dRow.DifficultyType or "")
                        diffName = cleanMeta(dRow.Name or "")
                    end
                end
            end
        end
        if diffType == "" and GameConfiguration and GameConfiguration.GetValue then
            local ok, hVal = pcall(GameConfiguration.GetValue, "GAME_HANDICAP")
            if ok and hVal ~= nil then
                local dRow = GameInfo and GameInfo.Difficulties and GameInfo.Difficulties[hVal] or nil
                if dRow then
                    diffType = cleanMeta(dRow.DifficultyType or "")
                    diffName = cleanMeta(dRow.Name or "")
                elseif type(hVal) == "string" then
                    diffType = cleanMeta(hVal)
                end
            end
        end

        local speedType, speedName = "", ""
        if GameConfiguration then
            local spVal = nil
            if GameConfiguration.GetGameSpeedType then
                local ok, v = pcall(GameConfiguration.GetGameSpeedType)
                if ok and v ~= nil then spVal = v end
            end
            if spVal == nil and GameConfiguration.GetValue then
                local ok, v = pcall(GameConfiguration.GetValue, "GAME_SPEED_TYPE")
                if ok and v ~= nil then spVal = v end
            end
            if spVal ~= nil then
                local sRow = GameInfo and GameInfo.GameSpeeds and GameInfo.GameSpeeds[spVal] or nil
                if sRow then
                    speedType = cleanMeta(sRow.GameSpeedType or "")
                    speedName = cleanMeta(sRow.Name or "")
                elseif type(spVal) == "string" then
                    speedType = cleanMeta(spVal)
                end
            end
        end

        local mapScript, mapName, mapSizeType, mapSizeName = "", "", "", ""
        if MapConfiguration then
            if MapConfiguration.GetScript then
                local ok, v = pcall(MapConfiguration.GetScript)
                if ok and v then mapScript = tostring(v) end
            end
            if mapScript == "" and MapConfiguration.GetValue then
                local ok, v = pcall(MapConfiguration.GetValue, "MAP_SCRIPT")
                if ok and v then mapScript = tostring(v) end
            end
            local msVal = nil
            if MapConfiguration.GetMapSize then
                local ok, v = pcall(MapConfiguration.GetMapSize)
                if ok and v ~= nil then msVal = v end
            end
            if msVal == nil and MapConfiguration.GetValue then
                local ok, v = pcall(MapConfiguration.GetValue, "MAP_SIZE")
                if ok and v ~= nil then msVal = v end
            end
            if msVal ~= nil then
                local mRow = GameInfo and GameInfo.Maps and GameInfo.Maps[msVal] or nil
                if mRow then
                    mapSizeType = cleanMeta(mRow.MapSizeType or "")
                    mapSizeName = cleanMeta(mRow.Name or "")
                elseif type(msVal) == "string" then
                    mapSizeType = cleanMeta(msVal)
                end
            end
        end
        if mapScript ~= "" and DB and DB.ConfigurationQuery then
            local escaped = mapScript:gsub("'", "''")
            local okQ, rows = pcall(DB.ConfigurationQuery, "SELECT Name FROM Maps WHERE File = '" .. escaped .. "' LIMIT 1")
            if okQ and type(rows) == "table" and rows[1] and rows[1].Name then
                mapName = cleanMeta(rows[1].Name)
            end
        end
        local cleanMapScript = cleanMeta(mapScript)

        local modeCandidates = {}
        local seenModes = {}
        local function addModeCandidate(cfgId, locName)
            if type(cfgId) ~= "string" or cfgId == "" or seenModes[cfgId] then return end
            seenModes[cfgId] = true
            table.insert(modeCandidates, { id = cfgId, name = locName or "" })
        end
        local knownModes = {
            { "GAMEMODE_APOCALYPSE", "LOC_GAMEMODE_APOCALYPSE_NAME" },
            { "GAMEMODE_DRAMATICAGES", "LOC_GAMEMODE_DRAMATICAGES_NAME" },
            { "GAMEMODE_MONOPOLIES", "LOC_GAMEMODE_MONOPOLIES_NAME" },
            { "GAMEMODE_SECRETSOCIETIES", "LOC_GAMEMODE_SECRETSOCIETIES_NAME" },
            { "GAMEMODE_HEROES", "LOC_GAMEMODE_HEROES_NAME" },
            { "GAMEMODE_TOWERDEFENSE", "LOC_GAMEMODE_TOWERDEFENSE_NAME" },
            { "GAMEMODE_BARBARIANCLANS", "LOC_GAMEMODE_BARBARIANCLANS_NAME" },
            { "GAMEMODE_BARBARIAN_CLANS", "LOC_GAMEMODE_BARBARIAN_CLANS_NAME" },
            { "GAMEMODE_TREE_RANDOMIZER", "LOC_GAMEMODE_TREE_RANDOMIZER_NAME" },
        }
        for _, m in ipairs(knownModes) do
            addModeCandidate(m[1], m[2])
        end
        if DB and DB.ConfigurationQuery then
            local okP, pRows = pcall(DB.ConfigurationQuery,
                "SELECT DISTINCT ConfigurationId, Name FROM Parameters WHERE GroupId = 'GameModes' AND ConfigurationGroup = 'Game'")
            if okP and type(pRows) == "table" then
                for _, r in ipairs(pRows) do
                    addModeCandidate(r.ConfigurationId, r.Name)
                end
            end
            local okG, gRows = pcall(DB.ConfigurationQuery, "SELECT DISTINCT GameModeType, Name FROM GameModeItems")
            if okG and type(gRows) == "table" then
                for _, r in ipairs(gRows) do
                    addModeCandidate(r.GameModeType, r.Name)
                end
            end
        end

        local enabledModes = {}
        if GameConfiguration and GameConfiguration.GetValue then
            for _, cand in ipairs(modeCandidates) do
                local okV, val = pcall(GameConfiguration.GetValue, cand.id)
                if okV and (val == true or val == 1 or val == "1" or val == "true" or (type(val) == "number" and val > 0)) then
                    local mid = cleanMeta(cand.id)
                    local mname = cleanMeta(cand.name)
                    if mid ~= "" then
                        table.insert(enabledModes, mid .. ":" .. mname)
                    end
                end
            end
        end

        matchMetaStr = table.concat({
            rulesetVal, civType, civName, leaderType, leaderName,
            diffType, diffName, speedType, speedName,
            cleanMapScript, mapName, mapSizeType, mapSizeName,
            table.concat(enabledModes, ";"),
        }, "~")
    end)

    local remaining, dedicationOptions, activeDedications = dedicationChoices(me)
    local dedicationRows = {}
    for _, row in pairs(dedicationOptions) do
        local name = Locale.Lookup(row.CategoryDescription):gsub("[|;~]", " ")
        table.insert(dedicationRows, row.CommemorationType .. "~" .. name)
    end
    table.sort(dedicationRows)
    local techPrerequisites = {}
    if GameInfo.TechnologyPrereqs then
        for row in GameInfo.TechnologyPrereqs() do
            table.insert(techPrerequisites, row.Technology .. ":" .. row.PrereqTech)
        end
    end
    local militaryStrength = ""
    pcall(function()
        local value = 0
        for _, unit in player:GetUnits():Members() do
            local row = GameInfo.Units[unit:GetType()]
            local strength = row and math.max(row.Combat or 0, row.RangedCombat or 0, row.Bombard or 0) or 0
            local damage = optionalNum(unit.GetDamage, unit)
            if damage == "" then return end
            value = value + strength * math.max(0, 100 - tonumber(damage)) / 100
        end
        militaryStrength = tostring(value)
    end)
    local victoryRows = {}
    pcall(function()
        local dip = player:GetDiplomacy()
        local knownMajors, aliveMajors = {}, 0
        for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
            local other = Players[oid]
            if other and other:IsAlive() and other:IsMajor() then
                aliveMajors = aliveMajors + 1
                if oid == me or dip:HasMet(oid) then table.insert(knownMajors, oid) end
            end
        end
        local function emit(oid, key, value)
            local n = tonumber(value)
            if n and n == n and math.abs(n) < math.huge and n >= 0 then
                table.insert(victoryRows, table.concat({oid, key, tostring(n)}, ","))
            end
        end
        for _, oid in ipairs(knownMajors) do
            local other = Players[oid]
            local ok, team = pcall(other.GetTeam, other)
            if ok and GameInfo.Victories and Game.GetVictoryProgressForTeam then
                for row in GameInfo.Victories() do
                    local enabled, active = pcall(Game.IsVictoryEnabled, row.VictoryType)
                    if enabled then emit(oid, "enabled_" .. row.VictoryType, active and 1 or 0) end
                    if enabled and active then
                        local measured, progress = pcall(Game.GetVictoryProgressForTeam, row.VictoryType, team)
                        if measured then emit(oid, row.VictoryType, progress) end
                    end
                end
            end
            -- Independent components for interpreting victory progress. Each probe is optional.
            pcall(function()
                local stats = other:GetStats()
                for key, method in pairs({science_points="GetScienceVictoryPoints", science_needed="GetScienceVictoryPointsTotalNeeded",
                    science_per_turn="GetScienceVictoryPointsPerTurn", diplomatic_points="GetDiplomaticVictoryPoints",
                    tourism="GetTourism", military_strength="GetMilitaryStrength", tech_count="GetNumTechsResearched",
                    civic_count="GetNumCivicsCompleted", religion_cities="GetNumCitiesFollowingReligion"}) do
                    emit(oid, key, optionalNum(stats[method], stats))
                end
                if oid == me then
                    local measured = optionalNum(stats.GetMilitaryStrength, stats)
                    if measured ~= "" then militaryStrength = measured end
                end
            end)
            emit(oid, "score", optionalNum(other.GetScore, other))
            pcall(function()
                local c = other:GetCulture()
                emit(oid, "domestic_tourists", optionalNum(c.GetStaycationers, c))
                local tourists, maxDomestic, complete = 0, 0, #knownMajors == aliveMajors
                for _, rival in ipairs(knownMajors) do
                    if rival ~= oid then
                        local foreign = tonumber(optionalNum(c.GetTouristsFrom, c, rival))
                        local opponentCulture = Players[rival]:GetCulture()
                        local domestic = tonumber(optionalNum(opponentCulture.GetStaycationers, opponentCulture))
                        if not foreign or not domestic then complete = false
                        else tourists = tourists + foreign; maxDomestic = math.max(maxDomestic, domestic) end
                    end
                end
                if complete and aliveMajors > 1 then
                    emit(oid, "visiting_tourists", tourists)
                    emit(oid, "tourists_needed", maxDomestic + 1)
                end
            end)
            pcall(function()
                local captured = 0
                for _, city in other:GetCities():Members() do
                    if city:IsOriginalCapital() then captured = captured + 1 end
                end
                emit(oid, "original_capitals", captured)
                if PlayerManager and PlayerManager.GetWasEverAliveMajorsCount then
                    local measured, total = pcall(PlayerManager.GetWasEverAliveMajorsCount)
                    if measured then emit(oid, "capitals_needed", total) end
                end
            end)
            pcall(function()
                local founded = other:GetReligion():GetReligionTypeCreated()
                if founded >= 0 then
                    local converted = 0
                    for _, rival in ipairs(knownMajors) do
                        if Players[rival]:GetReligion():GetReligionInMajorityOfCities() == founded then converted = converted + 1 end
                    end
                    emit(oid, "known_converted_civs", converted)
                    emit(oid, "religion_needed", aliveMajors)
                    if #knownMajors == aliveMajors then emit(oid, "converted_civs", converted) end
                end
            end)
            pcall(function()
                local limit = GameInfo.GlobalParameters["DIPLOMATIC_VICTORY_POINTS_REQUIRED"]
                if limit then emit(oid, "diplomatic_needed", limit.Value) end
            end)
        end
    end)
    local terminal = ""
    if finished then
        pcall(function()
            local ownTeam = player:GetTeam()
            local victoryName = type(victory) == "number" and GameInfo.Victories and GameInfo.Victories[victory]
            terminal = table.concat({tostring(ownTeam), tostring(winner or -1),
                cleanStr(victoryName and victoryName.VictoryType or tostring(victory or "")),
                player:IsAlive() and "0" or "1"}, ",")
        end)
    end
    local techCount, civicCount = "", ""
    pcall(function()
        local total = 0
        for row in GameInfo.Technologies() do if techs:HasTech(row.Index) then total = total + 1 end end
        techCount = tostring(total)
    end)
    pcall(function()
        local total = 0
        for row in GameInfo.Civics() do if culture:HasCivic(row.Index) then total = total + 1 end end
        civicCount = tostring(total)
    end)
    local researchDetails = {}
    pcall(function()
        for row in GameInfo.Technologies() do
            if techs:CanResearch(row.Index) then
                local ok, boosted = pcall(techs.HasBoostBeenTriggered, techs, row.Index)
                table.insert(researchDetails, table.concat({row.TechnologyType,
                    optionalNum(techs.GetResearchProgress, techs, row.Index),
                    optionalNum(techs.GetResearchCost, techs, row.Index),
                    ok and type(boosted) == "boolean" and (boosted and "1" or "0") or ""}, ","))
            end
        end
        for row in GameInfo.Civics() do
            if culture:CanProgress(row.Index) then
                local ok, boosted = pcall(culture.HasBoostBeenTriggered, culture, row.Index)
                table.insert(researchDetails, table.concat({row.CivicType,
                    optionalNum(culture.GetCulturalProgress, culture, row.Index),
                    optionalNum(culture.GetCultureCost, culture, row.Index),
                    ok and type(boosted) == "boolean" and (boosted and "1" or "0") or ""}, ","))
            end
        end
    end)
    local cityStatusRows = {}
    pcall(function()
        local pDists = player.GetDistricts and player:GetDistricts() or nil
        for _, city in player:GetCities():Members() do
            local occupied, underSiege, turnsToRebel = "", "", ""
            local okO, occ = pcall(function() return city:IsOccupied() end)
            if okO and type(occ) == "boolean" then occupied = occ and "1" or "0" end
            local pDist = (pDists and city.GetDistrictID) and pDists:FindID(city:GetDistrictID()) or nil
            if pDist then
                local okS, siege = pcall(function() return pDist:IsUnderSiege() end)
                if okS and type(siege) == "boolean" then underSiege = siege and "1" or "0" end
            end
            if city.GetCulturalIdentity then
                local okCI, ci = pcall(city.GetCulturalIdentity, city)
                if okCI and ci then
                    local tc = optionalNum(ci.GetTurnsToConversion, ci)
                    if tc == "" then tc = optionalNum(ci.GetTurnsToDisloyalty, ci) end
                    if tc ~= "" and tonumber(tc) and tonumber(tc) > 0 then turnsToRebel = tc end
                end
            end
            table.insert(cityStatusRows, table.concat({city:GetID(), occupied, underSiege, turnsToRebel}, ","))
        end
    end)
    local strategicCtxParts = {"", "", ""}
    pcall(function()
        if Game.GetEras then
            local okE, eras = pcall(Game.GetEras)
            if okE and eras and eras.GetCurrentEra then
                strategicCtxParts[1] = optionalNum(eras.GetCurrentEra, eras)
            end
        end
    end)
    pcall(function()
        if GameClimate and GameClimate.GetClimateChangeLevel then
            strategicCtxParts[2] = optionalNum(GameClimate.GetClimateChangeLevel, GameClimate)
        end
    end)
    pcall(function()
        local dip = player:GetDiplomacy()
        if dip and dip.GetWarWeariness then
            local totalWW, seen = 0, false
            for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                local other = Players[oid]
                if oid ~= me and other and other:IsMajor() and dip:HasMet(oid) then
                    local okW, ww = pcall(dip.GetWarWeariness, dip, oid)
                    if okW and type(ww) == "number" and ww == ww and math.abs(ww) < math.huge then
                        totalWW = totalWW + ww
                        seen = true
                    end
                end
            end
            if seen then strategicCtxParts[3] = tostring(totalWW) end
        end
    end)
    local purchaseObserved, purchases, cityBuildings = pcall(inspectPurchases, player)

    -- Extra[33]: Religion founding, beliefs, and spread_religion targets
    local religionExtrasStr = ""
    pcall(function()
        local rel = player.GetReligion and player:GetReligion() or nil
        local gRel = Game.GetReligion and Game.GetReligion() or nil
        local canFoundRel = false
        if blocking == "ENDTURN_BLOCKING_FOUND_RELIGION" or blocking == "ENDTURN_BLOCKING_RELIGION" then canFoundRel = true end
        if not canFoundRel and rel and rel.CanCreateReligion then
            local okCF, cf = pcall(rel.CanCreateReligion, rel)
            if okCF and cf == true then canFoundRel = true end
        end
        local availRels = {}
        if canFoundRel and GameInfo.Religions then
            local takenRels = {}
            if gRel and gRel.GetReligions then
                local okGR, list = pcall(gRel.GetReligions, gRel)
                if okGR and type(list) == "table" then
                    for _, rInfo in ipairs(list) do
                        if rInfo and rInfo.Religion ~= nil then takenRels[rInfo.Religion] = true end
                    end
                end
            end
            for row in GameInfo.Religions() do
                if row.ReligionType ~= "RELIGION_PANTHEON" and not takenRels[row.Index] then
                    table.insert(availRels, row.ReligionType)
                end
            end
        end
        local canAddBelief = (blocking == "ENDTURN_BLOCKING_ADD_BELIEF" or blocking == "ENDTURN_BLOCKING_BELIEF") or canFoundRel
        local availBeliefs = {}
        if canAddBelief and GameInfo.Beliefs then
            local takenB = {}
            if gRel and gRel.GetReligions then
                local okGR, list = pcall(gRel.GetReligions, gRel)
                if okGR and type(list) == "table" then
                    for _, rInfo in ipairs(list) do
                        if rInfo and type(rInfo.Beliefs) == "table" then
                            for _, bIdx in ipairs(rInfo.Beliefs) do takenB[bIdx] = true end
                        end
                    end
                end
            end
            for row in GameInfo.Beliefs() do
                if row.BeliefClassType ~= "BELIEF_CLASS_PANTHEON" and not takenB[row.Index] then
                    table.insert(availBeliefs, row.BeliefType)
                end
            end
        end
        local spreadTargets = {}
        local spreadOp = UnitOperationTypes and UnitOperationTypes.SPREAD_RELIGION or nil
        if not spreadOp and GameInfo.UnitOperations then
            local opRow = GameInfo.UnitOperations["UNITOPERATION_SPREAD_RELIGION"]
            spreadOp = opRow and opRow.Hash or nil
        end
        if spreadOp and UnitManager and UnitManager.CanStartOperation and Players then
            local dip = player:GetDiplomacy()
            for _, u in player:GetUnits():Members() do
                local charges = safeNum(u.GetSpreadCharges, u)
                if charges > 0 and u:GetMovesRemaining() > 0 then
                    local uid = u:GetID()
                    for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                        local other = Players[oid]
                        if other and other:IsAlive() and (oid == me or (dip and dip:HasMet(oid))) then
                            for _, c in other:GetCities():Members() do
                                local cx, cy = c:GetX(), c:GetY()
                                local params = {
                                    [UnitOperationTypes.PARAM_X0] = cx,
                                    [UnitOperationTypes.PARAM_Y0] = cy,
                                }
                                local okSp, canSp = pcall(UnitManager.CanStartOperation, u, spreadOp, nil, params)
                                if not (okSp and type(canSp) == "boolean") then
                                    okSp, canSp = pcall(UnitManager.CanStartOperation, u, spreadOp, nil, {
                                        [UnitOperationTypes.PARAM_X] = cx,
                                        [UnitOperationTypes.PARAM_Y] = cy,
                                    })
                                end
                                if okSp and canSp == true then
                                    local cname = c.GetName and (cleanStr(c:GetName()):gsub("[/:~_|;,&=]", " "):gsub("%s+", " ")) or ""
                                    table.insert(spreadTargets, table.concat({
                                        uid, cx, cy, c:GetID(), oid, cname, math.floor(charges)
                                    }, "_"))
                                end
                            end
                        end
                    end
                end
            end
        end
        if canFoundRel or #availRels > 0 or #availBeliefs > 0 or #spreadTargets > 0 then
            religionExtrasStr = table.concat({
                canFoundRel and "1" or "0",
                table.concat(availRels, "/"),
                table.concat(availBeliefs, "/"),
                table.concat(spreadTargets, "/"),
            }, "~")
        end
    end)

    -- Extra[34]: Spy missions & travel targets
    local spyTasksList = {}
    pcall(function()
        local travelOp = UnitOperationTypes and UnitOperationTypes.SPY_TRAVEL or nil
        if not travelOp and GameInfo.UnitOperations then
            local row = GameInfo.UnitOperations["UNITOPERATION_SPY_TRAVEL"]
            travelOp = row and row.Hash or nil
        end
        local spyMissionRows = {}
        if GameInfo.UnitOperations then
            for row in GameInfo.UnitOperations() do
                if row.OperationType and row.OperationType:match("^UNITOPERATION_SPY_") and row.OperationType ~= "UNITOPERATION_SPY_TRAVEL" then
                    table.insert(spyMissionRows, row)
                end
            end
        end
        local dip = player:GetDiplomacy()
        for _, u in player:GetUnits():Members() do
            local uRow = GameInfo.Units and GameInfo.Units[u:GetType()] or nil
            if uRow and uRow.UnitType == "UNIT_SPY" and u:GetMovesRemaining() > 0 then
                local ux, uy = u:GetX(), u:GetY()
                local missions = {}
                for _, mRow in ipairs(spyMissionRows) do
                    local okM, canM = pcall(UnitManager.CanStartOperation, u, mRow.Hash, nil, {
                        [UnitOperationTypes.PARAM_X0] = ux,
                        [UnitOperationTypes.PARAM_Y0] = uy,
                    })
                    if okM and canM == true then
                        table.insert(missions, mRow.OperationType)
                    end
                end
                local travelTargets = {}
                if travelOp and Players then
                    for oid = 0, (GameDefines.MAX_PLAYERS or 64) - 1 do
                        local other = Players[oid]
                        if other and other:IsAlive() and (oid == me or (dip and dip:HasMet(oid))) then
                            for _, c in other:GetCities():Members() do
                                local cx, cy = c:GetX(), c:GetY()
                                if not (cx == ux and cy == uy) then
                                    local okT, canT = pcall(UnitManager.CanStartOperation, u, travelOp, nil, {
                                        [UnitOperationTypes.PARAM_X0] = cx,
                                        [UnitOperationTypes.PARAM_Y0] = cy,
                                    })
                                    if okT and canT == true then
                                        local cname = c.GetName and (cleanStr(c:GetName()):gsub("[/:~_|;,&=]", " "):gsub("%s+", " ")) or ""
                                        table.insert(travelTargets, table.concat({c:GetID(), cx, cy, oid, cname}, "_"))
                                    end
                                end
                            end
                        end
                    end
                end
                table.insert(spyTasksList, table.concat({
                    u:GetID(), ux, uy, table.concat(missions, "/"), table.concat(travelTargets, "/")
                }, ","))
            end
        end
    end)

    -- Extra[35]: World Congress active voting state
    local congressStr = ""
    pcall(function()
        local wc = Game and Game.GetWorldCongress and Game.GetWorldCongress() or nil
        if not wc then return end
        local isVoting = blocking == "ENDTURN_BLOCKING_WORLD_CONGRESS" or blocking == "ENDTURN_BLOCKING_WORLD_CONGRESS_SESSION"
        if Game.GetCurrentTurnSegment and DB and DB.MakeHash then
            local segment = Game.GetCurrentTurnSegment()
            isVoting = isVoting or segment == DB.MakeHash("TURNSEG_WORLDCONGRESS_1")
                or segment == DB.MakeHash("TURNSEG_WORLDCONGRESS_2")
        end
        if not isVoting and wc.IsInSession then
            local okS, inS = pcall(wc.IsInSession, wc)
            isVoting = okS and inS == true
        end
        if not isVoting then return end
        local favor = safeNum(player.GetFavor, player)
        local resRows = {}
        if wc.GetResolutions then
            local okR, list = pcall(wc.GetResolutions, wc, me)
            if okR and type(list) == "table" then
                for _, item in pairs(list) do
                    local row = type(item) == "table" and GameInfo.Resolutions and GameInfo.Resolutions[item.Type]
                    local hash = type(item) == "table" and (item.Hash or (row and row.Hash))
                    if hash then
                        local rType = tostring(item.Type or "")
                        local rName = cleanStr(item.Name or rType):gsub("[~;,]", " ")
                        local optCount = tonumber(item.Options) or 2
                        table.insert(resRows, table.concat({tostring(hash), rType, rName, tostring(optCount)}, ","))
                    end
                end
            end
        end
        congressStr = table.concat({
            isVoting and "1" or "0",
            tostring(math.floor(favor)),
            table.concat(resRows, ";"),
        }, "~")
    end)

    -- Extra[36]: Per-city citizen worked/locked tiles, purchasable plots, and swappable plots
    local cityTileMgmtRows = {}
    pcall(function()
        local function queryFlag(citizens, names, plot)
            if not citizens then return nil end
            local px, py = plot:GetX(), plot:GetY()
            local pid = plot.GetIndex and plot:GetIndex() or nil
            for _, name in ipairs(names) do
                local fn = citizens[name]
                if type(fn) == "function" then
                    local ok, val = pcall(fn, citizens, px, py)
                    if ok and type(val) == "boolean" then return val end
                    if pid ~= nil then
                        ok, val = pcall(fn, citizens, pid)
                        if ok and type(val) == "boolean" then return val end
                    end
                end
            end
            return nil
        end

        local function ownerCityIdOf(plot)
            if Cities and Cities.GetPlotPurchaseCity then
                local okC, ownerCity = pcall(Cities.GetPlotPurchaseCity, plot)
                if okC and ownerCity and ownerCity.GetID then
                    return ownerCity:GetID()
                end
            end
            if plot.GetWorkingCity then
                local okW, wCity = pcall(plot.GetWorkingCity, plot)
                if okW and wCity and wCity.GetID then
                    return wCity:GetID()
                end
            end
            return nil
        end

        local purchaseCmd = CityCommandTypes and CityCommandTypes.PURCHASE or nil
        local swapCmd = CityCommandTypes and CityCommandTypes.SWAP_TILE_OWNER or nil
        local balance = 0
        if player.GetTreasury then
            local okB, bal = pcall(player:GetTreasury().GetGoldBalance, player:GetTreasury())
            if okB and type(bal) == "number" then balance = bal end
        end

        local function canPurchasePlot(city, plot)
            if not purchaseCmd then return false end
            local px, py = plot:GetX(), plot:GetY()
            local pid = plot:GetIndex()
            local candidates = {}
            if CityCommandTypes.PARAM_PLOT_PURCHASE ~= nil then
                if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                    table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_PURCHASE] = true, [CityCommandTypes.PARAM_X] = px, [CityCommandTypes.PARAM_Y] = py})
                    table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_PURCHASE] = 1, [CityCommandTypes.PARAM_X] = px, [CityCommandTypes.PARAM_Y] = py})
                end
                table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_PURCHASE] = pid})
            end
            if CityCommandTypes.PARAM_PLOT_ID ~= nil then
                table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_ID] = pid})
            end
            if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                table.insert(candidates, {[CityCommandTypes.PARAM_X] = px, [CityCommandTypes.PARAM_Y] = py})
            end
            for _, cand in ipairs(candidates) do
                local okS, canS = pcall(CityManager.CanStartCommand, city, purchaseCmd, false, cand, true)
                if okS and canS then return true end
            end
            return false
        end

        local function canSwapPlot(city, plot)
            if not swapCmd then return false end
            local px, py = plot:GetX(), plot:GetY()
            local pid = plot:GetIndex()
            local candidates = {}
            if CityCommandTypes.PARAM_PLOT_ID ~= nil then
                table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_ID] = pid})
            end
            if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                table.insert(candidates, {[CityCommandTypes.PARAM_X] = px, [CityCommandTypes.PARAM_Y] = py})
            end
            for _, cand in ipairs(candidates) do
                local okS, canS = pcall(CityManager.CanStartCommand, city, swapCmd, false, cand, true)
                if okS and canS then return true end
            end
            return false
        end

        for _, city in player:GetCities():Members() do
            local cid = city:GetID()
            local cx, cy = city:GetX(), city:GetY()
            local citizens = city.GetCitizens and city:GetCitizens() or nil
            local cityGold = city.GetGold and city:GetGold() or nil
            local workedList, purchList, swapList = {}, {}, {}

            local seenPlot = {}
            for dx = -3, 3 do
                for dy = -3, 3 do
                    local px, py = cx + dx, cy + dy
                    if Map.GetPlot then
                        local plot = Map.GetPlot(px, py)
                        if plot then
                            local pid = plot:GetIndex()
                            if not seenPlot[pid] and Map.GetPlotDistance(cx, cy, plot:GetX(), plot:GetY()) <= 3 then
                                seenPlot[pid] = true
                                local rx, ry = plot:GetX(), plot:GetY()
                                local owner = plot:GetOwner()
                                if owner == me then
                                    local oCityId = ownerCityIdOf(plot)
                                    if (rx ~= cx or ry ~= cy) and (oCityId == nil or oCityId == cid) then
                                        local isWorked = queryFlag(citizens, {"IsPlotWorked"}, plot)
                                        local isLocked = queryFlag(citizens, {"IsPlotLocked", "IsForcedWorking", "IsPlotForced"}, plot)
                                        if isWorked == true or isLocked == true then
                                            table.insert(workedList, table.concat({rx, ry, isLocked == true and "1" or "0"}, "_"))
                                        end
                                    elseif oCityId ~= nil and oCityId ~= cid and canSwapPlot(city, plot) then
                                        table.insert(swapList, table.concat({rx, ry, oCityId}, "_"))
                                    end
                                elseif owner == -1 and canPurchasePlot(city, plot) then
                                    local cost = 0
                                    if cityGold and cityGold.GetPlotPurchaseCost then
                                        local okC, cVal = pcall(cityGold.GetPlotPurchaseCost, cityGold, pid)
                                        if okC and type(cVal) == "number" then cost = math.floor(cVal + 0.5) end
                                    end
                                    if cost > 0 and (balance >= cost or #purchList < 18) then
                                        table.insert(purchList, {x = rx, y = ry, cost = cost})
                                    end
                                end
                            end
                        end
                    end
                end
            end

            table.sort(purchList, function(a, b)
                if a.cost ~= b.cost then return a.cost < b.cost end
                if a.x ~= b.x then return a.x < b.x end
                return a.y < b.y
            end)
            local purchStrs = {}
            for i = 1, math.min(#purchList, 18) do
                table.insert(purchStrs, table.concat({purchList[i].x, purchList[i].y, purchList[i].cost}, "_"))
            end

            if #workedList > 0 or #purchStrs > 0 or #swapList > 0 then
                table.insert(cityTileMgmtRows, table.concat({
                    cid,
                    table.concat(workedList, "/"),
                    table.concat(purchStrs, "/"),
                    table.concat(swapList, "/"),
                }, "~"))
            end
        end
    end)

    -- Extra[37]: Builder chop / harvest / clear capabilities and nearby chop/harvest targets
    local builderExtraRows = {}
    pcall(function()
        local removeFeatOp = UnitOperationTypes and UnitOperationTypes.REMOVE_FEATURE or nil
        if not removeFeatOp and GameInfo.UnitOperations and GameInfo.UnitOperations.UNITOPERATION_REMOVE_FEATURE then
            removeFeatOp = GameInfo.UnitOperations.UNITOPERATION_REMOVE_FEATURE.Hash
        end
        local harvestOp = UnitOperationTypes and UnitOperationTypes.HARVEST_RESOURCE or nil
        if not harvestOp and GameInfo.UnitOperations and GameInfo.UnitOperations.UNITOPERATION_HARVEST_RESOURCE then
            harvestOp = GameInfo.UnitOperations.UNITOPERATION_HARVEST_RESOURCE.Hash
        end

        local function canOpAtCurrent(unit, op)
            if not op then return false end
            local ux, uy = unit:GetX(), unit:GetY()
            local xyParams = {}
            if UnitOperationTypes.PARAM_X ~= nil and UnitOperationTypes.PARAM_Y ~= nil then
                xyParams[UnitOperationTypes.PARAM_X] = ux
                xyParams[UnitOperationTypes.PARAM_Y] = uy
            end
            local ok1, can1 = pcall(UnitManager.CanStartOperation, unit, op, nil, xyParams)
            if ok1 and can1 then return true end
            local ok2, can2 = pcall(UnitManager.CanStartOperation, unit, op, nil, {})
            return ok2 and can2
        end

        local function ownerCityIdOf(plot)
            if Cities and Cities.GetPlotPurchaseCity then
                local okC, c = pcall(Cities.GetPlotPurchaseCity, plot)
                if okC and c and c.GetID then return c:GetID() end
            end
            return -1
        end

        local playerTechs = player:GetTechs()
        local playerResources = player.GetResources and player:GetResources() or nil
        local chopCandidates = {}
        local seenChop = {}
        local removableFeatures = {
            FEATURE_FOREST = true,
            FEATURE_JUNGLE = true,
            FEATURE_MARSH = true,
        }
        local ownCivilians = {}
        for _, u in player:GetUnits():Members() do
            local uInfo = GameInfo.Units and GameInfo.Units[u:GetType()]
            if uInfo and (uInfo.FormationClass == "FORMATION_CLASS_CIVILIAN" or uInfo.BuildCharges and uInfo.BuildCharges > 0) then
                ownCivilians[u:GetX() .. "," .. u:GetY()] = u:GetID()
            end
        end

        for _, city in player:GetCities():Members() do
            local cx, cy = city:GetX(), city:GetY()
            for dx = -3, 3 do
                for dy = -3, 3 do
                    local plot = Map.GetPlot and Map.GetPlot(cx + dx, cy + dy) or nil
                    if plot and plot:GetOwner() == me then
                        local pid = plot:GetIndex()
                        if not seenChop[pid] then
                            seenChop[pid] = true
                            local px, py = plot:GetX(), plot:GetY()
                            local hasDist = (plot.GetDistrictType and plot:GetDistrictType() >= 0) or false
                            local hasWonder = (plot.GetWonderType and plot:GetWonderType() >= 0) or false
                            if not hasDist and not hasWonder then
                                local oCityId = ownerCityIdOf(plot)
                                local fIdx = plot.GetFeatureType and plot:GetFeatureType() or -1
                                local fRow = (fIdx >= 0 and GameInfo.Features) and GameInfo.Features[fIdx] or nil
                                if fRow and removableFeatures[fRow.FeatureType] then
                                    local techReq = fRow.RemoveTech
                                    local unlocked = not techReq or techReq == ""
                                    if not unlocked and GameInfo.Technologies and GameInfo.Technologies[techReq] then
                                        local okT, hasT = pcall(playerTechs.HasTech, playerTechs, GameInfo.Technologies[techReq].Index)
                                        unlocked = okT and hasT == true
                                    end
                                    if unlocked then
                                        table.insert(chopCandidates, {
                                            x = px, y = py, kind = "FEATURE", code = fRow.FeatureType, ownerCityId = oCityId
                                        })
                                    end
                                end
                                local rIdx = plot.GetResourceType and plot:GetResourceType() or -1
                                local rRow = (rIdx >= 0 and GameInfo.Resources) and GameInfo.Resources[rIdx] or nil
                                if rRow and rRow.ResourceClassType == "RESOURCECLASS_BONUS" then
                                    local resVis = true
                                    if playerResources and playerResources.IsResourceVisible then
                                        local okV, vis = pcall(playerResources.IsResourceVisible, playerResources, rIdx)
                                        if okV then resVis = vis end
                                    end
                                    local harvestTech = rRow.HarvestTech
                                    local unlocked = not harvestTech or harvestTech == ""
                                    if not unlocked and GameInfo.Technologies and GameInfo.Technologies[harvestTech] then
                                        local okT, hasT = pcall(playerTechs.HasTech, playerTechs, GameInfo.Technologies[harvestTech].Index)
                                        unlocked = okT and hasT == true
                                    end
                                    if resVis and unlocked then
                                        table.insert(chopCandidates, {
                                            x = px, y = py, kind = "RESOURCE", code = rRow.ResourceType, ownerCityId = oCityId
                                        })
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end

        for _, u in player:GetUnits():Members() do
            local okC, charges = pcall(u.GetBuildCharges, u)
            if okC and type(charges) == "number" and charges > 0 then
                local ux, uy = u:GetX(), u:GetY()
                local curPlot = Map.GetPlot and Map.GetPlot(ux, uy) or nil
                local featCode, resCode = "", ""
                if curPlot then
                    local fIdx = curPlot.GetFeatureType and curPlot:GetFeatureType() or -1
                    local fRow = (fIdx >= 0 and GameInfo.Features) and GameInfo.Features[fIdx] or nil
                    if fRow then featCode = fRow.FeatureType or "" end
                    local rIdx = curPlot.GetResourceType and curPlot:GetResourceType() or -1
                    local rRow = (rIdx >= 0 and GameInfo.Resources) and GameInfo.Resources[rIdx] or nil
                    if rRow then resCode = rRow.ResourceType or "" end
                end
                local canRF = canOpAtCurrent(u, removeFeatOp)
                local canHR = canOpAtCurrent(u, harvestOp)
                local nearby = {}
                local uid = u:GetID()
                for _, cand in ipairs(chopCandidates) do
                    local occ = ownCivilians[cand.x .. "," .. cand.y]
                    if not (cand.x == ux and cand.y == uy) and (occ == nil or occ == uid) then
                        local dist = Map.GetPlotDistance(ux, uy, cand.x, cand.y)
                        table.insert(nearby, {
                            x = cand.x, y = cand.y, kind = cand.kind, code = cand.code,
                            dist = dist, ownerCityId = cand.ownerCityId,
                        })
                    end
                end
                table.sort(nearby, function(a, b)
                    if a.dist ~= b.dist then return a.dist < b.dist end
                    if a.kind ~= b.kind then return a.kind < b.kind end
                    if a.x ~= b.x then return a.x < b.x end
                    return a.y < b.y
                end)
                local nearStrs = {}
                for i = 1, math.min(#nearby, 12) do
                    local t = nearby[i]
                    table.insert(nearStrs, table.concat({
                        t.x, t.y, t.kind, t.code, t.dist, t.ownerCityId
                    }, "_"))
                end
                table.insert(builderExtraRows, table.concat({
                    uid,
                    canRF and "1" or "0",
                    canHR and "1" or "0",
                    featCode,
                    resCode,
                    table.concat(nearStrs, "/"),
                    charges,
                }, "~"))
            end
        end
    end)

    return table.concat({"observed", tostring(player:IsTurnActive()), blocking, tostring(UI.CanEndTurn()),
        tostring(finished),
        tech and tech.TechnologyType or "", civic and civic.CivicType or "",
        table.concat(research, ","), table.concat(civics, ","), table.concat(units, ";"),
        table.concat(cities, ";"), table.concat(policies, ","), data,
        readyUnit and readyUnit:GetID() or "", table.concat(production, ";"),
        table.concat(availablePolicies, ";"), table.concat(readyActions, ","),
        combat, hostiles, attacks,
        economyStr, table.concat(cityStatesList, ";"), table.concat(metCivsList, ";"),
        table.concat(cityMetaList, ";"), table.concat(availGovsList, ","),
        table.concat(builderTasksList, ";"),
        table.concat(placementCandidatesList, ";"),
        worldWondersStr,
        diplomacyDetailsStr,
        governorsStr,
        greatPeopleStr,
        religionUpgradesTradeStr, table.concat(settlerSites, ";"), matchMetaStr,
        table.concat(allUnitActions, ";"), tostring(remaining), table.concat(dedicationRows, ";"),
        table.concat(activeDedications, ","), table.concat(techPrerequisites, ";"),
        purchaseObserved and purchases or "", purchaseObserved and cityBuildings or "",
        table.concat(activeWonderSitesList, ";"), mapInfoStr,
        table.concat(activeDistrictSitesList, ";"), table.concat(victoryRows, ";"), militaryStrength, terminal, techCount, civicCount, table.concat(buildOptionRows, ";"), table.concat(researchDetails, ";"),
        table.concat(cityStatusRows, ";"), table.concat(strategicCtxParts, ","),
        religionExtrasStr, table.concat(spyTasksList, ";"), congressStr,
        table.concat(cityTileMgmtRows, ";"), table.concat(builderExtraRows, ";"),
        table.concat(settlerDetailsRows, ";"), table.concat(revealedResourceRows, ";"),
        table.concat(unitMoveRows, ";"), table.concat(completedDistrictSitesList, ";")}, "|")
end
local ok, result = pcall(inspect)
if ok then respond(result) else respond("unknown|" .. tostring(result)) end
