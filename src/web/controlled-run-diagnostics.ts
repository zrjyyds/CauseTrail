import { randomUUID } from 'node:crypto'
import { DiagnosticCapture } from './diagnostic-capture.js'
import { captureIdentitySchema, type FailureSnapshot, type ProviderDiagnosticObservation } from './capture-records.js'
import type { RunDiagnosticObserver } from '../runtime/provider/diagnostic-observation.js'
import type { FaultExecution } from './fault-context.js'
import type { FaultVersionSources } from './fault-version-capture.js'

type Identity = { taskId: string; runId: string }
export class ControlledRunDiagnostics {
  capture: DiagnosticCapture | undefined
  private identity: Identity | undefined
  private unavailable = false
  private finished = false
  private readonly requests = new Map<'SUPERVISOR' | 'EXECUTOR', string>()
  private readonly prefix = randomUUID()
  private sequence = 0
  constructor(private readonly options: { outputsRoot: string; mode: 'OFFLINE_SSE_FIXTURE' | 'LIVE_TEST_ONLY';
    execution?: FaultExecution; versionSources?: FaultVersionSources;
    identity?: Identity; runKind?: 'STREAMING_COMPATIBILITY' | 'CODING_TRIAL'; noTools?: boolean; observeProcessExit?: boolean }) {
    if (options.identity) this.ensure(options.identity)
  }
  private warn() {
    this.unavailable = true
    try { process.stderr.write('DIAGNOSTIC_PERSISTENCE_FAILED\n') } catch {}
  }
  private ensure(identity: Identity) {
    if (this.unavailable || this.capture) return
    try {
      this.identity = captureIdentitySchema.parse(identity)
      this.capture = new DiagnosticCapture(this.options.outputsRoot, this.identity, { mode: this.options.mode, runKind: this.options.runKind,
        execution: this.options.execution, versionSources: this.options.versionSources,
        entryVersion: 3,
        observeProcessExit: this.options.observeProcessExit,
        ...(this.options.noTools ? { toolsExecuted: 0, fileMutations: 0 } : {}) })
    } catch { this.warn() }
  }
  readonly observer: RunDiagnosticObserver = {
    provider: event => {
      this.ensure(event)
      if (event.requestId !== null) this.requests.set(event.role, event.requestId)
      this.capture?.observe(event)
    },
    control: (identity, event) => {
      this.ensure(identity)
      const detail = event.detail && typeof event.detail === 'object' ? event.detail as Record<string, unknown> : {}
      const kind = event.kind
      if (kind === 'TRIAL_PROVIDER_STATE') return
      if (kind === 'CANDIDATE_VALIDATION_REJECTED') {
        this.record({ stage: 'CANDIDATE', phase: 'STAGE_REJECTED', role: 'EXECUTOR', code: typeof detail.code === 'string' ? detail.code : 'CANDIDATE_REJECTED' }, identity)
        return
      }
      const role = ['CANDIDATE_REVIEW_WAITING', 'HUMAN_CANDIDATE_APPROVED'].includes(kind) ? 'EXECUTOR' : 'SUPERVISOR'
      if (kind === 'SUPERVISOR_PLANNING_OUTCOME') {
        this.record({ stage: 'PLAN', role, phase: detail.successful === false ? 'STAGE_REJECTED' : 'STAGE_OBSERVED',
          ...(detail.successful === false ? { code: typeof detail.code === 'string' ? detail.code : 'UNCLASSIFIED_FAILURE' } : {}),
          controlType: kind }, identity)
      } else if (kind === 'NOT_COMPLETED') {
        this.record({ stage: 'ENTRY', role, phase: 'STAGE_REJECTED', code: typeof detail.reason === 'string' ? detail.reason : 'UNCLASSIFIED_FAILURE', controlType: kind }, identity)
      } else {
        const controlType = (['API_AUTHORIZATION_VALIDATED', 'SUPERVISOR_PLAN_VALIDATED', 'CANDIDATE_REVIEW_WAITING', 'HUMAN_CANDIDATE_APPROVED',
          'CODING_AUTHORIZATION_SIGNED', 'TASK_COMPLETED'] as const).find(value => value === kind)
        if (controlType) this.record({ stage: kind.startsWith('SUPERVISOR') ? 'PLAN' : kind.startsWith('CANDIDATE') ? 'CANDIDATE' : 'ENTRY',
          role, phase: 'STAGE_OBSERVED', controlType }, identity)
      }
    },
  }
  record(input: Pick<ProviderDiagnosticObservation, 'stage' | 'phase' | 'code' | 'controlType' | 'accountedRequests'> & { role?: 'SUPERVISOR' | 'EXECUTOR'; causeEventId?: string }, identity = this.identity) {
    if (this.finished || !identity) return
    this.ensure(identity)
    const role = input.role ?? 'SUPERVISOR'
    this.capture?.observe({ ...identity, ...input, eventId: `entry-${this.prefix}:${++this.sequence}`, requestId: this.requests.get(role) ?? null,
      ...(this.options.execution ? { execution: this.options.execution } : {}),
      role, providerId: role === 'SUPERVISOR' ? 'trial-supervisor' : 'trial-executor', model: role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813' })
  }
  finish(outcome: FailureSnapshot['outcome'], identity?: Identity) {
    if (identity) this.ensure(identity)
    const result = this.capture?.finish(outcome)
    this.finished = true
    return { available: !this.unavailable && result?.persisted === true, directory: this.capture?.directory ?? null }
  }
}
