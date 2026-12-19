import {pool} from '../db.js'
import {evaluateWinPrediction} from '../learning/winPrediction.js'

try {
  const checkpoint=Number(process.argv[2]??50)
  if(!Number.isSafeInteger(checkpoint)||checkpoint<1)throw new Error('检查点必须为正整数')
  console.log(JSON.stringify(await evaluateWinPrediction(checkpoint),null,2))
} catch (err) {
  if ((err as { code?: string })?.code === '42703') {
    console.error('数据库尚未完成 v0.0.2 结构迁移（缺少 matches.terminal_json）。请先重启小文服务端或执行 schema.sql 后再运行。')
    process.exitCode = 1
  } else {
    throw err
  }
} finally {await pool.end()}
