local function dedicationChoices(playerID)
    local eras = Game.GetEras and Game.GetEras()
    local items = GameInfo.CommemorationTypes
    local choices, active, selected = {}, {}, {}
    if not eras or not items or not eras.GetPlayerCommemorateChoices then
        return 0, choices, active
    end

    for _, id in ipairs(eras:GetPlayerActiveCommemorations(playerID)) do
        local row = items[id]
        if row then
            selected[row.Index] = true
            table.insert(active, row.CommemorationType)
        end
    end

    local remaining = eras:GetPlayerNumAllowedCommemorations(playerID)
    if remaining > 0 then
        for _, id in ipairs(eras:GetPlayerCommemorateChoices(playerID)) do
            local row = items[id]
            if row and not selected[row.Index] then choices[row.Index] = row end
        end
    end
    return remaining, choices, active
end
