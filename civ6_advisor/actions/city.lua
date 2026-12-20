local function action()
    local city = ownedCity(args.city_id)
    if city == nil then return "blocked|The local player does not own that city" end
    local targetPlot = args.x ~= nil and plotAt(args.x, args.y) or nil
    if args.x ~= nil and targetPlot == nil then return "blocked|Tile is outside the map" end

    local function findStartableCommand(command, candidates)
        if command == nil then return nil end
        for _, candidate in ipairs(candidates) do
            local ok, canStart = pcall(CityManager.CanStartCommand, city, command, false, candidate, true)
            if ok and canStart then return candidate end
        end
        return nil
    end

    local function queryPlotFlag(citizens, methodNames, plot)
        if not citizens then return nil end
        local px, py = plot:GetX(), plot:GetY()
        local pid = plot.GetIndex and plot:GetIndex() or nil
        for _, name in ipairs(methodNames) do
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

    if options.mode == "attack" then
        local command = CityCommandTypes.RANGE_ATTACK
        local parameters = {[CityCommandTypes.PARAM_X] = args.x, [CityCommandTypes.PARAM_Y] = args.y}
        if not CityManager.CanStartCommand(city, command, false, parameters, true) then
            return "blocked|The city cannot attack that tile"
        end
        return submit(function() return CityManager.RequestCommand(city, command, parameters) end)
    end

    if options.mode == "purchase_plot" then
        local command = CityCommandTypes.PURCHASE
        if command == nil then return "blocked|Tile purchase command is unavailable" end
        local plotIndex = targetPlot:GetIndex()
        local cityGold = city.GetGold and city:GetGold() or nil
        if cityGold and cityGold.GetPlotPurchaseCost then
            local okCost, cost = pcall(cityGold.GetPlotPurchaseCost, cityGold, plotIndex)
            if okCost and type(cost) == "number" and cost > 0 then
                local balance = player:GetTreasury():GetGoldBalance()
                if balance < cost then
                    return "blocked|Insufficient gold to purchase that tile"
                end
            end
        end
        local candidates = {}
        if CityCommandTypes.PARAM_PLOT_PURCHASE ~= nil then
            if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_PLOT_PURCHASE] = true,
                    [CityCommandTypes.PARAM_X] = args.x,
                    [CityCommandTypes.PARAM_Y] = args.y,
                })
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_PLOT_PURCHASE] = 1,
                    [CityCommandTypes.PARAM_X] = args.x,
                    [CityCommandTypes.PARAM_Y] = args.y,
                })
            end
            table.insert(candidates, {
                [CityCommandTypes.PARAM_PLOT_PURCHASE] = plotIndex,
            })
        end
        if CityCommandTypes.PARAM_PLOT_ID ~= nil then
            table.insert(candidates, {
                [CityCommandTypes.PARAM_PLOT_ID] = plotIndex,
            })
        end
        if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
            table.insert(candidates, {
                [CityCommandTypes.PARAM_X] = args.x,
                [CityCommandTypes.PARAM_Y] = args.y,
            })
        end
        local params = findStartableCommand(command, candidates)
        if params == nil then return "blocked|The city cannot purchase that tile" end
        return submit(function() return CityManager.RequestCommand(city, command, params) end)
    end

    if options.mode == "swap_tile" then
        local command = CityCommandTypes.SWAP_TILE_OWNER
        if command == nil then return "blocked|Tile swapping is unavailable in the current ruleset" end
        if targetPlot:GetOwner() ~= me then
            return "blocked|Only tiles owned by the local player can be swapped"
        end
        local candidates = {}
        if CityCommandTypes.PARAM_PLOT_ID ~= nil then
            table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_ID] = targetPlot:GetIndex()})
        end
        if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
            table.insert(candidates, {
                [CityCommandTypes.PARAM_X] = args.x,
                [CityCommandTypes.PARAM_Y] = args.y,
            })
        end
        local params = findStartableCommand(command, candidates)
        if params == nil then return "blocked|The city cannot swap ownership of that tile" end
        return submit(function() return CityManager.RequestCommand(city, command, params) end)
    end

    if options.mode == "manage_citizen" then
        if targetPlot:GetOwner() ~= me then
            return "blocked|Only tiles owned by the local player can have citizens locked"
        end
        if args.x == city:GetX() and args.y == city:GetY() then
            return "blocked|Cannot lock or unlock the city center tile"
        end
        local citizens = city.GetCitizens and city:GetCitizens() or nil
        local currentLocked = queryPlotFlag(citizens, {"IsPlotLocked", "IsForcedWorking", "IsPlotForced"}, targetPlot)
        if currentLocked ~= nil and currentLocked == args.locked then
            return submit(function() return true end)
        end
        local command = CityCommandTypes.MANAGE_CITIZENS or CityCommandTypes.MANAGE or CityCommandTypes.SET_PLOT_LOCKED
        if command == nil then
            return "blocked|Citizen locking command is unavailable in the current UI context"
        end
        local candidates = {}
        local plotIndex = targetPlot:GetIndex()
        if CityCommandTypes.PARAM_MANAGE_CITIZEN ~= nil then
            if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_MANAGE_CITIZEN] = args.locked and 1 or 0,
                    [CityCommandTypes.PARAM_X] = args.x,
                    [CityCommandTypes.PARAM_Y] = args.y,
                })
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_MANAGE_CITIZEN] = args.locked,
                    [CityCommandTypes.PARAM_X] = args.x,
                    [CityCommandTypes.PARAM_Y] = args.y,
                })
            end
            if CityCommandTypes.PARAM_PLOT_ID ~= nil then
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_MANAGE_CITIZEN] = args.locked and 1 or 0,
                    [CityCommandTypes.PARAM_PLOT_ID] = plotIndex,
                })
            end
        end
        -- Toggle-style command requires knowing current lock state so we don't flip blindly.
        if currentLocked ~= nil then
            if CityCommandTypes.PARAM_PLOT_ID ~= nil then
                table.insert(candidates, {[CityCommandTypes.PARAM_PLOT_ID] = plotIndex})
            end
            if CityCommandTypes.PARAM_X ~= nil and CityCommandTypes.PARAM_Y ~= nil then
                table.insert(candidates, {
                    [CityCommandTypes.PARAM_X] = args.x,
                    [CityCommandTypes.PARAM_Y] = args.y,
                })
            end
        end
        local params = findStartableCommand(command, candidates)
        if params == nil then return "blocked|The city cannot change citizen lock on that tile" end
        return submit(function() return CityManager.RequestCommand(city, command, params) end)
    end

    local kind = args.item:match("^([A-Z]+)_")
    local tables = {UNIT = GameInfo.Units, BUILDING = GameInfo.Buildings,
                    DISTRICT = GameInfo.Districts, PROJECT = GameInfo.Projects}
    local field = tables[kind]
    local item = field and field[args.item]
    if item == nil then return "blocked|Unknown city production item" end
    if options.mode == "purchase" then
        if kind ~= "UNIT" and kind ~= "BUILDING" then return "blocked|Choose a unit or building to purchase" end
        local yieldType = GameInfo.Yields[args.currency == "gold" and "YIELD_GOLD" or "YIELD_FAITH"]
        local params = purchaseParameters(kind, item, yieldType.Index)
        if not CityManager.CanStartCommand(city, CityCommandTypes.PURCHASE, false, params, true) then
            return "blocked|The game cannot purchase that item"
        end
        return submit(function() return CityManager.RequestCommand(city, CityCommandTypes.PURCHASE, params) end)
    end

    if (kind == "DISTRICT" or item.IsWonder == true or item.IsWonder == 1) and args.x == nil then
        return "blocked|Placement requires x and y"
    end
    local params = {[CityOperationTypes["PARAM_" .. kind .. "_TYPE"]] = item.Hash}
    if args.x ~= nil then
        params[CityOperationTypes.PARAM_X] = args.x
        params[CityOperationTypes.PARAM_Y] = args.y
    end
    if not city:GetBuildQueue():CanProduce(item.Hash, true) or
            not CityManager.CanStartOperation(city, CityOperationTypes.BUILD, params, true) then
        return "blocked|The game cannot produce that item at the requested location"
    end
    params[CityOperationTypes.PARAM_INSERT_MODE] = args.append and
        CityOperationTypes.VALUE_APPEND or CityOperationTypes.VALUE_EXCLUSIVE
    return submit(function() return CityManager.RequestOperation(city, CityOperationTypes.BUILD, params) end)
end
