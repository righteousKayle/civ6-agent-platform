local function purchaseParameters(kind, item, yieldIndex)
    local params = {
        [CityCommandTypes["PARAM_" .. kind .. "_TYPE"]] = item.Hash,
        [CityCommandTypes.PARAM_YIELD_TYPE] = yieldIndex,
    }
    if kind == "UNIT" then
        params[CityCommandTypes.PARAM_MILITARY_FORMATION_TYPE] = MilitaryFormationTypes.STANDARD_MILITARY_FORMATION
    end
    return params
end

local function inspectPurchases(player)
    local purchases, buildings = {}, {}
    local religion = player.GetReligion and player:GetReligion()
    local currencies = {
        {name = "gold", yieldType = "YIELD_GOLD", balance = player:GetTreasury():GetGoldBalance()},
        {name = "faith", yieldType = "YIELD_FAITH", balance = religion and religion:GetFaithBalance() or 0},
    }
    for _, city in player:GetCities():Members() do
        local cityGold, cityBuildings = city:GetGold(), city:GetBuildings()
        local cityBuildingsRow = {city:GetID()}
        for _, entry in ipairs({
            {"UNIT", GameInfo.Units, "UnitType", "IsUnitFaithPurchaseEnabled"},
            {"BUILDING", GameInfo.Buildings, "BuildingType", "IsBuildingFaithPurchaseEnabled"},
        }) do
            local kind, rows, typeField = entry[1], entry[2], entry[3]
            for item in rows() do
                if kind == "BUILDING" and cityBuildings:HasBuilding(item.Index) then
                    table.insert(cityBuildingsRow, item[typeField])
                elseif item.IsWonder ~= true and item.IsWonder ~= 1 then
                    for _, currency in ipairs(currencies) do
                        local faithEnabled = cityGold[entry[4]]
                        if currency.balance > 0 and (item.PurchaseYield == currency.yieldType or
                            (currency.name == "faith" and faithEnabled and faithEnabled(cityGold, item.Hash))) then
                            local yieldIndex = GameInfo.Yields[currency.yieldType].Index
                            local params = purchaseParameters(kind, item, yieldIndex)
                            if CityManager.CanStartCommand(city, CityCommandTypes.PURCHASE, false, params, true) then
                                local cost
                                if kind == "UNIT" then
                                    cost = cityGold:GetPurchaseCost(yieldIndex, item.Hash,
                                        MilitaryFormationTypes.STANDARD_MILITARY_FORMATION)
                                else
                                    cost = cityGold:GetPurchaseCost(yieldIndex, item.Hash)
                                end
                                if type(cost) == "number" and cost > 0 and cost <= currency.balance then
                                    table.insert(purchases, table.concat({city:GetID(), item[typeField], currency.name, cost}, ","))
                                end
                            end
                        end
                    end
                end
            end
        end
        table.insert(buildings, table.concat(cityBuildingsRow, ","))
    end
    return table.concat(purchases, ";"), table.concat(buildings, ";")
end
