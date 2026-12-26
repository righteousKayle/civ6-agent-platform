local me = Game.GetLocalPlayer()
if me == nil or me < 0 or Players[me] == nil then respond("blocked|No local player"); return end
if GameConfiguration.IsAnyMultiplayer() then respond("blocked|Single-player games only"); return end
if probe then
    respond("ready|" .. tostring(Game.GetCurrentGameTurn()) .. "|" .. tostring(me) .. "|" ..
        tostring(ExposedMembers.Civ6AdvisorControlToken or ""))
    return
end
if me ~= expectedPlayer or Game.GetCurrentGameTurn() ~= expectedTurn or
        ExposedMembers.Civ6AdvisorControlToken ~= expectedToken then
    respond("blocked|The loaded game or turn changed"); return
end

local player = Players[me]
if player.IsTurnActive and not player:IsTurnActive() and not options.allow_inactive then
    respond("blocked|The local player's turn is not active"); return
end
if options.check_popup then
    if UI and UI.GetInterfaceMode and InterfaceModeTypes
            and UI.GetInterfaceMode() == InterfaceModeTypes.CINEMATIC then
        respond("popup_active|cinematic"); return
    end
    if ContextPtr and ContextPtr.LookUpControl and type(options.popup_contexts) == "table" then
        for _, popupName in ipairs(options.popup_contexts) do
            local ctrl = ContextPtr:LookUpControl("/InGame/" .. popupName)
            if ctrl then
                local active = not ctrl:IsHidden()
                if not active and UIManager and UIManager.IsInPopupQueue then
                    local ok, queued = pcall(function() return UIManager:IsInPopupQueue(ctrl) end)
                    active = ok and queued == true
                end
                if active then respond("popup_active|" .. popupName); return end
            end
        end
    end
end
local function submit(operation)
    if checkOnly then return "ready" end
    local ledger = Civ6AdvisorControlLedger
    if ledger == nil or ledger.token ~= expectedToken then
        ledger = {token = expectedToken, submitted = {}}
        Civ6AdvisorControlLedger = ledger
    end
    if ledger.submitted[requestId] then return "duplicate|Inspect state before repeating the action" end
    ledger.submitted[requestId] = options.end_turn and "end_turn" or true
    if operation() == false then return "rejected|The game rejected the request" end
    return "submitted"
end

local function plotAt(x, y)
    local width, height = Map.GetGridSize()
    if x < width and y < height then return Map.GetPlot(x, y) end
    return nil
end

local function ownedCity(id)
    return player:GetCities():FindID(id)
end
