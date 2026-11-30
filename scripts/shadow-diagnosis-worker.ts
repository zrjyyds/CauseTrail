import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { readShadow } from '../src/multi-agent/shadow-diagnosis.js'
import { createOfflineDiagnosisRuntime, simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'
import { publishDiagnosisJson } from '../src/multi-agent/supervisor-diagnosis-preparation.js'

async function worker(directory: string, fixture: string) {
  if (!['NONE', 'MISSING', 'REFERENCE', 'VERIFIED', 'CROSS_RUN', 'BOUNDARY'].includes(fixture)) throw new Error('SHADOW_FIXTURE_REJECTED')
  const { input, manifest } = await readShadow(directory)
  await publishDiagnosisJson(directory, 'execution-claim.json', { shadowRunId: manifest.shadowRunId, inputDigest: input.inputDigest, retries: 0 })
  const answer = simulatedDiagnosisAnswer(input)
  if (fixture === 'REFERENCE') answer.firstFailure.evidenceReferences = ['invented-evidence']
  if (fixture === 'CROSS_RUN') answer.binding.runId = 'wrong-run'
  if (fixture === 'BOUNDARY') answer.firstFailure.code = 'UNOBSERVED_FAILURE'
  if (fixture === 'VERIFIED') (answer.conclusion as { status: string }).status = 'VERIFIED'
  const runtime = fixture === 'MISSING' ? null : await createOfflineDiagnosisRuntime(input, { answer })
  try {
    const diagnosis = runtime ? await new SupervisorPlanningService(runtime.runtime).diagnose(input) : null
    const result = { shadowRunId: manifest.shadowRunId, inputDigest: input.inputDigest, source: 'OFFLINE_SIMULATED_PROVIDER',
      codexBaseline: 'NOT_AVAILABLE', realModelRequests: 0, toolsExecuted: 0, repairsExecuted: 0, authority: 'NONE_READ_ONLY',
      simulatedPhysicalRequests: runtime?.stats.physicalRequests ?? 0, requestObservations: runtime?.stats.requests ?? [],
      deterministic: input.diagnostic, diagnosis, createdAt: new Date().toISOString() }
    await publishDiagnosisJson(directory, 'diagnosis.json', result)
    await publishDiagnosisJson(directory, 'seal.json', { manifestSha256: projectionHash(manifest), t0Sha256: manifest.t0Sha256,
      resultSha256: projectionHash(result), sealedAt: new Date().toISOString() })
  } finally { await runtime?.dispose() }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  worker(path.resolve(process.argv[2]), process.argv[3] ?? 'NONE').catch(() => { process.stderr.write('SHADOW_WORKER_REJECTED\n'); process.exitCode = 1 })
}
