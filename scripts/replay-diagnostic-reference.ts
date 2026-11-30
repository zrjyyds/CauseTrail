import { writeFile } from 'node:fs/promises'
import { HistoryStore } from '../src/web/history-store.js'
import { parseReferenceInput, referenceHash, replayReferenceInput } from '../src/web/diagnostic-reference-input.js'
import path from 'node:path'

async function replay(args: string[]) {
  if (args.length !== 2 || !args.every(path.isAbsolute)) throw new Error('T0_AND_NEW_OUTPUT_REQUIRED')
  const raw = await new HistoryStore(path.dirname(args[0]), '').readText(path.dirname(args[0]), path.basename(args[0]))
  const input = parseReferenceInput(JSON.parse(raw))
  const result = replayReferenceInput(input)
  await writeFile(args[1], JSON.stringify({ schemaVersion: 1, caseId: input.caseId, taskId: input.summary.taskId, runId: input.summary.runId,
    t0Sha256: referenceHash(raw), scope: 'TASK_RUN_DIAGNOSIS_ROLE_SCOPED_COMPARISON', ...result }, null, 2), { flag: 'wx' })
}
await replay(process.argv.slice(2)).catch(() => { console.error('REFERENCE_T0_REPLAY_REJECTED'); process.exitCode = 1 })
