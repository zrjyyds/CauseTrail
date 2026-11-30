import type { AgentRuntime } from '../runtime/agent-runtime.js'
import type { DiagnosisTurnInput } from './supervisor-diagnosis-contract.js'
import type { OpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'

type Session = { taskId: string; runId: string; inputDigest: string; diagnosisId: string; mode: 'LIVE' | 'MOCK_PRECHECK'; provider: OpenAIResponsesProvider }
const sessions = new WeakMap<AgentRuntime, Readonly<Session>>()
export function bindDiagnosisSession(runtime: AgentRuntime, session: Session) {
  if (sessions.has(runtime)) throw new Error('DIAGNOSIS_SESSION_ALREADY_BOUND')
  sessions.set(runtime, Object.freeze({ ...session }))
}
export function diagnosisSession(runtime: AgentRuntime, input: DiagnosisTurnInput) {
  const session = sessions.get(runtime)
  return session && session.taskId === runtime.context.run.task_id && session.runId === runtime.context.run.run_id
    && session.inputDigest === input.inputDigest && session.diagnosisId === input.payload.diagnosisId ? session : undefined
}
