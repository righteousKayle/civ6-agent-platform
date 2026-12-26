import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, Play, RefreshCw, RotateCcw, Square } from 'lucide-react'
import { request } from '../../api'

const modes = {
  play: '无人对局',
  train: '采集与训练',
  compare: '新旧版对照',
  cycle: '自动迭代',
  deity: '神级验收',
}
const roles: Record<string, string> = {
  play: '标准',
  train: '训练原局',
  alternative: '替代方案',
  control: '稳定版',
  candidate: '候选版',
  deity: '神级',
}
const labels: Record<string, string> = {
  scheduled: '未启动',
  running: '运行中',
  won: '胜利',
  lost: '战败',
  incomplete: '未完成',
  unverified: '待核验',
  practice: '练习达标',
  skipped: '跳过',
  intervened: '已接管',
  stopped: '已停止',
  finished: '已结束',
  stopping: '正在停止',
  failed: '已中断',
  testing: '验证中',
  stable: '稳定版',
  candidate: '候选版',
  rejected: '未通过',
  archived: '历史版本',
  rolled_back: '已回滚',
}
const trainingActions: Record<string, string> = {
  '': '自动选择',
  strategy: '阶段计划（16 回合）',
  set_production: '城市生产',
  research: '科技',
  move_unit: '单位移动',
  civic: '市政',
  set_policy_slot: '政策卡',
  change_government: '政体',
  appoint_governor: '任命总督',
  promote_governor: '晋升总督',
  assign_governor: '派驻总督',
  send_envoy: '城邦使者',
  choose_pantheon: '万神殿',
  choose_dedication: '时代奉献',
  build_improvement: '改良设施',
  promote_unit: '单位晋升',
  trade_route: '商路',
  ranged_attack: '远程攻击',
  melee_attack: '近战',
  city_ranged_attack: '城市远程攻击',
  air_attack: '空袭',
}
const initial = {
  trainingAction: '',
  mode: 'play' as keyof typeof modes,
  source: 'new',
  challenge: '',
  leader: 'RANDOM',
  difficulty: 'DIFFICULTY_PRINCE',
  speed: 'GAMESPEED_STANDARD',
  size: 'MAPSIZE_STANDARD',
  map: 'Continents.lua',
  goal: 'science',
  useAdvisor: false,
  scienceScreen: false,
  practiceTurns: 5,
  games: 1,
  training: 8,
  pairs: 8,
  rounds: 1,
  minutes: 720,
  saveEvery: 20,
  maxRecoveries: 2,
}
type Config = typeof initial
type Stats = { finished: number; wins: number; total: number }
type Dashboard = {
  release: string
  coverage: { action: string; maps: number; terminal: number }[]
  active: string | null
  recent: {
    id: string
    config: Config & { release?: string }
    state: string
    detail: string
    created_at: string
    report: {
      autonomousTen?: boolean | null
      deity?: { passed: boolean; batches: Stats[] }
      causes?: [string, number][]
    }
  }[]
  games: {
    id: string
    seq: number
    role: string
    turn: number
    result: string
    version: string
    recovered: number
    reason: string
    stage: 'noise' | 'screen' | 'full'
    diagnosis?: {
      confirmed: number
      delayed?: number
      queuedArrivals?: number
      loops?: number
      decisions: number
      focus: string
      firstLoss?: number
      findings: { turn: number; kind: string; detail: string }[]
      window?: { science: number; production: number; rate: number; pop: number }
    }
    opening_slot?: string
    saved_turn?: number
  }[]
  models: {
    id: string
    parent: string
    state: string
    config: Config & { release?: string }
    model: { maps: number; actions?: string[] }
    checks?: { checked: number; changed: number; passed: boolean; failures: string[] }
    changed?: number
    before: number
    after: number
    evaluation?: {
      better: number
      worse: number
      bothWon: number
      neitherWon: number
      p: number
      alpha: number
      passed: boolean
      interrupted?: boolean
      screen?: { passed: boolean; reason: string; science?: number; threshold?: number; wins?: number }
    }
  }[]
  events: { kind: string; data: Record<string, unknown> }[]
}
type Action = {
  goal: string
  turn: number
  selected: { code: string; task: string; args: Record<string, unknown> }
  context?: {
    intent?: string
    strategy?: { selected: { args: { first: string; second: string } } }
    threat: boolean
    stage: string
    reserve: number
    leadCity?: number
    target?: string
    unknown: string[]
  }
  receipt?: { summary: string }
  choices: { code: string; value: number; args: Record<string, unknown> }[]
}
const field =
  'mt-1 block w-full min-w-0 rounded-lg border border-line bg-ink px-2.5 py-2 text-xs text-text focus:border-lime focus:outline-none'
const panel = 'rounded-xl border border-line bg-panel p-4'
const jsonLink = (obj: unknown) =>
  'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(obj, null, 2))
const pct = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) + '%' : '—')
const difficulty = {
  DIFFICULTY_SETTLER: '开拓者',
  DIFFICULTY_CHIEFTAIN: '酋长',
  DIFFICULTY_WARLORD: '军阀',
  DIFFICULTY_PRINCE: '王子',
  DIFFICULTY_KING: '国王',
  DIFFICULTY_EMPEROR: '皇帝',
  DIFFICULTY_IMMORTAL: '不朽',
  DIFFICULTY_DEITY: '神级',
}

export function AutonomyPanel({ notify }: { notify: (text: string, tone?: 'lime' | 'amber') => void }) {
  const [cfg, set] = useState(initial)
  const [data, show] = useState<Dashboard>()
  const [selected, select] = useState('')
  const [busy, lock] = useState(false)
  const [preview, displayPreview] = useState('')
  const [error, fail] = useState('')
  const [log, inspect] = useState<{ id: string; actions: Action[] }>()
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const d = await request<Dashboard>(
          '/api/autonomy' + (selected ? '?id=' + encodeURIComponent(selected) : ''),
          { signal },
        )
        if (!signal?.aborted) {
          show(d)
          fail('')
        }
      } catch (e) {
        if (!signal?.aborted) fail(String(e))
      }
    },
    [selected],
  )
  useEffect(() => {
    const ctrl = new AbortController()
    void refresh(ctrl.signal)
    const id = setInterval(() => void refresh(ctrl.signal), data?.active ? 3000 : 15000)
    return () => {
      ctrl.abort()
      clearInterval(id)
    }
  }, [refresh, data?.active])
  const change = async (op: string, body: unknown) => {
    lock(true)
    try {
      const response = await request<{ id?: string }>('/api/autonomy/' + op, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (response.id) {
        select(response.id)
        inspect(undefined)
      }
      await refresh()
      notify(op === 'start' ? '已登记批次' : op === 'stop' ? '正在安全停止' : '已恢复上个稳定版本')
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), 'amber')
    } finally {
      lock(false)
    }
  }
  const probe = async () => {
    lock(true)
    try {
      const result = await request<{
        turn: number
        leader: string
        blocker: string
        action?: string
        parameters?: unknown
        ready: boolean
        detail?: string
      }>('/api/autonomy/preview?goal=' + cfg.goal)
      displayPreview(
        `T${result.turn} · ${result.leader ?? ''} · ${result.blocker} · ${result.action ?? '无候选'} ${JSON.stringify(result.parameters ?? {})} · ${result.ready ? '预检通过' : (result.detail ?? '不能执行')}`,
      )
    } catch (e) {
      displayPreview(String(e))
    } finally {
      lock(false)
    }
  }
  const view = async (id: string) => {
    if (log?.id === id) {
      inspect(undefined)
      return
    }
    try {
      const d = await request<{ decisions: Action[] }>('/api/autonomy/decisions?game=' + encodeURIComponent(id))
      inspect({ id, actions: d.decisions })
    } catch (e) {
      notify(String(e), 'amber')
    }
  }
  const choice = (key: keyof Config, title: string, options: Record<string, string>) => (
    <label className="min-w-0 text-xs text-muted">
      {title}
      <select
        className={field}
        value={String(cfg[key])}
        onChange={(e) => {
          const value = e.target.value
          set({
            ...cfg,
            [key]: value,
            ...(key === 'mode' ? { challenge: '' } : {}),
            ...(key === 'mode' && value !== 'play' ? { source: 'new' } : {}),
            ...(key === 'mode' && value === 'deity' ? { difficulty: 'DIFFICULTY_DEITY' } : {}),
          })
        }}
      >
        {Object.entries(options).map(([k, v]) => (
          <option value={k} key={k}>
            {v}
          </option>
        ))}
      </select>
    </label>
  )
  const number = (key: keyof Config, title: string, min: number, max: number) => (
    <label className="text-xs text-muted">
      {title}
      <input
        type="number"
        required
        className={field}
        min={min}
        max={max}
        value={String(cfg[key])}
        onChange={(e) => set({ ...cfg, [key]: e.target.value === '' ? '' : Number(e.target.value) })}
      />
    </label>
  )
  const current = data?.recent.find((c) => c.id === selected) ?? data?.recent[0]
  const rows = data?.games ?? []
  const practice = current?.config.source === 'current'
  const selection = data?.events.find((e) => e.kind === 'focus')?.data
  const focus = String(selection?.focus ?? '')
  const recentPairs = data?.events.filter((e) => e.kind === 'pair') ?? []
  const intentNames: Record<string, string> = {
    default: '沿用原路线',
    industry: '产能',
    growth: '增长',
    science: '科研',
    gold: '经济',
    expansion: '扩城',
    culture: '文化',
    defence: '防守',
  }
  const focusLabels: Record<string, string> = {
    defence: '防守',
    expansion: '扩城',
    science: '科技',
    industry: '产能',
    culture: '文化',
    gold: '财政',
    open: '探索不同决策',
  }
  const full = practice
    ? []
    : rows.filter((g) => g.role !== 'alternative' && g.stage === 'full' && g.result !== 'skipped')
  const diagnosis = rows.find((g) => g.id === log?.id)?.diagnosis
  const stages: Record<string, string> = {
    emergency: '应急防守',
    settle: '开局扩张',
    develop: '发展',
    race: '胜利冲刺',
  }
  const extra = cfg.scienceScreen ? 11 : 0
  const wins = full.filter((g) => g.result === 'won').length
  const complete = wins + full.filter((g) => g.result === 'lost').length
  const total = full.length
  const active = Boolean(data?.active)
  const fresh = cfg.source === 'new'
  const estimated =
    cfg.mode === 'play'
      ? fresh
        ? cfg.games
        : 1
      : cfg.mode === 'deity'
        ? 60
        : cfg.mode === 'train'
          ? cfg.training * 2
          : cfg.mode === 'compare'
            ? 2 * (cfg.pairs + extra)
            : 2 * (cfg.training + cfg.pairs + extra) * cfg.rounds

  return (
    <div className="grid min-h-0 flex-1 items-start gap-4 overflow-auto pb-3 xl:grid-cols-[320px_minmax(0,1fr)]">
      <form
        className={panel}
        onSubmit={(e) => {
          e.preventDefault()
          void change('start', { ...cfg, games: fresh ? cfg.games : 1 })
        }}
      >
        <h3 className="mb-3 text-sm font-semibold">新批次</h3>
        <fieldset disabled={busy || active} className="grid min-w-0 grid-cols-2 gap-3 disabled:opacity-60">
          {choice('mode', '任务', modes)}
          {cfg.mode === 'compare' &&
            choice('challenge', '挑战模型', {
              '': '本配置最新候选',
              ...Object.fromEntries(
                (data?.models ?? [])
                  .filter((v) => v.config.release === data?.release && ['stable', 'candidate'].includes(v.state))
                  .map((v) => [
                    v.id,
                    v.id.slice(0, 12) +
                      ' · ' +
                      difficulty[v.config.difficulty as keyof typeof difficulty] +
                      ' · ' +
                      labels[v.state],
                  ]),
              ),
            })}
          {cfg.mode === 'play' && choice('source', '游戏来源', { current: '接管当前单人局', new: '从主菜单创建' })}
          {!fresh && cfg.mode === 'play' && number('practiceTurns', '练习回合数（0 至终局）', 0, 100)}
          {fresh && cfg.mode !== 'deity' && choice('difficulty', '难度', difficulty)}
          {fresh && (
            <label className="text-xs text-muted">
              领袖代码
              <input
                required
                className={field}
                value={cfg.leader}
                onChange={(e) => set({ ...cfg, leader: e.target.value.toUpperCase() })}
              />
            </label>
          )}
          {fresh &&
            choice('map', '地图', {
              'Continents.lua': '大陆',
              'Pangaea.lua': '盘古大陆',
              'Archipelago.lua': '群岛',
              'Fractal.lua': '分形',
              'Island_Plates.lua': '岛屿板块',
              'Lakes.lua': '千湖',
            })}
          {fresh &&
            choice('size', '规模', {
              MAPSIZE_DUEL: '决斗',
              MAPSIZE_TINY: '极小',
              MAPSIZE_SMALL: '小',
              MAPSIZE_STANDARD: '标准',
              MAPSIZE_LARGE: '大',
              MAPSIZE_HUGE: '巨大',
            })}
          {fresh &&
            choice('speed', '速度', {
              GAMESPEED_ONLINE: '联机',
              GAMESPEED_QUICK: '快速',
              GAMESPEED_STANDARD: '标准',
              GAMESPEED_EPIC: '史诗',
              GAMESPEED_MARATHON: '马拉松',
            })}
          {choice('goal', '战略重点', {
            science: '科技',
            culture: '文化',
            industry: '产能',
            defence: '防守',
            growth: '发展',
            victory: '冲刺胜利',
          })}
          {cfg.mode === 'play' && fresh && number('games', '新图数量', 1, 100)}
          {['train', 'cycle'].includes(cfg.mode) && choice('trainingAction', '采集动作', trainingActions)}
          {['train', 'cycle'].includes(cfg.mode) && number('training', '分支训练图', 4, 100)}
          {['compare', 'cycle'].includes(cfg.mode) && number('pairs', '独立验证图', 6, 100)}
          {['compare', 'cycle'].includes(cfg.mode) && (
            <label className="col-span-2 flex items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={cfg.scienceScreen}
                onChange={(e) => set({ ...cfg, scienceScreen: e.target.checked })}
              />
              先做 T80 科技专项 · 3 张重复基线和 8 张对照图，每轮额外 22 局，均打到终局
            </label>
          )}
          {cfg.mode === 'cycle' && number('rounds', '迭代轮数', 1, 10)}
          {number('minutes', '单局上限（分钟）', 1, 4320)}
          {number('saveEvery', '存档间隔（0 关闭）', 0, 200)}
          {number('maxRecoveries', '故障恢复上限', 0, 5)}
          <label className="col-span-2 flex items-center gap-2 text-xs text-muted">
            <input
              type="checkbox"
              checked={cfg.useAdvisor}
              onChange={(e) => set({ ...cfg, useAdvisor: e.target.checked })}
            />
            允许已配置的大模型参与阶段规划
          </label>
        </fieldset>
        <p className="mt-4 text-xs leading-5 text-muted">
          {fresh
            ? '从主菜单创建风云变幻单人局。使用独立存档，批次内自动切换已结束的对局。'
            : cfg.practiceTurns > 0
              ? `先新建并核实独立存档，再操作当前单人局。推进 ${cfg.practiceTurns} 回合后停在游戏中。练习不参与训练和验收。`
              : '基础策略将直接操作已加载的单人游戏直至终局。练习不参与训练和验收。'}
          {cfg.mode === 'deity' ? ' 固定版本，每批 20 张新图至少赢 16 局，全部自主完成。' : ''}
        </p>
        {!active && (
          <>
            <button
              type="button"
              disabled={busy}
              className="mt-3 w-full rounded-lg border border-line py-2 text-xs text-muted hover:text-text"
              onClick={() => void probe()}
            >
              只读预检当前局 · 不执行
            </button>
            {preview && <p className="mt-2 break-all text-xs text-muted">{preview}</p>}
          </>
        )}
        {active ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void change('stop', { id: data?.active })}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg border border-amber py-2 text-sm text-amber"
          >
            <Square size={14} />
            停止当前批次
          </button>
        ) : (
          <button
            type="submit"
            disabled={busy || !data}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg bg-lime py-2 text-sm font-semibold text-ink disabled:opacity-50"
          >
            <Play size={15} />
            开始实机运行 · 最多 {estimated} 局
          </button>
        )}
      </form>
      <div className="grid min-w-0 gap-4">
        {error && (
          <p role="alert" className="text-sm text-amber">
            {error}
          </p>
        )}
        <div className={panel}>
          <div className="flex items-center justify-between gap-2">
            <select
              className="min-w-0 truncate rounded bg-panel text-sm font-medium"
              value={current?.id ?? ''}
              onChange={(e) => {
                select(e.target.value)
                inspect(undefined)
              }}
            >
              {!current && <option>尚未运行批次</option>}
              {data?.recent.map((c) => (
                <option key={c.id} value={c.id}>
                  {modes[c.config.mode]} · {new Date(c.created_at).toLocaleString()} · {labels[c.state]}
                </option>
              ))}
            </select>
            <button aria-label="刷新" className="text-muted hover:text-text" onClick={() => void refresh()}>
              <RefreshCw size={15} />
            </button>
          </div>
          <p className="mt-2 break-words text-xs text-muted">
            {current?.detail || '从一局开始，先验证无人操作能否走到真实胜负。'}
          </p>
          {focusLabels[focus] && (
            <p className="mt-2 text-xs text-lime">
              本轮采集重点 · {focusLabels[focus]}
              {selection?.targetAction
                ? ` · ${trainingActions[String(selection.targetAction)] ?? String(selection.targetAction)}`
                : ''}
              {selection?.targetTurn ? ` · T${String(selection.targetTurn)} 附近` : ''}
            </p>
          )}
          {current && (
            <a
              className="mt-2 inline-block text-xs text-muted underline"
              download={current.id + '.json'}
              href={jsonLink({ campaign: current, games: rows })}
            >
              导出批次报告
            </a>
          )}
          {practice ? (
            <p className="my-3 break-all text-xs text-amber">
              接管练习，不计入自主完成和胜率。
              {rows[0]?.opening_slot && (
                <span className="block select-all">练习前存档 · {rows[0].opening_slot}</span>
              )}
            </p>
          ) : (
            <div className="my-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {Object.entries({
                整局登记: total,
                自主完成: complete + ' / ' + total,
                自主胜率: pct(wins, total),
                自动恢复: full.reduce((n, g) => n + g.recovered, 0),
              }).map(([key, v]) => (
                <div key={key}>
                  <div className="text-xs text-muted">{key}</div>
                  <div className="mt-1 font-mono text-lg text-text">{v}</div>
                </div>
              ))}
            </div>
          )}
          {current?.report.autonomousTen != null && (
            <p className="mb-2 text-sm">十局无人值守验收{current.report.autonomousTen ? '通过' : '未通过'}</p>
          )}
          {current?.report.deity && (
            <p className="mb-2 text-sm text-lime">
              神级验收{current.report.deity.passed ? '通过' : '未通过'} ·{' '}
              {current.report.deity.batches.map((b) => b.wins + '/20').join(' ｜ ')}
            </p>
          )}
          {current?.report.causes?.slice(0, 3).map(([name, n]) => (
            <p key={name} className="mb-1 text-xs text-muted">
              {name} × {n}
            </p>
          ))}
          <div className="max-h-72 overflow-auto">
            {rows.map((g) => (
              <button
                key={g.id}
                className="flex w-full flex-wrap items-center gap-3 border-t border-line py-2.5 text-left text-xs hover:bg-raised"
                onClick={() => void view(g.id)}
              >
                <span className="w-9 font-mono text-muted">#{g.seq}</span>
                <span>
                  {g.stage === 'noise'
                    ? '重复基线'
                    : g.stage === 'screen'
                      ? '专项 · ' + roles[g.role]
                      : roles[g.role]}
                </span>
                <span className="font-mono">T{g.turn}</span>
                <span className={g.result === 'won' ? 'text-lime' : 'text-muted'}>{labels[g.result]}</span>
                <span className="max-w-52 truncate text-muted" title={g.reason}>
                  {g.reason || g.version.slice(0, 13)}
                </span>
                <span className="ml-auto text-muted">{g.saved_turn ? '存档 T' + g.saved_turn : ''}</span>
                <ChevronDown size={14} />
              </button>
            ))}
          </div>
          {log && (
            <div className="mt-2 max-h-64 overflow-auto rounded-lg bg-ink p-3 text-xs">
              <p className="mb-2 text-muted">第 {rows.find((g) => g.id === log.id)?.seq} 局 · 最近 256 项决策</p>
              {diagnosis && (
                <div className="mb-3 space-y-1 text-muted">
                  <p>
                    核实 {diagnosis.confirmed} / {diagnosis.decisions} 项操作{' '}
                    {diagnosis.firstLoss ? ' · 首次失城 T' + diagnosis.firstLoss : ''}
                  </p>
                  {diagnosis.queuedArrivals != null && (
                    <p>
                      排队后到达 {diagnosis.queuedArrivals} 次 · 延迟核实 {diagnosis.delayed} 次 · 反复往返{' '}
                      {diagnosis.loops} 个单位
                    </p>
                  )}
                  {diagnosis.window && (
                    <p>
                      T1–80 科研累计 {diagnosis.window.science.toFixed(1)} · 产能累计{' '}
                      {diagnosis.window.production.toFixed(1)} · 人口 {diagnosis.window.pop}
                    </p>
                  )}
                  {diagnosis.findings.map((v, i) => (
                    <p key={i} className="break-words text-amber">
                      T{v.turn} · {v.detail}
                    </p>
                  ))}
                </div>
              )}
              {!log.actions.length && '暂无执行记录'}
              {log.actions.map((a, i) => (
                <details key={i} className="border-t border-line py-2">
                  <summary className="cursor-pointer">
                    T{a.turn} · {a.selected.task} · {a.receipt?.summary || '待核验'}
                  </summary>
                  {a.context && (
                    <p className="my-1 text-muted">
                      {a.context.strategy && (
                        <span className="block text-lime">
                          阶段计划 · {intentNames[a.context.strategy.selected.args.first]}
                          {a.context.strategy.selected.args.first !== 'default' &&
                            ' → ' + intentNames[a.context.strategy.selected.args.second]}
                        </span>
                      )}
                      {a.context.intent && (
                        <span className="block">当前优先 · {intentNames[a.context.intent]}</span>
                      )}
                      {stages[a.context.stage] ?? a.goal} · 预留 {a.context.reserve} 金币
                      {a.context.target ? ' · 建设目标 ' + a.context.target : ''}
                      {a.context.unknown.length ? ' · 缺少情报 ' + a.context.unknown.join(' / ') : ''}
                    </p>
                  )}
                  <p className="my-1 break-all font-mono text-lime">
                    {a.selected.code} {JSON.stringify(a.selected.args)}
                  </p>
                  {a.choices.map((x, j) => (
                    <div key={j} className="break-all text-muted">
                      {x.value.toFixed(2)} · {x.code} {JSON.stringify(x.args)}
                    </div>
                  ))}
                </details>
              ))}
            </div>
          )}
        </div>
        <div className={panel}>
          <h3 className="text-sm font-semibold">模型与整局对照</h3>
          <p className="mt-2 text-xs leading-5 text-muted">
            冷启动使用基础策略。每个规则配置单独保留稳定版。只有新图实战通过后才切换默认权重。
          </p>
          {!!data?.coverage.length && (
            <details className="mt-3 text-xs text-muted">
              <summary className="cursor-pointer">
                所选批次配置的可用偏好 · {data.coverage.reduce((n, d) => n + d.maps, 0)} 张图
              </summary>
              {data.coverage.map((d) => (
                <p key={d.action} className="mt-1">
                  {trainingActions[d.action] ?? d.action} · {d.maps} 张 · 胜负不同 {d.terminal} 张 ·{' '}
                  {d.maps >= 4 ? '达到最低样本量' : `还差 ${4 - d.maps} 张`}
                </p>
              ))}
            </details>
          )}
          {recentPairs.length > 0 && (
            <p className="mt-2 text-xs text-muted">
              最近 {recentPairs.length} 对分支 · 胜负不同{' '}
              {recentPairs.filter((p) => p.data.source === 'terminal').length} 对 · 40 回合偏好{' '}
              {recentPairs.filter((p) => p.data.source === 'horizon').length} 对 · 未定{' '}
              {recentPairs.filter((p) => p.data.source === 'undetermined').length} 对 · 短期方向反转{' '}
              {recentPairs.filter((p) => (p.data.windows as { reversal?: boolean } | undefined)?.reversal).length}{' '}
              对
            </p>
          )}
          {data?.events.find((e) => ['insufficient', 'fit'].includes(e.kind))?.kind === 'insufficient' && (
            <p className="mt-2 text-xs text-amber">
              {String(data.events.find((e) => e.kind === 'insufficient')?.data.reason ?? '可靠样本不足')}
              ，保留原版。
            </p>
          )}
          {data?.models.map((v) => (
            <div className="mt-3 border-t border-line pt-3 text-xs" key={v.id}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono">
                  {v.id.slice(0, 14)} · {labels[v.state]}
                </span>
                {v.config.release === data.release && v.state === 'stable' && (
                  <button
                    disabled={active || busy}
                    className="flex gap-1 text-amber disabled:opacity-50"
                    onClick={() => void change('rollback', { id: v.id })}
                  >
                    <RotateCcw size={13} />
                    回滚
                  </button>
                )}
              </div>
              <div className="mt-2 text-muted">
                {difficulty[v.config.difficulty as keyof typeof difficulty]} · {v.config.leader} · {v.model.maps}{' '}
                张训练图 · {v.config.challenge ? '原训练集' : ''}验证损失 {v.before.toFixed(3)} →{' '}
                {v.after.toFixed(3)} · 留出图改选 {v.changed ?? 0} 次
              </div>
              {v.config.release !== data.release && <p className="mt-1 text-amber">旧版策略 · 仅供查阅</p>}
              {v.model.actions?.length && (
                <p className="mt-1 break-all text-muted">
                  已训练动作 · {v.model.actions.map((a) => trainingActions[a] ?? a).join(' / ')}
                </p>
              )}
              <div className="mt-2 flex flex-wrap gap-3 text-muted">
                <a
                  className="underline"
                  download={v.id + '.json'}
                  href={`/api/autonomy/models/${encodeURIComponent(v.id)}`}
                >
                  导出权重、配置与训练样本
                </a>
                <button
                  type="button"
                  disabled={active || busy || v.config.release !== data.release}
                  className="underline disabled:opacity-50"
                  onClick={() =>
                    set({
                      ...v.config,
                      challenge: v.state === 'candidate' ? v.id : '',
                      mode: v.state === 'candidate' ? 'compare' : 'play',
                      games: 1,
                      source: 'new',
                    })
                  }
                >
                  使用相同设置
                </button>
                {v.config.release === data.release &&
                  v.state === 'stable' &&
                  v.config.difficulty !== 'DIFFICULTY_DEITY' && (
                    <button
                      type="button"
                      disabled={active || busy}
                      className="underline"
                      onClick={() =>
                        set({
                          ...v.config,
                          challenge: v.id,
                          mode: 'compare',
                          source: 'new',
                          difficulty: 'DIFFICULTY_DEITY',
                        })
                      }
                    >
                      准备神级对照
                    </button>
                  )}
              </div>
              {v.checks && (
                <div className="mt-2 text-muted">
                  开发局回放 {v.checks.checked} 项 · 改选 {v.checks.changed} 项
                  {v.checks.failures.map((f, i) => (
                    <p className="text-amber" key={i}>
                      {f}
                    </p>
                  ))}
                </div>
              )}
              {v.evaluation?.screen && (
                <p className="mt-1 text-muted">
                  {v.evaluation.screen.reason}
                  {v.evaluation.screen.science != null &&
                    ` · ${v.evaluation.screen.wins}/8 张提升 · 中位变化 ${(100 * v.evaluation.screen.science).toFixed(1)}%`}
                </p>
              )}
              {v.evaluation?.interrupted && <p className="mt-1 text-amber">整局对照中断，该版本不再参与晋级。</p>}
              {v.evaluation?.p != null && (
                <div className="mt-1 text-muted">
                  仅新版赢 {v.evaluation.better} 局 · 仅旧版赢 {v.evaluation.worse} 局 · 同赢{' '}
                  {v.evaluation.bothWon} 局 · 同负 {v.evaluation.neitherWon} 局 · p = {v.evaluation.p.toFixed(4)} ·
                  门槛 {v.evaluation.alpha.toPrecision(3)}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
