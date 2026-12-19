import { queryAll } from '../db.js'
import { gameOutcome, type TerminalResult } from '../domain/cityHealth.js'

interface Sample {
  save: string
  features: number[]
  won: 0 | 1
}

export interface WinPredictionReadiness {
  verifiedGames:number
  independentSaves:number
  wins:number
  losses:number
  ready:boolean
}

export async function winPredictionReadiness():Promise<WinPredictionReadiness> {
  const rows=await queryAll<{save_identity:string;terminal_json:TerminalResult|null}>(
    `SELECT save_identity,terminal_json FROM matches WHERE status='completed' AND terminal_json IS NOT NULL`)
  const verified=rows.filter(r=>gameOutcome(r.terminal_json??undefined)!=null)
  const saves=new Set(verified.map(r=>r.save_identity).filter(Boolean))
  const wins=verified.filter(r=>gameOutcome(r.terminal_json??undefined)==='won').length
  return {verifiedGames:verified.length,independentSaves:saves.size,wins,losses:verified.length-wins,
    ready:saves.size>=30&&wins>=10&&verified.length-wins>=10}
}

function sigmoid(x:number) {return 1/(1+Math.exp(-Math.max(-30,Math.min(30,x))))}

/** One fixed checkpoint per run. No opening can appear in both fitting and validation. */
export function trainWinPrediction(samples:Sample[]) {
  const saves=[...new Set(samples.map(s=>s.save).filter(Boolean))].sort()
  if(saves.length<30)return {status:'insufficient' as const,independentSaves:saves.length}
  const validationKeys=new Set(saves.filter((_,i)=>i%5===0))
  const train=samples.filter(s=>s.save&&!validationKeys.has(s.save))
  const test=samples.filter(s=>validationKeys.has(s.save))
  const sufficient=(rows:Sample[])=>rows.some(r=>r.won===1)&&rows.some(r=>r.won===0)
  if(!sufficient(train)||!sufficient(test))return {status:'insufficient' as const,independentSaves:saves.length}
  const size=train[0].features.length
  if (!size||samples.some(s=>s.features.length!==size||s.features.some(v=>!Number.isFinite(v)))) {
    return {status:'insufficient' as const,independentSaves:saves.length}
  }
  const mean=Array.from({length:size},(_,i)=>train.reduce((n,s)=>n+s.features[i],0)/train.length)
  const scale=mean.map((m,i)=>Math.max(1e-6,Math.sqrt(train.reduce((n,s)=>n+(s.features[i]-m)**2,0)/train.length)))
  const transform=(features:number[])=>[1,...features.map((v,i)=>(v-mean[i])/scale[i])]
  const weights=Array(size+1).fill(0) as number[]
  const frequency=new Map<string,number>()
  for(const s of train)frequency.set(s.save,(frequency.get(s.save)??0)+1)
  // Weight each opening equally, including repeated runs on the same opening.
  for(let iter=0;iter<400;iter++){
    const gradient=weights.map((v,i)=>i===0?0:v*0.02)
    for(const s of train){
      const x=transform(s.features)
      const error=sigmoid(x.reduce((n,v,i)=>n+v*weights[i],0))-s.won
      for(let i=0;i<x.length;i++)gradient[i]+=error*x[i]/(frequency.get(s.save)!*frequency.size)
    }
    for(let i=0;i<weights.length;i++)weights[i]-=0.12*gradient[i]
  }
  const prior=train.reduce((n,s)=>n+s.won/frequency.get(s.save)!,0)/frequency.size
  const scores=new Map<string,{model:number;prior:number;n:number}>()
  for(const s of test){
    const v=sigmoid(transform(s.features).reduce((n,x,i)=>n+x*weights[i],0))
    const item=scores.get(s.save)??{model:0,prior:0,n:0}
    item.model+=(v-s.won)**2;item.prior+=(prior-s.won)**2;item.n++
    scores.set(s.save,item)
  }
  const brier=[...scores.values()].reduce((n,s)=>n+s.model/s.n,0)/scores.size
  const baselineBrier=[...scores.values()].reduce((n,s)=>n+s.prior/s.n,0)/scores.size
  // An experimental predictor must at least outperform a constant prior on held-out openings.
  return {status:brier<baselineBrier?'validated' as const:'not_validated' as const,
    independentSaves:saves.length,trainSaves:frequency.size,validationSaves:scores.size,brier,baselineBrier,
    model:brier<baselineBrier?{mean,scale,weights}:null}
}

export async function evaluateWinPrediction(checkpoint=50) {
  const rows=await queryAll<{save_identity:string;terminal_json:TerminalResult; cohort:string;
    cities:number;population:number;science:number|null;culture:number|null;production:number|null;
    gold:number|null;income:number|null;faith:number|null;military:number|null}>(
    `SELECT m.save_identity,m.terminal_json,
      concat_ws('/',m.ruleset,m.leader,m.difficulty,m.game_speed,c.victory_goal) cohort,
      jsonb_array_length(t.cities_json) cities,
      COALESCE((SELECT sum((city->>'population')::int) FROM jsonb_array_elements(t.cities_json) city),0)::int population,
      (t.resources_json->>'science_per_turn')::real science,(t.resources_json->>'culture_per_turn')::real culture,
      (SELECT sum((city->>'production')::real) FROM jsonb_array_elements(t.cities_json) city)::real production,
      (t.resources_json->>'gold')::real gold,(t.resources_json->>'gold_per_turn')::real income,
      (t.resources_json->>'faith_per_turn')::real faith,(t.resources_json->>'military_strength')::real military
     FROM matches m JOIN match_configs c ON c.match_id=m.id JOIN match_turns t ON t.match_id=m.id
     WHERE m.status='completed' AND m.terminal_json IS NOT NULL AND m.save_identity<>'' AND t.turn_number=$1`,[checkpoint])
  const cohorts=new Map<string,Sample[]>()
  for(const r of rows){
    const outcome=gameOutcome(r.terminal_json)
    const features=[r.cities,r.population,r.science,r.culture,r.production,r.gold,r.income,r.faith,r.military]
    if(!outcome||!features.every((v):v is number=>typeof v==='number'&&Number.isFinite(v)))continue
    const samples=cohorts.get(r.cohort)??[]
    samples.push({save:r.save_identity,features,won:outcome==='won'?1:0})
    cohorts.set(r.cohort,samples)
  }
  return {checkpoint,readiness:await winPredictionReadiness(),
    cohorts:[...cohorts].map(([cohort,samples])=>({cohort,...trainWinPrediction(samples)}))}
}
