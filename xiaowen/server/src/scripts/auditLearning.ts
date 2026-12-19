// Read-only diagnostics. Run with node --import tsx src/scripts/auditLearning.ts
import { readFileSync } from 'node:fs'
import { pool, queryAll } from '../db.js'
import { evaluateTimeline } from '../learning/evaluator.js'
import { frames } from '../learning/review.js'

async function audit() {
  const sql = readFileSync(new URL('../../sql/learning-audit.sql', import.meta.url), 'utf8')
  const results = await pool.query(sql)
  for (const result of Array.isArray(results) ? results : [results]) {
    if (result.rows.length) console.table(result.rows)
  }

  // Reuse the production frame loader. These SELECTs run after the SQL snapshot.
  // Compare only the same plans with both stored and replayed T+15 evaluations.
  const matches = await queryAll<{ id: string }>(
    "SELECT id FROM matches WHERE id LIKE 'match-live-%' ORDER BY started_at, id",
  )
  const samples: number[][] = []
  let changed = 0
  for (const match of matches) {
    const stored = await queryAll<{ plan_id: string; overall_score: number }>(
      'SELECT plan_id, overall_score FROM turn_evaluations WHERE match_id = $1 AND horizon_settled = 15',
      [match.id],
    )
    if (!stored.length) continue
    const scores = new Map(stored.map((s) => [s.plan_id, Number(s.overall_score)]))
    const rows = await frames(match.id)
    const full = evaluateTimeline(rows)
    // Recompute once per prefix and reuse it for every phase of the same turn.
    const prefixes = new Map<number, { end: number; scores: Map<string, number> }>()
    for (const [i, ev] of full.entries()) {
      if (ev.horizonSettled !== 15 || !scores.has(ev.planId)) continue
      const shorter = [1, 5].map((h) => {
        let end = i + 1
        while (end < rows.length && rows[end].world.turn <= ev.turn + h) end++
        if (end === rows.length) return undefined
        if (prefixes.get(h)?.end !== end) {
          const prefix = evaluateTimeline(rows.slice(0, end))
          const scores = new Map(prefix.filter((p) => p.horizonSettled === h).map((p) => [p.planId, p.overallScore]))
          prefixes.set(h, { end, scores })
        }
        return prefixes.get(h)?.scores.get(ev.planId)
      })
      if (shorter[0] == null || shorter[1] == null) continue
      samples.push([shorter[0], shorter[1], ev.overallScore])
      if (ev.overallScore !== scores.get(ev.planId)) changed++
    }
  }
  console.table([1, 5, 15].map((horizon, i) => ({
    horizon, plans: samples.length,
    mean: samples.length ? (samples.reduce((n, s) => n + s[i], 0) / samples.length).toFixed(2) : null,
    perfect: samples.filter((s) => s[i] === 100).length,
    high: samples.filter((s) => s[i] >= 85).length,
  })))
  console.log({ changedAt15: changed, highAt1Below85At15: samples.filter(([a, , b]) => a >= 85 && b < 85).length })
}

try {
  await audit()
} finally {
  await pool.end()
}
