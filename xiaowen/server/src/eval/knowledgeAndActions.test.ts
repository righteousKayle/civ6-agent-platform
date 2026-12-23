import assert from 'node:assert/strict'
import test from 'node:test'
import { pool } from '../db.js'
import type { LiveGameStateResult, LiveInspectResult } from '../bridge/mcpClient.js'
import {
  retrieveKnowledgeForQuestion,
  retrieveKnowledgeForTurn,
} from '../domain/knowledgeRetriever.js'
import { buildWorldStateFromBridge } from '../domain/world.js'
import { evaluateActionEvidence } from '../execution/executor.js'
import { invokeLocalModelForTurn, normalizeTurnAdviceFromModelStream } from '../agent/turnAdvisor.js'
import { mergeTurnActionsForPhase, shouldRetryWaitingEndTurn } from '../agentGraph.js'

function makeRichInspect(): LiveInspectResult {
  return {
    active: true,
    blocker: 'ENDTURN_BLOCKING_PRODUCTION',
    can_end: false,
    finished: false,
    research: null,
    civic: 'CIVIC_EARLY_EMPIRE',
    available_research: ['TECH_IRON_WORKING', 'TECH_MASONRY'],
    available_civics: ['CIVIC_POLITICAL_PHILOSOPHY'],
    policies: ['POLICY_DISCIPLINE'],
    dialogue: {
      id: 9,
      other: 1,
      type: 'DELEGATION',
      phase: 'FIRST_MEET',
      serial: 2,
      choices: ['WELCOME', 'REFUSE', 'EXIT'],
    },
    units: {
      '327682': { x: 20, y: 31, moves: 2, damage: 0, activity: -1, type: 'UNIT_WARRIOR' },
    },
    cities: {
      '65536': {
        name: '西安',
        x: 20,
        y: 30,
        population: 4,
        production_hash: 0,
        production_type: '-',
      },
    },
    economy: {
      gold: 180,
      gold_per_turn: 12,
      science_per_turn: 14,
      culture_per_turn: 8,
      faith: 30,
      faith_per_turn: 2.5,
      iron: 20,
      iron_per_turn: 2,
      horses: 8,
      horses_per_turn: 0,
      envoys_available: 1,
      government: '酋邦',
      era_score: 24,
    },
    city_states: [
      {
        player_id: 12,
        name: '日内瓦',
        category: 'scientific',
        envoys_sent: 2,
        is_suzerain: false,
        at_war: false,
        civ_type: 'CIVILIZATION_GENEVA',
      },
    ],
    met_civs: [
      {
        player_id: 1,
        name: '马其顿',
        leader: '亚历山大',
        at_war: false,
        relationship: -4,
        civ_type: 'CIVILIZATION_MACEDON',
        leader_type: 'LEADER_ALEXANDER',
      },
    ],
    diplomacy_details: [
      {
        player_id: 1,
        civ_type: 'CIVILIZATION_MACEDON',
        leader_type: 'LEADER_ALEXANDER',
        available_actions: ['DIPLOMATIC_DELEGATION', 'DECLARE_FRIEND', 'MAKE_DEAL'],
        is_friend: false,
        has_delegation: false,
        has_embassy: false,
        gold: 220,
        gold_per_turn: 15,
        incoming_deal: null,
      },
    ],
    extra_luxuries: { RESOURCE_SILK: 2 },
    available_production: { '65536': ['UNIT_SCOUT', 'BUILDING_GRANARY'] },
    placement_candidates: [
      {
        city_id: 65536,
        items: [
          {
            item: 'BUILDING_PYRAMIDS',
            kind: 'WONDER',
            turns: 14,
            valid_tiles: [
              { x: 21, y: 30 },
              { x: 22, y: 30 },
            ],
          },
          {
            item: 'DISTRICT_CAMPUS',
            kind: 'DISTRICT',
            turns: 6,
            valid_tiles: [{ x: 19, y: 30 }],
          },
        ],
      },
    ],
    natural_wonders: [{ feature: 'FEATURE_PANTANAL', x: 15, y: 18 }],
    governors: {
      points_available: 1,
      available_to_appoint: ['GOVERNOR_THE_RESOURCE_MANAGER', 'GOVERNOR_THE_EDUCATOR'],
      appointed: [],
    },
    great_people: [
      {
        individual_id: 42,
        individual_type: 'GREAT_PERSON_INDIVIDUAL_HYPATIA',
        class_type: 'GREAT_PERSON_CLASS_SCIENTIST',
        can_recruit: true,
        can_reject: true,
        can_patronize_gold: false,
        gold_cost: 600,
        can_patronize_faith: false,
        faith_cost: 400,
      },
    ],
    religion: {
      can_choose_pantheon: true,
      available_pantheons: ['BELIEF_RELIGIOUS_SETTLEMENTS', 'BELIEF_GOD_OF_THE_FORGE'],
    },
    unit_upgrades: [{ unit_id: 327682, to_type: 'UNIT_SWORDSMAN', gold_cost: 110 }],
    session: '5:99999',
    turn: 42,
  }
}

test('Knowledge retriever automatically fetches official Civ6 wiki rules by enum and text', async () => {
  const inspect = makeRichInspect()
  const pack = await retrieveKnowledgeForTurn({
    inspect,
    units: [{ type: '勇士', raw_type: 'UNIT_WARRIOR' }],
    userInstruction: '我想抢金字塔并任命马格努斯',
  })

  assert.ok(pack.total_matched >= 8, `expected >=8 matched official entries, got ${pack.total_matched}`)
  assert.ok(pack.research?.some((r) => r.code === 'TECH_IRON_WORKING'))
  assert.ok(pack.production_and_wonders?.some((w) => w.code === 'BUILDING_PYRAMIDS'))
  assert.ok(pack.production_and_wonders?.some((w) => w.code === 'DISTRICT_CAMPUS'))
  assert.ok(pack.civilizations_and_city_states?.some((c) => c.code === 'CIVILIZATION_GENEVA'))
  assert.ok(pack.governors_great_people_religion?.some((g) => g.code === 'GOVERNOR_THE_RESOURCE_MANAGER'))
  assert.ok(pack.governors_great_people_religion?.some((g) => g.code === 'GREAT_PERSON_INDIVIDUAL_HYPATIA'))

  const qaDocs = await retrieveKnowledgeForQuestion('金字塔需要建在什么地形，牛津大学有什么效果？')
  assert.ok(qaDocs.some((d) => d.code === 'BUILDING_PYRAMIDS'))
  assert.ok(qaDocs.some((d) => d.code === 'BUILDING_OXFORD_UNIVERSITY'))
})

test('Turn advisor wires retrieved knowledge and validates wonder placement, diplomacy, governor, GP, and pantheon actions', async () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  let capturedPrompt = ''

  const advice = await invokeLocalModelForTurn({
    inspect,
    units: [{ id: 327682, name: '第 1 勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 20, y: 31, mp: 2, hp: 100 }],
    cities: [{ id: 65536, name: '西安', production_item: '空闲' }],
    config: {
      victory_goal: '科技胜利',
      intent_style: '奇观发育',
      hard_constraints: [],
      thinking_intensity: 'standard',
      thinking_scope: ['tactical', 'economy', 'diplomacy', 'grand_strategy'],
      action_mode: 'manual',
    },
    strategies: [],
    completionFn: async (args) => {
      capturedPrompt = args.messages[1].content
      return {
        content: JSON.stringify({
          thought_process: '依据官方知识，金字塔需建在沙漠，选择已验证合法坐标 (21,30)，同时处理代表团对话、向马其顿派代表团、任命马格努斯、招募希帕提娅并选宗教定居点。',
          turn_summary: '回应外交弹窗、抢建金字塔并完成总督/伟人/万神殿决策',
          steps: [
            {
              action_code: 'respond_to_dialogue',
              parameters: { dialogue_id: 9, statement_serial: 2, choice: 'WELCOME' },
              reason: '欢迎代表团缓和外交关系',
            },
            {
              action_code: 'set_production',
              parameters: { city_id: 65536, item: 'BUILDING_PYRAMIDS', x: 99, y: 99 },
              reason: '抢建世界奇观金字塔（故意传非法坐标测试自动兜底至合法地块）',
            },
            {
              action_code: 'open_diplomacy',
              parameters: { target_player: 1, interaction: 'DIPLOMATIC_DELEGATION' },
              reason: '派遣代表团防早战',
            },
            {
              action_code: 'propose_exchange',
              parameters: {
                target_player: 1,
                offer: 'RESOURCE_SILK',
                offer_amount: 1,
                offer_duration: 30,
                request: 'GOLD',
                request_amount: 120,
                request_duration: 0,
              },
              reason: '出售多余丝绸换金币',
            },
            {
              action_code: 'appoint_governor',
              parameters: { item: 'GOVERNOR_THE_RESOURCE_MANAGER' },
              reason: '任命老马加速砍树抢奇观',
            },
            {
              action_code: 'recruit_great_person',
              parameters: { individual_id: 42 },
              reason: '招募大科学家希帕提娅',
            },
            {
              action_code: 'choose_pantheon',
              parameters: { item: 'BELIEF_RELIGIOUS_SETTLEMENTS' },
              reason: '免费拿开拓者加速铺城',
            },
          ],
        }),
        reasoning: '',
        elapsed_ms: 50,
      }
    },
  })

  assert.equal(advice.parse_failed, false)
  assert.ok(capturedPrompt.includes('civ6_knowledge'), 'prompt must include retrieved civ6_knowledge')
  assert.ok(capturedPrompt.includes('BUILDING_PYRAMIDS'), 'prompt must include wonder knowledge')
  assert.ok((advice.knowledge_retrieved?.total_matched ?? 0) >= 8)

  const prodStep = advice.unit_final_actions.find((s) => s.action_code === 'set_production')
  assert.ok(prodStep, 'idle city still gets a neutral fallback set_production step')
  assert.notEqual(prodStep.parameters.item, 'BUILDING_PYRAMIDS', 'invalid (99,99) must not be silently snapped to valid_tiles[0]')

  assert.ok(advice.unit_final_actions.some((s) => s.action_code === 'open_diplomacy'))
  assert.ok(advice.unit_final_actions.some((s) => s.action_code === 'propose_exchange'))
  assert.ok(advice.unit_final_actions.some((s) => s.action_code === 'appoint_governor'))
  assert.ok(advice.unit_final_actions.some((s) => s.action_code === 'recruit_great_person'))
  assert.ok(advice.unit_final_actions.some((s) => s.action_code === 'choose_pantheon'))
})

test('diplomacy replies take priority and a submitted proposal is not repeated in the same turn', () => {
  const inspect = makeRichInspect()
  const input = {
    inspect, units: [], cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  const stream = { content: JSON.stringify({ steps: [
    { action_code: 'open_diplomacy', parameters: { target_player: 1, interaction: 'DECLARE_FRIEND' } },
    { action_code: 'end_turn', parameters: {} },
  ] }), reasoning: '', elapsed_ms: 0 }
  const dialogue = normalizeTurnAdviceFromModelStream(input, stream)
  assert.deepEqual(dialogue.unit_final_actions.map((a) => a.action_code), ['respond_to_dialogue'])
  inspect.dialogue = undefined
  const proposal = normalizeTurnAdviceFromModelStream(input, stream)
  assert.ok(proposal.unit_final_actions.some((a) => a.action_code === 'open_diplomacy'))
  assert.ok(!proposal.unit_final_actions.some((a) => a.action_code === 'end_turn'))
  const repeated = normalizeTurnAdviceFromModelStream({ ...input, attemptedDiplomacy: [{ target_player: 1, interaction: 'DECLARE_FRIEND' }] }, stream)
  assert.ok(!repeated.unit_final_actions.some((a) => a.action_code === 'open_diplomacy'))
})

test('a unit whose explore did nothing can wait instead of repeatedly exploring', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.ready_unit = 327682
  inspect.ready_unit_actions = ['skip_unit', 'explore']
  const advice = normalizeTurnAdviceFromModelStream({
    inspect, units: [{ id: 327682, name: '勇士', type: '勇士', raw_type: 'UNIT_WARRIOR', x: 20, y: 31, mp: 2, hp: 100 }],
    cities: [], strategies: [], unsuccessfulExploreUnits: [327682],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }, { content: JSON.stringify({ steps: [{ action_code: 'explore', parameters: { unit_id: 327682 } }] }), reasoning: '', elapsed_ms: 0 })
  const unit = advice.unit_final_actions.find((a) => a.unit_id === 327682)
  assert.equal(unit?.action_code, 'skip_unit')
})

test('explicit move_unit is respected even when a promotion is available; explore and illegal upgrade_unit are dropped', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.unit_upgrades = []
  inspect.unit_promotions = [{ unit_id: 327682, available_promotions: ['PROMOTION_RANGER'] }]
  inspect.unit_experience = { '327682': { xp: 15, next_level_xp: 15, level: 0 } }
  inspect.units['327682'].type = 'UNIT_SCOUT'
  if (inspect.economy) {
    inspect.economy.era_score = 16
    inspect.economy.golden_age_threshold = 25
  }
  if (inspect.governors) inspect.governors.points_available = 0
  const params = {
    inspect, units: [{ id: 327682, name: '侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', x: 20, y: 31, mp: 3, hp: 100 }],
    cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  const moveAdvice = normalizeTurnAdviceFromModelStream(params, {
    content: JSON.stringify({ steps: [{ action_code: 'move_unit', parameters: { unit_id: 327682, x: 22, y: 31 } }] }),
    reasoning: '', elapsed_ms: 0,
  })
  const moved = moveAdvice.unit_final_actions.find((step) => step.unit_id === 327682)
  assert.equal(moved?.action_code, 'move_unit')
  assert.deepEqual(moved?.parameters, { unit_id: 327682, x: 22, y: 31 })

  const blockedExplore = normalizeTurnAdviceFromModelStream(params, {
    content: JSON.stringify({ steps: [{ action_code: 'explore', parameters: { unit_id: 327682 } }] }),
    reasoning: '', elapsed_ms: 0,
  })
  assert.notEqual(blockedExplore.unit_final_actions.find((step) => step.unit_id === 327682)?.action_code, 'explore')

  const promoteAdvice = normalizeTurnAdviceFromModelStream(params, {
    content: JSON.stringify({ steps: [{ action_code: 'promote_unit', parameters: { unit_id: 327682, item: 'PROMOTION_RANGER' } }] }),
    reasoning: '', elapsed_ms: 0,
  })
  const promoted = promoteAdvice.unit_final_actions.find((step) => step.unit_id === 327682)
  assert.equal(promoted?.action_code, 'promote_unit')
  assert.deepEqual(promoted?.parameters, { unit_id: 327682, item: 'PROMOTION_RANGER' })

  const illegalUpgrade = normalizeTurnAdviceFromModelStream(params, {
    content: JSON.stringify({ steps: [{ action_code: 'upgrade_unit', parameters: { unit_id: 327682 } }] }),
    reasoning: '', elapsed_ms: 0,
  })
  assert.notEqual(illegalUpgrade.unit_final_actions.find((step) => step.unit_id === 327682)?.action_code, 'upgrade_unit')
})

test('a movement change cannot confirm an experience promotion', () => {
  const inspect = makeRichInspect()
  inspect.unit_experience = { '327682': { level: 0 } }
  const state = {
    host: 'civ6-windows',
    connection: 'connected',
    game: { session: inspect.session, turn: inspect.turn, player: 0, units: {}, cities: [], ruleset: 'RULESET_EXPANSION_2' },
  }
  const before = buildWorldStateFromBridge(state, inspect)
  assert.ok(before.ok)
  const afterMove = buildWorldStateFromBridge(state, {
    ...inspect, units: { '327682': { ...inspect.units['327682'], moves: 0 } },
  })
  assert.ok(afterMove.ok)
  const params = { unit_id: 327682, item: 'PROMOTION_BATTLECRY' }
  assert.equal(evaluateActionEvidence('promote_unit', params, before.world, afterMove.world, true).status, 'unverified')
  const promoted = { ...afterMove.world, unitExperience: { '327682': { level: 1 } } }
  assert.equal(evaluateActionEvidence('promote_unit', params, before.world, promoted, true).status, 'confirmed')
})

test('settlers cannot explore or found a city when the ready actions disallow it', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.ready_unit = 327682
  inspect.ready_unit_actions = ['skip_unit']
  inspect.units['327682'].type = 'UNIT_SETTLER'
  const params = {
    inspect, units: [{ id: 327682, name: '开拓者', type: '开拓者', raw_type: 'UNIT_SETTLER', x: 20, y: 31, mp: 2, hp: 100 }],
    cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  for (const action of ['explore', 'found_city']) {
    const advice = normalizeTurnAdviceFromModelStream(params, { content: JSON.stringify({ steps: [{ action_code: action, parameters: { unit_id: 327682 } }] }), reasoning: '', elapsed_ms: 0 })
    assert.equal(advice.unit_final_actions.find((a) => a.unit_id === 327682)?.action_code, 'skip_unit')
  }
})

test('settler explicit skip_unit is respected and omitted settler stays on neutral skip_unit', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.ready_unit = 327682
  inspect.ready_unit_actions = ['skip_unit']
  inspect.units['327682'].type = 'UNIT_SETTLER'
  inspect.settler_sites = [{ unit_id: 327682, x: 24, y: 32, distance: 4, fresh_water: true }]
  const base = {
    inspect, units: [{ id: 327682, name: '开拓者', type: '开拓者', raw_type: 'UNIT_SETTLER', x: 20, y: 31, mp: 2, hp: 100 }],
    cities: [], strategies: [], config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  const explicitSkip = normalizeTurnAdviceFromModelStream(
    base,
    { content: JSON.stringify({ steps: [{ action_code: 'skip_unit', parameters: { unit_id: 327682 } }] }), reasoning: '', elapsed_ms: 0 },
  )
  assert.equal(explicitSkip.unit_final_actions.find((a) => a.unit_id === 327682)?.action_code, 'skip_unit')

  const omitted = normalizeTurnAdviceFromModelStream(
    base,
    { content: JSON.stringify({ steps: [] }), reasoning: '', elapsed_ms: 0 },
  )
  const unit = omitted.unit_final_actions.find((a) => a.unit_id === 327682)
  assert.equal(unit?.action_code, 'skip_unit')
  assert.deepEqual(unit?.parameters, { unit_id: 327682 })
})

test('civilian builder fortify_unit/alert_unit/heal_unit normalizes to skip_unit', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.ready_unit = 327683
  inspect.ready_unit_actions = ['skip_unit']
  inspect.units['327683'] = { type: 'UNIT_BUILDER', x: 20, y: 30, moves: 2, damage: 0 }
  inspect.builder_tasks = [
    {
      unit_id: 327683,
      x: 20,
      y: 30,
      charges: 3,
      can_build_here: [],
      nearby_targets: [{ x: 21, y: 30, distance: 1, improvement: 'IMPROVEMENT_CAMP', resource: 'RESOURCE_DEER', resource_name: '鹿', terrain: null, feature: null }],
    },
  ]
  const params = {
    inspect,
    units: [{ id: 327683, name: '第 1 建造者', type: '建造者', raw_type: 'UNIT_BUILDER', category: 'civilian', x: 20, y: 30, mp: 2, hp: 100 }],
    cities: [],
    strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }
  for (const action of ['fortify_unit', 'alert_unit', 'heal_unit']) {
    const advice = normalizeTurnAdviceFromModelStream(params, {
      content: JSON.stringify({
        steps: [{ action_code: action, unit_id: 327683, parameters: { unit_id: 327683 }, reason: '留首都格避险' }],
      }),
      reasoning: '',
      elapsed_ms: 0,
    })
    const step = advice.unit_final_actions.find((a) => a.unit_id === 327683)
    assert.equal(step?.action_code, 'skip_unit')
    assert.equal(step?.reason, '留首都格避险')
  }
})

test('Verified executor confirms diplomacy dialogue, delegation, governor, and pantheon outcomes', () => {
  const state: LiveGameStateResult = {
    host: 'civ6-windows',
    connection: 'connected',
    game: { session: '5:99999', ruleset: 'RULESET_EXPANSION_2', turn: 42, player: 0, units: {}, cities: [] },
  }
  const beforeInspect = makeRichInspect()
  const afterInspect: LiveInspectResult = {
    ...beforeInspect,
    dialogue: undefined,
    diplomacy_details: [
      { ...beforeInspect.diplomacy_details![0], has_delegation: true },
    ],
    governors: {
      points_available: 0,
      available_to_appoint: ['GOVERNOR_THE_EDUCATOR'],
      appointed: [
        {
          governor_type: 'GOVERNOR_THE_RESOURCE_MANAGER',
          city_id: -1,
          established: false,
          owned_promotions: ['GOVERNOR_PROMOTION_RESOURCE_MANAGER_GROUNDBREAKER'],
          available_promotions: [],
        },
      ],
    },
    religion: { can_choose_pantheon: false, available_pantheons: [] },
  }

  const bRes = buildWorldStateFromBridge(state, beforeInspect)
  const aRes = buildWorldStateFromBridge(state, afterInspect)
  assert.equal(bRes.ok, true)
  assert.equal(aRes.ok, true)
  if (!bRes.ok || !aRes.ok) return

  const dlgVerdict = evaluateActionEvidence(
    'respond_to_dialogue',
    { dialogue_id: 9, statement_serial: 2, choice: 'WELCOME' },
    bRes.world,
    aRes.world,
    true
  )
  assert.equal(dlgVerdict.status, 'confirmed')

  const dipVerdict = evaluateActionEvidence(
    'open_diplomacy',
    { target_player: 1, interaction: 'DIPLOMATIC_DELEGATION' },
    bRes.world,
    aRes.world,
    true
  )
  assert.equal(dipVerdict.status, 'confirmed')

  const govVerdict = evaluateActionEvidence(
    'appoint_governor',
    { item: 'GOVERNOR_THE_RESOURCE_MANAGER' },
    bRes.world,
    aRes.world,
    true
  )
  assert.equal(govVerdict.status, 'confirmed')

  const panVerdict = evaluateActionEvidence(
    'choose_pantheon',
    { item: 'BELIEF_RELIGIOUS_SETTLEMENTS' },
    bRes.world,
    aRes.world,
    true
  )
  assert.equal(panVerdict.status, 'confirmed')
})

test('era dedications use valid distinct choices and confirm from active dedications', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.blocker = 'ENDTURN_BLOCKING_COMMEMORATION_AVAILABLE'
  inspect.dedications = {
    remaining: 2,
    choices: [
      { item: 'COMMEMORATION_CULTURAL', name: '百花齐放' },
      { item: 'COMMEMORATION_SCIENTIFIC', name: '自由探索' },
    ],
    active: [],
  }
  const item = 'COMMEMORATION_SCIENTIFIC'
  const advice = normalizeTurnAdviceFromModelStream({
    inspect, units: [], cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }, {
    content: JSON.stringify({ steps: [item, 'INVALID', item].map((choice) => ({
      action_code: 'choose_dedication', parameters: { item: choice },
    })) }),
    reasoning: '',
    elapsed_ms: 0,
  })
  assert.deepEqual(advice.unit_final_actions.slice(0, 2).map((step) => step.parameters.item), [
    item, 'COMMEMORATION_CULTURAL',
  ])

  const state: LiveGameStateResult = {
    host: 'civ6-windows',
    connection: 'connected',
    game: { session: inspect.session, turn: inspect.turn, ruleset: 'RULESET_EXPANSION_2', player: 0, units: {}, cities: [] },
  }
  const before = buildWorldStateFromBridge(state, inspect)
  const partial = buildWorldStateFromBridge(state, {
    ...inspect, dedications: { remaining: 1, choices: inspect.dedications.choices.slice(0, 1), active: [item] },
  })
  assert.ok(before.ok && partial.ok)
  assert.equal(evaluateActionEvidence('choose_dedication', { item }, before.world, partial.world, true).status, 'confirmed')
  assert.equal(evaluateActionEvidence('choose_dedication', { item }, before.world, before.world, true).status, 'unverified')
})

test.after(async () => {
  await pool.end()
})

test('city purchases validate game quotes, blocked currency, and separate balances', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.purchase_options = {
    '65536': [
      { item: 'UNIT_ARCHER', currency: 'gold', cost: 140 },
      { item: 'BUILDING_GRANARY', currency: 'gold', cost: 100 },
      { item: 'UNIT_ARCHER', currency: 'faith', cost: 30 },
      { item: 'UNIT_MISSIONARY', currency: 'faith', cost: 30 },
    ],
  }
  const purchase = (item: string, currency: string, city_id = 65536) => ({
    action_code: 'purchase_item', parameters: { city_id, item, currency },
  })
  const steps = [
    purchase('UNIT_ARCHER', 'gold', 999),
    purchase('UNIT_ARCHER', 'faith'),
    purchase('UNIT_ARCHER', 'gold'),
    purchase('BUILDING_GRANARY', 'gold'),
    purchase('UNIT_MISSIONARY', 'faith'),
    purchase('UNIT_MISSIONARY', 'faith'),
  ]
  const advice = normalizeTurnAdviceFromModelStream({
    inspect, units: [], cities: [], strategies: [],
    blockedActions: [{ action_code: 'purchase_item', city_id: 65536, item: 'UNIT_ARCHER', currency: 'faith' }],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }, { content: JSON.stringify({ steps }), reasoning: '', elapsed_ms: 0 })

  assert.deepEqual(
    advice.unit_final_actions.filter((step) => step.action_code === 'purchase_item').map((step) => step.parameters),
    [steps[2].parameters, steps[4].parameters],
  )
})

test('generic same-turn multi-phase defer keeps resumable site switch, skips unit fallbacks, omits end_turn, and bounds max phases', async () => {
  const inspect: LiveInspectResult = {
    active: true,
    blocker: 'ENDTURN_BLOCKING_UNITS',
    can_end: false,
    finished: false,
    research: 'TECH_ASTROLOGY',
    civic: 'CIVIC_MILITARY_TRADITION',
    units: {
      '262144': { x: 12, y: 4, moves: 2, damage: 0, activity: -1, type: 'UNIT_BUILDER' },
      '327682': { x: 20, y: 10, moves: 2, damage: 0, activity: -1, type: 'UNIT_SCOUT' },
    },
    cities: {
      '65536': {
        name: '西安',
        x: 12,
        y: 5,
        population: 5,
        production_hash: 123,
        production_type: 'UNIT_SETTLER',
        turns_left: 6,
      },
    },
    available_production: {
      '65536': ['UNIT_BUILDER', 'BUILDING_MONUMENT'],
    },
    active_wonder_sites: [{ city_id: 65536, item: 'BUILDING_ETEMENANKI', x: 12, y: 4 }],
    active_district_sites: [{ city_id: 65536, item: 'DISTRICT_GOVERNMENT', x: 12, y: 6 }],
    builder_tasks: [
      { unit_id: 262144, x: 12, y: 4, charges: 3, can_build_here: ['IMPROVEMENT_FARM'], nearby_targets: [] },
    ],
    unit_actions: {
      '262144': ['skip_unit'],
      '327682': ['skip_unit', 'explore'],
    },
    session: 'test-session',
    turn: 44,
  }

  let capturedUserPayload = ''
  const phase1 = await invokeLocalModelForTurn({
    inspect,
    units: [
      { id: 262144, name: '建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 12, y: 4, mp: 2, hp: 100 },
      { id: 327682, name: '侦察兵', type: '侦察兵', raw_type: 'UNIT_SCOUT', x: 20, y: 10, mp: 2, hp: 100 },
    ],
    cities: [{ id: 65536, name: '西安', production_item: '开拓者' }],
    strategies: [],
    config: {
      victory_goal: '科技胜利',
      intent_style: '稳健',
      hard_constraints: [],
      thinking_intensity: 'fast',
      thinking_scope: ['tactical'],
      action_mode: 'manual',
    },
    sameTurnContext: {
      phaseIndex: 1,
      maxPhases: 6,
      executedSteps: [],
      turnUserInstruction: '先切奇观再敲再切回',
    },
    knowledgeRetrieverFn: async () => ({ total_matched: 0, matched_titles: [], entries: [] }),
    completionFn: async (req) => {
      capturedUserPayload = req.messages.find((m) => m.role === 'user')?.content || ''
      return {
        content: JSON.stringify({
          thought_process: '先切回埃特曼安吉并保留建造者行动，下一段敲奇观再切回开拓者',
          turn_summary: '阶段1：西安切回埃特曼安吉，侦察兵继续开图',
          defer_end_turn: true,
          continuation_note: '下段用建造者262144加速埃特曼安吉，随后将西安切回UNIT_SETTLER',
          steps: [
            {
              action_code: 'set_production',
              parameters: { city_id: 65536, item: 'BUILDING_ETEMENANKI' },
              reason: '临时切回已放置的埃特曼安吉以便建造者加速',
            },
            {
              unit_id: 327682,
              action_code: 'move_unit',
              parameters: { unit_id: 327682, x: 21, y: 10 },
              reason: '侦察兵与切队列无关，本段一并向东开图',
            },
          ],
        }),
        reasoning: '',
        elapsed_ms: 5,
      }
    },
  })

  // Payload includes resumable_sites and same_turn_context
  assert.match(capturedUserPayload, /"resumable_sites"/)
  assert.match(capturedUserPayload, /"DISTRICT_GOVERNMENT"/)
  assert.match(capturedUserPayload, /"same_turn_context"/)
  assert.match(capturedUserPayload, /先切奇观再敲再切回/)

  // Resumable wonder switch automatically gets verified coordinates, builder is NOT consumed by fallback, and no end_turn is appended
  assert.equal(phase1.defer_end_turn, true)
  assert.equal(phase1.continuation_note, '下段用建造者262144加速埃特曼安吉，随后将西安切回UNIT_SETTLER')
  assert.deepEqual(
    phase1.unit_final_actions.map((s) => s.action_code),
    ['set_production', 'move_unit'],
  )
  assert.deepEqual(phase1.unit_final_actions[0].parameters, {
    city_id: 65536,
    item: 'BUILDING_ETEMENANKI',
    x: 12,
    y: 4,
  })

  // Phase at maxPhases forces convergence (cannot defer indefinitely) and allows resuming placed district
  const capped = normalizeTurnAdviceFromModelStream(
    {
      inspect,
      units: [{ id: 262144, name: '建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 12, y: 4, mp: 0, hp: 100 }],
      cities: [{ id: 65536, name: '西安', production_item: '开拓者' }],
      strategies: [],
      sameTurnContext: { phaseIndex: 6, maxPhases: 6, executedSteps: [] },
      config: {
        victory_goal: '',
        intent_style: '',
        hard_constraints: [],
        thinking_intensity: 'fast',
        thinking_scope: [],
        action_mode: 'auto',
      },
    },
    {
      content: JSON.stringify({
        defer_end_turn: true,
        continuation_note: 'should stop deferring at cap',
        steps: [{ action_code: 'set_production', parameters: { city_id: 65536, item: 'DISTRICT_GOVERNMENT' } }],
      }),
      reasoning: '',
      elapsed_ms: 0,
    },
  )
  assert.equal(capped.defer_end_turn, false)
  assert.deepEqual(
    capped.unit_final_actions.map((s) => s.action_code),
    ['set_production', 'end_turn'],
  )
  assert.deepEqual(capped.unit_final_actions[0].parameters, {
    city_id: 65536,
    item: 'DISTRICT_GOVERNMENT',
    x: 12,
    y: 6,
  })
})

test('busy city production fallback never overwrites busy cities and rejects invalid busy city switches', () => {
  const inspect: LiveInspectResult = {
    active: true,
    blocker: 'ENDTURN_BLOCKING_PRODUCTION',
    can_end: false,
    finished: false,
    research: 'TECH_MINING',
    civic: 'CIVIC_CRAFTSMANSHIP',
    units: {},
    cities: {
      '65536': { name: '西安', x: 12, y: 5, population: 4, production_hash: 0, production_type: '', turns_left: -1 },
      '131072': { name: '北京', x: 18, y: 8, population: 3, production_hash: 999, production_type: 'UNIT_SETTLER', turns_left: 5 },
    },
    available_production: {
      '65536': ['UNIT_SCOUT', 'BUILDING_MONUMENT'],
      '131072': ['UNIT_BUILDER', 'BUILDING_GRANARY'],
    },
    session: 'test-session',
    turn: 30,
  }

  const advice = normalizeTurnAdviceFromModelStream(
    {
      inspect,
      units: [],
      cities: [
        { id: 65536, name: '西安', production_item: '待选择生产' },
        { id: 131072, name: '北京', production_item: '开拓者' },
      ],
      strategies: [],
      config: {
        victory_goal: '',
        intent_style: '',
        hard_constraints: [],
        thinking_intensity: 'fast',
        thinking_scope: [],
        action_mode: 'manual',
      },
    },
    {
      content: JSON.stringify({
        steps: [
          { action_code: 'set_production', parameters: { city_id: 131072, item: 'INVALID_ITEM' } },
          { action_code: 'end_turn', parameters: {} },
        ],
      }),
      reasoning: '',
      elapsed_ms: 0,
    },
  )

  const prodSteps = advice.unit_final_actions.filter((s) => s.action_code === 'set_production')
  assert.equal(prodSteps.length, 1)
  assert.equal(prodSteps[0].parameters.city_id, 65536)
  assert.equal(prodSteps[0].parameters.item, 'UNIT_SCOUT')
})

test('mergeTurnActionsForPhase preserves executed steps across phases and replaces only unexecuted drafts', () => {
  const prior = [
    { step_id: 'p1-s1', phase_index: 1, action_code: 'set_production', execution_status: 'confirmed' },
    { step_id: 'p1-s2', phase_index: 1, action_code: 'open_diplomacy', execution_status: 'blocked' },
    { step_id: 'p1-s3', phase_index: 1, action_code: 'explore', execution_status: 'awaiting_confirm' },
    { step_id: 'p1-s4', phase_index: 1, action_code: 'skip_unit', execution_status: 'advised_only' },
  ]
  const next = [
    { step_id: 'p2-s1', phase_index: 2, action_code: 'rush_wonder', execution_status: 'awaiting_confirm' },
    { step_id: 'p2-s2', phase_index: 2, action_code: 'set_production', execution_status: 'awaiting_confirm' },
  ]

  const merged = mergeTurnActionsForPhase(prior, next)
  assert.deepEqual(
    merged.map((s) => [s.step_id, s.phase_index, s.execution_status]),
    [
      ['p1-s1', 1, 'confirmed'],
      ['p1-s2', 1, 'blocked'],
      ['p2-s1', 2, 'awaiting_confirm'],
      ['p2-s2', 2, 'awaiting_confirm'],
    ],
  )
})

test('shouldRetryWaitingEndTurn retries auto mode after dismissed info popup leaves active turn unblocked', () => {
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'auto',
      status: 'waiting',
      sameTurnLoops: 0,
      evidence: {
        active: true,
        can_end: true,
        blocker: 'NO_ENDTURN_BLOCKING',
        dismissed_info_popups: ['NaturalWonderPopup'],
      },
    }),
    { retry: true, reason: 'dismissed_info_popup' },
  )

  // Manual mode pauses for human review instead of auto-retrying
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'manual',
      status: 'waiting',
      sameTurnLoops: 0,
      evidence: {
        active: true,
        can_end: true,
        blocker: 'NO_ENDTURN_BLOCKING',
        dismissed_info_popups: ['NaturalWonderPopup'],
      },
    }),
    { retry: false, reason: null },
  )

  // Retry budget stops repeated loops
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'auto',
      status: 'waiting',
      sameTurnLoops: 3,
      evidence: {
        active: true,
        can_end: true,
        blocker: 'NO_ENDTURN_BLOCKING',
        dismissed_info_popups: ['NaturalWonderPopup'],
      },
    }),
    { retry: false, reason: null },
  )

  // Plain waiting without a dismissed popup does not auto-retry
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'auto',
      status: 'waiting',
      sameTurnLoops: 0,
      evidence: {
        active: true,
        can_end: true,
        blocker: 'NO_ENDTURN_BLOCKING',
      },
    }),
    { retry: false, reason: null },
  )

  // Existing blocker and dialogue/inactive behaviors stay intact
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'auto',
      status: 'waiting',
      sameTurnLoops: 0,
      evidence: {
        active: true,
        can_end: false,
        blocker: 'ENDTURN_BLOCKING_PRODUCTION',
      },
    }),
    { retry: true, reason: 'blocker' },
  )
  assert.deepEqual(
    shouldRetryWaitingEndTurn({
      actionCode: 'end_turn',
      actionMode: 'auto',
      status: 'waiting',
      sameTurnLoops: 0,
      evidence: {
        active: false,
        can_end: true,
        blocker: 'NO_ENDTURN_BLOCKING',
        dialogue: { id: 1, choices: ['WELCOME', 'EXIT'] },
      },
    }),
    { retry: true, reason: 'transition_or_dialogue' },
  )
})

test('city tile management, builder chop/harvest, and queue append normalize and verify cleanly', () => {
  const inspect = makeRichInspect()
  inspect.blocker = 'NO_ENDTURN_BLOCKING'
  inspect.dialogue = undefined
  inspect.economy = {
    gold: 60,
    gold_per_turn: 10,
    science_per_turn: 5,
    culture_per_turn: 4,
    faith: 10,
    faith_per_turn: 1,
    iron: 0,
    iron_per_turn: 0,
    horses: 0,
    horses_per_turn: 0,
    envoys_available: 0,
    government: 'GOVERNMENT_CHIEFDOM',
    era_score: 10,
  }
  inspect.units = {
    '196608': { x: 20, y: 31, moves: 2, damage: 0, activity: -1, type: 'UNIT_BUILDER' },
    '196609': { x: 21, y: 31, moves: 2, damage: 0, activity: -1, type: 'UNIT_BUILDER' },
  }
  inspect.cities = {
    '65536': {
      x: 20,
      y: 30,
      population: 3,
      production_type: 'BUILDING_GRANARY',
      turns_left: 5,
      food: 6,
      production_yield: 6,
      science: 4,
      gold: 4,
      defense: 15,
      loyalty: 100,
    },
  }
  inspect.available_production = { '65536': ['UNIT_SCOUT', 'UNIT_BUILDER'] }
  inspect.unit_actions = {
    // The dedicated builder capability observation can still prove the chop is legal.
    '196608': ['skip_unit'],
    '196609': ['skip_unit', 'harvest_resource'],
  }
  inspect.builder_tasks = [
    {
      unit_id: 196608,
      x: 20,
      y: 31,
      charges: 3,
      can_build_here: [],
      can_remove_feature: true,
      can_harvest_resource: false,
      feature: 'FEATURE_FOREST',
      resource: null,
      nearby_chops: [],
      nearby_targets: [],
    },
    {
      unit_id: 196609,
      x: 21,
      y: 31,
      charges: 2,
      can_build_here: [],
      can_remove_feature: false,
      can_harvest_resource: true,
      feature: null,
      resource: 'RESOURCE_STONE',
      nearby_chops: [],
      nearby_targets: [],
    },
  ]
  inspect.city_tiles = {
    '65536': {
      worked_tiles: [
        { x: 20, y: 31, locked: false },
        { x: 19, y: 30, locked: true },
      ],
      purchasable_plots: [
        { x: 22, y: 30, cost: 50 },
        { x: 23, y: 30, cost: 120 },
      ],
      swappable_plots: [{ x: 22, y: 31, owner_city_id: 65537 }],
    },
  }

  const normalized = normalizeTurnAdviceFromModelStream(
    {
      inspect,
      units: [
        { id: 196608, name: '建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 20, y: 31, mp: 2, hp: 100 },
        { id: 196609, name: '建造者', type: '建造者', raw_type: 'UNIT_BUILDER', x: 21, y: 31, mp: 2, hp: 100 },
      ],
      cities: [{ id: 65536, name: '首都', production_item: '粮仓' }],
      strategies: [],
      config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
    },
    {
      content: JSON.stringify({
        turn_summary: '测试买地、切地、锁人口、队列追加、砍树与收获资源',
        steps: [
          { action_code: 'purchase_plot', parameters: { city_id: 65536, x: 22, y: 30 } },
          // Too expensive -> filtered out
          { action_code: 'purchase_plot', parameters: { city_id: 65536, x: 23, y: 30 } },
          { action_code: 'swap_tile', parameters: { city_id: 65536, x: 22, y: 31 } },
          // Not swappable -> filtered out
          { action_code: 'swap_tile', parameters: { city_id: 65536, x: 25, y: 25 } },
          { action_code: 'manage_citizen', parameters: { city_id: 65536, x: 20, y: 31, locked: true } },
          // Already locked=true -> filtered out
          { action_code: 'manage_citizen', parameters: { city_id: 65536, x: 19, y: 30, locked: true } },
          { action_code: 'set_production', parameters: { city_id: 65536, item: 'UNIT_SCOUT', append: true } },
          { action_code: 'remove_feature', parameters: { unit_id: 196608 } },
          { action_code: 'harvest_resource', parameters: { unit_id: 196609 } },
        ],
      }),
      reasoning: '',
      elapsed_ms: 0,
    },
  )

  const codes = normalized.unit_final_actions.map((s) => `${s.action_code}:${JSON.stringify(s.parameters)}`)
  assert.ok(codes.includes('purchase_plot:{"city_id":65536,"x":22,"y":30}'))
  assert.ok(!codes.includes('purchase_plot:{"city_id":65536,"x":23,"y":30}'))
  assert.ok(codes.includes('swap_tile:{"city_id":65536,"x":22,"y":31}'))
  assert.ok(!codes.includes('swap_tile:{"city_id":65536,"x":25,"y":25}'))
  assert.ok(codes.includes('manage_citizen:{"city_id":65536,"x":20,"y":31,"locked":true}'))
  assert.ok(!codes.includes('manage_citizen:{"city_id":65536,"x":19,"y":30,"locked":true}'))
  assert.ok(codes.includes('set_production:{"city_id":65536,"item":"UNIT_SCOUT","append":true}'))
  assert.ok(codes.includes('remove_feature:{"unit_id":196608}'))
  assert.ok(codes.includes('harvest_resource:{"unit_id":196609}'))

  // Verify executor evidence checks
  const state: LiveGameStateResult = {
    host: 'civ6-windows',
    connection: 'connected',
    game: {
      session: inspect.session,
      turn: inspect.turn,
      player: 0,
      ruleset: 'RULESET_EXPANSION_2',
      units: {},
      cities: [],
      control_token: 'tok',
    },
  }
  const beforeRes = buildWorldStateFromBridge(state, inspect)
  assert.equal(beforeRes.ok, true)
  if (!beforeRes.ok) return
  const afterInspect = structuredClone(inspect)
  afterInspect.economy!.gold = 10
  afterInspect.city_tiles!['65536'].purchasable_plots = [{ x: 23, y: 30, cost: 120 }]
  afterInspect.city_tiles!['65536'].swappable_plots = []
  afterInspect.city_tiles!['65536'].worked_tiles = [
    { x: 20, y: 31, locked: true },
    { x: 19, y: 30, locked: true },
  ]
  afterInspect.builder_tasks![0].charges = 2
  afterInspect.builder_tasks![0].can_remove_feature = false
  afterInspect.builder_tasks![0].feature = null
  afterInspect.builder_tasks![1].charges = 1
  afterInspect.builder_tasks![1].can_harvest_resource = false
  afterInspect.builder_tasks![1].resource = null
  const afterRes = buildWorldStateFromBridge(state, afterInspect)
  assert.equal(afterRes.ok, true)
  if (!afterRes.ok) return

  assert.equal(
    evaluateActionEvidence('purchase_plot', { city_id: 65536, x: 22, y: 30 }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('swap_tile', { city_id: 65536, x: 22, y: 31 }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('manage_citizen', { city_id: 65536, x: 20, y: 31, locked: true }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('set_production', { city_id: 65536, item: 'UNIT_SCOUT', append: true }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('remove_feature', { unit_id: 196608 }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
  assert.equal(
    evaluateActionEvidence('harvest_resource', { unit_id: 196609 }, beforeRes.world, afterRes.world, true).status,
    'confirmed',
  )
})

test('trade observations preserve model-selected prices, quantities, durations, and repeat offers', async () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.luxury_resources = { RESOURCE_SILK: 2, RESOURCE_COFFEE: 1 }
  inspect.diplomacy_details![0].luxury_resources = { RESOURCE_COFFEE: 2, RESOURCE_WINE: 2, RESOURCE_DIAMONDS: 3 }
  // A civilization may own resources which the game does not allow it to sell to us.
  inspect.diplomacy_details![0].tradeable_resources = [
    { item: 'RESOURCE_COFFEE', kind: 'LUXURY', max_amount: 1, duration: 30 },
    { item: 'RESOURCE_WINE', kind: 'LUXURY', max_amount: 3, duration: 30 },
  ]
  const valid = { action_code: 'propose_exchange', parameters: {
    target_player: 1, offer: 'GOLD', offer_amount: 3, offer_duration: 30,
    request: 'RESOURCE_WINE', request_amount: 1,
  } }
  const params = {
    inspect, units: [], cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: 'standard', thinking_scope: [], action_mode: 'auto' },
  }
  const invalid = [
    { ...valid, parameters: { ...valid.parameters, request: 'RESOURCE_DIAMONDS' } },
    { ...valid, parameters: { ...valid.parameters, request_amount: 4 } },
  ]
  const buyingOwned = { ...valid, parameters: { ...valid.parameters, request: 'RESOURCE_COFFEE' } }
  const revised = { ...valid, parameters: { ...valid.parameters, offer_amount: 13, request_amount: 2, request_duration: 20 } }
  const recentExchanges = [{ turn: inspect.turn, parameters: valid.parameters, outcome: 'refused', summary: '对方拒绝报价' }]
  let payload: Pick<LiveInspectResult, 'diplomacy_details' | 'luxury_resources'> & { recent_exchanges?: unknown } = {}
  let prompt = ''
  const result = await invokeLocalModelForTurn({
    ...params,
    recentExchanges,
    completionFn: async (args) => {
      payload = JSON.parse(args.messages[1].content)
      prompt = args.messages[0].content
      return { content: JSON.stringify({ steps: [...invalid, buyingOwned, revised, valid] }), reasoning: '', elapsed_ms: 0 }
    },
  })
  assert.deepEqual(payload.diplomacy_details?.[0].tradeable_resources, inspect.diplomacy_details![0].tradeable_resources)
  assert.deepEqual(payload.luxury_resources, inspect.luxury_resources)
  assert.deepEqual(payload.recent_exchanges, recentExchanges)
  assert.ok(!('luxury_purchase_options' in payload))
  assert.doesNotMatch(prompt, /每种买一份|避免购买已拥有|报价须在预算内|优先把劳力/)
  assert.deepEqual(result.unit_final_actions.filter(s => s.action_code === 'propose_exchange').map(s => s.parameters), [
    buyingOwned.parameters, revised.parameters, valid.parameters,
  ])
  assert.equal(result.defer_end_turn, true)
  const repeated = normalizeTurnAdviceFromModelStream({ ...params, recentExchanges }, {
    content: JSON.stringify({ steps: [valid] }), reasoning: '', elapsed_ms: 0,
  })
  assert.deepEqual(repeated.unit_final_actions.find(s => s.action_code === 'propose_exchange')?.parameters, valid.parameters)
})

test('trade verification distinguishes actual acceptance, refusal and an open deal screen', () => {
  const inspect = makeRichInspect()
  inspect.dialogue = undefined
  inspect.luxury_resources = {}
  const state: LiveGameStateResult = {
    host: 'civ6-windows', connection: 'connected', game: {
      session: inspect.session, turn: inspect.turn, player: 0, ruleset: 'RULESET_EXPANSION_2', units: {}, cities: [], control_token: 'tok',
    },
  }
  const before = buildWorldStateFromBridge(state, inspect)
  assert.ok(before.ok)
  const params = { target_player: 1, offer: 'GOLD', offer_amount: 3, offer_duration: 30, request: 'RESOURCE_WINE', request_amount: 1, request_duration: 30 }
  const verdict = (phase: string) => {
    const next = structuredClone(inspect)
    next.dialogue = { id: 10, other: 1, type: 'MAKE_DEAL', phase, serial: 3, choices: ['EXIT'] }
    const after = buildWorldStateFromBridge(state, next)
    assert.ok(after.ok)
    return evaluateActionEvidence('propose_exchange', params, before.world, after.world, true)
  }
  assert.equal(verdict('AI_ACCEPT_DEAL').status, 'confirmed')
  assert.equal(verdict('AI_REFUSE_DEAL').evidence.deal_outcome, 'refused')
  assert.equal(verdict('AI_REFUSE_DEAL').status, 'unverified')
  assert.equal(verdict('NONE').status, 'unverified')
})

test('incoming deals can be resolved during the other civilization’s turn before other actions', () => {
  const inspect = makeRichInspect()
  inspect.active = false
  inspect.dialogue = { id: 10, other: 1, type: 'MAKE_DEAL', phase: 'NONE', serial: 1, choices: [] }
  inspect.diplomacy_details![0].incoming_deal = 'ME=GOLD*20@0+THEM=RESOURCE_WINE*1@30'
  const params = { inspect, units: [], cities: [], strategies: [], config: {
    victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: 'standard', thinking_scope: [], action_mode: 'auto',
  } }
  const answer = normalizeTurnAdviceFromModelStream(params, { content: JSON.stringify({ steps: [
    { action_code: 'respond_to_deal', parameters: { target_player: 1, accept: true } }, { action_code: 'end_turn', parameters: {} },
  ] }), reasoning: '', elapsed_ms: 0 })
  assert.deepEqual(answer.unit_final_actions.map(s => s.action_code), ['respond_to_deal'])
  assert.equal(answer.defer_end_turn, true)
})

test('settler allows safe moves toward revealed natural wonders and resources beyond candidate list', () => {
  const inspect = makeRichInspect()
  inspect.blocker = 'NO_ENDTURN_BLOCKING'
  inspect.dialogue = undefined
  inspect.map_info = { width: 60, height: 40, wrap_x: true }
  inspect.units = {
    '262144': { x: 10, y: 12, moves: 2, damage: 0, activity: -1, type: 'UNIT_SETTLER' },
  }
  inspect.unit_actions = { '262144': ['skip_unit'] }
  inspect.natural_wonders = [
    { feature: 'FEATURE_RORIMA', x: 24, y: 12 },
    { feature: 'FEATURE_RORIMA', x: 25, y: 12 },
  ]
  inspect.revealed_map_resources = [
    { x: 18, y: 18, kind: 'LUXURY', code: 'RESOURCE_SILK', owner: -1 },
  ]
  inspect.settler_sites = [
    {
      unit_id: 262144, x: 12, y: 12, distance: 2, fresh_water: true,
      coastal: false, plains_hill: true, ring1_food: 11, ring1_prod: 8,
      natural_wonder_tiles: 0, luxuries: ['RESOURCE_COFFEE'],
    },
  ]
  inspect.visible_hostiles = []

  const units = [{ id: 262144, name: '开拓者', type: '开拓者', raw_type: 'UNIT_SETTLER', x: 10, y: 12, mp: 2, hp: 100 }]
  const baseParams = {
    inspect, units, cities: [], strategies: [],
    config: { victory_goal: '', intent_style: '', hard_constraints: [], thinking_intensity: '', thinking_scope: [], action_mode: 'auto' },
  }

  // Move near a far natural wonder is accepted
  const toWonder = normalizeTurnAdviceFromModelStream(baseParams, {
    content: JSON.stringify({
      steps: [{ action_code: 'move_unit', parameters: { unit_id: 262144, x: 22, y: 12 } }],
    }),
    reasoning: '',
    elapsed_ms: 0,
  })
  assert.equal(toWonder.unit_final_actions.find((s) => s.unit_id === 262144)?.parameters.x, 22)

  // Move near a far revealed luxury resource is accepted
  const toRes = normalizeTurnAdviceFromModelStream(baseParams, {
    content: JSON.stringify({
      steps: [{ action_code: 'move_unit', parameters: { unit_id: 262144, x: 18, y: 17 } }],
    }),
    reasoning: '',
    elapsed_ms: 0,
  })
  assert.equal(toRes.unit_final_actions.find((s) => s.unit_id === 262144)?.parameters.x, 18)

  // Explicit move_unit to any valid tile is respected (AI decides destination)
  const customMove = normalizeTurnAdviceFromModelStream(baseParams, {
    content: JSON.stringify({
      steps: [{ action_code: 'move_unit', parameters: { unit_id: 262144, x: 40, y: 30 } }],
    }),
    reasoning: '',
    elapsed_ms: 0,
  })
  assert.equal(customMove.unit_final_actions.find((s) => s.unit_id === 262144)?.parameters.x, 40)

  // Invalid coordinate falls back to neutral skip_unit (code never overrides settler destination)
  const fallback = normalizeTurnAdviceFromModelStream(baseParams, {
    content: JSON.stringify({
      steps: [{ action_code: 'move_unit', parameters: { unit_id: 262144, x: 'bad', y: 'bad' } }],
    }),
    reasoning: '',
    elapsed_ms: 0,
  })
  const fallbackSettler = fallback.unit_final_actions.find((s) => s.unit_id === 262144)
  assert.equal(fallbackSettler?.action_code, 'skip_unit')
  assert.deepEqual(fallbackSettler?.parameters, { unit_id: 262144 })
})
