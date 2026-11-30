import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HistoryStore } from '../src/web/history-store.js'
import { referenceHash, referenceIds } from '../src/web/diagnostic-reference-input.js'
import { freezeDiagnosisInput } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { createOfflineDiagnosisRuntime, simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'

export async function replaySupervisorDiagnosis(bundle: string, directory: string, webSample = false) {
  await mkdir(directory)
  const store = new HistoryStore(bundle, '')
  const cases = []
  for (const caseId of referenceIds) {
    const raw = await store.readText(bundle, `t0/${caseId}.json`)
    const input = freezeDiagnosisInput(JSON.parse(raw))
    const answer = simulatedDiagnosisAnswer(input)
    if (webSample && input.payload.applicable) {
      answer.conclusion.status = 'HYPOTHESES'
      answer.hypotheses = [{ id: 'candidate-contract-inputs', description: 'The rejection-boundary inputs may be inconsistent with the accepted result contract.', status: 'HYPOTHESIS',
        supportingEvidence: [input.payload.evidence[0].id], opposingEvidence: input.payload.evidence.slice(1, 2).map(entry => entry.id),
        missingEvidence: ['Original inputs at the rejection boundary and an independent causal review.'],
        verification: 'Compare the boundary inputs and the acceptance contract under a separately authorized evidence review.' }]
      answer.repairDirections = [{ hypothesisId: 'candidate-contract-inputs', prerequisite: 'Only after an independent review confirms this hypothesis.',
        suggestion: 'Review the narrow input binding contract; no change has been executed.', executionStatus: 'NOT_RUN' }]
    }
    const fixture = await createOfflineDiagnosisRuntime(input, { answer })
    try {
      await writeFile(path.join(directory, `${caseId}-input.json`), JSON.stringify({ inputDigest: input.inputDigest, payload: input.payload, t0Sha256: referenceHash(raw) }, null, 2), { flag: 'wx' })
      const result = await new SupervisorPlanningService(fixture.runtime).diagnose(input)
      const record = { caseId, taskId: input.payload.taskId, runId: input.payload.runId, diagnosisId: input.payload.diagnosisId, inputDigest: input.inputDigest,
        mode: 'OFFLINE_SIMULATED_PROVIDER_NO_NETWORK', realModelRequests: 0, simulatedPhysicalRequests: fixture.stats.physicalRequests,
        requestObservations: fixture.stats.requests, droppedObservations: fixture.stats.droppedObservations,
        evidenceIntegrity: fixture.stats.droppedObservations ? 'PARTIAL' : 'COMPLETE', fixturePurpose: webSample ? 'WEB_DISPLAY_CONTRACT_SAMPLE_NOT_CAUSAL_REFERENCE' : 'OFFLINE_CONTRACT', result }
      await writeFile(path.join(directory, `${caseId}-result.json`), JSON.stringify(record, null, 2), { flag: 'wx' })
      cases.push({ caseId, status: fixture.stats.droppedObservations ? 'EVIDENCE_INCOMPLETE' : result.ok ? result.status : 'REJECTED', code: result.code, simulatedPhysicalRequests: fixture.stats.physicalRequests })
    } finally { await fixture.dispose() }
  }
  const summary = { status: cases.every(entry => entry.status === 'PASS_OFFLINE_CONTRACT' || entry.status === 'NOT_APPLICABLE') ? 'PASS_OFFLINE_CONTRACT' : 'REJECTED',
    casePolicy: 'KNOWN_CASE_NOT_BLIND', realModelRequests: 0, shadowLiveDiagnosis: 'NOT_EXECUTED', rootAccuracy: 'NOT_SCORABLE', rootAccuracyDenominator: 0,
    authority: 'NONE_READ_ONLY', cases }
  await writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' })
  return summary
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length !== 3 || !['--offline', '--offline-web-sample'].includes(args[0])) throw new Error('OFFLINE_ARGUMENTS_REQUIRED')
    const result = await replaySupervisorDiagnosis(path.resolve(args[1]), path.resolve(args[2]), args[0] === '--offline-web-sample')
    console.log(JSON.stringify(result))
    if (result.status !== 'PASS_OFFLINE_CONTRACT') process.exitCode = 1
  } catch { console.error('SUPERVISOR_DIAGNOSIS_OFFLINE_REJECTED'); process.exitCode = 1 }
}
