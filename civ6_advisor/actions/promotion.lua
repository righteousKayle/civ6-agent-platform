local function promotionAvailable(unit, promotion, prerequisites)
    local unitRow = GameInfo.Units[unit:GetType()]
    local experience = unit:GetExperience()
    if not unitRow or not experience or promotion.PromotionClass ~= unitRow.PromotionClass then
        return false
    end
    if experience.HasPromotion and experience:HasPromotion(promotion.Index) then return false end
    if experience.GetLevel and promotion.Level and promotion.Level > experience:GetLevel() then
        return false
    end
    local required = prerequisites[promotion.UnitPromotionType]
    if required then
        if not experience.HasPromotion then return false end
        local hasPrerequisite = false
        for _, type in ipairs(required) do
            local row = GameInfo.UnitPromotions[type]
            if row and experience:HasPromotion(row.Index) then
                hasPrerequisite = true
                break
            end
        end
        if not hasPrerequisite then return false end
    end
    return true
end

local function promotionPrerequisites()
    local prerequisites = {}
    if GameInfo.UnitPromotionPrereqs then
        for row in GameInfo.UnitPromotionPrereqs() do
            local entries = prerequisites[row.UnitPromotion]
            if not entries then
                entries = {}
                prerequisites[row.UnitPromotion] = entries
            end
            table.insert(entries, row.PrereqUnitPromotion)
        end
    end
    return prerequisites
end
