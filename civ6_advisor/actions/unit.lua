local function action()
    local unit = player:GetUnits():FindID(args.unit_id)
    if unit == nil then return "blocked|The local player does not own that unit" end
    local parameters = {}
    if args.x ~= nil and plotAt(args.x, args.y) == nil then return "blocked|Tile is outside the map" end

    if options.command then
        local command = UnitCommandTypes[options.command]
        if command == nil and GameInfo.UnitCommands then
            local row = GameInfo.UnitCommands["UNITCOMMAND_" .. options.command]
            command = row and row.Hash
        end
        if command == nil then return "blocked|This unit command is unavailable" end
        if args.item then
            local promotion = GameInfo.UnitPromotions[args.item]
            if promotion == nil then return "blocked|Unknown unit promotion" end
            if not promotionAvailable(unit, promotion, promotionPrerequisites()) then
                return "blocked|This unit has not met the promotion requirements"
            end
            parameters[UnitCommandTypes.PARAM_PROMOTION_TYPE] = promotion.Hash
        end
        local testVisible = options.command ~= "UPGRADE"
        if not UnitManager.CanStartCommand(unit, command, parameters, testVisible) then
            return "blocked|The game cannot start that unit command"
        end
        return submit(function() return UnitManager.RequestCommand(unit, command, parameters) end)
    end

    local operationName = options.skip and "SKIP_TURN" or options.operation
    local operation = UnitOperationTypes[operationName]
    if operationName == "SPY_MISSION" then
        local spy = GameInfo.Units[unit:GetType()]
        if spy == nil or spy.UnitType ~= "UNIT_SPY" or not args.item:match("^UNITOPERATION_SPY_") then
            return "blocked|Expected a spy and a spy-specific mission"
        end
        local row = GameInfo.UnitOperations[args.item]
        operation = row and row.Hash
    elseif operation == nil then
        local row = GameInfo.UnitOperations["UNITOPERATION_" .. operationName]
        operation = row and row.Hash
    end
    if operation == nil then return "blocked|This unit operation is unavailable" end

    if operationName == "MAKE_TRADE_ROUTE" or operationName == "SPY_TRAVEL" or operationName == "SPY_MISSION" then
        local x, y = args.x or unit:GetX(), args.y or unit:GetY()
        parameters[UnitOperationTypes.PARAM_X0] = x
        parameters[UnitOperationTypes.PARAM_Y0] = y
        if operationName == "MAKE_TRADE_ROUTE" then
            if CityManager.GetCityAt(x, y) == nil then return "blocked|Trade route requires a destination city" end
            parameters[UnitOperationTypes.PARAM_X1] = unit:GetX()
            parameters[UnitOperationTypes.PARAM_Y1] = unit:GetY()
        end
    elseif args.x ~= nil then
        parameters[UnitOperationTypes.PARAM_X] = args.x
        parameters[UnitOperationTypes.PARAM_Y] = args.y
    end
    if options.attack then parameters[UnitOperationTypes.PARAM_MODIFIERS] = UnitOperationMoveModifiers.ATTACK end
    if operationName == "BUILD_IMPROVEMENT" then
        local improvement = GameInfo.Improvements[args.item]
        if improvement == nil then return "blocked|Unknown improvement" end
        parameters[UnitOperationTypes.PARAM_IMPROVEMENT_TYPE] = improvement.Hash
        parameters[UnitOperationTypes.PARAM_X] = unit:GetX()
        parameters[UnitOperationTypes.PARAM_Y] = unit:GetY()
    elseif operationName == "REMOVE_FEATURE" or operationName == "HARVEST_RESOURCE" then
        if UnitOperationTypes.PARAM_X ~= nil and UnitOperationTypes.PARAM_Y ~= nil then
            parameters[UnitOperationTypes.PARAM_X] = unit:GetX()
            parameters[UnitOperationTypes.PARAM_Y] = unit:GetY()
        end
        if not UnitManager.CanStartOperation(unit, operation, nil, parameters) then
            parameters = {}
        end
    end
    if not UnitManager.CanStartOperation(unit, operation, nil, parameters) then
        return "blocked|The game cannot start that unit operation"
    end
    return submit(function() return UnitManager.RequestOperation(unit, operation, parameters) end)
end
