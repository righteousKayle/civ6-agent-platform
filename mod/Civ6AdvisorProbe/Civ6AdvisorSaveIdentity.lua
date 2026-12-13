-- The game property is serialized with the save and survives a reload.
local key = "Civ6Advisor_SaveIdentity"
if not Game:GetProperty(key) then
    local timestamp = os and os.time and os.time() or 0
    local identity = {}
    local address = tostring(identity):match("[0-9a-fA-F]+$") or "0"
    local value = string.format("%x-%s-%08x-%08x", timestamp, address,
        math.random(0, 0xffffff), math.random(0, 0xffffff))
    Game:SetProperty(key, value)
end
