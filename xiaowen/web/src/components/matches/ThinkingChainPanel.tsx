import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowRight,
  BookOpen,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Layers,
  Loader2,
  MapPin,
  MessageSquare,
  RefreshCw,
  Send,
  Sparkles,
  Terminal,
  User,
  Wrench,
  Zap,
} from 'lucide-react'
import { BRAND, EXECUTION_STATUS_LABEL, INTENSITY_LABEL } from '../../content'
import { formatContextPct, formatDurationMs, formatTokenCount } from '../../lib/chart'
import type { LiveStreamSnapshot, ModelRequestProfile, ThinkingStep, TurnContextUsage, UnitFinalAction } from '../../types'

interface ThinkingChainPanelProps {
  turnNumber: number
  thinkingDurationMs: number
  modelPreset?: string
  contextUsage?: TurnContextUsage | Record<string, never>
  steps: ThinkingStep[]
  unitFinalActions: UnitFinalAction[]
  showToolPayloadsByDefault: boolean
  liveStream?: LiveStreamSnapshot | null
  runningNextStep?: boolean
  chatSubmitting?: 'ask' | 'rethink' | null
  onRunNextStep?: () => Promise<void>
  onChatTurn?: (message: string, mode: 'ask' | 'rethink') => Promise<void>
}

const RISK_KEYWORDS = [
  '解析失败',
  '未核验',
  '高威胁',
  '严禁',
  '禁止',
  '阻塞',
  '受阻',
  '警告',
  '拦截',
  '失败',
  '被掠夺',
  '突袭战争',
  '宣战',
  '敌对',
  '反叛',
  '溢出浪费',
]

const CORE_DOMAIN_KEYWORDS = [
  '世界奇观',
  '自然奇观',
  '专业区域',
  '相邻加成',
  '市政广场',
  '商业中心',
  '剧院广场',
  '工业区',
  '宇航中心',
  '学院',
  '圣地',
  '港口',
  '尤里卡',
  '鼓舞',
  '代表团',
  '宣布友谊',
  '开放边界',
  '外交报价',
  '外交弹窗',
  '大使馆',
  '宗主国',
  '城邦',
  '万神殿',
  '总督',
  '伟人',
  '招募',
  '晋升',
  '升级',
  '开拓者',
  '建造者',
  '剑客',
  '弓箭手',
  '科技胜利',
  '文化胜利',
  '征服胜利',
  '外交胜利',
  '宗教胜利',
  '黄金时代',
  '黑暗时代',
]

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildHighlightMatcher(dynamicTerms: string[]): {
  regex: RegExp
  riskSet: Set<string>
  dynamicSet: Set<string>
} {
  const cleanedDynamic = Array.from(
    new Set(
      dynamicTerms
        .map((t) => t.split('（')[0].split(' · ').pop()?.trim() || t.trim())
        .filter((t) => t.length >= 2 && t.length <= 16)
    )
  )
  const riskSet = new Set(RISK_KEYWORDS)
  const dynamicSet = new Set(cleanedDynamic)

  const wordList = Array.from(
    new Set([...RISK_KEYWORDS, ...cleanedDynamic, ...CORE_DOMAIN_KEYWORDS])
  ).sort((a, b) => b.length - a.length)

  const wordsPattern = wordList.map(escapeRegExp).join('|')
  const pattern = [
    // 1. Markdown bold **...**
    '\\*\\*[^*\\n]{1,48}\\*\\*',
    // 2. Section header 【...】
    '【[^】\\n]{1,28}】',
    // 3. Coordinates (x, y)
    '\\(\\d{1,3}\\s*,\\s*\\d{1,3}\\)',
    // 4. Native Civ6 enum tokens (UNIT_*, TECH_*, BUILDING_*, etc.)
    '\\b(?:UNIT|TECH|CIVIC|BUILDING|DISTRICT|POLICY|GOVERNMENT|IMPROVEMENT|RESOURCE|GOVERNOR|BELIEF|GREAT_PERSON|FEATURE)_[A-Z0-9_]+\\b',
    // 5. Turn & metric values (T42, +15%, -40%, 110 金币, 20 铁, 战力 36)
    '(?:\\bT\\d{1,3}\\b|[+\\-]\\d+(?:\\.\\d+)?%|\\d+(?:\\.\\d+)?\\s*(?:金币|金|铁|马|硝石|煤|石油|铝|铀|锤|生产力|科技值|文化值|信仰值|战力|战斗力|回合|使者|人口|住房|宜居度))',
    // 6. Risk, dynamic wiki entities, and core domain terms
    ...(wordsPattern ? [wordsPattern] : []),
  ].join('|')

  return {
    regex: new RegExp(`(${pattern})`, 'g'),
    riskSet,
    dynamicSet,
  }
}

function extractKeyTagsFromText(text: string, dynamicTerms: string[]): Array<{ label: string; tone: 'lime' | 'amber' | 'sky' }> {
  const { regex, riskSet, dynamicSet } = buildHighlightMatcher(dynamicTerms)
  const seen = new Set<string>()
  const tags: Array<{ label: string; tone: 'lime' | 'amber' | 'sky' }> = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const raw = match[0]
    const clean = raw.replace(/^\*\*|\*\*$/g, '').replace(/^【|】$/g, '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    if (riskSet.has(clean)) {
      tags.push({ label: clean, tone: 'amber' })
    } else if (/^\(\d/.test(clean) || /^T\d/.test(clean) || /[+\-]\d/.test(clean)) {
      tags.push({ label: clean, tone: 'lime' })
    } else if (dynamicSet.has(clean) || CORE_DOMAIN_KEYWORDS.includes(clean)) {
      tags.push({ label: clean, tone: 'sky' })
    }
    if (tags.length >= 6) break
  }
  return tags
}

function HighlightedThoughtText({
  text,
  dynamicTerms,
}: {
  text: string
  dynamicTerms: string[]
}) {
  const matcher = useMemo(() => buildHighlightMatcher(dynamicTerms), [dynamicTerms])
  const parts = useMemo(() => text.split(matcher.regex), [text, matcher])

  return (
    <>
      {parts.map((part, idx) => {
        if (!part) return null
        // Even indices are plain text when split by a single capturing group
        if (idx % 2 === 0) {
          return <span key={idx}>{part}</span>
        }
        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={idx} className="font-semibold text-text">
              {part.slice(2, -2)}
            </strong>
          )
        }
        if (part.startsWith('【') && part.endsWith('】')) {
          return (
            <span
              key={idx}
              className="mx-0.5 inline-block rounded-[5px] bg-[rgba(198,255,61,0.14)] px-1.5 py-0.5 text-[12px] font-semibold text-lime"
            >
              {part}
            </span>
          )
        }
        if (matcher.riskSet.has(part)) {
          return (
            <span
              key={idx}
              className="mx-0.5 inline-block rounded-[4px] bg-[rgba(255,181,71,0.16)] px-1 text-[12px] font-semibold text-amber"
            >
              {part}
            </span>
          )
        }
        if (/^\(\d/.test(part) || /^(?:UNIT|TECH|CIVIC|BUILDING|DISTRICT|POLICY|GOVERNMENT|IMPROVEMENT|RESOURCE|GOVERNOR|BELIEF|GREAT_PERSON|FEATURE)_/.test(part)) {
          return (
            <span
              key={idx}
              className="mx-0.5 inline-block rounded-[4px] border border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.08)] px-1 font-mono text-[11.5px] font-medium text-lime"
            >
              {part}
            </span>
          )
        }
        if (/^T\d/.test(part) || /^[+\-]?\d/.test(part)) {
          return (
            <span
              key={idx}
              className="font-mono font-semibold text-lime"
            >
              {part}
            </span>
          )
        }
        if (matcher.dynamicSet.has(part)) {
          return (
            <span
              key={idx}
              className="mx-0.5 inline-block rounded-[4px] bg-[rgba(125,211,252,0.14)] px-1 font-medium text-sky-300"
            >
              {part}
            </span>
          )
        }
        return (
          <span
            key={idx}
            className="font-medium text-lime/95 underline decoration-lime/35 underline-offset-2"
          >
            {part}
          </span>
        )
      })}
    </>
  )
}

const MODEL_REQUEST_LABELS: Record<string, string> = {
  strategy_selection: '策略筛选',
  strategic_plan: '长期战略',
  strategic_plan_retry: '长期战略重试',
  turn_advisor: '回合规划',
  turn_advisor_retry: '回合规划重试',
  turn_qa: '问答',
}

const ADAPTIVE_TIER_LABELS: Record<NonNullable<ModelRequestProfile['adaptiveTier']>, string> = {
  quiet: '常规收尾',
  routine: '常规推演',
  continuation: '同回合续步',
  review: '局部复核',
  important: '重要决策',
  deep: '深度推演',
}

function ModelRequestDetails({ requests }: { requests?: ModelRequestProfile[] }) {
  if (!requests?.length) return null
  return (
    <div className="space-y-1">
      {requests.map((request, idx) => (
        <div
          key={idx}
          className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted"
        >
          <span className="font-medium text-text/80">
            {MODEL_REQUEST_LABELS[request.callSite || ''] || '模型请求'}
            {requests.length > 1 ? ` #${idx + 1}` : ''}
          </span>
          {request.thinkingIntensity && (
            <span className="rounded bg-lime/10 px-1.5 py-0.5 text-lime">
              {INTENSITY_LABEL[request.thinkingIntensity] || request.thinkingIntensity}
              {request.adaptiveTier && ` · ${ADAPTIVE_TIER_LABELS[request.adaptiveTier]}`}
            </span>
          )}
          <span title="请求中的 reasoning_effort">
            强度 <span className="font-mono font-medium text-text">{request.reasoningEffort || '默认'}</span>
          </span>
          <span title="模型请求允许的最大输出 token 数">
            max_tokens <span className="font-mono font-medium text-text">{request.maxTokens.toLocaleString()}</span>
          </span>
          {request.reasoningBudgetTokens !== undefined && (
            <span title="实际推理 Tokens / 推理预算">
              推理 <span className="font-mono font-medium text-text">{request.reasoningTokens !== undefined ? `${request.reasoningTokens.toLocaleString()} / ` : ''}{request.reasoningBudgetTokens.toLocaleString()}</span>
            </span>
          )}
          {request.completionTokens !== undefined && <span>输出 {request.completionTokens.toLocaleString()} tokens</span>}
          {request.queueWaitMs !== undefined && <span>排队 {formatDurationMs(request.queueWaitMs)}</span>}
          {request.firstTokenMs !== undefined && <span>首 Token {formatDurationMs(request.firstTokenMs)}</span>}
          {request.elapsedMs !== undefined && <span>推理 {formatDurationMs(request.elapsedMs)}</span>}
          {request.budgetReached && <span className="text-amber">达到推理预算</span>}
          {request.runawayOutput && <span className="text-amber">异常复读熔断</span>}
          {request.outputTruncated && !request.runawayOutput && <span className="text-amber">输出截断</span>}
          {request.incompleteStream && <span className="text-amber">流未完整结束</span>}
          {request.parseFailed && <span className="text-amber">JSON 解析失败</span>}
          {request.finishReason && <span>finish: {request.finishReason}</span>}
        </div>
      ))}
    </div>
  )
}

function ThoughtStepCard({
  step,
  dynamicTerms,
  defaultOpen = false,
}: {
  step: ThinkingStep
  dynamicTerms: string[]
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const keyTags = useMemo(
    () => (step.content ? extractKeyTagsFromText(step.content, dynamicTerms) : []),
    [step.content, dynamicTerms]
  )

  return (
    <div className="rounded-[12px] border border-line bg-ink/80">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Brain className="h-4 w-4 shrink-0 text-lime" strokeWidth={1.75} />
            <span className="truncate text-[13px] font-medium text-text/90">
              {step.title || `Thought for ${formatDurationMs(step.duration_ms || 0)}`}
            </span>
          </div>
          {step.model_requests?.length ? (
            <div className="mt-1.5 pl-6"><ModelRequestDetails requests={step.model_requests} /></div>
          ) : null}
          {!open && keyTags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1 pl-6">
              {keyTags.map((tag) => (
                <span
                  key={tag.label}
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    tag.tone === 'amber'
                      ? 'bg-[rgba(255,181,71,0.16)] text-amber'
                      : tag.tone === 'sky'
                      ? 'bg-[rgba(125,211,252,0.14)] text-sky-300'
                      : 'bg-[rgba(198,255,61,0.12)] text-lime'
                  }`}
                >
                  {tag.label}
                </span>
              ))}
            </div>
          )}
        </div>
        {open ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-faint" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
        )}
      </button>
      {open && step.content && (
        <div className="border-t border-line px-3.5 py-3 text-[13px] leading-relaxed text-text/90 whitespace-pre-line">
          <HighlightedThoughtText text={step.content} dynamicTerms={dynamicTerms} />
        </div>
      )}
    </div>
  )
}

interface MatchedStrategyRef {
  id: string
  title: string
}

interface MatchedLessonRef {
  id: string
  title: string
  category?: string
  status?: string
  applied?: boolean
}

function extractMatchedRefs(
  step: ThinkingStep,
  allSteps: ThinkingStep[],
  stepIndex: number
): { strategies: MatchedStrategyRef[]; lessons: MatchedLessonRef[] } {
  const payload = step.payload || {}
  let strategies: MatchedStrategyRef[] = Array.isArray(payload.matched_strategies)
    ? (payload.matched_strategies as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
          const id = String(item.id || '')
          return { id, title: String(item.title || id) }
        })
        .filter((item) => item.id || item.title)
    : []
  let lessons: MatchedLessonRef[] = Array.isArray(payload.matched_lessons)
    ? (payload.matched_lessons as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
          const id = String(item.id || item.rule || '')
          return {
            id,
            title: String(item.title || id),
            category: item.category ? String(item.category) : undefined,
            status: item.status ? String(item.status) : undefined,
            applied: Boolean(item.applied),
          }
        })
        .filter((item) => item.id || item.title)
    : []

  const hasExplicitStrategies = Array.isArray(payload.matched_strategies)
  const hasExplicitLessons = Array.isArray(payload.matched_lessons)

  if (!hasExplicitStrategies || !hasExplicitLessons) {
    for (let i = stepIndex - 1; i >= 0; i--) {
      const s = allSteps[i]
      const p = (s.payload || {}) as Record<string, unknown>
      if (!hasExplicitStrategies && strategies.length === 0 && s.tool_name === 'select_turn_strategies') {
        const ids = Array.isArray(p.ids) ? p.ids.map(String) : []
        const titles = Array.isArray(p.titles) ? p.titles.map(String) : []
        strategies = ids.map((id, idx) => ({ id, title: titles[idx] || id }))
      }
      if (!hasExplicitLessons && lessons.length === 0 && s.tool_name === 'review_turn_memory') {
        const appliedIds = new Set(Array.isArray(p.appliedLessons) ? p.appliedLessons.map(String) : [])
        const rawLessons = Array.isArray(p.lessons) ? p.lessons : []
        lessons = rawLessons
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => {
            const id = String(item.rule || item.id || '')
            return {
              id,
              title: String(item.title || id),
              category: item.category ? String(item.category) : undefined,
              status: item.status ? String(item.status) : undefined,
              applied: appliedIds.has(id),
            }
          })
      }
      if ((hasExplicitStrategies || strategies.length > 0) && (hasExplicitLessons || lessons.length > 0)) {
        break
      }
    }
  }

  return { strategies, lessons }
}

function MatchedRefsBlock({
  strategies,
  lessons,
}: {
  strategies: MatchedStrategyRef[]
  lessons: MatchedLessonRef[]
}) {
  if (strategies.length === 0 && lessons.length === 0) return null
  const appliedCount = lessons.filter((l) => l.applied).length
  return (
    <div className="mt-2.5 space-y-1.5 border-t border-line/70 pt-2.5">
      {strategies.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-faint">命中策略（{strategies.length}）：</span>
          {strategies.map((s) => (
            <span
              key={s.id}
              title={s.id}
              className="rounded-md border border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.08)] px-2 py-0.5 text-[11px] text-lime"
            >
              {s.title}
            </span>
          ))}
        </div>
      )}
      {lessons.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-faint">
            命中经验（{lessons.length}
            {appliedCount > 0 ? ` · 引用 ${appliedCount}` : ''}）：
          </span>
          {lessons.map((l) => (
            <span
              key={l.id}
              title={`${l.title}${l.applied ? '（已被行动步骤引用）' : '（本回合参考）'}`}
              className={
                l.applied
                  ? 'rounded-md border border-[rgba(255,181,71,0.42)] bg-[rgba(255,181,71,0.12)] px-2 py-0.5 text-[11px] font-medium text-amber'
                  : 'rounded-md border border-[rgba(125,211,252,0.28)] bg-[rgba(125,211,252,0.08)] px-2 py-0.5 text-[11px] text-sky-300'
              }
            >
              {l.title}
              {l.applied ? ' · 已引用' : ''}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function ToolCallStepCard({
  step,
  defaultExpanded,
}: {
  step: ThinkingStep
  defaultExpanded: boolean
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const isWarning = step.status === 'warning'
  const isWikiTool = step.tool_name === 'retrieve_civ6_knowledge'
  const matchedTitles = Array.isArray(step.payload?.matched_titles)
    ? (step.payload?.matched_titles as string[])
    : []

  return (
    <div
      className={`rounded-[12px] border p-3.5 ${
        isWarning
          ? 'border-[rgba(255,181,71,0.35)] bg-[rgba(255,181,71,0.05)]'
          : isWikiTool
          ? 'border-[rgba(125,211,252,0.32)] bg-[rgba(125,211,252,0.05)]'
          : 'border-line bg-raised/50'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div
            className={`flex h-6 w-6 items-center justify-center rounded-[7px] ${
              isWarning
                ? 'bg-[rgba(255,181,71,0.16)] text-amber'
                : isWikiTool
                ? 'bg-[rgba(125,211,252,0.16)] text-sky-300'
                : 'bg-panel text-lime'
            }`}
          >
            {isWikiTool ? (
              <BookOpen className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <Wrench className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </div>
          <span className="font-mono text-[12px] font-medium text-text">
            {isWikiTool ? '官方百科自动检索' : step.tool_name || 'tool_call'}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
              isWarning
                ? 'bg-[rgba(255,181,71,0.15)] text-amber'
                : isWikiTool
                ? 'bg-[rgba(125,211,252,0.15)] text-sky-300'
                : 'bg-[rgba(198,255,61,0.12)] text-lime'
            }`}
          >
            {isWikiTool ? `命中 ${matchedTitles.length} 条` : step.status || 'ok'}
          </span>
        </div>

        {step.payload && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] text-muted hover:text-lime"
          >
            {expanded ? '收起载荷' : '查看载荷 JSON'}
          </button>
        )}
      </div>

      {step.summary && <p className="mt-2 text-[12px] text-muted">{step.summary}</p>}
      {step.model_requests?.length ? (
        <div className="mt-2"><ModelRequestDetails requests={step.model_requests} /></div>
      ) : null}

      {isWikiTool && matchedTitles.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {matchedTitles.slice(0, 12).map((title) => (
            <span
              key={title}
              className="rounded-md border border-[rgba(125,211,252,0.28)] bg-ink/80 px-2 py-0.5 text-[11px] text-sky-300"
            >
              {title}
            </span>
          ))}
          {matchedTitles.length > 12 && (
            <span className="rounded-md border border-line bg-ink/80 px-2 py-0.5 font-mono text-[10px] text-faint">
              +{matchedTitles.length - 12} 条
            </span>
          )}
        </div>
      )}

      {expanded && step.payload && (
        <pre className="mt-2.5 max-h-[260px] overflow-auto rounded-[8px] border border-line bg-ink p-2.5 font-mono text-[11px] text-muted">
          {JSON.stringify(step.payload, null, 2)}
        </pre>
      )}
    </div>
  )
}

export function ThinkingChainPanel({
  turnNumber,
  thinkingDurationMs,
  modelPreset,
  contextUsage,
  steps,
  unitFinalActions,
  showToolPayloadsByDefault,
  liveStream = null,
  runningNextStep = false,
  chatSubmitting = null,
  onRunNextStep,
  onChatTurn,
}: ThinkingChainPanelProps) {
  const [inputText, setInputText] = useState('')
  const [liveExpanded, setLiveExpanded] = useState(true)
  const [stepsCollapsed, setStepsCollapsed] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const liveScrollRef = useRef<HTMLDivElement | null>(null)
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const pinnedToBottomRef = useRef(true)
  const pendingCount = unitFinalActions.filter((a) => a.execution_status === 'awaiting_confirm').length
  const executedCount = unitFinalActions.filter(
    (a) => a.execution_status !== 'awaiting_confirm' && a.execution_status !== 'advised_only'
  ).length

  const phaseContinuationNotes = useMemo(() => {
    const map = new Map<number, string>()
    for (const st of steps) {
      if (st.role !== 'decision' || !st.payload) continue
      const pIdx = Number(st.payload.phase_index)
      const note = typeof st.payload.continuation_note === 'string' ? st.payload.continuation_note.trim() : ''
      if (Number.isFinite(pIdx) && pIdx > 0 && note) {
        map.set(pIdx, note)
      }
    }
    return map
  }, [steps])

  const phaseGroups = useMemo(() => {
    const groups: Array<{
      phaseIndex: number
      items: Array<{ act: UnitFinalAction; globalIndex: number }>
      pending: number
      confirmed: number
      hasIssue: boolean
      continuationNote?: string
    }> = []
    const byPhase = new Map<number, (typeof groups)[number]>()
    unitFinalActions.forEach((act, idx) => {
      const pIdx = typeof act.phase_index === 'number' && act.phase_index > 0 ? act.phase_index : 1
      let grp = byPhase.get(pIdx)
      if (!grp) {
        grp = {
          phaseIndex: pIdx,
          items: [],
          pending: 0,
          confirmed: 0,
          hasIssue: false,
          continuationNote: phaseContinuationNotes.get(pIdx),
        }
        byPhase.set(pIdx, grp)
        groups.push(grp)
      }
      grp.items.push({ act, globalIndex: idx })
      if (act.execution_status === 'awaiting_confirm') grp.pending += 1
      if (act.execution_status === 'confirmed') grp.confirmed += 1
      if (
        act.execution_status === 'blocked' ||
        act.execution_status === 'failed' ||
        act.execution_status === 'unverified' ||
        act.execution_status === 'unresolved'
      ) {
        grp.hasIssue = true
      }
    })
    return groups
  }, [unitFinalActions, phaseContinuationNotes])

  const hasMultiplePhases = phaseGroups.length > 1 || phaseGroups.some((g) => g.phaseIndex > 1)

  const isStreamingHere = Boolean(liveStream?.active && liveStream.turnNumber === turnNumber)

  // Collect dynamically retrieved official wiki entity titles from this turn's tool calls
  const dynamicHighlightTerms = useMemo(() => {
    const terms: string[] = []
    for (const st of steps) {
      if (st.role === 'tool_call' && st.tool_name === 'retrieve_civ6_knowledge') {
        const titles = st.payload?.matched_titles
        if (Array.isArray(titles)) {
          for (const t of titles) {
            if (typeof t === 'string') terms.push(t)
          }
        }
      }
    }
    return terms
  }, [steps])

  const lastThoughtIdx = useMemo(() => {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].role === 'thought') return i
    }
    return -1
  }, [steps])

  useEffect(() => {
    if (isStreamingHere && liveScrollRef.current) {
      liveScrollRef.current.scrollTop = liveScrollRef.current.scrollHeight
    }
  }, [isStreamingHere, liveStream?.reasoning, liveStream?.content])

  // Reset scroll pin when switching turns
  useEffect(() => {
    pinnedToBottomRef.current = true
    setShowJumpBottom(false)
    const el = chatScrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [turnNumber])

  // Keep chat feed pinned to bottom when new steps or streaming output arrive (unless user scrolled up)
  useEffect(() => {
    const el = chatScrollRef.current
    if (!el || !pinnedToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [steps.length, isStreamingHere, liveStream?.reasoning, liveStream?.content])

  const handleChatScroll = () => {
    const el = chatScrollRef.current
    if (!el) return
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceToBottom <= 64
    pinnedToBottomRef.current = nearBottom
    setShowJumpBottom(!nearBottom && el.scrollHeight > el.clientHeight + 80)
  }

  const scrollChatToBottom = () => {
    const el = chatScrollRef.current
    if (!el) return
    pinnedToBottomRef.current = true
    setShowJumpBottom(false)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  const submitChat = async (mode: 'ask' | 'rethink') => {
    const trimmed = inputText.trim()
    if (!trimmed || !onChatTurn || chatSubmitting) return
    setInputText('')
    pinnedToBottomRef.current = true
    await onChatTurn(trimmed, mode)
  }

  return (
    <div className="flex flex-col gap-4 xl:h-full xl:min-h-0">
      {/* 1. COMPACT MULTI-COLUMN TURN ACTION STEPS + SINGLE "下一步" BUTTON */}
      <section
        className="shrink-0 rounded-[16px] border border-[rgba(198,255,61,0.4)] bg-panel p-4 md:p-5"
        style={{
          backgroundImage:
            'radial-gradient(640px circle at 15% 0%, rgba(198,255,61,0.11), transparent 65%)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-lime text-ink">
              <Zap className="h-4 w-4" strokeWidth={2.2} />
            </div>
            <div>
              <h3 className="font-display text-[16px] font-semibold text-text">
                本回合操作步骤（T{turnNumber}）
              </h3>
              <p className="text-[12px] text-muted">
                按执行顺序累计记录 · 核对待确认步骤后点击「下一步」执行
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="rounded-full bg-[rgba(198,255,61,0.14)] px-3 py-1 font-mono text-[11px] font-semibold text-lime num">
              {hasMultiplePhases
                ? `${phaseGroups.length} 段 · ${
                    executedCount > 0 && pendingCount > 0
                      ? `已执行 ${executedCount} · 待确认 ${pendingCount}`
                      : `共 ${unitFinalActions.length} 步`
                  }`
                : executedCount > 0 && pendingCount > 0
                  ? `已执行 ${executedCount} · 待确认 ${pendingCount} · 共 ${unitFinalActions.length} 步`
                  : `共 ${unitFinalActions.length} 步`}
            </span>
            {onRunNextStep && pendingCount > 0 && (
              <button
                type="button"
                disabled={runningNextStep || Boolean(chatSubmitting)}
                onClick={() => onRunNextStep()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-lime px-4 text-[13px] font-semibold text-ink shadow-[0_0_20px_rgba(198,255,61,0.28)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <span>{runningNextStep ? '正在执行...' : '下一步'}</span>
                <ArrowRight className="h-4 w-4" strokeWidth={2.2} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setStepsCollapsed((v) => !v)}
              className="inline-flex h-8 items-center gap-1 rounded-[9px] border border-line bg-raised px-2.5 text-[11px] text-muted hover:border-line-strong hover:text-text"
            >
              {stepsCollapsed ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  展开
                </>
              ) : (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  收起
                </>
              )}
            </button>
          </div>
        </div>

        {!stepsCollapsed && (
        <div className="mt-3.5 max-h-[220px] overflow-y-auto pr-1">
          {unitFinalActions.length === 0 ? (
            <div className="rounded-[12px] border border-line bg-ink/70 px-4 py-4 text-center text-[13px] text-muted">
              当前暂无待执行步骤，点击右上角「重新思考」或在下方输入框下达指令。
            </div>
          ) : (() => {
            const renderActionCard = (act: UnitFinalAction, index: number) => {
              const isCritical = act.urgency === 'critical'
              const isHigh = act.urgency === 'high'
              const borderAccent = isCritical
                ? 'border-t-2 border-t-amber border-[rgba(255,181,71,0.4)]'
                : 'border-t-2 border-t-lime border-[rgba(198,255,61,0.3)]'
              const statusClass =
                act.execution_status === 'confirmed'
                  ? 'bg-[rgba(198,255,61,0.14)] text-lime'
                  : act.execution_status === 'waiting' || act.execution_status === 'submitted' || act.execution_status === 'submitting'
                  ? 'bg-[rgba(125,211,252,0.16)] text-sky-300'
                  : act.execution_status === 'awaiting_confirm' || act.execution_status === 'unverified'
                  ? 'bg-[rgba(255,181,71,0.16)] text-amber'
                  : act.execution_status === 'blocked' ||
                    act.execution_status === 'failed' ||
                    act.execution_status === 'unresolved' ||
                    act.execution_status === 'overridden_by_player'
                  ? 'bg-[rgba(255,181,71,0.22)] text-amber'
                  : 'bg-raised text-muted'

              return (
                <div
                  key={act.step_id || `${index}-${act.unit_id}-${act.action_code}`}
                  title={`${act.unit_name}（${act.action_code}）：${act.verification_summary || act.reason}`}
                  className={`flex flex-col justify-between rounded-[12px] border bg-ink/90 p-3 shadow-[0_4px_16px_rgba(0,0,0,0.28)] ${borderAccent}`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-raised font-mono text-[10px] font-semibold text-lime num">
                          {index + 1}
                        </span>
                        <span className="truncate font-display text-[13px] font-semibold text-text">
                          {act.unit_name}
                        </span>
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 font-mono text-[10px] ${statusClass}`}
                      >
                        <CheckCircle2 className="h-2.5 w-2.5" />
                        {EXECUTION_STATUS_LABEL[act.execution_status] || act.execution_status}
                      </span>
                    </div>

                    <div className="mt-2">
                      <span
                        className={`inline-flex items-center rounded-[7px] px-2 py-0.5 font-mono text-[11px] font-semibold ${
                          isCritical
                            ? 'bg-amber text-ink'
                            : isHigh
                            ? 'bg-lime text-ink'
                            : 'bg-raised text-lime border border-lime/35'
                        }`}
                      >
                        {act.action_label}
                      </span>
                    </div>

                    <p className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-muted">
                      <HighlightedThoughtText text={act.reason} dynamicTerms={dynamicHighlightTerms} />
                    </p>

                    {act.verification_summary && (
                      <p className="mt-1.5 rounded-[7px] border border-line bg-raised/70 px-2 py-1 text-[10.5px] leading-snug text-text/85">
                        核验：{act.verification_summary}
                      </p>
                    )}
                  </div>

                  <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2 font-mono text-[10px] text-faint">
                    <span className="inline-flex items-center gap-1 truncate">
                      <MapPin className="h-2.5 w-2.5 shrink-0 text-lime" />
                      {act.coords}
                    </span>
                    <span className="truncate text-muted">{act.target}</span>
                  </div>
                </div>
              )
            }

            if (!hasMultiplePhases) {
              return (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {unitFinalActions.map((act, index) => renderActionCard(act, index))}
                </div>
              )
            }

            return (
              <div className="space-y-3">
                {phaseGroups.map((group) => {
                  const isActivePending = group.pending > 0
                  const allConfirmed = !isActivePending && !group.hasIssue && group.confirmed === group.items.length
                  return (
                    <div
                      key={`phase-${group.phaseIndex}`}
                      className={`rounded-[13px] border p-3 transition-colors ${
                        isActivePending
                          ? 'border-[rgba(198,255,61,0.42)] bg-[rgba(198,255,61,0.045)]'
                          : 'border-line bg-ink/45'
                      }`}
                    >
                      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span
                            className={`inline-flex items-center gap-1 rounded-[7px] px-2 py-0.5 font-mono text-[11px] font-semibold ${
                              isActivePending
                                ? 'bg-lime text-ink'
                                : 'bg-raised text-text/85 border border-line'
                            }`}
                          >
                            <Layers className="h-3 w-3" />
                            第 {group.phaseIndex} 段
                          </span>
                          <span className="font-mono text-[11px] text-muted num">
                            {group.items.length} 步
                          </span>
                          {group.continuationNote && (
                            <span
                              className="truncate max-w-[420px] rounded bg-raised/70 px-2 py-0.5 text-[11px] text-muted"
                              title={group.continuationNote}
                            >
                              待续：{group.continuationNote}
                            </span>
                          )}
                        </div>
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-medium ${
                            isActivePending
                              ? 'bg-[rgba(255,181,71,0.18)] text-amber'
                              : allConfirmed
                                ? 'bg-[rgba(198,255,61,0.14)] text-lime'
                                : group.hasIssue
                                  ? 'bg-[rgba(255,181,71,0.18)] text-amber'
                                  : 'bg-raised text-muted'
                          }`}
                        >
                          {isActivePending
                            ? `待确认 ${group.pending} 步`
                            : allConfirmed
                              ? '本段已完成'
                              : group.hasIssue
                                ? '含受阻/未核验'
                                : '已处理'}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                        {group.items.map(({ act, globalIndex }) => renderActionCard(act, globalIndex))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })()}
        </div>
        )}
      </section>

      {/* 2. Agent Conversation & Highlighted Thinking Chain + Interactive Input */}
      <section className="relative flex flex-col rounded-[16px] border border-line bg-panel p-4 md:p-5 xl:min-h-0 xl:flex-1">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line pb-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-raised text-lime">
              <Bot className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <div>
              <h3 className="font-display text-[15px] font-semibold text-text">
                小文 Agent 思考链路与对话
              </h3>
              <p className="text-[12px] text-muted">
                已开启关键点高亮（坐标/数值、百科实体、风险阻塞）· 可随时提问或下达重思指令
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(() => {
              const usage = contextUsage as Partial<TurnContextUsage> | undefined
              if (!usage || !usage.total_tokens || usage.total_tokens <= 0) return null
              const peak = usage.last_total_tokens || usage.total_tokens
              const pct = usage.context_window ? formatContextPct(peak, usage.context_window) : ''
              const title = [
                usage.model ? `模型：${usage.model}` : '',
                `调用次数：${usage.calls || 1}`,
                `累计输入：${usage.prompt_tokens?.toLocaleString() ?? 0} tokens${usage.cached_tokens ? `（缓存 ${usage.cached_tokens.toLocaleString()}）` : ''}`,
                `累计输出：${usage.completion_tokens?.toLocaleString() ?? 0} tokens${usage.reasoning_tokens ? `（推理 ${usage.reasoning_tokens.toLocaleString()}）` : ''}`,
                `累计总量：${usage.total_tokens.toLocaleString()} tokens`,
                usage.context_window
                  ? `最近单次上下文：${peak.toLocaleString()} / ${usage.context_window.toLocaleString()} (${pct})`
                  : '',
              ]
                .filter(Boolean)
                .join('\n')
              const isHigh = usage.context_window ? peak / usage.context_window >= 0.7 : false
              return (
                <span
                  title={title}
                  className={`inline-flex items-center gap-1.5 rounded-full border bg-ink px-3 py-1 font-mono text-[11px] num ${
                    isHigh ? 'border-amber/50 text-amber' : 'border-line text-muted'
                  }`}
                >
                  <Layers className={`h-3.5 w-3.5 ${isHigh ? 'text-amber' : 'text-lime'}`} />
                  上下文 {formatTokenCount(peak)}
                  {usage.context_window ? ` / ${formatTokenCount(usage.context_window)}` : ''}
                  {pct ? ` (${pct})` : ''}
                </span>
              )
            })()}
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-ink px-3 py-1 font-mono text-[11px] text-muted num">
              <Clock className="h-3.5 w-3.5 text-lime" />
              推演耗时{' '}
              {formatDurationMs(
                isStreamingHere && liveStream?.kind === 'plan'
                  ? (thinkingDurationMs || 0) + (liveStream.totalElapsedMs ?? liveStream.elapsedMs)
                  : thinkingDurationMs,
              )}
            </span>
          </div>
        </div>

        <div
          ref={chatScrollRef}
          onScroll={handleChatScroll}
          className="relative mt-3.5 flex-1 min-h-[280px] max-h-[60vh] xl:min-h-0 xl:max-h-none overflow-y-auto pr-1.5 space-y-3"
        >
          {steps.map((step, idx) => {
            if (step.role === 'system') {
              return (
                <div
                  key={step.id || idx}
                  className="flex items-start gap-3 rounded-[12px] border border-line bg-raised/40 p-3.5"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line-strong bg-ink text-muted">
                    <Terminal className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-text">{step.title}</span>
                      {step.timestamp && (
                        <span className="font-mono text-[11px] text-faint">{step.timestamp}</span>
                      )}
                    </div>
                    <p className="mt-1 text-[12px] text-muted">{step.content}</p>
                  </div>
                </div>
              )
            }

            if (step.role === 'user') {
              return (
                <div
                  key={step.id || idx}
                  className="flex items-start gap-3 rounded-[12px] border border-line-strong bg-raised p-3.5"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-panel border border-line-strong text-lime">
                    <User className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-semibold text-lime">
                        {step.title || '玩家消息'}
                      </span>
                      {step.timestamp && (
                        <span className="font-mono text-[11px] text-faint">{step.timestamp}</span>
                      )}
                    </div>
                    <p className="mt-1 text-[13px] leading-relaxed text-text whitespace-pre-wrap">
                      {step.content}
                    </p>
                  </div>
                </div>
              )
            }

            if (step.role === 'assistant') {
              const matchedRefs = extractMatchedRefs(step, steps, idx)
              return (
                <div
                  key={step.id || idx}
                  className="flex items-start gap-3 rounded-[12px] border border-[rgba(198,255,61,0.25)] bg-ink/80 p-3.5"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-lime text-ink">
                    <MessageSquare className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-semibold text-text">
                        {step.title || '小文回复'}
                      </span>
                      {step.timestamp && (
                        <span className="font-mono text-[11px] text-faint">{step.timestamp}</span>
                      )}
                    </div>
                    {step.model_requests?.length ? (
                      <div className="mt-1.5"><ModelRequestDetails requests={step.model_requests} /></div>
                    ) : null}
                    <p className="mt-1.5 text-[13px] leading-relaxed text-text/95 whitespace-pre-wrap">
                      {step.content && (
                        <HighlightedThoughtText
                          text={step.content}
                          dynamicTerms={dynamicHighlightTerms}
                        />
                      )}
                    </p>
                    <MatchedRefsBlock strategies={matchedRefs.strategies} lessons={matchedRefs.lessons} />
                  </div>
                </div>
              )
            }

            if (step.role === 'thought') {
              return (
                <ThoughtStepCard
                  key={step.id || idx}
                  step={step}
                  dynamicTerms={dynamicHighlightTerms}
                  defaultOpen={false}
                />
              )
            }

            if (step.role === 'tool_call') {
              return (
                <ToolCallStepCard
                  key={step.id || idx}
                  step={step}
                  defaultExpanded={showToolPayloadsByDefault}
                />
              )
            }

            if (step.role === 'strategy_match') {
              return (
                <div
                  key={step.id || idx}
                  className="flex items-start gap-3 rounded-[12px] border border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.05)] p-3.5"
                >
                  <Layers className="mt-0.5 h-4 w-4 shrink-0 text-lime" strokeWidth={1.75} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-text">
                        策略命中：{step.strategy_title}
                      </span>
                      <span className="rounded-full bg-[rgba(198,255,61,0.14)] px-2 py-0.5 font-mono text-[11px] text-lime">
                        {step.verdict || '命中'}
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-muted">
                      {step.reason && (
                        <HighlightedThoughtText
                          text={step.reason}
                          dynamicTerms={dynamicHighlightTerms}
                        />
                      )}
                    </p>
                  </div>
                </div>
              )
            }

            const matchedRefs = extractMatchedRefs(step, steps, idx)
            return (
              <div
                key={step.id || idx}
                className="flex items-start gap-3 rounded-[12px] border border-line-strong bg-raised p-3.5"
              >
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-lime text-ink">
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-text">{step.title || '最终结论'}</div>
                  <p className="mt-1 text-[12px] text-muted">
                    {step.content && (
                      <HighlightedThoughtText
                        text={step.content}
                        dynamicTerms={dynamicHighlightTerms}
                      />
                    )}
                  </p>
                  <MatchedRefsBlock strategies={matchedRefs.strategies} lessons={matchedRefs.lessons} />
                </div>
              </div>
            )
          })}

          {/* Real-time Streaming Thinking Bubble (SSE) */}
          {isStreamingHere && liveStream && (
            <div className="space-y-2.5 animate-fade-up">
              <div className="rounded-[12px] border border-[rgba(198,255,61,0.45)] bg-ink/90 shadow-[0_0_24px_rgba(198,255,61,0.08)]">
                <button
                  type="button"
                  onClick={() => setLiveExpanded((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left"
                >
                  <div className="flex items-center gap-2">
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-lime" />
                    <span className="text-[13px] font-medium text-lime">
                      {liveStream.kind === 'qa' ? '小文正在实时思考回答' : `小文正在实时推演 T${turnNumber}`}
                    </span>
                    <span className="font-mono text-[11px] text-muted num">
                      {formatDurationMs(liveStream.elapsedMs)}
                    </span>
                  </div>
                  {liveExpanded ? (
                    <ChevronDown className="h-4 w-4 text-muted" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted" />
                  )}
                </button>
                {liveStream.modelRequest && (
                  <div className="px-3.5 pb-2.5 pl-9">
                    <ModelRequestDetails requests={[liveStream.modelRequest]} />
                  </div>
                )}
                {liveExpanded && (
                  <div
                    ref={liveScrollRef}
                    className="max-h-[260px] overflow-y-auto border-t border-line px-3.5 py-3 text-[13px] leading-relaxed text-text/90 whitespace-pre-wrap"
                  >
                    {liveStream.reasoning ? (
                      <>
                        <HighlightedThoughtText
                          text={liveStream.reasoning}
                          dynamicTerms={dynamicHighlightTerms}
                        />
                        <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-lime align-middle" />
                      </>
                    ) : (
                      <span className="text-muted">
                        已连接模型 {modelPreset || BRAND.globalModelLabel}，正在生成思考流...
                        <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse bg-lime align-middle" />
                      </span>
                    )}
                  </div>
                )}
              </div>

              {liveStream.kind === 'qa' && liveStream.content && (
                <div className="flex items-start gap-3 rounded-[12px] border border-[rgba(198,255,61,0.3)] bg-raised/70 p-3.5">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-lime text-ink">
                    <MessageSquare className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-semibold text-lime">小文正在输出回复...</div>
                    <p className="mt-1 text-[13px] leading-relaxed text-text whitespace-pre-wrap">
                      <HighlightedThoughtText
                        text={liveStream.content}
                        dynamicTerms={dynamicHighlightTerms}
                      />
                      <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-lime align-middle" />
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {showJumpBottom && (
          <div className="pointer-events-none flex justify-end -mt-10 mb-2 pr-3 relative z-10">
            <button
              type="button"
              onClick={scrollChatToBottom}
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-lime/50 bg-raised/95 px-3 py-1 text-[11px] font-medium text-lime shadow-[0_6px_18px_rgba(0,0,0,0.45)] backdrop-blur-sm hover:bg-lime hover:text-ink transition-colors"
            >
              <ArrowDown className="h-3 w-3" />
              回到底部
            </button>
          </div>
        )}

        {/* Interactive Chat & Directed Re-Think Composer */}
        {onChatTurn && (
          <div className="mt-3.5 shrink-0 border-t border-line pt-3.5">
            <div className="rounded-[12px] border border-line-strong bg-ink p-3 focus-within:border-lime/70 transition-colors">
              <textarea
                rows={2}
                value={inputText}
                disabled={Boolean(chatSubmitting) || runningNextStep}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    submitChat('rethink')
                  }
                }}
                placeholder="问小文当前局势或奇观/兵种/外交规则（如：现在要不要抢金字塔？），或直接下达指令让小文重新思考决策..."
                className="w-full resize-none bg-transparent text-[13px] text-text placeholder:text-faint focus:outline-none"
              />
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                <span className="text-[11px] text-faint">
                  提问自动检索官方百科解答 · 重新思考决策会按你的要求重算本回合步骤（Ctrl+Enter）
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!inputText.trim() || Boolean(chatSubmitting) || runningNextStep}
                    onClick={() => submitChat('ask')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-line-strong bg-raised px-3 text-[12px] font-medium text-text hover:border-lime hover:text-lime disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {chatSubmitting === 'ask' ? '回答中...' : '提问信息'}
                  </button>
                  <button
                    type="button"
                    disabled={!inputText.trim() || Boolean(chatSubmitting) || runningNextStep}
                    onClick={() => submitChat('rethink')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-lime px-3.5 text-[12px] font-semibold text-ink hover:opacity-90 disabled:opacity-40"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${chatSubmitting === 'rethink' ? 'animate-spin' : ''}`} />
                    {chatSubmitting === 'rethink' ? '重思决策中...' : '重新思考决策'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
