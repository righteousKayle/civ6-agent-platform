import { useState } from 'react'
import { ArrowLeft, Brain, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { ACTION_MODE_LABEL } from '../../content'
import type { AgentRuntimeStatus, LiveStreamSnapshot, MatchSummary, MatchTurn } from '../../types'
import { SegmentedControl } from '../SegmentedControl'
import { AgentStatusBanner } from './AgentStatusBanner'
import { ResourcePanel } from './ResourcePanel'
import { StrategicMapPanel, type MapFocusRequest } from './StrategicMapPanel'
import { ThinkingChainPanel } from './ThinkingChainPanel'
import { TurnStrategicPlanCard } from './TurnStrategicPlanCard'

interface TurnDetailViewProps {
  match: MatchSummary
  victoryGoal?: string
  turn: MatchTurn
  turnNumbers: number[]
  modelPreset?: string
  agentStatus: AgentRuntimeStatus | null
  liveStream: LiveStreamSnapshot | null
  strategicPlanRefreshToken?: number
  showToolPayloadsByDefault: boolean
  syncingTurn: boolean
  thinkingTurn: boolean
  runningNextStep: boolean
  chatSubmitting: 'ask' | 'rethink' | null
  onBackToTurns: () => void
  onSwitchTurn: (turnNumber: number) => void
  onSyncTurn: () => Promise<void>
  onThinkTurn: () => Promise<void>
  onRunNextStep: () => Promise<void>
  onChatTurn: (message: string, mode: 'ask' | 'rethink') => Promise<void>
  onStartLoop: () => Promise<void>
  onPauseLoop: () => Promise<void>
  onSwitchActionMode: (mode: 'auto' | 'manual' | 'advise_only') => Promise<void>
}

export function TurnDetailView({
  match,
  victoryGoal,
  turn,
  turnNumbers,
  modelPreset,
  agentStatus,
  liveStream,
  strategicPlanRefreshToken,
  showToolPayloadsByDefault,
  syncingTurn,
  thinkingTurn,
  runningNextStep,
  chatSubmitting,
  onBackToTurns,
  onSwitchTurn,
  onSyncTurn,
  onThinkTurn,
  onRunNextStep,
  onChatTurn,
  onStartLoop,
  onPauseLoop,
  onSwitchActionMode,
}: TurnDetailViewProps) {
  const [mobilePane, setMobilePane] = useState<'thinking' | 'resources'>('thinking')
  const [mapFocus, setMapFocus] = useState<MapFocusRequest | null>(null)
  const [mapCollapsed, setMapCollapsed] = useState(false)

  const handleFocusCoord = (x: number, y: number) => {
    setMapFocus((prev) => ({ x, y, seq: (prev?.seq ?? 0) + 1 }))
  }

  const idx = turnNumbers.indexOf(turn.turn_number)
  const prevTurn = idx > 0 ? turnNumbers[idx - 1] : null
  const nextTurn = idx >= 0 && idx < turnNumbers.length - 1 ? turnNumbers[idx + 1] : null

  return (
    <div className="space-y-5 md:h-full md:min-h-0 md:overflow-y-auto md:pr-1">
      {/* Turn Detail Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBackToTurns}
            className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-line bg-raised text-muted hover:border-line-strong hover:text-text"
            aria-label="返回回合列表"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-[8px] bg-lime px-2.5 py-0.5 font-mono text-[13px] font-semibold text-ink num">
                T{turn.turn_number}
              </span>
              <h2 className="font-display text-[18px] font-semibold text-text">{match.title}</h2>
              <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-[11px] text-muted">
                {ACTION_MODE_LABEL[turn.action_mode_used] || turn.action_mode_used}
              </span>
              {Array.isArray(match.game_modes) &&
                match.game_modes.map((gm) => (
                  <span
                    key={gm.id}
                    className="rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2 py-0.5 text-[10px] font-medium text-lime"
                  >
                    {gm.name}
                  </span>
                ))}
            </div>
            <p className="mt-1 text-[13px] text-muted">{turn.summary}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {match.status === 'ongoing' && (
            <>
              <button
                type="button"
                disabled={syncingTurn || thinkingTurn}
                onClick={() => onSyncTurn()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line-strong bg-raised px-3 text-[12px] text-text hover:border-lime hover:text-lime disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncingTurn ? 'animate-spin' : ''}`} />
                同步
              </button>
              <button
                type="button"
                disabled={thinkingTurn || syncingTurn}
                onClick={() => onThinkTurn()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-lime px-3 text-[12px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
              >
                <Brain className="h-3.5 w-3.5" />
                {thinkingTurn ? '思考中...' : '重新思考'}
              </button>
            </>
          )}
          <button
            type="button"
            disabled={prevTurn === null}
            onClick={() => prevTurn !== null && onSwitchTurn(prevTurn)}
            className="inline-flex h-9 items-center gap-1 rounded-[10px] border border-line bg-raised px-3 text-[12px] text-text hover:border-line-strong disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" />
            {prevTurn !== null ? `T${prevTurn}` : '最早'}
          </button>
          <button
            type="button"
            disabled={nextTurn === null}
            onClick={() => nextTurn !== null && onSwitchTurn(nextTurn)}
            className="inline-flex h-9 items-center gap-1 rounded-[10px] border border-line bg-raised px-3 text-[12px] text-text hover:border-line-strong disabled:opacity-40"
          >
            {nextTurn !== null ? `T${nextTurn}` : '最新'}
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Live LangGraph Status Banner */}
      {match.status === 'ongoing' && (
        <AgentStatusBanner
          status={agentStatus}
          onStartLoop={onStartLoop}
          onPauseLoop={onPauseLoop}
          onSwitchMode={onSwitchActionMode}
        />
      )}

      {/* 2D Strategic View Hex Map */}
      <StrategicMapPanel
        turn={turn}
        isOngoing={match.status === 'ongoing'}
        syncingTurn={syncingTurn}
        focusRequest={mapFocus}
        onSyncTurn={onSyncTurn}
        onCollapsedChange={setMapCollapsed}
      />

      {/* Per-Turn Active Long-Term Strategic Plan */}
      <TurnStrategicPlanCard
        matchId={match.id}
        matchStatus={match.status}
        turnNumber={turn.turn_number}
        isLatestTurn={nextTurn === null}
        victoryGoal={victoryGoal}
        refreshToken={strategicPlanRefreshToken}
      />

      {/* Mobile Pane Switcher */}
      <div className="xl:hidden">
        <SegmentedControl
          value={mobilePane}
          onChange={setMobilePane}
          ariaLabel="回合详情面板切换"
          options={[
            { id: 'thinking', label: '操作思考链路与最终动作' },
            { id: 'resources', label: '资源属性与单位势力' },
          ]}
        />
      </div>

      {/* 12-Col Split: Left ResourcePanel (5 cols, independent scroll) + Right ThinkingChainPanel (7 cols, chat scroll) */}
      <div
        className={`grid grid-cols-1 gap-5 xl:grid-cols-12 ${
          mapCollapsed
            ? 'xl:h-[calc(100vh-270px)] xl:min-h-[520px]'
            : 'xl:h-[calc(100vh-148px)] xl:min-h-[580px]'
        }`}
      >
        <div
          className={`xl:col-span-5 xl:h-full xl:overflow-y-auto xl:pr-1 ${
            mobilePane === 'resources' ? 'block' : 'hidden xl:block'
          }`}
        >
          <ResourcePanel turn={turn} onFocusCoord={handleFocusCoord} />
        </div>
        <div
          className={`xl:col-span-7 xl:h-full xl:min-h-0 ${
            mobilePane === 'thinking' ? 'block' : 'hidden xl:block'
          }`}
        >
          <ThinkingChainPanel
            turnNumber={turn.turn_number}
            thinkingDurationMs={turn.thinking_duration_ms}
            modelPreset={modelPreset}
            contextUsage={turn.context_usage_json}
            steps={turn.thinking_chain_json || []}
            unitFinalActions={turn.unit_final_actions_json || []}
            showToolPayloadsByDefault={showToolPayloadsByDefault}
            liveStream={liveStream}
            runningNextStep={runningNextStep || Boolean(agentStatus?.running)}
            chatSubmitting={chatSubmitting}
            onRunNextStep={match.status === 'ongoing' ? onRunNextStep : undefined}
            onChatTurn={onChatTurn}
          />
        </div>
      </div>
    </div>
  )
}
