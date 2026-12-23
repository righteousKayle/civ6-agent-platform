-- Query the same legal items shown by the game's diplomacy trade panel.
local function possibleDealItems(source, recipient, itemType)
    if itemType == nil or not DealManager or not DealManager.GetPossibleDealItems then return nil end
    local ok, rows = pcall(DealManager.GetPossibleDealItems, source, recipient, itemType)
    if not ok or (rows ~= nil and type(rows) ~= "table") then return nil end
    return rows or {}
end

local function tradeableResources(source, recipient)
    if not DealItemTypes then return nil end
    local rows = possibleDealItems(source, recipient, DealItemTypes.RESOURCES)
    if rows == nil then return nil end
    local result = {}
    for _, entry in ipairs(rows) do
        local resource = GameInfo.Resources[entry.ForType]
        if resource and entry.IsValid and type(entry.MaxAmount) == "number" and entry.MaxAmount >= 1 then
            local kind = resource.ResourceClassType == "RESOURCECLASS_LUXURY" and "LUXURY"
                or resource.ResourceClassType == "RESOURCECLASS_STRATEGIC" and "STRATEGIC" or nil
            if kind then
                table.insert(result, {item = resource.ResourceType, kind = kind,
                    amount = math.floor(entry.MaxAmount), duration = type(entry.Duration) == "number" and math.floor(entry.Duration) or nil})
            end
        end
    end
    return result
end

local function serializeTradeableResources(items)
    if items == nil then return "unknown" end
    local rows = {}
    for _, item in ipairs(items) do
        table.insert(rows, table.concat({item.item, item.kind, item.amount, item.duration or ""}, ","))
    end
    return table.concat(rows, "/")
end
