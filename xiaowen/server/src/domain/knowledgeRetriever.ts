import { queryAll } from '../db.js'
import type { LiveInspectResult } from '../bridge/mcpClient.js'

export interface WikiKnowledgeRow {
  entity_type: string
  entity_code: string
  category: string
  title: string
  summary: string
  content_md: string
  data_json: Record<string, unknown>
  source_kind: string
}

export interface KnowledgeBriefItem {
  code: string
  name: string
  brief: string
  details?: Record<string, unknown>
}

export interface PlayerIdentityKnowledge {
  leader_code: string
  leader_name: string
  civilization_code: string
  civilization_name: string
  civ_abilities: Array<{ name: string; description: string }>
  leader_abilities: Array<{ name: string; description: string }>
  unique_units: string[]
  unique_buildings: string[]
  unique_districts: string[]
  unique_improvements: string[]
}

export interface RetrievedKnowledgePack {
  total_matched: number
  matched_titles: string[]
  my_identity?: PlayerIdentityKnowledge
  research?: KnowledgeBriefItem[]
  civics?: KnowledgeBriefItem[]
  policies?: KnowledgeBriefItem[]
  governments?: KnowledgeBriefItem[]
  production_and_wonders?: KnowledgeBriefItem[]
  units_and_hostiles?: KnowledgeBriefItem[]
  civilizations_and_city_states?: KnowledgeBriefItem[]
  governors_great_people_religion?: KnowledgeBriefItem[]
  query_matches?: Array<{ code: string; title: string; summary: string; key_facts: string }>
}

function compactRow(row: WikiKnowledgeRow): KnowledgeBriefItem {
  const d = (row.data_json || {}) as Record<string, unknown>
  const name = String(d.name || row.title)

  if (row.entity_type === 'TECH' || row.entity_type === 'CIVIC') {
    const details: Record<string, unknown> = {}
    if (d.cost != null) details.cost = d.cost
    if (d.boost_trigger) details.boost = d.boost_trigger
    if (d.unlocks && typeof d.unlocks === 'object') details.unlocks = d.unlocks
    return {
      code: row.entity_code,
      name,
      brief: row.summary,
      details,
    }
  }

  if (row.entity_type === 'UNIT') {
    const details: Record<string, unknown> = {}
    if (d.cost != null) details.cost = d.cost
    if (d.combat) details.combat = d.combat
    if (d.ranged_combat) details.ranged = d.ranged_combat
    if (d.bombard) details.bombard = d.bombard
    if (d.range) details.range = d.range
    if (d.base_moves != null) details.moves = d.base_moves
    if (d.strategic_resource) details.resource = `${d.resource_cost || ''} ${d.strategic_resource}`.trim()
    if (Array.isArray(d.upgrades_to) && d.upgrades_to.length > 0) details.upgrades_to = d.upgrades_to
    return { code: row.entity_code, name, brief: row.summary, details }
  }

  if (row.entity_type === 'WONDER' || row.entity_type === 'NATURAL_WONDER') {
    const details: Record<string, unknown> = {}
    if (d.cost != null) details.cost = d.cost
    if (Array.isArray(d.placement) && d.placement.length > 0) details.placement = d.placement
    if (Array.isArray(d.yields) && d.yields.length > 0) details.yields = d.yields
    return { code: row.entity_code, name, brief: row.summary, details }
  }

  if (row.entity_type === 'DISTRICT' || row.entity_type === 'BUILDING') {
    const details: Record<string, unknown> = {}
    if (d.cost != null) details.cost = d.cost
    if (Array.isArray(d.adjacencies) && d.adjacencies.length > 0) {
      details.adjacencies = (d.adjacencies as string[]).slice(0, 5)
    }
    if (Array.isArray(d.yields) && d.yields.length > 0) details.yields = d.yields
    return { code: row.entity_code, name, brief: row.summary, details }
  }

  if (row.entity_type === 'GOVERNMENT') {
    return {
      code: row.entity_code,
      name,
      brief: row.summary,
      details: { total_slots: d.total_slots, slots: d.slots },
    }
  }

  if (row.entity_type === 'GOVERNOR') {
    const promos = Array.isArray(d.promotions)
      ? (d.promotions as Array<{ code?: string; name?: string; level?: number; description?: string }>).map(
          (p) => `${p.code || ''}(${p.name || ''}): ${(p.description || '').slice(0, 60)}`
        )
      : []
    return {
      code: row.entity_code,
      name: row.title,
      brief: row.summary,
      details: { transition_turns: d.transition_turns, promotions: promos },
    }
  }

  if (row.entity_type === 'GREAT_PERSON') {
    return {
      code: row.entity_code,
      name: row.title,
      brief: row.summary,
      details: { era: d.era, charges: d.charges, effects: d.effects },
    }
  }

  if (row.entity_type === 'CITY_STATE') {
    return {
      code: row.entity_code,
      name: row.title,
      brief: row.summary,
      details: { type: d.city_state_type_zh, suzerain_bonus: d.suzerain_bonus },
    }
  }

  if (row.entity_type === 'LEADER') {
    return {
      code: row.entity_code,
      name: row.title,
      brief: row.summary,
      details: {
        unique_units: d.unique_units,
        unique_districts: d.unique_districts,
        unique_buildings: d.unique_buildings,
      },
    }
  }

  return { code: row.entity_code, name: row.title, brief: row.summary }
}

function buildPlayerIdentity(
  row: WikiKnowledgeRow,
  fallback?: { leaderCode?: string; leaderName?: string; civCode?: string; civName?: string }
): PlayerIdentityKnowledge {
  const d = (row.data_json || {}) as Record<string, unknown>
  return {
    leader_code: String(d.leader_code || row.entity_code || fallback?.leaderCode || ''),
    leader_name: String(d.leader_name || fallback?.leaderName || row.title),
    civilization_code: String(d.civilization_code || fallback?.civCode || ''),
    civilization_name: String(d.civilization_name || fallback?.civName || ''),
    civ_abilities: Array.isArray(d.civ_abilities)
      ? (d.civ_abilities as Array<{ name: string; description: string }>)
      : [],
    leader_abilities: Array.isArray(d.leader_abilities)
      ? (d.leader_abilities as Array<{ name: string; description: string }>)
      : [],
    unique_units: Array.isArray(d.unique_units) ? d.unique_units.map(String) : [],
    unique_buildings: Array.isArray(d.unique_buildings) ? d.unique_buildings.map(String) : [],
    unique_districts: Array.isArray(d.unique_districts) ? d.unique_districts.map(String) : [],
    unique_improvements: Array.isArray(d.unique_improvements) ? d.unique_improvements.map(String) : [],
  }
}

export async function retrievePlayerIdentity(params: {
  leaderCode?: string | null
  leaderName?: string | null
  civilizationName?: string | null
}): Promise<{ identity: PlayerIdentityKnowledge; title: string; code: string } | null> {
  const leaderCode = (params.leaderCode || '').trim()
  const leaderName = (params.leaderName || '').trim()
  const civName = (params.civilizationName || '').trim()
  if (!leaderCode && !leaderName) return null
  try {
    let rows: WikiKnowledgeRow[] = []
    if (leaderCode) {
      rows = await queryAll<WikiKnowledgeRow>(
        `SELECT entity_type, entity_code, category, title, summary, content_md, data_json, source_kind
         FROM wiki_entries
         WHERE entity_type = 'LEADER' AND entity_code = $1
         ORDER BY id ASC LIMIT 1`,
        [leaderCode]
      )
    }
    if (rows.length === 0 && leaderName) {
      const fullTitle = civName ? `${civName} · ${leaderName}` : leaderName
      const shortLeader = leaderName.split('（')[0].trim() || leaderName
      rows = await queryAll<WikiKnowledgeRow>(
        `SELECT entity_type, entity_code, category, title, summary, content_md, data_json, source_kind
         FROM wiki_entries
         WHERE entity_type = 'LEADER' AND (
           title = $1
           OR data_json->>'leader_name' = $2
           OR title ILIKE $3
         )
         ORDER BY
           CASE
             WHEN title = $1 THEN 0
             WHEN data_json->>'leader_name' = $2 THEN 1
             ELSE 2
           END,
           id ASC
         LIMIT 1`,
        [fullTitle, leaderName, `%${shortLeader}%`]
      )
    }
    if (rows.length === 0) return null
    const row = rows[0]
    return {
      identity: buildPlayerIdentity(row, {
        leaderCode: leaderCode || undefined,
        leaderName: leaderName || undefined,
        civName: civName || undefined,
      }),
      title: row.title,
      code: row.entity_code || leaderCode,
    }
  } catch {
    return null
  }
}

export async function queryWikiByCodes(codes: string[]): Promise<WikiKnowledgeRow[]> {
  const unique = Array.from(new Set(codes.map((c) => c.trim()).filter(Boolean)))
  if (unique.length === 0) return []
  try {
    return await queryAll<WikiKnowledgeRow>(
      `SELECT entity_type, entity_code, category, title, summary, content_md, data_json, source_kind
       FROM wiki_entries
       WHERE entity_code = ANY($1::text[])
       ORDER BY id ASC`,
      [unique]
    )
  } catch {
    return []
  }
}

export async function queryWikiByText(text: string, limit = 8): Promise<WikiKnowledgeRow[]> {
  const clean = text.trim()
  if (!clean) return []
  try {
    // 1. Direct entity mention detection: match official titles (stripped of parenthetical suffixes)
    //    or native entity codes mentioned inside the user's natural language question/instruction.
    const directHits = await queryAll<WikiKnowledgeRow>(
      `SELECT entity_type, entity_code, category, title, summary, content_md, data_json, source_kind
       FROM wiki_entries
       WHERE (
         (length(split_part(title, '（', 1)) >= 2 AND $1 ILIKE '%' || split_part(title, '（', 1) || '%')
         OR (entity_code <> '' AND $1 ILIKE '%' || entity_code || '%')
         OR (
           entity_type = 'LEADER'
           AND length(split_part(title, ' · ', 2)) >= 2
           AND $1 ILIKE '%' || split_part(split_part(title, ' · ', 2), '（', 1) || '%'
         )
       )
       ORDER BY
         CASE WHEN source_kind = 'official_sqlite' THEN 0 ELSE 1 END,
         length(split_part(title, '（', 1)) DESC,
         id ASC
       LIMIT $2`,
      [clean, limit]
    )

    if (directHits.length >= limit) return directHits

    // 2. Fallback keyword search for topic words (e.g. "奇观", "外交", "科技胜利", "城邦")
    const keywords = clean
      .replace(/[？?！!，,。.\s、；;：:（）()「」""'']+/g, ' ')
      .split(' ')
      .map((w) => w.trim())
      .filter((w) => w.length >= 2)
      .slice(0, 4)

    const seen = new Set(directHits.map((r) => `${r.entity_type}:${r.entity_code || r.title}`))
    const results = [...directHits]

    for (const kw of keywords) {
      if (results.length >= limit) break
      const extra = await queryAll<WikiKnowledgeRow>(
        `SELECT entity_type, entity_code, category, title, summary, content_md, data_json, source_kind
         FROM wiki_entries
         WHERE title ILIKE $1 OR summary ILIKE $1 OR tags::text ILIKE $1
         ORDER BY CASE WHEN title ILIKE $1 THEN 0 ELSE 1 END, id ASC
         LIMIT $2`,
        [`%${kw}%`, Math.max(2, limit - results.length)]
      )
      for (const row of extra) {
        const key = `${row.entity_type}:${row.entity_code || row.title}`
        if (!seen.has(key)) {
          seen.add(key)
          results.push(row)
          if (results.length >= limit) break
        }
      }
    }

    return results
  } catch {
    return []
  }
}

export async function retrieveKnowledgeForTurn(params: {
  inspect: LiveInspectResult
  units: Array<{ type: string; raw_type?: string }>
  userInstruction?: string
  compact?: boolean
}): Promise<RetrievedKnowledgePack> {
  const { inspect } = params
  const compact = params.compact === true && !params.userInstruction
  const codes = new Set<string>()

  // Research & Civics
  if (inspect.research) codes.add(inspect.research)
  if (inspect.civic) codes.add(inspect.civic)
  for (const t of (compact && inspect.research ? [] : inspect.available_research || []).slice(0, compact ? 6 : 12)) codes.add(t)
  for (const c of (compact && inspect.civic ? [] : inspect.available_civics || []).slice(0, compact ? 6 : 12)) codes.add(c)

  // Policies & Governments
  for (const p of inspect.policies || []) {
    if (p && p !== '-') codes.add(p)
  }
  for (const cands of Object.values(inspect.available_policies || {})) {
    for (const p of (cands || []).slice(0, 14)) codes.add(p)
  }
  for (const g of inspect.available_governments || []) codes.add(g)

  // Production & Wonder/District placements
  for (const [cityId, cands] of Object.entries(inspect.available_production || {})) {
    const city = inspect.cities[cityId]
    if (compact && city?.production_hash && (city.turns_left ?? 0) >= 0) continue
    for (const item of (cands || []).slice(0, compact ? 8 : 18)) codes.add(item)
  }
  for (const pl of inspect.placement_candidates || []) {
    const city = inspect.cities[String(pl.city_id)]
    if (compact && city?.production_hash && (city.turns_left ?? 0) >= 0) continue
    for (const item of (pl.items || []).slice(0, compact ? 8 : 16)) {
      if (item.item) codes.add(item.item)
    }
  }
  for (const nw of inspect.natural_wonders || []) {
    if (nw.feature) codes.add(nw.feature)
  }

  // Own units, upgrades, promotions, visible hostiles
  for (const u of params.units) {
    if (u.raw_type) codes.add(u.raw_type)
  }
  for (const h of inspect.visible_hostiles || []) {
    if (h.type) codes.add(h.type)
  }
  for (const up of inspect.unit_upgrades || []) {
    if (up.to_type) codes.add(up.to_type)
  }

  // Own leader & civilization ability (always inject so the planner plays to its leader's strengths)
  const ownLeaderCode = inspect.match_meta?.leader_type || ''
  if (ownLeaderCode) {
    codes.add(ownLeaderCode)
  }

  // Diplomacy: met leaders & city-states
  for (const civ of inspect.met_civs || []) {
    if (civ.leader_type) codes.add(civ.leader_type)
  }
  for (const cs of inspect.city_states || []) {
    if (cs.civ_type) codes.add(cs.civ_type)
  }

  // Governors, Great People, Religion beliefs
  if (inspect.governors) {
    for (const g of inspect.governors.available_to_appoint || []) codes.add(g)
    for (const g of inspect.governors.appointed || []) codes.add(g.governor_type)
  }
  for (const gp of inspect.great_people || []) {
    if (gp.individual_type) codes.add(gp.individual_type)
  }
  if (inspect.religion) {
    for (const b of (inspect.religion.available_pantheons || []).slice(0, 10)) codes.add(b)
    for (const b of (inspect.religion.available_beliefs || []).slice(0, 10)) codes.add(b)
  }

  const [codeRows, textRows] = await Promise.all([
    queryWikiByCodes(Array.from(codes)),
    params.userInstruction ? queryWikiByText(params.userInstruction, 6) : Promise.resolve([]),
  ])

  const pack: RetrievedKnowledgePack = {
    total_matched: 0,
    matched_titles: [],
  }
  const titleSet = new Set<string>()
  const addTitle = (t: string) => {
    if (t && !titleSet.has(t)) titleSet.add(t)
  }

  const pushTo = (
    key: keyof Pick<
      RetrievedKnowledgePack,
      | 'research'
      | 'civics'
      | 'policies'
      | 'governments'
      | 'production_and_wonders'
      | 'units_and_hostiles'
      | 'civilizations_and_city_states'
      | 'governors_great_people_religion'
    >,
    item: KnowledgeBriefItem
  ) => {
    if (!pack[key]) pack[key] = []
    pack[key]!.push(item)
  }

  for (const row of codeRows) {
    const brief = compactRow(row)
    addTitle(row.title)
    if (ownLeaderCode && row.entity_code === ownLeaderCode && row.entity_type === 'LEADER') {
      pack.my_identity = buildPlayerIdentity(row, {
        leaderCode: ownLeaderCode,
        leaderName: inspect.match_meta?.leader_name || undefined,
        civCode: inspect.match_meta?.civilization_type || undefined,
        civName: inspect.match_meta?.civilization_name || undefined,
      })
      continue
    }

    switch (row.entity_type) {
      case 'TECH':
        pushTo('research', brief)
        break
      case 'CIVIC':
        pushTo('civics', brief)
        break
      case 'POLICY':
        pushTo('policies', brief)
        break
      case 'GOVERNMENT':
        pushTo('governments', brief)
        break
      case 'WONDER':
      case 'NATURAL_WONDER':
      case 'DISTRICT':
      case 'BUILDING':
      case 'PROJECT':
        pushTo('production_and_wonders', brief)
        break
      case 'UNIT':
        pushTo('units_and_hostiles', brief)
        break
      case 'LEADER':
      case 'CITY_STATE':
        pushTo('civilizations_and_city_states', brief)
        break
      case 'GOVERNOR':
      case 'GREAT_PERSON':
      case 'BELIEF':
        pushTo('governors_great_people_religion', brief)
        break
      default:
        break
    }
  }

  if (textRows.length > 0) {
    pack.query_matches = textRows.map((r) => {
      addTitle(r.title)
      return {
        code: r.entity_code || r.category,
        title: r.title,
        summary: r.summary,
        key_facts: r.content_md.slice(0, 320),
      }
    })
  }

  pack.matched_titles = Array.from(titleSet)
  pack.total_matched = pack.matched_titles.length
  return pack
}

export async function retrieveKnowledgeForQuestion(
  question: string,
  extraCodes: string[] = []
): Promise<Array<{ code: string; title: string; summary: string; details: string }>> {
  const [textRows, codeRows] = await Promise.all([
    queryWikiByText(question, 8),
    extraCodes.length > 0 ? queryWikiByCodes(extraCodes.slice(0, 12)) : Promise.resolve([]),
  ])
  const seen = new Set<string>()
  const merged: Array<{ code: string; title: string; summary: string; details: string }> = []
  for (const row of [...textRows, ...codeRows]) {
    const key = row.entity_code || row.title
    if (seen.has(key)) continue
    seen.add(key)
    merged.push({
      code: row.entity_code || row.category,
      title: row.title,
      summary: row.summary,
      details: row.content_md.slice(0, 500),
    })
    if (merged.length >= 10) break
  }
  return merged
}
