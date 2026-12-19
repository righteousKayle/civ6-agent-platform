import {
  ArrowUpCircle,
  Building2,
  Coins,
  Compass,
  Crown,
  Flame,
  Hammer,
  Handshake,
  Landmark,
  ListChecks,
  MapPin,
  Shield,
  ShieldAlert,
  Sparkles,
  Swords,
  UserCheck,
} from 'lucide-react'
import { HoverTooltip } from '../HoverTooltip'
import type {
  MatchTurn,
  TurnCity,
  TurnFactionHostile,
  TurnFactionNeutral,
  TurnPlan,
  TurnUnit,
} from '../../types'

interface ResourcePanelProps {
  turn: MatchTurn
  onFocusCoord?: (x: number, y: number) => void
}

const CIVILIAN_CATEGORIES = new Set(['civilian', 'support', 'great_person'])

function isCivilianUnit(u: TurnUnit): boolean {
  if (CIVILIAN_CATEGORIES.has(u.category)) return true
  return /开拓者|建造者|商人|伟人|传教士|使徒|考古学家|自然学家/.test(u.type)
}

function MetricCompactTile({
  label,
  value,
  sub,
  accent = false,
  warn = false,
  detail,
}: {
  label: string
  value: string
  sub?: string
  accent?: boolean
  warn?: boolean
  detail?: string
}) {
  return (
    <HoverTooltip
      width={240}
      trigger={
        <div
          className={`flex min-w-[92px] cursor-default flex-col justify-between rounded-[10px] border px-2.5 py-2 transition-colors ${
            warn
              ? 'border-[rgba(255,181,71,0.45)] bg-[rgba(255,181,71,0.08)] hover:border-amber'
              : 'border-line bg-ink/70 hover:border-line-strong'
          }`}
        >
          <span className="text-[10px] text-faint">{label}</span>
          <div className="mt-1 flex items-baseline gap-1 font-mono num">
            <span
              className={`truncate max-w-[116px] text-[13px] font-semibold ${
                warn ? 'text-amber' : accent ? 'text-lime' : 'text-text'
              }`}
            >
              {value}
            </span>
            {sub && <span className="text-[10px] text-muted">{sub}</span>}
          </div>
        </div>
      }
      content={
        detail ? (
          <div className="text-[11px] text-text">
            <div className="font-semibold text-lime">{label}</div>
            <div className="mt-1 leading-relaxed text-muted whitespace-pre-line">{detail}</div>
          </div>
        ) : null
      }
    />
  )
}

function UnitCompactTile({
  unit,
  onFocusCoord,
}: {
  unit: TurnUnit
  onFocusCoord?: (x: number, y: number) => void
}) {
  const hpPct = Math.max(0, Math.min(100, Math.round((unit.hp / Math.max(1, unit.max_hp)) * 100)))
  const civilian = isCivilianUnit(unit)
  const hasMoves = unit.mp > 0
  const hasUpgrade = Boolean(unit.can_upgrade_to)
  const hasPromo = Boolean(unit.available_promotions && unit.available_promotions.length > 0)

  return (
    <HoverTooltip
      width={260}
      trigger={
        <div
          onClick={() => onFocusCoord?.(unit.x, unit.y)}
          title="点击在 2D 战略地图中定位"
          className={`flex min-w-[96px] ${onFocusCoord ? 'cursor-pointer' : 'cursor-default'} flex-col justify-between rounded-[10px] border px-2.5 py-2 transition-all duration-150 ${
            hasUpgrade || hasPromo
              ? 'border-[rgba(198,255,61,0.5)] bg-raised/95 hover:border-lime'
              : hasMoves
              ? 'border-line-strong bg-raised/90 hover:border-lime/70'
              : 'border-line bg-ink/70 hover:border-line-strong'
          }`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex items-center gap-1.5 text-[12px] font-semibold text-text">
              {civilian ? (
                <Hammer className="h-3.5 w-3.5 shrink-0 text-lime" strokeWidth={1.75} />
              ) : (
                <Swords className="h-3.5 w-3.5 shrink-0 text-lime" strokeWidth={1.75} />
              )}
              <span className="truncate max-w-[68px]">{unit.type}</span>
            </span>
            <div className="flex items-center gap-1">
              {(hasUpgrade || hasPromo) && (
                <span className="rounded bg-[rgba(198,255,61,0.16)] px-1 text-[9px] font-semibold text-lime">
                  {hasUpgrade ? '升' : '晋'}
                </span>
              )}
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${hasMoves ? 'bg-lime' : 'bg-faint'}`} />
            </div>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[10px] text-muted num">
            <span>({unit.x},{unit.y})</span>
            <span>MP {unit.mp}/{unit.max_mp}</span>
          </div>

          <div className="mt-1.5 h-[3px] w-full overflow-hidden rounded-full bg-line">
            <div
              className={`h-full rounded-full ${hpPct < 50 ? 'bg-amber' : 'bg-lime'}`}
              style={{ width: `${hpPct}%` }}
            />
          </div>
        </div>
      }
      content={
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-text">{unit.name}</span>
            <span className="rounded-full bg-panel px-2 py-0.5 font-mono text-[10px] text-lime">
              {unit.type}
            </span>
          </div>
          <div className="mt-2 space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between text-muted">
              <span className="inline-flex items-center gap-1">
                <MapPin className="h-3 w-3 text-lime" />
                坐标 / 位置
              </span>
              <span className="font-mono text-text num">
                ({unit.x}, {unit.y}) · {unit.territory}
              </span>
            </div>
            <div className="flex items-center justify-between text-muted">
              <span>生命值 (HP)</span>
              <span className="font-mono text-text num">{unit.hp} / {unit.max_hp}</span>
            </div>
            <div className="flex items-center justify-between text-muted">
              <span>移动力 (MP)</span>
              <span className="font-mono text-text num">{unit.mp} / {unit.max_mp}</span>
            </div>
            {hasUpgrade && (
              <div className="flex items-center justify-between rounded-[7px] bg-[rgba(198,255,61,0.1)] px-2 py-1 text-lime">
                <span className="inline-flex items-center gap-1">
                  <ArrowUpCircle className="h-3 w-3" />
                  可立即升级
                </span>
                <span className="font-mono font-semibold">
                  {unit.can_upgrade_to}（{unit.upgrade_gold ?? '?'} 金）
                </span>
              </div>
            )}
            {hasPromo && (
              <div className="rounded-[7px] bg-[rgba(125,211,252,0.12)] px-2 py-1 text-sky-300">
                可晋升：{unit.available_promotions!.join(' / ')}
              </div>
            )}
            <div className="mt-1.5 rounded-[8px] border border-line bg-ink/80 px-2 py-1.5 text-[11px] text-text">
              {unit.status}
            </div>
          </div>
        </>
      }
    />
  )
}

function CityCompactTile({
  city,
  onFocusCoord,
}: {
  city: TurnCity
  onFocusCoord?: (x: number, y: number) => void
}) {
  const hasWonderCand = Boolean(city.wonder_candidates && city.wonder_candidates.length > 0)
  const hasDistCand = Boolean(city.district_candidates && city.district_candidates.length > 0)
  const canLocate = Boolean(onFocusCoord && typeof city.x === 'number' && typeof city.y === 'number')

  return (
    <HoverTooltip
      width={285}
      trigger={
        <div
          onClick={() => canLocate && onFocusCoord?.(city.x!, city.y!)}
          title={canLocate ? '点击在 2D 战略地图中定位' : undefined}
          className={`flex min-w-[132px] ${canLocate ? 'cursor-pointer' : 'cursor-default'} flex-col justify-between rounded-[10px] border border-line-strong bg-raised/85 px-2.5 py-2 transition-colors hover:border-lime/70`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex items-center gap-1 text-[12px] font-semibold text-text">
              {city.is_capital && <Crown className="h-3 w-3 shrink-0 text-lime" />}
              <span className="truncate max-w-[78px]">{city.name}</span>
            </span>
            <span className="font-mono text-[10px] text-muted num">人{city.population}</span>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[10px] num">
            <span className="truncate max-w-[82px] text-muted">{city.production_item}</span>
            <span className="text-lime">{city.turns_left}T</span>
          </div>
          {(hasWonderCand || (city.districts && city.districts.length > 0)) && (
            <div className="mt-1 flex items-center gap-1.5 text-[9.5px] font-mono text-faint">
              {city.districts && city.districts.length > 0 && <span>区 {city.districts.length}</span>}
              {hasWonderCand && <span className="text-lime">奇观可选 {city.wonder_candidates!.length}</span>}
            </div>
          )}
        </div>
      }
      content={
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-semibold text-text">{city.name}</span>
              {city.is_capital && (
                <span className="rounded-full bg-[rgba(198,255,61,0.12)] px-1.5 py-0.5 text-[10px] text-lime">
                  首都
                </span>
              )}
            </div>
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted num">
              <Shield className="h-3 w-3 text-faint" />
              城防 {city.defense}
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between rounded-[8px] bg-ink/80 px-2.5 py-1.5 text-[11px]">
            <span className="text-muted">
              正在建造：<strong className="font-medium text-text">{city.production_item}</strong>
            </span>
            <span className="font-mono text-lime num">剩余 {city.turns_left} T</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-2.5 font-mono text-[10px] text-muted num">
            <span>人口 {city.population}</span>
            <span>粮 {city.food}</span>
            <span>锤 {city.production}</span>
            <span>科 {city.science}</span>
            <span>金 {city.gold}</span>
            <span>忠诚 {city.loyalty == null ? '—' : `${city.loyalty}%`} {city.loyalty_per_turn != null && `(${city.loyalty_per_turn >= 0 ? '+' : ''}${city.loyalty_per_turn}/回)`}</span>
            <span className={city.housing != null && city.housing-city.population<2 ? 'text-amber' : ''}>住房 {city.population}/{city.housing ?? '—'}</span>
            <span className={city.amenities != null && city.amenities_needed != null && city.amenities<city.amenities_needed ? 'text-amber' : ''}>宜居 {city.amenities ?? '—'}/{city.amenities_needed ?? '—'}</span>
            <span>净粮 {city.food_surplus ?? '—'}</span>
            {city.production_cost != null && city.production_progress != null && <span>已投产能 {city.production_progress}/{city.production_cost}</span>}
            {city.power_required != null && city.power_supplied != null && <span>供电 {city.power_supplied}/{city.power_required}</span>}
            {city.occupied != null && city.occupied > 0 && <span className="text-amber">占领中</span>}
            {city.under_siege != null && city.under_siege > 0 && <span className="text-amber">被围城</span>}
            {city.turns_to_rebel != null && city.turns_to_rebel > 0 && <span className="text-amber">叛变 {city.turns_to_rebel}T</span>}
            <span>增长 {city.turns_until_growth == null ? '—' : city.turns_until_growth < 0 ? '停滞' : `${city.turns_until_growth} T`}</span>
          </div>
          {city.districts && city.districts.length > 0 && (
            <div className="mt-2 border-t border-line pt-2 text-[10.5px]">
              <span className="text-faint">已建区域：</span>
              <span className="text-text">{city.districts.join('、')}</span>
            </div>
          )}
          {hasWonderCand && (
            <div className="mt-1.5 text-[10.5px]">
              <div className="text-lime font-medium">可建奇观（已验证合法地块）：</div>
              <div className="mt-0.5 space-y-0.5 text-muted">
                {city.wonder_candidates!.slice(0, 4).map((w) => (
                  <div key={w.code} className="flex justify-between gap-2 font-mono">
                    <span className="truncate text-text">{w.name}</span>
                    <span>
                      {w.turns}T · {w.tiles[0]}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {hasDistCand && (
            <div className="mt-1.5 text-[10.5px] text-muted">
              <span className="text-faint">可拍区域：</span>
              {city.district_candidates!.slice(0, 4).map((d) => `${d.name}${d.tiles[0]}`).join(' · ')}
            </div>
          )}
        </>
      }
    />
  )
}

function PlanCompactTile({ plan }: { plan: TurnPlan }) {
  const isPaused = plan.status === 'paused'
  const isStrategicRoot = plan.id.startsWith('splan-')
  return (
    <HoverTooltip
      width={280}
      trigger={
        <div
          className={`flex min-w-[144px] max-w-[230px] cursor-default flex-col justify-between rounded-[10px] border px-2.5 py-2 transition-colors ${
            isPaused
              ? 'border-[rgba(255,181,71,0.45)] bg-[rgba(255,181,71,0.06)] hover:border-amber'
              : isStrategicRoot
              ? 'border-lime/50 bg-[rgba(198,255,61,0.07)] hover:border-lime'
              : 'border-line bg-ink/75 hover:border-lime/60'
          }`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-[12px] font-semibold text-text">{plan.title}</span>
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] num ${
                isPaused
                  ? 'bg-[rgba(255,181,71,0.16)] text-amber'
                  : 'bg-[rgba(198,255,61,0.12)] text-lime'
              }`}
            >
              {isPaused ? '暂停' : plan.progress}
            </span>
          </div>
          <div className="mt-1 truncate text-[10px] text-faint">{plan.next_step}</div>
        </div>
      }
      content={
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-text">{plan.title}</span>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10px] num ${
                isPaused
                  ? 'bg-[rgba(255,181,71,0.16)] text-amber'
                  : 'bg-[rgba(198,255,61,0.12)] text-lime'
              }`}
            >
              {plan.progress}
            </span>
          </div>
          <div className="mt-2 text-[11px] text-muted">
            <span className="text-faint">条件/预留：</span>
            {plan.reservation}
          </div>
          <div className="mt-1 text-[11px] leading-relaxed text-text">
            <span className="text-faint">下一步：</span>
            {plan.next_step}
          </div>
        </>
      }
    />
  )
}

function HostileCompactTile({ faction }: { faction: TurnFactionHostile }) {
  return (
    <HoverTooltip
      width={260}
      borderClassName="border-[rgba(255,181,71,0.45)]"
      trigger={
        <div className="flex min-w-[104px] cursor-default flex-col justify-between rounded-[10px] border border-[rgba(255,181,71,0.4)] bg-[rgba(255,181,71,0.08)] px-2.5 py-2 transition-colors hover:border-amber">
          <div className="flex items-center gap-1.5">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber" strokeWidth={1.75} />
            <span className="truncate max-w-[96px] text-[12px] font-semibold text-text">
              {faction.name}
            </span>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px]">
            <span className="text-amber">威胁:{faction.threat}</span>
            <span className="text-muted">{faction.distance}</span>
          </div>
        </div>
      }
      content={
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-text">{faction.name}</span>
            <span className="rounded-full bg-[rgba(255,181,71,0.16)] px-2 py-0.5 font-mono text-[10px] text-amber">
              {faction.relation} · 威胁 {faction.threat}
            </span>
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-muted">距离：{faction.distance}</div>
          {faction.units_spotted?.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {faction.units_spotted.map((u) => (
                <span
                  key={u}
                  className="rounded-md border border-line-strong bg-ink px-1.5 py-0.5 font-mono text-[10px] text-text"
                >
                  {u}
                </span>
              ))}
            </div>
          )}
          {faction.note && <p className="mt-2 text-[11px] leading-relaxed text-muted">{faction.note}</p>}
        </>
      }
    />
  )
}

function NeutralCompactTile({ faction }: { faction: TurnFactionNeutral }) {
  const hasIncomingDeal = Boolean(faction.incoming_deal)
  const isFriend = faction.diplomacy_flags?.includes('已宣友')

  return (
    <HoverTooltip
      width={275}
      trigger={
        <div
          className={`flex min-w-[108px] cursor-default flex-col justify-between rounded-[10px] border px-2.5 py-2 transition-colors ${
            hasIncomingDeal
              ? 'border-[rgba(255,181,71,0.55)] bg-[rgba(255,181,71,0.08)] hover:border-amber'
              : isFriend
              ? 'border-[rgba(198,255,61,0.35)] bg-ink/80 hover:border-lime'
              : 'border-line bg-ink/70 hover:border-line-strong'
          }`}
        >
          <div className="flex items-center gap-1.5">
            <Handshake
              className={`h-3.5 w-3.5 shrink-0 ${hasIncomingDeal ? 'text-amber' : isFriend ? 'text-lime' : 'text-muted'}`}
              strokeWidth={1.75}
            />
            <span className="truncate max-w-[116px] text-[12px] font-medium text-text">
              {faction.name}
            </span>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-faint">
            <span className={`truncate ${hasIncomingDeal ? 'text-amber' : ''}`}>{faction.relation}</span>
            {faction.gold !== undefined ? (
              <span className="text-muted">{faction.gold}金</span>
            ) : (
              faction.distance && <span>{faction.distance}</span>
            )}
          </div>
        </div>
      }
      content={
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-text">{faction.name}</span>
            <span className="rounded-full bg-panel px-2 py-0.5 text-[10px] text-muted">
              {faction.relation}
            </span>
          </div>
          <div className="mt-1.5 text-[11px] text-muted">
            {faction.attitude || (faction.suzerain ? `宗主国：${faction.suzerain}` : faction.kind)}
          </div>
          {faction.diplomacy_flags && faction.diplomacy_flags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {faction.diplomacy_flags.map((flag) => (
                <span
                  key={flag}
                  className="rounded-md bg-[rgba(198,255,61,0.12)] px-1.5 py-0.5 text-[10px] text-lime"
                >
                  {flag}
                </span>
              ))}
            </div>
          )}
          {faction.incoming_deal && (
            <div className="mt-2 rounded-[7px] border border-[rgba(255,181,71,0.4)] bg-[rgba(255,181,71,0.1)] px-2 py-1 text-[10.5px] text-amber">
              待回应报价：{faction.incoming_deal}
            </div>
          )}
          {faction.available_actions && faction.available_actions.length > 0 && (
            <div className="mt-2 text-[10.5px] text-faint">
              可执行外交：
              <span className="text-text/90">{faction.available_actions.join(' / ')}</span>
            </div>
          )}
          {faction.bonus && <div className="mt-1 text-[11px] text-lime">{faction.bonus}</div>}
          {faction.note && <p className="mt-1.5 text-[11px] leading-relaxed text-faint">{faction.note}</p>}
        </>
      }
    />
  )
}

export function ResourcePanel({ turn, onFocusCoord }: ResourcePanelProps) {
  const res = turn.resources_json
  const units = turn.units_json || []
  const cities = turn.cities_json || []
  const hostile = turn.factions_json?.hostile || []
  const neutral = turn.factions_json?.neutral || []
  const plans = turn.plans_json || []

  const civilianUnits = units.filter(isCivilianUnit)
  const combatUnits = units.filter((u) => !isCivilianUnit(u))

  const strategicAll = res?.strategic_all || []
  const strategicDisplay =
    strategicAll.length > 0
      ? strategicAll.slice(0, 2).map((s) => `${s.name}${s.amount}`).join(' ')
      : `${res?.strategic?.iron ?? 0} / ${res?.strategic?.horses ?? 0}`
  const strategicDetail =
    strategicAll.length > 0
      ? strategicAll.map((s) => `${s.name}：库存 ${s.amount}（+${s.per_turn}/T）`).join('\n')
      : `铁库存 ${res?.strategic?.iron ?? 0} (+${res?.strategic?.iron_per_turn ?? 0}/T)\n马库存 ${res?.strategic?.horses ?? 0} (+${res?.strategic?.horses_per_turn ?? 0}/T)`

  const wonders = res?.wonders
  const governors = res?.governors
  const greatPeople = res?.great_people || []
  const religion = res?.religion
  const hasExtendedSystems = Boolean(
    wonders?.buildable?.length ||
      wonders?.built?.length ||
      wonders?.natural?.length ||
      governors ||
      greatPeople.length > 0 ||
      religion?.can_choose_pantheon
  )

  return (
    <div className="space-y-4">
      {/* Active Diplomacy Dialogue Banner */}
      {res?.dialogue && (
        <div className="rounded-[14px] border border-[rgba(255,181,71,0.55)] bg-[rgba(255,181,71,0.09)] px-4 py-3 text-[12px]">
          <div className="flex items-center justify-between gap-2 font-semibold text-amber">
            <span>外交弹窗待回应 · {res.dialogue.other}</span>
            <span className="font-mono text-[11px]">{res.dialogue.type}</span>
          </div>
          <div className="mt-1 text-muted">
            游戏可用选项：<span className="font-mono text-text">{res.dialogue.choices.join(' / ')}</span>
          </div>
        </div>
      )}

      {/* 1. Empire Resources & Tech/Civic (All Compact Tiles) */}
      <section className="rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Coins className="h-4 w-4 text-lime" strokeWidth={1.75} />
            <h3 className="font-display text-[15px] font-semibold text-text">资源与研究</h3>
          </div>
          <span className="text-[11px] text-faint">悬停方块查看详情</span>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <MetricCompactTile
            label="国库金币"
            value={String(res?.gold ?? 0)}
            sub={`${(res?.gold_per_turn ?? 0) >= 0 ? '+' : ''}${res?.gold_per_turn ?? 0}`}
            accent
            detail={`库存 ${res?.gold ?? 0} 金币，每回合净增 ${(res?.gold_per_turn ?? 0) >= 0 ? '+' : ''}${res?.gold_per_turn ?? 0}`}
          />
          <MetricCompactTile
            label="科研 / 文化"
            value={`+${res?.science_per_turn ?? 0}`}
            sub={`/ +${res?.culture_per_turn ?? 0}`}
            detail={`每回合科研 +${res?.science_per_turn ?? 0}，文化 +${res?.culture_per_turn ?? 0}`}
          />
          <MetricCompactTile
            label="信仰值"
            value={String(res?.faith ?? 0)}
            sub={`+${res?.faith_per_turn ?? 0}`}
            detail={`信仰库存 ${res?.faith ?? 0}，每回合 +${res?.faith_per_turn ?? 0}`}
          />
          <MetricCompactTile
            label={strategicAll.length > 0 ? `战略资源 (${strategicAll.length})` : '战略（铁/马）'}
            value={strategicDisplay}
            detail={strategicDetail}
          />
          {res?.trade && (
            <MetricCompactTile
              label="商路容量"
              value={`${res.trade.used} / ${res.trade.capacity}`}
              accent={res.trade.capacity > res.trade.used}
              detail={`已派出 ${res.trade.used} 条商路，当前帝国上限 ${res.trade.capacity} 条`}
            />
          )}
        </div>

        {res?.extra_luxuries && res.extra_luxuries.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 rounded-[10px] border border-[rgba(198,255,61,0.28)] bg-[rgba(198,255,61,0.05)] px-2.5 py-1.5 text-[11px]">
            <span className="font-medium text-lime">多余可交易奢侈品：</span>
            {res.extra_luxuries.map((lux) => (
              <span
                key={lux.code}
                className="rounded-md border border-line bg-ink px-1.5 py-0.5 font-mono text-[10px] text-text"
              >
                {lux.name} ×{lux.amount}
              </span>
            ))}
          </div>
        )}

        <div className="mt-2.5 border-t border-line pt-2.5 flex flex-wrap gap-2">
          <MetricCompactTile
            label="当前科技"
            value={res?.current_tech || '未选'}
            detail={res?.current_tech || '尚未选择研发科技'}
          />
          <MetricCompactTile
            label="当前市政"
            value={res?.current_civic || '未选'}
            detail={res?.current_civic || '尚未选择市政'}
          />
          <MetricCompactTile
            label="政体"
            value={res?.government || '酋邦制'}
            detail={`当前政体：${res?.government || '酋邦制'}`}
          />
          <MetricCompactTile
            label="时代"
            value={res?.era_score || `T${turn.turn_number}`}
            detail={`时代分与状态：${res?.era_score || '—'}`}
          />
        </div>
      </section>

      {/* 2. Wonders, Governors, Great People & Religion */}
      {hasExtendedSystems && (
        <section className="rounded-[16px] border border-line bg-panel p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Landmark className="h-4 w-4 text-lime" strokeWidth={1.75} />
              <h3 className="font-display text-[15px] font-semibold text-text">奇观 · 总督 · 伟人与宗教</h3>
            </div>
            <span className="font-mono text-[11px] text-faint">实机扩展观测</span>
          </div>

          <div className="mt-3 space-y-3">
            {/* Wonders & Natural Wonders */}
            {(wonders?.buildable?.length || wonders?.built?.length || wonders?.natural?.length) ? (
              <div className="border-t border-line pt-2.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                  <Compass className="h-3 w-3 text-lime" />
                  世界与自然奇观
                </div>
                <div className="flex flex-wrap gap-2">
                  {(wonders.buildable || []).slice(0, 6).map((w) => (
                    <MetricCompactTile
                      key={`b-${w.city}-${w.code}`}
                      label={`可建奇观 · ${w.city}`}
                      value={w.name}
                      sub={`${w.turns}T`}
                      accent
                      detail={`城市 ${w.city} 可在合法地块 ${w.tiles.join(' / ')} 建造 ${w.name}（预计 ${w.turns} 回合）`}
                    />
                  ))}
                  {(wonders.natural || []).map((nw) => (
                    <MetricCompactTile
                      key={`nw-${nw.code}`}
                      label="已发现自然奇观"
                      value={nw.name}
                      sub={`(${nw.x},${nw.y})`}
                      detail={`已探索自然奇观 ${nw.name}，位于坐标 (${nw.x}, ${nw.y})`}
                    />
                  ))}
                  {(wonders.built || []).slice(0, 6).map((bw) => (
                    <MetricCompactTile
                      key={`built-${bw.code}`}
                      label={bw.is_mine ? '我方已建奇观' : `已建 · ${bw.owner}`}
                      value={bw.name}
                      accent={bw.is_mine}
                      detail={`世界奇观 ${bw.name} 已被 ${bw.owner} 建成`}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            {/* Governors & Great People & Religion */}
            {(governors || greatPeople.length > 0 || religion?.can_choose_pantheon) && (
              <div className="border-t border-line pt-2.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                  <Sparkles className="h-3 w-3 text-lime" />
                  总督 · 伟人 · 宗教状态
                </div>
                <div className="flex flex-wrap gap-2">
                  {governors && (
                    <MetricCompactTile
                      label="总督头衔"
                      value={`可用 ${governors.points_available}`}
                      sub={`已任 ${governors.appointed.length}`}
                      accent={governors.points_available > 0}
                      detail={
                        governors.appointed.length > 0
                          ? governors.appointed
                              .map((g) => `${g.name} → ${g.city_name}（${g.established ? '已就职' : '赴任中'}，${g.owned_count} 晋升）`)
                              .join('\n')
                          : governors.available_to_appoint.length > 0
                          ? `可任命：${governors.available_to_appoint.join('、')}`
                          : '暂无可用总督头衔'
                      }
                    />
                  )}
                  {governors?.appointed.map((g) => (
                    <div
                      key={g.code}
                      className="inline-flex items-center gap-1.5 rounded-[10px] border border-line bg-ink/70 px-2.5 py-2 text-[11px]"
                    >
                      <UserCheck className="h-3.5 w-3.5 text-lime" />
                      <span className="font-medium text-text">{g.name}</span>
                      <span className="font-mono text-[10px] text-faint">@{g.city_name}</span>
                    </div>
                  ))}
                  {greatPeople.map((gp) => (
                    <MetricCompactTile
                      key={gp.id}
                      label={gp.can_recruit ? `可招募 · ${gp.class_name}` : `可赞助 · ${gp.class_name}`}
                      value={gp.name}
                      accent={gp.can_recruit}
                      detail={
                        gp.can_recruit
                          ? `点数已满，可立即招募 ${gp.class_name}「${gp.name}」`
                          : `可赞助招募：${gp.can_patronize_gold ? `${gp.gold_cost} 金币 ` : ''}${gp.can_patronize_faith ? `${gp.faith_cost} 信仰` : ''}`
                      }
                    />
                  ))}
                  {religion?.can_choose_pantheon && (
                    <MetricCompactTile
                      label="万神殿待创立"
                      value={`可选 ${religion.available_pantheons.length} 项`}
                      warn
                      detail={`当前可创立万神殿，可选信条：${religion.available_pantheons.slice(0, 8).join('、')}`}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 3. Units & Factions Compact Categorized Grid */}
      <section className="rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Swords className="h-4 w-4 text-lime" strokeWidth={1.75} />
            <h3 className="font-display text-[15px] font-semibold text-text">单位与势力</h3>
          </div>
          <span className="font-mono text-[11px] text-faint">
            己方 {units.length} · 敌 {hostile.length} · 中 {neutral.length}
          </span>
        </div>

        {/* Own Units */}
        <div className="mt-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-lime">当前（己方 · {units.length}）</span>
            <span className="font-mono text-[10px] text-faint">
              平民 {civilianUnits.length} · 作战 {combatUnits.length}
            </span>
          </div>

          {units.length === 0 ? (
            <div className="mt-2 text-[11px] text-faint">暂无已观测单位</div>
          ) : (
            <div className="mt-2 space-y-2.5">
              <div className="border-t border-line pt-2">
                <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                  平民与支援
                </div>
                {civilianUnits.length === 0 ? (
                  <span className="text-[11px] text-faint">无</span>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {civilianUnits.map((u) => (
                      <UnitCompactTile key={u.id} unit={u} onFocusCoord={onFocusCoord} />
                    ))}
                  </div>
                )}
              </div>

              <div className="border-t border-line pt-2">
                <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                  作战单位
                </div>
                {combatUnits.length === 0 ? (
                  <span className="text-[11px] text-faint">无</span>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {combatUnits.map((u) => (
                      <UnitCompactTile key={u.id} unit={u} onFocusCoord={onFocusCoord} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Hostile */}
        <div className="mt-3.5 border-t border-line pt-3">
          <div className="mb-1.5 text-[12px] font-semibold text-amber">敌对（{hostile.length}）</div>
          {hostile.length === 0 ? (
            <span className="text-[11px] text-faint">无敌对目标</span>
          ) : (
            <div className="flex flex-wrap gap-2">
              {hostile.map((h, i) => (
                <HostileCompactTile key={`${h.name}-${i}`} faction={h} />
              ))}
            </div>
          )}
        </div>

        {/* Neutral / Diplomacy */}
        <div className="mt-3.5 border-t border-line pt-3">
          <div className="mb-1.5 text-[12px] font-semibold text-muted">外交与中立（{neutral.length}）</div>
          {neutral.length === 0 ? (
            <span className="text-[11px] text-faint">暂无已结识文明或城邦</span>
          ) : (
            <div className="flex flex-wrap gap-2">
              {neutral.map((n, i) => (
                <NeutralCompactTile key={`${n.name}-${i}`} faction={n} />
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. Own Cities & Active Plans */}
      <section className="rounded-[16px] border border-line bg-panel p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-lime" strokeWidth={1.75} />
            <h3 className="font-display text-[15px] font-semibold text-text">城市与计划</h3>
          </div>
          <span className="font-mono text-[11px] text-faint">
            {cities.length} 城 · {plans.length} 计划
          </span>
        </div>

        <div className="mt-3 border-t border-line pt-2.5">
          <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
            <Building2 className="h-3 w-3 text-lime" />
            当前城市（悬停查看已建区域与可建奇观）
          </div>
          {cities.length === 0 ? (
            <span className="text-[11px] text-faint">尚未建立城市</span>
          ) : (
            <div className="flex flex-wrap gap-2">
              {cities.map((c) => (
                <CityCompactTile key={c.id} city={c} onFocusCoord={onFocusCoord} />
              ))}
            </div>
          )}
        </div>

        <div className="mt-3.5 border-t border-line pt-2.5">
          {(() => {
            const longTermAndLive = plans.filter((p) => !p.id.startsWith('c:'))
            const shortCommitments = plans.filter((p) => p.id.startsWith('c:'))
            return (
              <div className="space-y-3">
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-faint">
                    <ListChecks className="h-3 w-3 text-lime" />
                    长期战略与即时待办
                  </div>
                  {longTermAndLive.length === 0 ? (
                    <span className="text-[11px] text-faint">暂无活跃计划</span>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {longTermAndLive.map((p) => (
                        <PlanCompactTile key={p.id} plan={p} />
                      ))}
                    </div>
                  )}
                </div>
                {shortCommitments.length > 0 && (
                  <div className="border-t border-line/60 pt-2">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.06em] text-sky-300/80">
                      <ListChecks className="h-3 w-3 text-sky-300" />
                      短期承诺（10T）
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {shortCommitments.map((p) => (
                        <PlanCompactTile key={p.id} plan={p} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })()}
        </div>
      </section>

      {/* Subtle indicator for Flame icon usage kept clean if religion active */}
      {religion?.can_choose_pantheon && (
        <div className="flex items-center gap-2 rounded-[12px] border border-[rgba(255,181,71,0.4)] bg-[rgba(255,181,71,0.06)] px-3.5 py-2 text-[11.5px] text-amber">
          <Flame className="h-3.5 w-3.5 shrink-0" />
          <span>当前回合可创立万神殿，小文将在思考中结合周边地形与官方信条库自动推荐。</span>
        </div>
      )}
    </div>
  )
}
