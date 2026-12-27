export type Choice = {
  key: string
  actor: string
  verb: string
  args: Record<string, string | number>
  legal: boolean
}
export type Decision = {
  key: string
  model?: string
  expectation?: string
  condition?: string
  value?: number
  plan?: {
    op: string
    target: string | null
    metric: string
    review_turn: number
  }
}
export type Entry = {
  id: string
  scope: string
  map_family: string
  split: string
  subject: number | null
  episode_id?: string
  input: {
    state: {
      turn: number
      values: Record<string, unknown>
      entities: { id: string; kind: string; values: Record<string, unknown> }[]
    }
    actions: { items: Choice[] }
    memory: unknown
  }
  proposals: Record<string, Decision>
  receipt?: { status: string; request: string; evidence?: unknown }
}
type Score = { accuracy: number; count: number; nll: number }
export type Model = {
  candidate_digest: string
  steps: number
  history: { loss: number; kl: number }[]
  train_before: Score
  train_after: Score
  dev_before: Score | null
  dev_after: Score | null
}
export type Trial = {
  mode: string
  pending?: boolean
  attempt: number
  passed: boolean
  valid: boolean
  reasons: string[]
  metrics: Record<string, number | number[] | string[]>
}
export type Book = { name: string; synthetic: boolean }
export type State = Book & {
  books: Book[]
  records: Entry[]
  models: Record<string, Model>
  trials: Trial[]
  allowSubmit: boolean
  job?: { name: string; steps: number; book: string }
  error?: string
}
export type Health = {
  collector: { connected: boolean; turn?: number }
  game: {
    ready: boolean
    choices?: Record<string, { subject: number | null; count: number }[]>
    detail?: string
    error?: string
  }
  coach: { ready: boolean; model?: string; error?: string }
}
export async function api<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Xiaowen': 'v1' },
          body: JSON.stringify(body),
        }
      : { cache: 'no-store' },
  )
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '请求失败')
  return data
}
export const scopes: Record<string, string> = {
  research: '科技研究',
  civic: '市政研究',
  production: '城市生产',
  policy: '政策卡',
  movement: '单位移动',
  unit: '单位决策',
  attack: '单位攻击',
}
export const statuses: Record<string, string> = {
  confirmed: '已确认',
  submitted: '待核验',
  unknown: '结果未知',
  pending: '待核验',
  rejected: '已拒绝',
  blocked: '已阻止',
}
export function choiceLabel(c: Choice) {
  const a = c.args
  const verbs: Record<string, string> = {
    found_city: '建立城市',
    skip_unit: '跳过本回合',
    sleep_unit: '休眠',
    fortify_unit: '驻防',
    alert_unit: '警戒',
    heal_unit: '治疗',
    move_unit: '移动',
  }
  if (c.verb !== 'move_unit' && verbs[c.verb]) return verbs[c.verb]
  return a.item || `${verbs[c.verb] ?? c.verb} · (${a.x}, ${a.y})`
}
