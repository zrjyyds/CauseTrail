import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { prepareSupervisorDiagnosis } from '../src/multi-agent/supervisor-diagnosis-preparation.js'
import { executePreparedDiagnosis } from '../src/multi-agent/supervisor-diagnosis-live-runtime.js'

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const rag = args[0] === '--mode' && args[1] === 'PREPARE' && args.length === 6 && args[4] === '--sample' && args[5] === 'RAG_A1'
    if (args[0] !== '--mode' || !['PREPARE', 'PRECHECK', 'LIVE'].includes(args[1]) || args[2] !== '--preparation' || !args[3]
      || !rag && args.length !== (args[1] === 'LIVE' ? 6 : 4) || args[1] === 'LIVE' && args[4] !== '--approve-digest') throw new Error('DIAGNOSIS_ARGUMENTS_REJECTED')
    const directory = path.resolve(args[3])
    if (args[1] === 'PREPARE') {
      const manifest = await prepareSupervisorDiagnosis(directory, rag ? 'RAG_A1' : 'CODING')
      console.log(JSON.stringify({ status: 'PREPARED_NOT_AUTHORIZED', taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
        frozenDigest: manifest.frozenDigest, inputDigest: manifest.inputDigest, realModelRequests: 0 }))
    } else {
      const outcome = await executePreparedDiagnosis(directory, args[1] === 'LIVE' ? { mode: 'LIVE', approveDigest: args[5] } : { mode: 'PRECHECK' })
      process.once('exit', exitCode => {
        try { writeFileSync(path.join(outcome.directory, 'node-exit.json'), JSON.stringify({ exitCode, source: 'NODE_PROCESS_EXIT_EVENT',
          status: outcome.status, resultDirectory: path.basename(outcome.directory) }), { flag: 'wx' }) }
        catch { process.stderr.write('DIAGNOSIS_NODE_EXIT_EVIDENCE_UNAVAILABLE\n') }
      })
      console.log(JSON.stringify({ status: outcome.status, directory: outcome.directory, realModelRequests: outcome.record?.state.realModelRequests ?? 'SEE_FAILURE_EVIDENCE' }))
      if (!outcome.status.startsWith('PASS_')) process.exitCode = 1
    }
  } catch { console.error('DIAGNOSIS_PREPARATION_OR_EXECUTION_REJECTED_NO_RETRY'); process.exitCode = 1 }
}
