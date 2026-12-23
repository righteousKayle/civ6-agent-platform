local function action()
    if options.mode == "dialogue" then
        local pending = pendingDialogue(me)
        if not pending or pending.id ~= args.dialogue_id or pending.serial ~= args.statement_serial
                or not ("," .. pending.choices .. ","):find("," .. args.choice .. ",", 1, true) then
            return "blocked|The dialogue or its available replies changed"
        end
        return submit(function()
            if args.choice == "EXIT" then return DiplomacyManager.CloseSession(pending.id) end
            local response = args.choice == "WELCOME" and "POSITIVE" or "NEGATIVE"
            return DiplomacyManager.AddResponse(pending.id, me, response)
        end)
    end
    local target = args.target_player
    local diplomacy = player:GetDiplomacy()
    if target == me or Players[target] == nil or not diplomacy:HasMet(target) then
        return "blocked|Target must be a player you have met"
    end
    if options.mode == "open" then
        local interaction = args.interaction
        local other = Players[target]
        local atWar = diplomacy.IsAtWarWith and diplomacy:IsAtWarWith(target) or false
        local stateType = ""
        if other and other.GetDiplomaticAI and GameInfo and GameInfo.DiplomaticStates then
            local okAi, ai = pcall(other.GetDiplomaticAI, other)
            if okAi and ai and ai.GetDiplomaticStateIndex then
                local okS, s = pcall(ai.GetDiplomaticStateIndex, ai, me)
                local row = okS and s ~= nil and GameInfo.DiplomaticStates[s] or nil
                if row and row.StateType then stateType = row.StateType end
            end
        end
        local isFriend = stateType == "DIPLO_STATE_DECLARED_FRIEND" or stateType == "DIPLO_STATE_ALLIED"
        if not isFriend and diplomacy.HasDeclaredFriendship then
            local okF, f = pcall(diplomacy.HasDeclaredFriendship, diplomacy, target)
            isFriend = okF and f == true
        end
        if not isFriend and diplomacy.HasAllied then
            local okA, a = pcall(diplomacy.HasAllied, diplomacy, target)
            isFriend = okA and a == true
        end
        local isDenounced = stateType == "DIPLO_STATE_DENOUNCED"
        local hasDeleg = diplomacy.HasDelegationAt and select(2, pcall(diplomacy.HasDelegationAt, diplomacy, target)) == true or false
        local hasEmb = diplomacy.HasEmbassyAt and select(2, pcall(diplomacy.HasEmbassyAt, diplomacy, target)) == true or false
        local ownTreas = player.GetTreasury and player:GetTreasury() or nil
        local ownGold = ownTreas and ownTreas.GetGoldBalance and ownTreas:GetGoldBalance() or 0
        if interaction:match("^DECLARE_.+_WAR$") and (atWar or isFriend or not diplomacy:CanDeclareWarOn(target)) then
            return "blocked|The game does not allow that declaration of war"
        end
        if interaction == "MAKE_PEACE" and (not atWar or (diplomacy.CanMakePeaceWith and not diplomacy:CanMakePeaceWith(target))) then
            return "blocked|Cannot make peace with that player right now"
        end
        if interaction == "DIPLOMATIC_DELEGATION" then
            if atWar or hasDeleg or hasEmb or isDenounced or ownGold < 25 then
                return "blocked|Diplomatic delegation is unavailable for that player"
            end
        elseif interaction == "RESIDENT_EMBASSY" then
            local cult = player.GetCulture and player:GetCulture() or nil
            local embRow = GameInfo and GameInfo.Civics and GameInfo.Civics["CIVIC_DIPLOMATIC_SERVICE"] or nil
            local hasCivic = cult and embRow and cult.HasCivic and select(2, pcall(cult.HasCivic, cult, embRow.Index)) == true or false
            if atWar or hasEmb or isDenounced or not hasCivic or ownGold < 50 then
                return "blocked|Resident embassy is unavailable for that player"
            end
        elseif interaction == "DECLARE_FRIEND" then
            if atWar or isFriend or isDenounced then
                return "blocked|Friendship cannot be declared with that player right now"
            end
        elseif interaction == "DENOUNCE" then
            if atWar or isFriend or isDenounced then
                return "blocked|Cannot denounce that player right now"
            end
        elseif interaction == "MAKE_DEAL" and atWar then
            return "blocked|Cannot open deal screen while at war"
        end
        return submit(function() return DiplomacyManager.RequestSession(me, target, interaction) end)
    end
    if options.mode == "respond" then
        local session = DiplomacyManager.FindOpenSessionID(me, target)
        local incoming = DealManager.GetWorkingDeal(DealDirection.INCOMING, me, target)
        if session == nil or session < 0 or incoming == nil or incoming:GetItemCount() == 0 then
            return "blocked|The target has no incoming deal to respond to"
        end
        local response = args.accept and DealProposalAction.ACCEPTED or DealProposalAction.REJECTED
        return submit(function()
            if args.accept and DealManager.CopyIncomingToOutgoingWorkingDeal then
                DealManager.CopyIncomingToOutgoingWorkingDeal(me, target)
                if DealManager.AreWorkingDealsEqual and not DealManager.AreWorkingDealsEqual(me, target) then return false end
            end
            return DealManager.SendWorkingDeal(response, me, target)
        end)
    end

    if diplomacy:IsAtWarWith(target) or DealManager.HasPendingDeal(me, target) then
        return "blocked|An exchange requires peace and no pending deal with that player"
    end
    local function item(name, amount, duration, source)
        if amount < 1 or (duration ~= nil and duration < 0) then return nil end
        if name == "GOLD" then
            duration = duration or 0
            local treasury = Players[source].GetTreasury and Players[source]:GetTreasury() or nil
            if duration == 0 and treasury and treasury.GetGoldBalance and treasury:GetGoldBalance() < amount then
                return nil
            end
            return {code = DealItemTypes.GOLD, amount = amount, turns = duration, source = source}
        end
        if name == "FAVOR" and (duration == nil or duration == 0) then return {code = DealItemTypes.FAVOR, amount = amount, source = source} end
        local resource = GameInfo.Resources[name]
        if resource then
            local available = tradeableResources(source, source == me and target or me)
            if available ~= nil then
                local matched = nil
                for _, entry in ipairs(available) do
                    if entry.item == name and entry.amount >= amount then matched = entry; break end
                end
                if not matched then return nil end
                if duration == nil then duration = matched.duration end
            end
            return {code = DealItemTypes.RESOURCES, amount = amount, turns = duration, source = source, value = resource.Index}
        end
        return nil
    end
    local give = item(args.offer, args.offer_amount, args.offer_duration, me)
    local receive = item(args.request, args.request_amount, args.request_duration, target)
    if give == nil or receive == nil or give.code == nil or receive.code == nil then
        return "blocked|Unsupported exchange item or quantity"
    end
    return submit(function()
        DealManager.ClearWorkingDeal(DealDirection.OUTGOING, me, target)
        local deal = DealManager.GetWorkingDeal(DealDirection.OUTGOING, me, target)
        if deal == nil then return false end
        for _, entry in ipairs({give, receive}) do
            local row = deal:AddItemOfType(entry.code, entry.source)
            if row == nil then
                DealManager.ClearWorkingDeal(DealDirection.OUTGOING, me, target)
                return false
            end
            if entry.value ~= nil then row:SetValueType(entry.value) end
            if entry.turns ~= nil then row:SetDuration(entry.turns) end
            row:SetAmount(entry.amount)
            if (row.GetAmount and row:GetAmount() ~= entry.amount) or
                (entry.turns ~= nil and row.GetDuration and row:GetDuration() ~= entry.turns) then
                DealManager.ClearWorkingDeal(DealDirection.OUTGOING, me, target)
                return false
            end
        end
        if deal.Validate then deal:Validate() end
        if deal.IsValid and not deal:IsValid() then
            DealManager.ClearWorkingDeal(DealDirection.OUTGOING, me, target)
            return false
        end
        DiplomacyManager.RequestSession(me, target, "MAKE_DEAL")
        return DealManager.SendWorkingDeal(DealProposalAction.PROPOSED, me, target)
    end)
end
