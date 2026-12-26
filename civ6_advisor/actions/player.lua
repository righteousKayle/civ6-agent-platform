local function action()
    if options.mandatory then
        local blocker = EndTurnBlockingTypes[args.blocker]
        if blocker == nil or NotificationManager.GetFirstEndTurnBlocking(me) ~= blocker then
            return "blocked|The requested choice is no longer pending"
        end
        if args.blocker == "ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK" then
            local look = PlayerOperations.WORLD_CONGRESS_LOOKED_AT_AVAILABLE
            if look == nil then return "blocked|Congress acknowledgement unavailable" end
            return submit(function() return UI.RequestPlayerOperation(me, look, {}) end)
        end
        if args.blocker == "ENDTURN_BLOCKING_EMERGENCY_NEEDS_ATTENTION" then
            local manager = Game.GetEmergencyManager and Game.GetEmergencyManager()
            local reject = PlayerOperations.REJECT_EMERGENCY
            local pending
            for _, entry in pairs(manager and manager:GetEmergencyInfoTable(me) or {}) do
                if entry.HasBegun == false and entry.TargetID ~= me and entry.TargetID ~= nil
                    and entry.EmergencyType ~= nil then
                    if pending then return "blocked|Ambiguous emergency response" end
                    pending = entry
                end
            end
            if not pending or not reject then return "blocked|No identifiable emergency to decline" end
            local choice = {
                [PlayerOperations.PARAM_EMERGENCY_TYPE] = pending.EmergencyType,
                [PlayerOperations.PARAM_OTHER_PLAYER] = pending.TargetID
            }
            return submit(function() return UI.RequestPlayerOperation(me, reject, choice) end)
        end
        if args.blocker == "ENDTURN_BLOCKING_CONSIDER_RAZE_CITY" or
            args.blocker == "ENDTURN_BLOCKING_CONSIDER_DISLOYAL_CITY" then
            local cities = player:GetCities()
            local city
            if args.blocker == "ENDTURN_BLOCKING_CONSIDER_DISLOYAL_CITY" then
                city = cities:GetNextRebelledCity()
            else
                city = cities:GetNextCapturedCity()
            end
            if not city or city:GetOwner() ~= me or not CityDestroyDirectives or CityDestroyDirectives.KEEP == nil then
                return "blocked|No captured city can be kept"
            end
            local keep = {[UnitOperationTypes.PARAM_FLAGS] = CityDestroyDirectives.KEEP}
            if not CityManager.CanStartCommand(city, CityCommandTypes.DESTROY, keep) then
                return "blocked|The city cannot currently be kept"
            end
            return submit(function() return CityManager.RequestCommand(city, CityCommandTypes.DESTROY, keep) end)
        end
        if args.blocker == "ENDTURN_BLOCKING_ARTIFACT" then
            local unit = player:GetUnits():GetNextExtractingArchaeologist()
            local archaeology = unit and unit:GetArchaeology()
            local artifact = archaeology and Game.GetArtifactByIndex(archaeology:GetArtifactIndex())
            if not artifact or not artifact.ActingPlayerID or artifact.ActingPlayerID < 0 then
                return "blocked|Missing artifact origin"
            end
            local origin = {[PlayerOperations.PARAM_PLAYER_ONE] = artifact.ActingPlayerID}
            return submit(function() return UI.RequestPlayerOperation(me, PlayerOperations.CHOOSE_ARTIFACT_PLAYER, origin) end)
        end
        local spy = player:GetDiplomacy():GetNextEscapingSpyID()
        if not spy or not player:GetUnits():FindID(spy) then return "blocked|No escaping spy" end
        local route = {[PlayerOperations.PARAM_DISTRICT_TYPE] = GameInfo.Districts.DISTRICT_CITY_CENTER.Index}
        return submit(function() return UI.RequestPlayerOperation(me, PlayerOperations.SET_ESCAPE_ROUTE, route) end)
    end
    if options.end_turn then
        if NotificationManager and NotificationManager.GetFirstEndTurnBlocking and EndTurnBlockingTypes and
                EndTurnBlockingTypes.ENDTURN_BLOCKING_COMMEMORATION_AVAILABLE ~= nil and
                NotificationManager.GetFirstEndTurnBlocking(me) == EndTurnBlockingTypes.ENDTURN_BLOCKING_COMMEMORATION_AVAILABLE then
            return "blocked|An era dedication must be selected before ending the turn"
        end
        if UI.CanEndTurn and not UI.CanEndTurn() then return "blocked|The game is blocking end turn" end
        return submit(function() return UI.RequestAction(ActionTypes.ACTION_ENDTURN) end)
    end
    if options.policy then
        local culture = player:GetCulture()
        local policy = GameInfo.Policies[args.item]
        if policy == nil or args.slot >= culture:GetNumPolicySlots() or
                not culture:CanSlotPolicy(policy.Index, args.slot) then
            return "blocked|The game cannot place that policy in that slot"
        end
        return submit(function()
            return culture:RequestPolicyChanges({args.slot}, {[args.slot] = policy.Hash})
        end)
    end
    if options.government then
        local government = GameInfo.Governments[args.item]
        local culture = player:GetCulture()
        if government == nil or not culture:IsGovernmentUnlocked(government.Index) or
                culture:GetCurrentGovernment() == government.Index then
            return "blocked|The government is unknown, locked, or already active"
        end
        return submit(function() return culture:RequestChangeGovernment(government.Index) end)
    end

    local op = options.operation
    local operation = PlayerOperations[op]
    if operation == nil then return "blocked|This player operation is unavailable in the current ruleset" end
    local params = {}
    if op == "COMMEMORATE" then
        local item = GameInfo.CommemorationTypes and GameInfo.CommemorationTypes[args.item]
        local remaining, choices = dedicationChoices(me)
        if not item or remaining < 1 or not choices[item.Index] then
            return "blocked|That era dedication cannot currently be selected"
        end
        params[PlayerOperations.PARAM_COMMEMORATION_TYPE] = item.Index
        return submit(function()
            local accepted = UI.RequestPlayerOperation(me, operation, params)
            if accepted ~= false then
                pcall(function()
                    local popup = ContextPtr:LookUpControl("/InGame/DedicationPopup")
                    if popup then UIManager:DequeuePopup(popup) end
                end)
            end
            return accepted
        end)
    end
    if options.table then
        local item = GameInfo[options.table][args.item]
        if item == nil then return "blocked|Unknown game item" end
        params[PlayerOperations["PARAM_" .. options.key]] = item[options.field]
        if op == "RESEARCH" and not player:GetTechs():CanResearch(item.Index) then
            return "blocked|That technology cannot currently be researched"
        end
        if op == "PROGRESS_CIVIC" and not player:GetCulture():CanProgress(item.Index) then
            return "blocked|That civic cannot currently be researched"
        end
    end
    if args.city_id ~= nil then
        if ownedCity(args.city_id) == nil then return "blocked|The local player does not own that city" end
        params[PlayerOperations.PARAM_CITY_DEST] = args.city_id
        params[PlayerOperations.PARAM_PLAYER_ONE] = me
    end
    if args.promotion then
        local promotion = GameInfo.GovernorPromotions[args.promotion]
        if promotion == nil then return "blocked|Unknown governor promotion" end
        params[PlayerOperations.PARAM_GOVERNOR_PROMOTION_TYPE] = promotion.Index
    end
    if args.target_player ~= nil then
        local influence = player:GetInfluence()
        if influence:GetTokensToGive() == 0 or not influence:CanGiveTokensToPlayer(args.target_player) then
            return "blocked|No envoy can be sent to that player"
        end
        params[PlayerOperations.PARAM_PLAYER_ONE] = args.target_player
        params[PlayerOperations.PARAM_FLAGS] = 0
    end
    if args.individual_id ~= nil then
        local greatPeople = Game.GetGreatPeople()
        local individual = args.individual_id
        params[PlayerOperations.PARAM_GREAT_PERSON_INDIVIDUAL_TYPE] = individual
        if op == "RECRUIT_GREAT_PERSON" and not greatPeople:CanRecruitPerson(me, individual) then
            return "blocked|The great person cannot be recruited"
        end
        if op == "REJECT_GREAT_PERSON" and not greatPeople:CanRejectPerson(me, individual) then
            return "blocked|The great person cannot be passed"
        end
        if op == "PATRONIZE_GREAT_PERSON" then
            local yieldType = GameInfo.Yields[args.currency == "gold" and "YIELD_GOLD" or "YIELD_FAITH"].Index
            if not greatPeople:CanPatronizePerson(me, individual, yieldType) then
                return "blocked|The great person cannot be patronized"
            end
            params[PlayerOperations.PARAM_YIELD_TYPE] = yieldType
        end
    end
    if args.resolution ~= nil then
        local congress = Game.GetWorldCongress()
        local legal = false
        for _, entry in pairs(congress and congress:GetResolutions(me) or {}) do
            if type(entry) == "table" then
                local row = GameInfo.Resolutions and entry.Type ~= nil and GameInfo.Resolutions[entry.Type]
                local hash = entry.Hash or (row and row.Hash) or (type(entry.Type) == "number" and entry.Type or nil)
                if hash == args.resolution and args.votes > 0 then
                    local targets = entry.PossibleTargets
                    legal = (type(targets) == "table" and targets[args.target_index+1] ~= nil)
                        or ((type(targets) ~= "table" or next(targets) == nil) and args.target_index == 0)
                end
            end
        end
        if not legal then return "blocked|Invalid resolution or target" end
        params[PlayerOperations.PARAM_RESOLUTION_TYPE] = args.resolution
        params[PlayerOperations.PARAM_RESOLUTION_OPTION] = args.option
        params[PlayerOperations.PARAM_RESOLUTION_SELECTION] = args.target_index
        params[PlayerOperations.PARAM_WORLD_CONGRESS_VOTES] = args.votes
    end
    return submit(function() return UI.RequestPlayerOperation(me, operation, params) end)
end
