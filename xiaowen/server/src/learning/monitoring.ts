import type { Frame, Step } from './policy.js'

export const MONITOR_DOMAINS = ['cities','victory','military','economy','technology','diplomacy'] as const
export type MonitorDomain = typeof MONITOR_DOMAINS[number]

export interface Commitment {
  action_code: string
  parameters: Record<string, string | number>
  due_turn: number
}

const actionRequirements: Record<string, string[]> = {
  found_city:['unit_id'],set_production:['city_id','item'],purchase_item:['city_id','item'],
  research:['item'],civic:['item'],build_improvement:['unit_id','item'],rush_wonder:['unit_id'],
  trade_route:['unit_id','x','y'],upgrade_unit:['unit_id'],send_envoy:['target_player'],
  change_government:['item'],appoint_governor:['item'],
}

export function parseCommitments(raw: unknown, turn: number): Commitment[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0,4).flatMap(item => {
    const p=item?.parameters
    const code=item?.action_code
    const due=item?.due_turn
    const required=typeof code==='string' ? actionRequirements[code] : undefined
    if (!required || !Number.isInteger(due) || due<=turn || due>turn+10 || !p || typeof p!=='object') return []
    if (required.some(key=>typeof p[key]!=='string' && typeof p[key]!=='number')) return []
    return [{action_code:code,due_turn:due,parameters:Object.fromEntries(required.map(key=>[key,p[key]]))}]
  })
}

export function parseMonitored(raw:unknown):MonitorDomain[] {
  if(!Array.isArray(raw))return []
  return MONITOR_DOMAINS.filter(domain=>raw.includes(domain))
}

function matches(step:Step, commitment:Commitment) {
  return step.status==='confirmed' && step.action_code===commitment.action_code &&
    Object.entries(commitment.parameters).every(([k,v])=>String(step.parameters[k])===String(v))
}

/** Actual confirmed actions are compared to commitments made before their deadline. */
export function monitoringReport(rows:Frame[]) {
  const observed=new Map<string,{turn:number;session:string;available:Set<MonitorDomain>;reported:Set<MonitorDomain>}>()
  const opportunities:Array<{frame:Frame;commitment:Commitment}>=[]
  const lastOpportunity=new Map<string,Commitment>()
  for(const frame of rows) {
    if(!frame.id)continue
    const w=frame.world
    const key=JSON.stringify([w.session,w.turn])
    const available:MonitorDomain[]=[]
    if(Object.values(w.cities).some(c=>c.housing!=null&&c.amenities_needed!=null))available.push('cities')
    if(w.victoryProgress&&Object.values(w.victoryProgress).some(p=>Object.keys(p).length))available.push('victory')
    if(w.combatObserved)available.push('military')
    if(w.economy)available.push('economy')
    if(w.availableResearch.length||w.research)available.push('technology')
    if(w.metCivs.length||w.cityStates.length)available.push('diplomacy')
    const observation=observed.get(key)??{turn:w.turn,session:w.session,available:new Set(),reported:new Set()}
    available.forEach(d=>observation.available.add(d))
    // The model is explicitly asked what it checked. This is self-reported coverage, not a tool query.
    frame.monitoredDomains?.filter(d=>available.includes(d)).forEach(d=>observation.reported.add(d))
    observed.set(key,observation)
    for(const commitment of frame.commitments??[]) {
      const id=JSON.stringify([w.session,commitment.action_code,commitment.parameters])
      const prior=lastOpportunity.get(id)
      if (!prior || prior.due_turn < w.turn) {
        opportunities.push({frame,commitment})
        lastOpportunity.set(id,commitment)
      }
    }
  }
  const commitments = opportunities.map(({frame,commitment})=>{
    const branch=rows.slice(rows.indexOf(frame)).filter(r=>r.world.session===frame.world.session&&r.world.turn>=frame.world.turn)
    const fulfilled=branch.some(r=>r.world.turn<=commitment.due_turn&&
      r.submitted.some(s=>matches(s,commitment)))
    const latest=Math.max(frame.world.turn,...branch.map(r=>r.world.turn))
    return {...commitment,turn:frame.world.turn,status:fulfilled?'fulfilled':latest>commitment.due_turn?'overdue':'pending'}
  })
  const domains=MONITOR_DOMAINS.map(domain=>({
    domain,available:Array.from(observed.values()).filter(o=>o.available.has(domain)).length,
    reported:Array.from(observed.values()).filter(o=>o.reported.has(domain)).length,
  }))
  const fulfilled=commitments.filter(c=>c.status==='fulfilled').length
  const overdue=commitments.filter(c=>c.status==='overdue').length
  return {domains,commitments,fulfilled,overdue,pending:commitments.length-fulfilled-overdue,
    fulfillmentRate:fulfilled+overdue ? fulfilled/(fulfilled+overdue) : null}
}
