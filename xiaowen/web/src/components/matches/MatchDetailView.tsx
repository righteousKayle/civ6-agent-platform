import { useState } from 'react'
import { ArrowLeft, Brain, Compass, ListOrdered, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import { RULESET_LABEL } from '../../content'
import type {
  AgentRuntimeStatus,
  LiveStreamSnapshot,
  MatchConfig,
  MatchLlmTruncationSummary,
  MatchSummary,
  MatchTurn,
  StrategyItem,
} from '../../types'
import { SegmentedControl } from '../SegmentedControl'
import { AgentStatusBanner } from './AgentStatusBanner'
import { MatchConfigTab } from './MatchConfigTab'
import { StrategicPlanTab } from './StrategicPlanTab'
import { TurnListTab } from './TurnListTab'
import { TurnDetailView } from './TurnDetailView'

interface MatchDetailViewProps {
  match: MatchSummary
  config: MatchConfig
  turns: MatchTurn[]
  truncations?: MatchLlmTruncationSummary
  strategies: StrategyItem[]
  modelPreset?: string
  selectedTurn: MatchTurn | null
  turnNumbers: number[]
  agentStatus: AgentRuntimeStatus | null
  liveStream: LiveStreamSnapshot | null
  strategicPlanRefreshToken?: number
  showToolPayloadsByDefault: boolean
  compactRows: boolean
  syncingTurn: boolean
  thinkingTurn: boolean
  runningNextStep: boolean
  chatSubmitting: 'ask' | 'rethink' | null
  onBackToMatches: () => void
  onSaveConfig: (next: MatchConfig) => Promise<void>
  onSelectTurn: (turnNumber: number) => void
  onBackToTurns: () => void
  onSyncTurn: () => Promise<void>
  onThinkTurn: () => Promise<void>
  onRunNextStep: () => Promise<void>
  onChatTurn: (message: string, mode: 'ask' | 'rethink') => Promise<void>
  onStartLoop: () => Promise<void>
  onPauseLoop: () => Promise<void>
  onSwitchActionMode: (mode: 'auto' | 'manual' | 'advise_only') => Promise<void>
  onDeleteMatch: () => Promise<void>
}

export function MatchDetailView({
  match,
  config,
  turns,
  truncations,
  strategies,
  modelPreset,
  selectedTurn,
  turnNumbers,
  agentStatus,
  liveStream,
  strategicPlanRefreshToken,
  showToolPayloadsByDefault,
  compactRows,
  syncingTurn,
  thinkingTurn,
  runningNextStep,
  chatSubmitting,
  onBackToMatches,
  onSaveConfig,
  onSelectTurn,
  onBackToTurns,
  onSyncTurn,
  onThinkTurn,
  onRunNextStep,
  onChatTurn,
  onStartLoop,
  onPauseLoop,
  onSwitchActionMode,
  onDeleteMatch,
}: MatchDetailViewProps) {
  const [tab, setTab] = useState<'turns' | 'strategy' | 'config'>('turns')

  if (selectedTurn) {
    return (
      <TurnDetailView
        match={match}
        victoryGoal={config.victory_goal}
        turn={selectedTurn}
        turnNumbers={turnNumbers}
        modelPreset={modelPreset}
        agentStatus={agentStatus}
        liveStream={liveStream}
        strategicPlanRefreshToken={strategicPlanRefreshToken}
        showToolPayloadsByDefault={showToolPayloadsByDefault}
        syncingTurn={syncingTurn}
        thinkingTurn={thinkingTurn}
        runningNextStep={runningNextStep}
        chatSubmitting={chatSubmitting}
        onBackToTurns={onBackToTurns}
        onSwitchTurn={onSelectTurn}
        onSyncTurn={onSyncTurn}
        onThinkTurn={onThinkTurn}
        onRunNextStep={onRunNextStep}
        onChatTurn={onChatTurn}
        onStartLoop={onStartLoop}
        onPauseLoop={onPauseLoop}
        onSwitchActionMode={onSwitchActionMode}
      />
    )
  }

  return (
    <div className="flex flex-col gap-3 md:h-full md:min-h-0 md:overflow-hidden">
      {/* Fixed Header Area */}
      <div className="shrink-0 space-y-3">
      {/* Match Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-line bg-panel px-4 py-3.5">
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBackToMatches}
            className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-line bg-raised text-muted hover:border-line-strong hover:text-text"
            aria-label="返回对局列表"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-display text-[20px] font-semibold text-text">{match.title}</h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-[11px] ${
                  match.status === 'ongoing'
                    ? 'bg-[rgba(198,255,61,0.12)] text-lime'
                    : 'bg-raised text-muted'
                }`}
              >
                {match.status === 'ongoing' ? `进行中 · T${match.current_turn}` : match.result || '已完成'}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-muted">
              {match.civilization} · {match.leader} · {RULESET_LABEL[match.ruleset] || match.ruleset} · {match.difficulty} · {match.game_speed} · {match.map_type}
            </p>
            {Array.isArray(match.game_modes) && match.game_modes.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-faint">已开模式：</span>
                {match.game_modes.map((gm) => (
                  <span
                    key={gm.id}
                    className="rounded-full border border-lime/30 bg-[rgba(198,255,61,0.08)] px-2.5 py-0.5 text-[11px] font-medium text-lime"
                  >
                    {gm.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {match.status === 'ongoing' && (
            <>
              <button
                type="button"
                disabled={syncingTurn || thinkingTurn}
                onClick={() => onSyncTurn()}
                className="inline-flex h-10 items-center gap-1.5 rounded-[10px] border border-line-strong bg-raised px-3.5 text-[12px] font-medium text-text hover:border-lime hover:text-lime disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncingTurn ? 'animate-spin' : ''}`} />
                {syncingTurn ? '同步中...' : '同步实机回合'}
              </button>
              <button
                type="button"
                disabled={thinkingTurn || syncingTurn}
                onClick={() => onThinkTurn()}
                className="inline-flex h-10 items-center gap-1.5 rounded-[10px] bg-lime px-3.5 text-[12px] font-semibold text-ink hover:opacity-90 disabled:opacity-50"
              >
                <Brain className="h-3.5 w-3.5" />
                {thinkingTurn ? '小文思考中...' : '小文思考本回合'}
              </button>
            </>
          )}
          <SegmentedControl
            value={tab}
            onChange={setTab}
            ariaLabel="对局详情视图切换"
            options={[
              { id: 'turns', label: '回合查看' },
              { id: 'strategy', label: '长期战略' },
              { id: 'config', label: '对局配置' },
            ]}
          />
          <button
            type="button"
            onClick={() => void onDeleteMatch()}
            className="inline-flex h-10 items-center gap-1.5 rounded-[10px] border border-line-strong bg-panel px-3 text-[12px] text-amber hover:bg-ink"
            aria-label="删除对局"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除对局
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

      {/* Sub-indicator */}
      <div className="flex items-center gap-2 text-[12px] text-faint">
        {tab === 'turns' ? (
          <>
            <ListOrdered className="h-3.5 w-3.5 text-lime" />
            <span>进行中的查看界面：每行对应一个回合，点击查看资源属性与 Agent 思考链路</span>
          </>
        ) : tab === 'strategy' ? (
          <>
            <Compass className="h-3.5 w-3.5 text-lime" />
            <span>长期战略档案：查看跨回合阶段目标、里程碑自动核验、资源预留与十回合承诺回流，支持锁定与手动重算</span>
          </>
        ) : (
          <>
            <Settings2 className="h-3.5 w-3.5 text-lime" />
            <span>对局配置页：策略加载、意图风格、思考强度/范围与动作执行模式</span>
          </>
        )}
      </div>

      </div>

      {tab === 'config' ? (
        <div className="md:flex-1 md:min-h-0 md:overflow-y-auto md:pr-1">
          <MatchConfigTab config={config} strategies={strategies} modelPreset={modelPreset} onSave={onSaveConfig} />
        </div>
      ) : tab === 'strategy' ? (
        <div className="md:flex-1 md:min-h-0 md:overflow-y-auto md:pr-1">
          <StrategicPlanTab
            matchId={match.id}
            matchStatus={match.status}
            currentTurn={match.current_turn}
            victoryGoal={config.victory_goal}
            refreshToken={strategicPlanRefreshToken}
          />
        </div>
      ) : (
        <div className="md:flex-1 md:min-h-0 md:flex md:flex-col md:overflow-hidden">
          <TurnListTab
            turns={turns}
            truncations={truncations}
            compactRows={compactRows}
            onSelectTurn={onSelectTurn}
          />
        </div>
      )}
    </div>
  )
}
