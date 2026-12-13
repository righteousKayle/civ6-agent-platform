local function action()
    local city = ownedCity(args.city_id)
    if city == nil then return "blocked|The local player does not own that city" end
    if args.x ~= nil and plotAt(args.x, args.y) == nil then return "blocked|Tile is outside the map" end
    if options.mode == "attack" then
        local command = CityCommandTypes.RANGE_ATTACK
        local parameters = {[CityCommandTypes.PARAM_X] = args.x, [CityCommandTypes.PARAM_Y] = args.y}
        if not CityManager.CanStartCommand(city, command, false, parameters, true) then
            return "blocked|The city cannot attack that tile"
        end
        return submit(function() return CityManager.RequestCommand(city, command, parameters) end)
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
