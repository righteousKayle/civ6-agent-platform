import { useState, useEffect, useCallback } from 'react'
import {
  BookOpen,
  ChartNoAxesCombined,
  Scale,
  RefreshCw,
  Layers,
  Database,
  Monitor,
  BrainCircuit,
  Check,
  ChevronRight,
  LoaderCircle,
  TriangleAlert,
  ArrowRight,
  Plus,
  ScanEye,
} from 'lucide-react'
import {
  api,
  scopes,
  statuses,
  choiceLabel,
  type State,
  type Book,
  type Health,
  type Entry,
  type Decision,
} from './api'
import { Training, Evaluation } from './Results'

const tabs = ['教学工作台', '模型训练', '独立评测']
const icons = [BookOpen, ChartNoAxesCombined, Scale]
type Action = (op: string, body: object) => Promise<any>

function Connectivity({
  health,
  refresh,
  loading,
}: {
  health?: Health
  refresh: () => void
  loading: boolean
}) {
  const collector = health?.collector,
    game = health?.game,
    coach = health?.coach
  const rows = [
    [
      Database,
      '日志采集',
      collector?.connected,
      collector?.connected ? `第 ${collector.turn ?? '—'} 回合` : '离线',
    ],
    [
      Monitor,
      'FireTuner',
      game?.ready,
      game?.ready ? '可读取局面' : '连接中断',
    ],
    [
      BrainCircuit,
      'Qwen 35B',
      coach?.ready,
      coach?.ready ? '已加载' : '未启动',
    ],
  ] as const
  return (
    <section className="connection">
      {rows.map(([Icon, name, ok, label]) => (
        <div key={name}>
          <Icon size={17} />
          <strong>{name}</strong>
          <span className={ok ? 'ok' : 'muted'}>
            <i />
            {health ? label : '检测中'}
          </span>
        </div>
      ))}
      <button onClick={refresh} disabled={loading} title="重新检测服务">
        <RefreshCw size={15} className={loading ? 'spin' : ''} />
        刷新
      </button>
    </section>
  )
}

function Capture({
  health,
  act,
  busy,
}: {
  health?: Health
  act: Action
  busy: boolean
}) {
  const [scope, setScope] = useState('research')
  const available = health?.game.choices
  const choices = available?.[scope] ?? []
  useEffect(() => {
    if (available && !available[scope] && Object.keys(available).length)
      setScope(Object.keys(available)[0])
  }, [available, scope])
  const needsSubject = !['research', 'civic'].includes(scope)
  const [split, setSplit] = useState('train')
  return (
    <section className="panel capture">
      <div className="panelTitle">
        <h2>采集局面</h2>
        <span className="tag">单步教学</span>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const data = Object.fromEntries(new FormData(e.currentTarget))
          void act('capture', {
            ...data,
            scope,
            split,
            subject: needsSubject ? Number(data.subject) : null,
          })
        }}
      >
        <label>
          决策范围
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            {Object.entries(scopes).map(([k, v]) => (
              <option key={k} value={k} disabled={!!available && !available[k]}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {needsSubject && (
          <label>
            {scope === 'policy'
              ? '槽位编号'
              : scope === 'production'
                ? '城市编号'
                : '单位编号'}
            {available ? (
              <select name="subject" required>
                {choices.map((c) => (
                  <option key={c.subject} value={c.subject ?? ''}>
                    {c.subject} · {c.count} 个候选
                  </option>
                ))}
              </select>
            ) : (
              <input name="subject" type="number" min="0" required />
            )}
          </label>
        )}
        <div className="fields">
          <label>
            地图族
            <input name="family" placeholder="map-01" required />
          </label>
          <label>
            局号
            <input name="episode" placeholder="game-01" required />
          </label>
        </div>
        <label>
          环境版本
          <input name="environment" placeholder="游戏与规则版本" required />
        </label>
        <div className="switch">
          {['train', 'dev'].map((v, i) => (
            <button
              type="button"
              key={v}
              className={v === split ? 'selected' : ''}
              onClick={() => setSplit(v)}
            >
              {i ? '开发验证' : '训练示范'}
            </button>
          ))}
        </div>
        <button
          className="primary full"
          disabled={busy || !health?.game.ready || !choices.length}
        >
          <Plus size={16} />
          采集当前局面
        </button>
      </form>
      {available && !choices.length && <p>当前回合暂无可标注的多选局面。</p>}
      {health && !health.game.ready && (
        <div className="notice">
          <TriangleAlert size={16} />
          <span>
            {health.game.detail?.includes('4318')
              ? 'Windows 端口 4318 无法连接。打开 FireTuner 后刷新服务状态。'
              : health.game.detail || health.game.error || '等待游戏连接'}
          </span>
        </div>
      )}
    </section>
  )
}

function Detail({
  row,
  state,
  health,
  busy,
  act,
}: {
  row: Entry
  state: State
  health?: Health
  busy: boolean
  act: Action
}) {
  const [choice, setChoice] = useState('')
  const [shadow, setShadow] = useState<Decision>()
  const [model, setModel] = useState(Object.keys(state.models).at(-1) || '')
  const [source, setSource] = useState('')
  const qid = row.id
  const list = row.input.actions.items
  const proposals = row.proposals
  const label = (d: Decision) => {
    const item = list.find((c) => c.key === d.key)
    return item ? choiceLabel(item) : d.key
  }
  const canWrite =
    state.allowSubmit &&
    !state.synthetic &&
    row.scope !== 'attack' &&
    row.split === 'train' &&
    !row.receipt
  return (
    <section className="panel detail">
      <div className="panelTitle">
        <h2>
          {scopes[row.scope]} · 第 {row.input.state.turn} 回合
        </h2>
        <span className="tag">
          {row.split === 'dev' ? '开发验证' : '训练示范'}
        </span>
      </div>
      <p className="meta">
        {row.map_family} {row.episode_id}{' '}
        {row.subject !== null && ' · 对象 ' + row.subject}
      </p>
      <details>
        <summary>可见状态与记忆</summary>
        <pre>
          {JSON.stringify(
            { state: row.input.state, memory: row.input.memory },
            null,
            2,
          )}
        </pre>
      </details>
      <h3>合法候选</h3>
      {list
        .filter((c) => c.legal)
        .map((c) => (
          <label key={c.key} className="choice">
            <input
              type="radio"
              disabled={!!proposals.human || !!row.receipt}
              checked={choice === c.key}
              onChange={() => setChoice(c.key)}
            />
            {choiceLabel(c)}
          </label>
        ))}
      <div className="actions">
        <button
          disabled={busy || !choice || !!proposals.human || !!row.receipt}
          onClick={() => act('human', { qid, key: choice })}
        >
          记录我的选择
        </button>
        <button
          disabled={
            busy || !!proposals.teacher || !!row.receipt || !health?.coach.ready
          }
          onClick={() => act('teach', { qid })}
        >
          <BrainCircuit size={16} />
          请教练标注
        </button>
      </div>
      {Object.entries(proposals).map(([key, p]) => (
        <div className="proposal" key={key}>
          <strong>
            {key === 'teacher' ? '教练建议' : '我的选择'} · {label(p)}
          </strong>
          {p.plan && (
            <p>
              {p.plan.op} · {p.plan.metric} · 第 {p.plan.review_turn} 回合复查
            </p>
          )}
          {p.expectation && (
            <p>
              {p.expectation} · {p.condition}
            </p>
          )}
          {canWrite && (
            <button
              disabled={busy || !health?.game.ready}
              onClick={() => setSource(key)}
            >
              提交该示范
            </button>
          )}
        </div>
      ))}
      {source && canWrite && (
        <div className="notice">
          <span>在游戏中执行 {label(proposals[source])}？</span>
          <button onClick={() => setSource('')}>取消</button>
          <button
            disabled={busy}
            onClick={() => {
              setSource('')
              act('submit', { qid, source })
            }}
          >
            确认执行
          </button>
        </div>
      )}
      {row.receipt && (
        <div className="proposal">
          <strong>
            实机回执 · {statuses[row.receipt.status] || row.receipt.status}
          </strong>
          <p>{row.receipt.request}</p>
          {!['confirmed', 'rejected'].includes(row.receipt.status) && (
            <button disabled={busy} onClick={() => act('reconcile', { qid })}>
              核验原请求
            </button>
          )}
        </div>
      )}
      {Object.keys(state.models).length > 0 && (
        <div className="actions">
          <select
            aria-label="影子模型"
            value={model}
            onChange={(e) => {
              setModel(e.target.value)
              setShadow(undefined)
            }}
          >
            {Object.keys(state.models).map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
          <button
            disabled={busy}
            onClick={async () => setShadow(await act('shadow', { qid, model }))}
          >
            <ScanEye size={16} />
            影子推理
          </button>
        </div>
      )}
      {shadow && (
        <div className="proposal">
          <strong>学生选择 · {label(shadow)}</strong>
          <p>价值预测 {((shadow.value ?? 0) * 100).toFixed(1)}% · 未校准</p>
        </div>
      )}
    </section>
  )
}

function Workspace({
  state,
  health,
  selected,
  setSelected,
  act,
  busy,
}: {
  state: State
  health?: Health
  selected: string
  setSelected: (v: string) => void
  act: Action
  busy: boolean
}) {
  const rows = state.records
  const [filter, setFilter] = useState('')
  const filtered = rows.filter((r) => !filter || r.split === filter)
  const chosen = filtered.find((r) => r.id === selected) ?? filtered[0]
  const counts = [
    rows.length,
    rows.filter((r) => r.proposals.teacher).length,
    rows.filter((r) => r.receipt?.status === 'confirmed').length,
    Object.keys(state.models).length,
  ]
  return (
    <>
      <div className="stats">
        {['已采集局面', '教练标注', '确认示范', '候选模型'].map((s, i) => (
          <div key={s}>
            <span>{s}</span>
            <strong>{counts[i]}</strong>
          </div>
        ))}
      </div>
      <div className="columns">
        <section className="panel list">
          <div className="panelTitle">
            <h2>局面记录</h2>
            <select
              aria-label="局面分区"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">全部分区</option>
              <option value="train">训练示范</option>
              <option value="dev">开发验证</option>
            </select>
          </div>
          {filtered.length === 0 ? (
            <div className="empty">
              <Layers size={32} />
              <h3>{rows.length ? '此分区暂无记录' : '等待首个局面'}</h3>
              {!rows.length && (
                <p>
                  连接游戏后，按决策范围采集局面。
                  <br />
                  标注并确认示范后即可训练学生。
                </p>
              )}
            </div>
          ) : (
            <div className="rows">
              {filtered.map((r) => (
                <button
                  className={r.id === chosen?.id ? 'chosen' : ''}
                  key={r.id}
                  onClick={() => setSelected(r.id)}
                >
                  <span className="turn">T{r.input.state.turn}</span>
                  <span>
                    <strong>{scopes[r.scope]}</strong>
                    <small>
                      {r.map_family} · {r.split === 'train' ? '训练' : '验证'}
                    </small>
                  </span>
                  <span className="tag">
                    {r.receipt
                      ? statuses[r.receipt.status]
                      : r.proposals.teacher
                        ? '已标注'
                        : '待标注'}
                  </span>
                  <ChevronRight size={15} />
                </button>
              ))}
            </div>
          )}
        </section>
        {chosen ? (
          <Detail
            key={chosen.id}
            row={chosen}
            state={state}
            health={health}
            busy={busy}
            act={act}
          />
        ) : (
          !state.synthetic && <Capture health={health} act={act} busy={busy} />
        )}
        {chosen && !state.synthetic && (
          <div className="extra">
            <Capture health={health} act={act} busy={busy} />
          </div>
        )}
      </div>
    </>
  )
}

export default function App() {
  const [tab, setTab] = useState(0)
  const [book, setBook] = useState('')
  const [state, setState] = useState<State>()
  const [health, setHealth] = useState<Health>()
  const [error, setError] = useState('')
  const [dismissed, setDismissed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [selected, setSelected] = useState('')
  const refresh = useCallback(async () => {
    if (!book) return
    try {
      setState(await api<State>('state?book=' + encodeURIComponent(book)))
    } catch (e) {
      setError(String(e))
    }
  }, [book])
  async function check() {
    setChecking(true)
    try {
      setHealth(await api<Health>('health'))
    } catch (e) {
      setError(String(e))
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    api<Book[]>('books')
      .then((books) =>
        setBook((books.find((b) => !b.synthetic) ?? books[0]).name),
      )
      .catch((e) => setError(String(e)))
    void check()
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh])
  useEffect(() => {
    if (!state?.job) return
    const timer = setInterval(refresh, 1500)
    return () => clearInterval(timer)
  }, [state?.job, refresh])
  const act: Action = async (op, body) => {
    setBusy(true)
    setError('')
    setDismissed(false)
    try {
      const result = await api<any>(op, { book, ...body })
      if (result.qid) setSelected(result.qid)
      await refresh()
      return result
    } catch (e) {
      setError(String(e))
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <header>
        <div className="wrap top">
          <div className="brand">
            <span>
              <Layers size={22} />
            </span>
            小文<small>Agent V1</small>
          </div>
          <nav>
            {tabs.map((t, i) => {
              const Icon = icons[i]
              return (
                <button
                  key={t}
                  className={tab === i ? 'active' : ''}
                  onClick={() => setTab(i)}
                >
                  <Icon size={17} />
                  {t}
                </button>
              )
            })}
          </nav>
          {state && (
            <select
              aria-label="教学库"
              disabled={busy}
              value={book}
              onChange={(e) => {
                setState(undefined)
                setSelected('')
                setBook(e.target.value)
                setError('')
              }}
            >
              {state.books.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.synthetic ? '合成' : '实机'} · {b.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </header>
      <main className="wrap">
        <div className="heading">
          <div>
            <div className="eyebrow">
              文明 VI / {state?.synthetic ? '合成试验' : '开发局'}
            </div>
            <h1>{tabs[tab]}</h1>
          </div>
          {state && (
            <div className="actions">
              {tab === 0 && (
                <button onClick={() => setTab(1)}>
                  查看训练 <ArrowRight size={15} />
                </button>
              )}
              {tab === 1 && (
                <button onClick={() => setTab(2)}>
                  查看评测 <ArrowRight size={15} />
                </button>
              )}
              {state.synthetic && <span className="tag amber">合成数据</span>}
            </div>
          )}
        </div>
        <Connectivity
          health={health}
          refresh={() => {
            void refresh()
            void check()
          }}
          loading={checking}
        />
        {(error || (!dismissed && state?.error)) && (
          <div role="alert" className="notice">
            {error || state?.error}
            <button
              onClick={() => {
                setError('')
                setDismissed(true)
              }}
            >
              关闭
            </button>
          </div>
        )}
        {(busy || state?.job) && (
          <div className="progress">
            <LoaderCircle className="spin" size={16} />
            {state?.job ? `训练中 · ${state.job.steps} 次更新` : '执行中'}
          </div>
        )}
        {state && tab === 0 && (
          <Workspace
            key={book}
            {...{ state, health, selected, setSelected, act, busy }}
          />
        )}
        {state && tab === 1 && (
          <Training
            key={book}
            state={state}
            busy={busy || !!state.job}
            train={(steps) => act('fit', { steps })}
          />
        )}
        {state && tab === 2 && <Evaluation state={state} />}
        {state && (
          <footer>
            <Check size={15} />
            {state.synthetic
              ? '合成试验 · 仅用于开发验证'
              : state.allowSubmit
                ? '已开放教学提交'
                : '实机观察模式'}
            <span>协议 xw.agent.v1.0</span>
          </footer>
        )}
      </main>
    </>
  )
}
