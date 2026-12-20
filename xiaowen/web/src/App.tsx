import { LearningView } from './components/LearningView'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { AppShell } from './components/AppShell'
import { SettingsDrawer } from './components/SettingsDrawer'
import { Toast, type ToastMessage } from './components/Toast'
import { MatchDetailView } from './components/matches/MatchDetailView'
import { MatchesView } from './components/matches/MatchesView'
import { StrategiesView } from './components/strategies/StrategiesView'
import { WikiView } from './components/wiki/WikiView'
import { useReducedMotion } from './hooks/useReducedMotion'
import type {
  AgentRuntimeStatus,
  DisplaySettings,
  LiveStreamSnapshot,
  MatchConfig,
  MatchLlmTruncationSummary,
  MatchSummary,
  MatchTurn,
  NavSection,
  OverviewResponse,
  StrategyItem,
} from './types'

export default function App() {
  const prefersReduced = useReducedMotion()
  const [nav, setNav] = useState<NavSection>(location.hash === '#learning' ? 'learning' : 'matches')
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [matches, setMatches] = useState<MatchSummary[]>([])
  const [strategies, setStrategies] = useState<StrategyItem[]>([])

  const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null)
  const [matchDetail, setMatchDetail] = useState<{
    match: MatchSummary
    config: MatchConfig
    turns: MatchTurn[]
    truncations?: MatchLlmTruncationSummary
  } | null>(null)
  const [selectedTurn, setSelectedTurn] = useState<{
    turn: MatchTurn
    turnNumbers: number[]
  } | null>(null)
  const [agentStatus, setAgentStatus] = useState<AgentRuntimeStatus | null>(null)
  const [liveStream, setLiveStream] = useState<LiveStreamSnapshot | null>(null)
  const lastStatusSigRef = useRef<string>('')
  const selectedTurnNumRef = useRef<number | null>(null)
  const [startingLive, setStartingLive] = useState(false)
  const [syncingTurn, setSyncingTurn] = useState(false)
  const [thinkingTurn, setThinkingTurn] = useState(false)
  const [runningNextStep, setRunningNextStep] = useState(false)
  const [chatSubmitting, setChatSubmitting] = useState<'ask' | 'rethink' | null>(null)
  const [strategicPlanRefreshToken, setStrategicPlanRefreshToken] = useState(0)

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings, setSettings] = useState<DisplaySettings>(() => ({
    animateCharts: !prefersReduced,
    showToolPayloadsByDefault: false,
    compactRows: false,
  }))
  const [toast, setToast] = useState<ToastMessage | null>(null)

  const notify = useCallback((text: string, tone: 'lime' | 'amber' = 'lime') => {
    setToast({ id: Date.now(), text, tone })
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 3000)
    return () => clearTimeout(timer)
  }, [toast])

  const loadBootstrap = useCallback(async () => {
    try {
      const [ov, mRes, sRes] = await Promise.all([
        api.getOverview(),
        api.getMatches(),
        api.getStrategies(),
      ])
      setOverview(ov)
      setMatches(mRes.items)
      setStrategies(sRes.items)
    } catch (err) {
      notify(err instanceof Error ? err.message : '加载数据失败', 'amber')
    }
  }, [notify])

  useEffect(() => {
    loadBootstrap()
  }, [loadBootstrap])

  const openMatch = useCallback(
    async (matchId: string, turnNumber?: number) => {
      try {
        const [detail, stRes] = await Promise.all([
          api.getMatchDetail(matchId),
          api.getAgentStatus(matchId),
        ])
        setSelectedMatchId(matchId)
        setMatchDetail(detail)
        setAgentStatus(stRes.agent_status)
        lastStatusSigRef.current = `${stRes.agent_status.phase}:${stRes.agent_status.turnNumber}:${stRes.agent_status.updatedAt}`
        setSelectedTurn(null)
        if (turnNumber !== undefined) {
          const { turn, turn_numbers } = await api.getTurnDetail(matchId, turnNumber)
          setSelectedTurn({ turn, turnNumbers: turn_numbers })
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : '加载对局详情失败', 'amber')
      }
    },
    [notify]
  )

  useEffect(() => {
    selectedTurnNumRef.current = selectedTurn?.turn.turn_number ?? null
  }, [selectedTurn])

  // Real-time SSE subscription for streaming thinking tokens & instant turn updates
  useEffect(() => {
    if (!selectedMatchId) {
      setLiveStream(null)
      return
    }
    let disposed = false
    const es = new EventSource(`/api/matches/${encodeURIComponent(selectedMatchId)}/stream`)

    const refreshMatchAndTurn = async (preferredTurn?: number) => {
      try {
        const detail = await api.getMatchDetail(selectedMatchId)
        if (disposed) return
        setMatchDetail(detail)
        const viewingTurn = selectedTurnNumRef.current
        if (viewingTurn !== null) {
          const targetTurn =
            preferredTurn && preferredTurn > viewingTurn ? preferredTurn : viewingTurn
          try {
            const tRes = await api.getTurnDetail(selectedMatchId, targetTurn)
            if (!disposed) {
              setSelectedTurn({ turn: tRes.turn, turnNumbers: tRes.turn_numbers })
            }
          } catch {
            // ignore if turn not ready
          }
        }
        await loadBootstrap()
      } catch {
        // transient error
      }
    }

    es.addEventListener('status', (ev) => {
      if (disposed) return
      try {
        const st = JSON.parse((ev as MessageEvent).data) as AgentRuntimeStatus
        const prevSig = lastStatusSigRef.current
        const nextSig = `${st.phase}:${st.turnNumber}:${st.updatedAt}`
        setAgentStatus(st)
        if (nextSig !== prevSig) {
          lastStatusSigRef.current = nextSig
          void refreshMatchAndTurn(st.turnNumber)
          if (prevSig && !prevSig.startsWith('waiting_human:') && st.phase === 'waiting_human') {
            notify(`T${st.turnNumber} 思考完成，已自动刷新，可直接点击「下一步」`)
          }
        }
      } catch {
        // ignore parse error
      }
    })

    es.addEventListener('stream', (ev) => {
      if (disposed) return
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as LiveStreamSnapshot
        setLiveStream(snap.active ? snap : null)
      } catch {
        // ignore
      }
    })

    es.addEventListener('turn_updated', (ev) => {
      if (disposed) return
      setStrategicPlanRefreshToken((n) => n + 1)
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { turnNumber?: number }
        void refreshMatchAndTurn(data.turnNumber)
      } catch {
        void refreshMatchAndTurn()
      }
    })

    es.addEventListener('strategic_plan_updated', () => {
      if (disposed) return
      setStrategicPlanRefreshToken((n) => n + 1)
    })

    return () => {
      disposed = true
      es.close()
    }
  }, [selectedMatchId, loadBootstrap, notify])

  const openTurn = useCallback(
    async (turnNumber: number) => {
      if (!selectedMatchId) return
      try {
        const res = await api.getTurnDetail(selectedMatchId, turnNumber)
        setSelectedTurn({ turn: res.turn, turnNumbers: res.turn_numbers })
      } catch (err) {
        notify(err instanceof Error ? err.message : '加载回合详情失败', 'amber')
      }
    },
    [selectedMatchId, notify]
  )

  const handleSaveConfig = async (nextConfig: MatchConfig) => {
    if (!selectedMatchId) return
    const res = await api.updateMatchConfig(selectedMatchId, nextConfig)
    setMatchDetail((prev) => (prev ? { ...prev, config: res.config } : prev))
    if (res.agent_status) setAgentStatus(res.agent_status)
    await loadBootstrap()
    notify(
      res.config.action_mode === 'auto'
        ? '已切换为自动执行，小文将自动继续'
        : '对局配置已保存到 PostgreSQL'
    )
  }

  const handleSwitchActionMode = async (mode: 'auto' | 'manual' | 'advise_only') => {
    if (!selectedMatchId || !matchDetail) return
    await handleSaveConfig({ ...matchDetail.config, action_mode: mode })
  }

  const handleCreateMatch = async (payload: Record<string, unknown>) => {
    const res = await api.createMatch(payload)
    await loadBootstrap()
    notify(`已创建对局：${res.item.title}`)
    await openMatch(res.item.id)
  }

  const handleUpdateExperimentGroup = async (matchId: string, group: string) => {
    const result = await api.updateExperimentGroup(matchId, group)
    await loadBootstrap()
    notify(result.experimentGroup ? '实验组已更新' : '已移出实验组')
  }

  const handleStartLiveMatch = async (config: MatchConfig) => {
    setStartingLive(true)
    try {
      const res = await api.startLiveMatch(config)
      await loadBootstrap()
      await openMatch(res.match.id, res.turn.turn_number)
      notify(`已接入实机对局：${res.match.title}（T${res.match.current_turn}）`)
    } finally {
      setStartingLive(false)
    }
  }

  const handleSyncTurn = async () => {
    if (!selectedMatchId) return
    setSyncingTurn(true)
    try {
      const res = await api.syncMatchTurn(selectedMatchId)
      const detail = await api.getMatchDetail(selectedMatchId)
      setMatchDetail(detail)
      if (selectedTurn) {
        const tRes = await api.getTurnDetail(selectedMatchId, res.turn.turn_number)
        setSelectedTurn({ turn: tRes.turn, turnNumbers: tRes.turn_numbers })
      }
      await loadBootstrap()
      notify(`已同步实机回合 T${res.turn.turn_number}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : '同步实机回合失败', 'amber')
    } finally {
      setSyncingTurn(false)
    }
  }

  const handleThinkTurn = async () => {
    if (!selectedMatchId) return
    setThinkingTurn(true)
    try {
      const res = await api.thinkMatchTurn(selectedMatchId)
      setAgentStatus(res.agent_status)
      notify('已启动本回合思考，完成后将自动更新步骤')
    } catch (err) {
      notify(err instanceof Error ? err.message : '启动思考失败', 'amber')
    } finally {
      setThinkingTurn(false)
    }
  }

  const handleChatTurn = async (message: string, mode: 'ask' | 'rethink') => {
    if (!selectedMatchId || !selectedTurn) return
    setChatSubmitting(mode)
    try {
      const res = await api.chatTurn(selectedMatchId, {
        turn_number: selectedTurn.turn.turn_number,
        message,
        mode,
      })
      if (res.agent_status) setAgentStatus(res.agent_status)
      const detail = await api.getMatchDetail(selectedMatchId)
      setMatchDetail(detail)
      const tRes = await api.getTurnDetail(selectedMatchId, res.turn.turn_number)
      setSelectedTurn({ turn: tRes.turn, turnNumbers: tRes.turn_numbers })
      await loadBootstrap()
      notify(
        mode === 'rethink'
          ? '已收到指令，小文正在重新推演本回合步骤...'
          : '小文已回复你的提问'
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : '与小文交互失败', 'amber')
    } finally {
      setChatSubmitting(null)
    }
  }

  const handleRunNextStep = async () => {
    if (!selectedMatchId || !selectedTurn) return
    setRunningNextStep(true)
    try {
      const res = await api.runNextStep(selectedMatchId, selectedTurn.turn.turn_number)
      setAgentStatus(res.agent_status)
      notify('已确认「下一步」：小文正在执行本回合，完成后将自动进入下一回合')
    } catch (err) {
      notify(err instanceof Error ? err.message : '执行下一步失败', 'amber')
    } finally {
      setRunningNextStep(false)
    }
  }

  const handleStartLoop = async () => {
    if (!selectedMatchId) return
    try {
      const res = await api.startAgentLoop(selectedMatchId)
      setAgentStatus(res.agent_status)
      notify('小文已开始运行')
    } catch (err) {
      notify(err instanceof Error ? err.message : '启动运行失败', 'amber')
    }
  }

  const handlePauseLoop = async () => {
    if (!selectedMatchId) return
    try {
      const res = await api.pauseAgentLoop(selectedMatchId)
      setAgentStatus(res.agent_status)
      notify('已发送暂停请求，当前步骤完成后停在人工确认处')
    } catch (err) {
      notify(err instanceof Error ? err.message : '暂停运行失败', 'amber')
    }
  }

  const handleToggleStrategy = async (id: string, enabled: boolean) => {
    const res = await api.updateStrategy(id, { enabled })
    setStrategies((prev) => prev.map((s) => (s.id === id ? res.item : s)))
    await loadBootstrap()
    notify(enabled ? `已启用策略「${res.item.title}」` : `已停用策略「${res.item.title}」`)
  }

  const handleCreateStrategy = async (payload: Partial<StrategyItem>) => {
    const res = await api.createStrategy(payload)
    await loadBootstrap()
    notify(`已新增策略：${res.item.title}`)
  }

  const handleDeleteStrategy = async (id: string) => {
    await api.deleteStrategy(id)
    await loadBootstrap()
    notify('策略已删除')
  }

  const handleDeleteMatch = async (matchId: string, title?: string) => {
    const label = title ? `「${title}」` : '该对局'
    if (!window.confirm(`确定删除对局记录${label}？此操作会同时删除该对局下的所有回合记录且不可恢复。`)) {
      return
    }
    try {
      await api.deleteMatch(matchId)
      if (selectedMatchId === matchId) {
        setSelectedMatchId(null)
        setMatchDetail(null)
        setSelectedTurn(null)
        setAgentStatus(null)
      }
      await loadBootstrap()
      notify(`已删除对局记录${label}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除对局失败', 'amber')
    }
  }

  const handleSyncWiki = async (pullRemote = false) => {
    const res = await api.syncWiki(pullRemote)
    await loadBootstrap()
    notify(`${res.live_note}（共 ${res.total} 篇）`)
  }

  const handleSelectNav = (nextNav: NavSection) => {
    setNav(nextNav)
    history.replaceState(
      null,
      '',
      location.pathname + location.search + (nextNav === 'learning' ? '#learning' : '')
    )
    if (nextNav !== 'matches') {
      setSelectedMatchId(null)
      setMatchDetail(null)
      setSelectedTurn(null)
    }
  }

  const pageMeta = (() => {
    if (nav === 'learning')
      return { title: '复盘与学习', subtitle: '全局经验库、多轮对照实验与单局回合复盘' }
    if (nav === 'strategies') {
      return {
        title: '策略库',
        subtitle: '管理与开关全局战术规则 · 新建对局默认全量加载',
      }
    }
    if (nav === 'wiki') {
      return {
        title: '文明 6 知识',
        subtitle: '玩法导览、胜利条件、文明特性、单位与外交城邦百科全书',
      }
    }
    if (matchDetail && selectedTurn) {
      return {
        title: `T${selectedTurn.turn.turn_number} 回合详情`,
        subtitle: `${matchDetail.match.title} · 资源属性与 Agent 思考链路`,
      }
    }
    if (matchDetail) {
      return {
        title: matchDetail.match.title,
        subtitle: `${matchDetail.match.civilization} · ${matchDetail.match.leader} · 对局配置与回合查看`,
      }
    }
    return {
      title: '对局记录',
      subtitle: '查看正在进行与已完成对局，进入详情管理配置或审查单回合思考链路',
    }
  })()

  return (
    <AppShell
      activeNav={nav}
      onSelectNav={handleSelectNav}
      pageTitle={pageMeta.title}
      pageSubtitle={pageMeta.subtitle}
      ongoingCount={overview?.counts.ongoing_matches ?? matches.filter((m) => m.status === 'ongoing').length}
      strategyCount={overview?.counts.total_strategies ?? strategies.length}
      wikiCount={overview?.counts.wiki_entries ?? 0}
      onOpenSettings={() => setSettingsOpen(true)}
    >
      {nav === 'matches' && !matchDetail && (
        <MatchesView
          matches={matches}
          overview={overview}
          animateCharts={settings.animateCharts}
          startingLive={startingLive}
          strategies={strategies}
          onSelectMatch={openMatch}
          onCreateMatch={handleCreateMatch}
          onStartLiveMatch={handleStartLiveMatch}
          onUpdateExperimentGroup={handleUpdateExperimentGroup}
          onDeleteMatch={handleDeleteMatch}
        />
      )}

      {nav === 'matches' && matchDetail && (
        <MatchDetailView
          match={matchDetail.match}
          config={matchDetail.config}
          turns={matchDetail.turns}
          truncations={matchDetail.truncations}
          strategies={strategies}
          modelPreset={overview?.model_preset}
          selectedTurn={selectedTurn?.turn ?? null}
          turnNumbers={selectedTurn?.turnNumbers ?? []}
          agentStatus={agentStatus}
          liveStream={liveStream}
          strategicPlanRefreshToken={strategicPlanRefreshToken}
          showToolPayloadsByDefault={settings.showToolPayloadsByDefault}
          compactRows={settings.compactRows}
          syncingTurn={syncingTurn}
          thinkingTurn={thinkingTurn}
          runningNextStep={runningNextStep}
          chatSubmitting={chatSubmitting}
          onBackToMatches={() => {
            setSelectedMatchId(null)
            setMatchDetail(null)
            setSelectedTurn(null)
            setAgentStatus(null)
          }}
          onSaveConfig={handleSaveConfig}
          onSelectTurn={openTurn}
          onBackToTurns={() => setSelectedTurn(null)}
          onSyncTurn={handleSyncTurn}
          onThinkTurn={handleThinkTurn}
          onRunNextStep={handleRunNextStep}
          onChatTurn={handleChatTurn}
          onStartLoop={handleStartLoop}
          onPauseLoop={handlePauseLoop}
          onSwitchActionMode={handleSwitchActionMode}
          onDeleteMatch={() => handleDeleteMatch(matchDetail.match.id, matchDetail.match.title)}
        />
      )}

      {nav === 'learning' && <LearningView matches={matches} notify={notify} />}
      {nav === 'strategies' && (
        <StrategiesView
          strategies={strategies}
          onImported={loadBootstrap}
          notify={notify}
          onToggleStrategy={handleToggleStrategy}
          onCreateStrategy={handleCreateStrategy}
          onDeleteStrategy={handleDeleteStrategy}
        />
      )}

      {nav === 'wiki' && (
        <WikiView onSyncWiki={handleSyncWiki} />
      )}

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onChange={setSettings}
        onReset={() => {
          setSettings({
            animateCharts: !prefersReduced,
            showToolPayloadsByDefault: false,
            compactRows: false,
          })
          notify('已恢复默认显示设置')
        }}
      />

      <Toast toast={toast} />
    </AppShell>
  )
}
