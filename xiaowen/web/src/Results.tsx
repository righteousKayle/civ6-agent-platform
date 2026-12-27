import { useState } from 'react'
import { ChartNoAxesCombined, Scale, ArrowRight, Play } from 'lucide-react'
import type { State, Model } from './api'

const percent = (n: number) => Math.round(n * 1000) / 10 + '%'
function Scores({ model }: { model: Model }) {
  const max = Math.max(...model.history.map((r) => r.loss), 0.0001)
  return (
    <>
      <div className="panelTitle">
        <h2>模仿学习 · 训练损失</h2>
        <span className="tag">{model.steps} 次更新</span>
      </div>
      <div className="chart" aria-label="各步损失">
        {model.history.map(({ loss }, i) => (
          <div
            key={i}
            title={`第 ${i + 1} 步 · ${loss.toFixed(4)}`}
            style={{ height: percent(loss / max) }}
          />
        ))}
      </div>
      <div className="axis">
        <span>第 1 步 · {model.history[0].loss.toFixed(3)}</span>
        <span>
          第 {model.steps} 步 · {model.history.at(-1)?.loss.toFixed(3)}
        </span>
      </div>
      <table>
        <thead>
          <tr>
            <th>动作预测</th>
            <th>样本</th>
            <th>初始准确率</th>
            <th>训练后</th>
          </tr>
        </thead>
        <tbody>
          {(
            [
              ['训练集', model.train_before, model.train_after],
              ['留出集', model.dev_before, model.dev_after],
            ] as const
          ).map(([name, a, b]) => (
            <tr key={name}>
              <td>{name}</td>
              <td>{a?.count ?? '—'}</td>
              <td>{a ? percent(a.accuracy) : '未测'}</td>
              <td>{b ? percent(b.accuracy) : '未测'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <details>
        <summary>模型摘要与逐步指标</summary>
        <pre>
          {model.candidate_digest +
            '\n' +
            JSON.stringify(model.history, null, 2)}
        </pre>
      </details>
    </>
  )
}

export function Training({
  state,
  busy,
  train,
}: {
  state: State
  busy: boolean
  train: (steps: number) => void
}) {
  const [steps, setSteps] = useState(12)
  const [selection, setSelection] = useState('')
  const names = Object.keys(state.models)
  const active = selection || names.at(-1) || ''
  const model = state.models[active]
  const count = state.records.filter(
    (r) =>
      r.split === 'train' &&
      (state.synthetic
        ? r.proposals.teacher
        : r.receipt?.status === 'confirmed'),
  ).length
  return (
    <div className="columns">
      <section className="panel">
        {model ? (
          <Scores model={model} />
        ) : (
          <div className="empty">
            <ChartNoAxesCombined size={32} />
            <h3>等待第一版学生模型</h3>
            <p>训练完成后可查看损失和留出集准确率。</p>
          </div>
        )}
      </section>
      <section className="panel capture">
        <div className="panelTitle">
          <h2>行为克隆</h2>
          <span className="tag">CPU</span>
        </div>
        <div className="metric">
          <span>可用示范</span>
          <strong>{count} 条</strong>
        </div>
        <div className="metric">
          <span>训练设备</span>
          <strong>本机 · 2 线程</strong>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setSelection('')
            train(steps)
          }}
        >
          <label>
            更新步数
            <input
              type="number"
              min="1"
              max="100"
              required
              value={steps}
              onChange={(e) => setSteps(Number(e.target.value))}
            />
          </label>
          <button className="primary full" disabled={busy || !count}>
            <Play size={15} />
            训练新候选
          </button>
        </form>
        {!count && <p>确认一条实机示范后可开始训练。</p>}
        {names.length > 0 && (
          <label>
            候选版本
            <select
              value={active}
              onChange={(e) => setSelection(e.target.value)}
            >
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
        )}
      </section>
    </div>
  )
}

const modes: Record<string, string> = {
  compare: '配对晋级',
  autonomy: '自主完赛',
  exam: '神级验收',
}
const fields: Record<string, string> = {
  maps: '地图数',
  expected_games: '计划局数',
  eligible_games: '有效终局',
  wins: '候选胜局',
  parent_wins: '父版胜局',
  better: '仅候选胜',
  worse: '仅父版胜',
  net: '净提升',
  p: '单侧 p 值',
  alpha: '检验门槛',
  groups: '分组胜局',
  incomplete: '中断局',
  interventions: '人工接管',
  recoveries: '恢复次数',
}
export function Evaluation({ state }: { state: State }) {
  return (
    <div className="columns">
      <section className="panel">
        <div className="panelTitle">
          <h2>裁判记录</h2>
          <span className="tag">{state.trials.length} 批</span>
        </div>
        {!state.trials.length && (
          <div className="empty">
            <Scale size={32} />
            <h3>暂无评测记录</h3>
            <p>完成独立评测后，裁判结果会显示在这里。</p>
          </div>
        )}
        {state.trials.map((t, i) => (
          <details key={i} open={i === 0}>
            <summary>
              {modes[t.mode]} · 第 {t.attempt} 次{' '}
              <span className="tag">
                {t.pending
                  ? '待结算'
                  : !t.valid
                    ? '无效'
                    : t.passed
                      ? '通过'
                      : '未通过'}
              </span>
            </summary>
            {t.metrics &&
              Object.entries(fields)
                .filter(([k]) => k in t.metrics)
                .map(([k, label]) => (
                  <div className="metric" key={k}>
                    <span>{label}</span>
                    <strong>
                      {k === 'net'
                        ? percent(Number(t.metrics[k]))
                        : String(t.metrics[k])}
                    </strong>
                  </div>
                ))}
            {t.reasons?.length > 0 && <p>{t.reasons.join(' · ')}</p>}
            {t.metrics && (
              <details>
                <summary>终局证据与判决详情</summary>
                <pre>{JSON.stringify(t, null, 2)}</pre>
              </details>
            )}
          </details>
        ))}
      </section>
      <section className="panel gates">
        <h2>验收条件</h2>
        {[
          '10 张新图全部自主完赛',
          '胜率净增至少 5 个百分点，单侧检验通过',
          '神级 60 局全部完赛，三组各至少 16 胜',
        ].map((rule, i) => (
          <div key={i}>
            <ArrowRight size={18} />
            <div>
              <strong>{modes[['autonomy', 'compare', 'exam'][i]]}</strong>
              <p>{rule}</p>
            </div>
          </div>
        ))}
        {state.synthetic && <p className="notice">合成结果无晋级资格。</p>}
      </section>
    </div>
  )
}
