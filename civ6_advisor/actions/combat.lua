-- Observe only targets that the local player can currently see.
local function inspectCombat(me, player)
    local visibility = PlayersVisibility and PlayersVisibility[me]
    if not visibility then return "unavailable", "", "" end
    local diplomacy = player:GetDiplomacy()
    local cities, units, enemies = {}, {}, {}
    for _, city in player:GetCities():Members() do cities[#cities + 1] = city end
    for _, unit in player:GetUnits():Members() do units[#units + 1] = unit end

    local function addTarget(owner, entity, kind, damage, walls)
        local x, y = entity:GetX(), entity:GetY()
        local nearest = -1
        for _, own in ipairs(cities) do
            local distance = Map.GetPlotDistance(x, y, own:GetX(), own:GetY())
            if nearest < 0 or distance < nearest then nearest = distance end
        end
        enemies[#enemies + 1] = {owner = owner, id = entity:GetID(), kind = kind, x = x, y = y,
            damage = damage, walls = walls, distance = nearest}
    end

    for id = 0, GameDefines.MAX_PLAYERS - 1 do
        local other = Players[id]
        if id ~= me and other and other:IsAlive()
                and (other:IsBarbarian() or diplomacy:IsAtWarWith(id)) then
            for _, unit in other:GetUnits():Members() do
                if visibility:IsVisible(unit:GetX(), unit:GetY()) and visibility:IsUnitVisible(unit)
                        and not unit:IsDelayedDeath() then
                    local row = GameInfo.Units[unit:GetType()]
                    addTarget(id, unit, row and row.UnitType or "UNKNOWN_UNIT", unit:GetDamage(), -1)
                end
            end
            for _, city in other:GetCities():Members() do
                if visibility:IsVisible(city:GetX(), city:GetY()) then
                    local district = CityManager.GetDistrictAt(Map.GetPlot(city:GetX(), city:GetY()))
                    local damage = district and district:GetDamage(DefenseTypes.DISTRICT_GARRISON) or -1
                    local walls = district and district:GetDamage(DefenseTypes.DISTRICT_OUTER) or -1
                    addTarget(id, city, "CITY", damage, walls)
                end
            end
        end
    end

    table.sort(enemies, function(a, b)
        if a.distance ~= b.distance then return a.distance < b.distance end
        if a.owner ~= b.owner then return a.owner < b.owner end
        if a.id ~= b.id then return a.id < b.id end
        return a.kind < b.kind
    end)
    local targets, attacks, seen = {}, {}, {}
    local function addAttack(name, id, target)
        local entry = table.concat({name, id, target.x, target.y}, ",")
        if not seen[entry] and #attacks < 48 then
            attacks[#attacks + 1], seen[entry] = entry, true
        end
    end
    for index = 1, math.min(#enemies, 48) do
        local target = enemies[index]
        targets[#targets + 1] = table.concat({target.owner, target.id, target.kind,
            target.x, target.y, target.damage, target.walls, target.distance}, ",")
        for _, unit in ipairs(units) do
            local row = GameInfo.Units[unit:GetType()]
            local distance = Map.GetPlotDistance(unit:GetX(), unit:GetY(), target.x, target.y)
            if row and distance > 0 and unit:GetMovesRemaining() > 0 then
                local args = {[UnitOperationTypes.PARAM_X] = target.x, [UnitOperationTypes.PARAM_Y] = target.y}
                if (row.RangedCombat or 0) > 0 and distance <= (row.Range or 0)
                        and UnitManager.CanStartOperation(unit, UnitOperationTypes.RANGE_ATTACK, nil, args) then
                    addAttack("ranged_attack", unit:GetID(), target)
                end
                if distance == 1 and (row.Combat or 0) > 0 and (row.RangedCombat or 0) == 0 then
                    args[UnitOperationTypes.PARAM_MODIFIERS] = UnitOperationMoveModifiers.ATTACK
                    if UnitManager.CanStartOperation(unit, UnitOperationTypes.MOVE_TO, nil, args) then
                        addAttack("melee_attack", unit:GetID(), target)
                    end
                end
            end
        end
        for _, city in ipairs(cities) do
            if Map.GetPlotDistance(city:GetX(), city:GetY(), target.x, target.y) <= 2 then
                local args = {[CityCommandTypes.PARAM_X] = target.x, [CityCommandTypes.PARAM_Y] = target.y}
                if CityManager.CanStartCommand(city, CityCommandTypes.RANGE_ATTACK, false, args, true) then
                    addAttack("city_ranged_attack", city:GetID(), target)
                end
            end
        end
    end
    return "observed", table.concat(targets, ";"), table.concat(attacks, ";")
end
