import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectTokenBudgetJournal } from '../src/multi-agent/trial-token-budget.js'
import { projectFormalRunReport } from '../src/web/formal-run-metrics.js'

export async function readRunMetrics(args: string[]) {
  const [mode, file, taskId, runId] = args
  if (!['--report', '--journal'].includes(mode) || !file || !path.isAbsolute(file)) throw new Error('USE --report ABSOLUTE_FILE OR --journal ABSOLUTE_FILE TASK_ID RUN_ID')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) throw new Error('METRICS_FILE_REJECTED')
  const text = await readFile(file, 'utf8')
  if (mode === '--report') {
    const detail = projectFormalRunReport(JSON.parse(text), path.basename(file))
    return { summary: detail.summary, metrics: detail.evidence, authority: 'READ_ONLY_NOT_ACCEPTANCE' }
  }
  if (!taskId || !runId) throw new Error('JOURNAL_TASK_RUN_REQUIRED')
  const inspected = inspectTokenBudgetJournal(text, taskId, runId), state = inspected.state
  return { taskId, runId, integrity: inspected.integrity, status: state.status, resume: inspected.resume,
    clockGap: inspected.clockGap, uncertainRequests: inspected.uncertainRequests, limits: state.limits,
    requests: state.requests.length, activeExecutionDurationMs: state.activeExecutionDurationMs,
    humanApprovalWaitDurationMs: state.humanApprovalWaitDurationMs, totalWallClockDurationMs: state.totalWallClockDurationMs,
    latestTrustedResumePoint: state.resumePoint, pendingExtension: state.pending, firstError: state.firstError,
    lastEventDigest: inspected.lastEventDigest, authority: 'READ_ONLY_NOT_RESUME_AUTHORIZATION' }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await readRunMetrics(process.argv.slice(2)), null, 2))
}
