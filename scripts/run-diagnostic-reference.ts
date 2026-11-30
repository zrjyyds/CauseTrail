import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { HistoryStore } from '../src/web/history-store.js'
import { prepareReferenceBundle, runReferenceComparison } from '../src/web/diagnostic-reference.js'

const store = new HistoryStore('D:/MiniCode/minicode-reproduction/outputs', 'C:/MiniCodeValidatorE2ETest/controller')
async function cli(args: string[]) {
  if (args.length === 2 && args[0] === '--prepare') {
    const cases = await prepareReferenceBundle(path.resolve(args[1]), store)
    console.log(JSON.stringify({ status: 'PREPARED', cases: cases.length, realModelRequests: 0 }))
  } else if (args.length === 3 && args[0] === '--compare') {
    const report = await runReferenceComparison(path.resolve(args[1]), path.resolve(args[2]), store)
    console.log(JSON.stringify({ status: 'COMPARISON_COMPLETED', cases: report.results.length, failedChecks: report.results.reduce((sum, result) => sum + result.failed, 0), realModelRequests: 0 }))
  } else throw new Error('EXPLICIT_OFFLINE_MODE_REQUIRED')
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cli(process.argv.slice(2)).catch(() => { console.error('REFERENCE_OFFLINE_OPERATION_REJECTED'); process.exitCode = 1 })
}
