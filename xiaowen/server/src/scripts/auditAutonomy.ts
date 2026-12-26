import { pool } from '../db.js'
import { auditGame } from '../autonomy/audit.js'
try {
  if (process.argv.length !== 3) throw new Error('用法 npm run audit:autonomy -- <自主开发局或练习局编号>')
  const report = await auditGame(process.argv[2])
  console.log(JSON.stringify(report, null, 2))
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
} finally {
  await pool.end()
}
