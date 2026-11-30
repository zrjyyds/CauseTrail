import { randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, linkSync, unlinkSync, lstatSync } from 'node:fs'
import path from 'node:path'
import { captureIdentitySchema, captureManifestSchema, projectObservation, type CapturedEvent, type FailureSnapshot, type ProviderDiagnosticObservation } from './capture-records.js'
import { capturedSnapshotDetail } from './capture-view.js'
import { faultExecutionSchema, type FaultExecution, type VersionObservation } from './fault-context.js'
import { prepareFaultVersions, type FaultVersionSources } from './fault-version-capture.js'

function publish(directory: string, name: string, value: unknown) {
  const temporary = path.join(directory, `${name}.${randomUUID()}.tmp`)
  const descriptor = openSync(temporary, 'wx', 0o600)
  try { writeFileSync(descriptor, JSON.stringify(value, null, 2)); fsyncSync(descriptor) }
  finally { closeSync(descriptor) }
  try { linkSync(temporary, path.join(directory, name)) }
  finally { unlinkSync(temporary) }
}

export class DiagnosticCapture {
  readonly directory: string
  readonly manifest: FailureSnapshot['manifest']
  private readonly events: CapturedEvent[] = []
  private readonly seen = new Map<string, string>()
  private readonly requests = new Map<string, string>()
  private descriptor: number | undefined
  private finished = false
  private finalSnapshot: FailureSnapshot | undefined
  private duplicateEvents = 0
  private droppedEvents = 0
  private bindingValid = true
  private persistenceFailed = false
  private readonly exitHandler: (exitCode: number) => void
  private versionObservation: VersionObservation | undefined
  private readonly captureVersions: ReturnType<typeof prepareFaultVersions> | undefined

  constructor(outputsRoot: string, identity: { taskId: string; runId: string }, options: {
    mode: 'OFFLINE_SSE_FIXTURE' | 'LIVE_TEST_ONLY'; toolsExecuted?: number; fileMutations?: number; observeProcessExit?: boolean
    runKind?: 'STREAMING_COMPATIBILITY' | 'CODING_TRIAL'
    entryVersion?: 3
    execution?: FaultExecution
    versionSources?: FaultVersionSources
    versionScope?: FailureSnapshot['manifest']['versionScope']
  }) {
    const boundIdentity = captureIdentitySchema.parse(identity)
    const execution = options.execution ? faultExecutionSchema.parse(options.execution) : undefined
    if (options.versionScope && (!options.versionSources || options.versionScope.files.length !== options.versionSources.files.length
      || options.versionScope.files.some((file, index) => {
        const source = options.versionSources!.files[index]
        return file.id !== source.id || file.kind !== source.kind || file.relative !== source.relative
      }))) throw new Error('DIAGNOSTIC_VERSION_SCOPE_MISMATCH')
    this.captureVersions = options.versionSources ? prepareFaultVersions(options.versionSources) : undefined
    let current = path.resolve(outputsRoot)
    for (;;) {
      if (lstatSync(current).isSymbolicLink()) throw new Error('DIAGNOSTIC_ROOT_LINK_REJECTED')
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
    const captureId = `causetrail-diagnostic-run-${randomUUID().replaceAll('-', '')}`
    this.directory = path.join(path.resolve(outputsRoot), captureId)
    mkdirSync(this.directory)
    this.manifest = Object.freeze(captureManifestSchema.parse({ schemaVersion: 2, ...boundIdentity, captureId, mode: options.mode,
      ...(execution ? { execution } : {}),
      ...(options.versionScope ? { versionScope: options.versionScope } : {}),
      source: 'RESPONSES_PROVIDER_OBSERVER', startedAt: new Date().toISOString(), pid: process.pid,
      runKind: options.runKind ?? 'STREAMING_COMPATIBILITY',
      entryVersion: options.entryVersion ?? null,
      toolsExecuted: options.toolsExecuted ?? null, fileMutations: options.fileMutations ?? null }))
    publish(this.directory, 'manifest.json', this.manifest)
    this.descriptor = openSync(path.join(this.directory, 'events.jsonl'), 'wx', 0o600)
    this.exitHandler = exitCode => {
      if (!this.finished) {
        this.recordRunFailure('PROCESS_EXIT_WITHOUT_FINISH')
        this.finish('NOT_VERIFIED')
      }
      try { publish(this.directory, 'process-exit.json', { ...boundIdentity, pid: process.pid, exitCode, timestamp: new Date().toISOString(), source: 'NODE_EXIT_EVENT' }) }
      catch { this.failedPersistence() }
    }
    if (options.observeProcessExit !== false) process.once('exit', this.exitHandler)
  }

  private failedPersistence() {
    if (!this.persistenceFailed) { try { process.stderr.write('DIAGNOSTIC_PERSISTENCE_FAILED\n') } catch {} }
    this.persistenceFailed = true
  }

  readonly observe = (input: ProviderDiagnosticObservation): void => {
    if (this.finished) return
    let event: CapturedEvent
    try { event = projectObservation(input, this.events.length + 1) }
    catch { this.bindingValid = false; return }
    if (Object.keys(faultExecutionSchema.shape).some(key => event.execution?.[key as keyof FaultExecution] !== this.manifest.execution?.[key as keyof FaultExecution])) { this.bindingValid = false; return }
    if (event.taskId !== this.manifest.taskId || event.runId !== this.manifest.runId
      || event.providerId !== (event.role === 'SUPERVISOR' ? 'trial-supervisor' : 'trial-executor')
      || event.model !== (event.role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813')
      || event.requestId !== null && this.requests.get(event.role === 'SUPERVISOR' ? 'EXECUTOR' : 'SUPERVISOR') === event.requestId
      || event.requestId !== null && this.requests.has(event.role) && this.requests.get(event.role) !== event.requestId
      || event.requestId === null && event.stage === 'MODEL') { this.bindingValid = false; return }
    if (event.causeEventId !== null && !this.events.some(prior => prior.eventId === event.causeEventId && prior.taskId === event.taskId
      && prior.runId === event.runId && prior.role === event.role && prior.requestId === event.requestId && prior.code !== null)) { this.bindingValid = false; return }
    const comparison = JSON.stringify({ ...event, timestamp: null, ordinal: null })
    const prior = this.seen.get(event.eventId)
    if (prior !== undefined) {
      this.duplicateEvents++
      if (prior !== comparison) this.bindingValid = false
      return
    }
    const critical = event.phase === 'REQUEST_FAILED' || event.phase === 'RUN_FAILED' || event.phase === 'RESPONSE_VALIDATED'
      || event.phase === 'REQUEST_STARTED' || event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED' || event.phase === 'HTTP_RESPONSE' || event.phase === 'PROCESS_EXIT_WITHOUT_FINISH'
      || event.protocolType === 'TERMINAL_RESPONSE_STRUCTURE'
      || event.stage !== 'MODEL'
    if (this.events.length >= (critical ? 576 : 512)) { this.droppedEvents++; return }
    if (event.requestId !== null) this.requests.set(event.role, event.requestId)
    if (event.code !== null && !this.events.some(prior => prior.code !== null) && this.captureVersions) {
      this.versionObservation = this.captureVersions(event.eventId, event.timestamp)
    }
    this.seen.set(event.eventId, comparison)
    this.events.push(event)
    try {
      if (this.descriptor === undefined) throw new Error('DIAGNOSTIC_JOURNAL_CLOSED')
      writeFileSync(this.descriptor, JSON.stringify(event) + '\n'); fsyncSync(this.descriptor)
    } catch { this.failedPersistence() }
  }

  finish(outcome: FailureSnapshot['outcome']): { persisted: boolean; snapshot: FailureSnapshot } {
    if (this.finalSnapshot) return { persisted: !this.persistenceFailed, snapshot: structuredClone(this.finalSnapshot) }
    if (outcome === 'SUCCEEDED' && (!this.events.some(event => event.phase === 'RESPONSE_VALIDATED' || event.controlType === 'TASK_COMPLETED')
      || this.events.some(event => event.code !== null))) outcome = 'NOT_VERIFIED'
    if (outcome === 'FAILED' && !this.events.some(event => event.code !== null)) this.recordRunFailure('RUN_FAILED')
    const snapshot: FailureSnapshot = { manifest: this.manifest, outcome, endedAt: new Date().toISOString(), bindingValid: this.bindingValid,
      ...(this.versionObservation ? { versionObservation: this.versionObservation } : {}),
      integrity: outcome === 'NOT_VERIFIED' || !this.bindingValid || this.droppedEvents > 0 || this.persistenceFailed ? 'PARTIAL' : 'COMPLETE',
      droppedEvents: this.droppedEvents, duplicateEvents: this.duplicateEvents, persistenceFailed: this.persistenceFailed, events: [...this.events] }
    this.finished = true
    try {
      if (this.descriptor !== undefined) { closeSync(this.descriptor); this.descriptor = undefined }
      publish(this.directory, 'observation.json', snapshot)
      const detail = capturedSnapshotDetail(snapshot)
      publish(this.directory, 'diagnosis.json', detail.diagnostic)
    } catch {
      this.failedPersistence()
      snapshot.persistenceFailed = true
      snapshot.integrity = 'PARTIAL'
      try { publish(this.directory, 'persistence-failure.json', { code: 'DIAGNOSTIC_PERSISTENCE_FAILED' }) } catch {}
    }
    this.finalSnapshot = structuredClone(snapshot)
    return { persisted: !this.persistenceFailed, snapshot: structuredClone(snapshot) }
  }

  private recordRunFailure(code: 'RUN_FAILED' | 'PROCESS_EXIT_WITHOUT_FINISH') {
    const prior = this.events.at(-1)
    if (prior) this.observe({ taskId: prior.taskId, runId: prior.runId, requestId: prior.requestId, role: prior.role,
      ...(prior.execution ? { execution: prior.execution } : {}),
      providerId: prior.providerId, model: prior.model, eventId: `${this.manifest.captureId}:${code}`, phase: code, code })
  }

  detachExitObserver() { process.off('exit', this.exitHandler) }
}
