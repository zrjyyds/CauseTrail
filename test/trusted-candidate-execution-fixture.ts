import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createTrustedCandidateExecution, type CandidateExecutionDispatch, type CandidateExecutionLaunch } from '../src/multi-agent/trusted-candidate-execution.js'
import type { CommandExecutionResult } from '../src/execution/types.js'

export const OFFLINE_CANDIDATE_SID = 'S-1-5-21-1-2-3-9999'
export function offlineCandidateExecution(root: string, configure?: (launched: CandidateExecutionLaunch) => CandidateExecutionLaunch,
  signal?: AbortSignal) {
  const dispatches: CandidateExecutionDispatch[] = []
  const state = { starts: 0, cleanups: 0, confirmations: 0 }
  const adapter = createTrustedCandidateExecution({ program: process.execPath,
    programSha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), workspaceRoot: root,
    expectedSid: OFFLINE_CANDIDATE_SID, forbiddenSids: ['S-1-5-21-1-2-3-1033'], proof: 'OFFLINE_MOCK', signal,
    launch: async dispatch => {
      dispatches.push(dispatch)
      const result: CommandExecutionResult = { backend: 'host', exitCode: 0, stdout: 'OFFLINE_MOCK_NO_CANDIDATE_EXECUTION', stderr: '',
        stdoutBytes: 35, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: false,
        durationMs: 1, cleanupStatus: 'success' }
      const launched: CandidateExecutionLaunch = {
        observation: { proof: 'OFFLINE_MOCK', requestDigest: dispatch.requestDigest, bindingDigest: dispatch.bindingDigest,
          pid: 4242, createdAt: '2026-10-24T00:00:00Z', sid: OFFLINE_CANDIDATE_SID, elevated: false, integrity: 'Medium', assetsVerified: true },
        process: { token: { pid: 4242, sid: OFFLINE_CANDIDATE_SID, elevated: false },
          start: async () => { state.starts++ },
          exited: Promise.resolve({ pid: 4242, exitCode: 0, terminated: true, cause: 'NATURAL' }),
          cleanup: async () => { state.cleanups++; return { pid: 4242, terminated: true, forced: false } } },
        result: Promise.resolve(result),
        confirmCleanup: async () => { state.confirmations++; return { handlesClosed: true, descendantsRemaining: 0 } },
      }
      return configure ? configure(launched) : launched
    } })
  return { adapter, state, dispatches }
}
