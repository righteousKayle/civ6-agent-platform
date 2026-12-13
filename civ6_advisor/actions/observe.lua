local EXIT_ONLY_SUBTYPES = {
    AI_ACCEPT_DEAL = true,
    AI_REFUSE_DEAL = true,
    HUMAN_ACCEPT_DEAL = true,
    HUMAN_REFUSE_DEAL = true,
}

local RESULT_STATEMENT_KINDS = {
    DECLARE_FRIEND = true,
    DIPLOMATIC_DELEGATION = true,
    RESIDENT_EMBASSY = true,
    MAKE_ALLIANCE = true,
    RENEW_ALLIANCE = true,
    OPEN_BORDERS = true,
    MAKE_DEAL = true,
    MAKE_PEACE = true,
    MAKE_DEMAND = true,
}

local INFO_STATEMENT_KINDS = {
    DIPLOMATIC_KUDO = true,
    DIPLOMATIC_WARNING = true,
    DIPLOMATIC_HIDDEN_AGENDA_KUDO = true,
    DIPLOMATIC_HIDDEN_AGENDA_WARNING = true,
    DENOUNCE = true,
    DEFEAT = true,
    GREETING = true,
}

local function dialogueChoices(kind, subtype, existing)
    if RESULT_STATEMENT_KINDS[kind] and EXIT_ONLY_SUBTYPES[subtype] then
        return "EXIT"
    end
    if INFO_STATEMENT_KINDS[kind] or (type(kind) == "string" and kind:match("^DECLARE_.*_WAR$")) then
        if subtype == "NONE" or subtype == "" then return "EXIT" end
    end
    if kind == "FIRST_MEET_NEAR_INITIATOR" or kind == "FIRST_MEET_NEAR_RECIPIENT"
            or kind == "FIRST_MEET_VISIT_RECIPIENT" or kind == "FIRST_MEET_NO_MANS"
            or kind == "FIRST_MEET_NO_MANS_INFO_EXCHANGE" then
        if subtype == "NONE" then return "WELCOME,EXIT" end
        if kind == "FIRST_MEET_NEAR_INITIATOR" and subtype == "POSITIVE" then return "EXIT" end
    end
    return existing or ""
end

local function pendingDialogue(me)
    local pending = Civ6AdvisorDialogue
    if pending and pending.token == ExposedMembers.Civ6AdvisorControlToken
            and DiplomacyManager.IsSessionIDOpen(pending.id) then
        pending.choices = dialogueChoices(pending.kind, pending.subtype, pending.choices)
        return pending
    end
end

if not Civ6AdvisorDialogueObserver then
    Events.DiplomacyStatement.Add(function(from, to, statement)
        local localID = Game.GetLocalPlayer()
        if (to ~= localID and from ~= localID) or type(statement) ~= "table" or not statement.SessionID then return end
        local kind = DiplomacyManager.GetKeyName(statement.StatementType)
        local subtype = DiplomacyManager.GetKeyName(statement.StatementSubType)
        local choices = ""
        if (kind == "DIPLOMATIC_DELEGATION" or kind == "RESIDENT_EMBASSY" or kind == "DECLARE_FRIEND")
                and to == localID and subtype == "NONE" and statement.ResponseType == DiplomacyResponseTypes.INITIAL then
            choices = "WELCOME,REFUSE,EXIT"
        else
            choices = dialogueChoices(kind, subtype, "")
        end
        Civ6AdvisorDialogueSerial = (Civ6AdvisorDialogueSerial or 0) + 1
        Civ6AdvisorDialogue = {
            id = statement.SessionID, other = to == localID and from or to,
            kind = kind, subtype = subtype, choices = choices, serial = Civ6AdvisorDialogueSerial,
            token = ExposedMembers.Civ6AdvisorControlToken,
        }
    end)
    Civ6AdvisorDialogueObserver = true
end
