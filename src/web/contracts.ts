export const stages = ['Supervisor', 'Executor', 'Trusted Host', 'Independent Validator', 'Checkpoint', 'Coordinator'] as const
export type Stage = typeof stages[number]
export type ViewStatus = 'PASS' | 'FAILED' | 'BLOCKED' | 'NOT_VERIFIED' | 'NOT_APPLICABLE'
export type EvidenceLevel = 'RAW_RECORD' | 'ARCHIVED_REPORT' | 'NOT_VERIFIED'
export type TaskSummary = {
  id: string
  taskId: string
  runId: string
  taskName: string
  objective: string
  executionMode: 'LIVE_TEST_ONLY' | 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE' | 'OFFLINE_SSE_FIXTURE' | 'FORMAL_LIVE_RECORDED' | 'UNKNOWN'
  status: ViewStatus
  startedAt: string | null
  endedAt: string | null
  evidenceStatus: EvidenceLevel
  models: { role: string; model: string; provider: string }[]
}
export type ExecutionEvent = {
  eventId: string
  taskId: string
  runId: string
  stage: Stage
  eventType: string
  timestamp: string | null
  status: ViewStatus
  parentEventId: string | null
  sourceReference: string
  evidenceReference: string
  failureCode: string | null
  evidenceLevel: EvidenceLevel
}
export type DiagnosticFinding = {
  taskId: string
  runId: string
  symptom: string
  firstObservedFailure: string
  rootCause: string
  rootCauseConfidence: 'HIGH' | 'UNKNOWN'
  evidenceReferences: string[]
  affectedComponent: string
  suggestedAction: string
  verificationStatus: 'DOCUMENTED_ANALYSIS' | 'RECORDED_FAILURE' | 'NOT_VERIFIED'
  repairedOutcome: string
}
export type EvidenceView = {
  id: string
  label: string
  sourceReference: string
  level: EvidenceLevel
  fields: Record<string, string | number | boolean | null>
}
export type TaskDetail = { summary: TaskSummary; events: ExecutionEvent[]; findings: DiagnosticFinding[]; evidence: EvidenceView[]; liveProgress?: boolean; diagnostic?: DiagnosticCase; evaluation?: EvaluationResult; supervisorDiagnoses?: SupervisorDiagnosisView[] }

export type SupervisorDiagnosisView = {
  shadow?: { runId: string; policy: string; status: string; codexBaseline: 'NOT_AVAILABLE'; comparison: 'NOT_COMPARABLE'; rootAccuracy: 'NOT_SCORABLE'; reference: string }
  caseId: string; taskId: string; runId: string; targetRole: 'SUPERVISOR' | 'EXECUTOR' | 'WINDOWS_VALIDATOR'
  status: 'VALIDATED' | 'NOT_APPLICABLE' | 'INVALID' | 'INSUFFICIENT_EVIDENCE'
  code: string; source: 'OFFLINE_SIMULATED_PROVIDER' | 'LIVE_MODEL_DIAGNOSIS' | 'NOT_VERIFIED'; proofScope: 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY' | 'KNOWN_CASE_LIVE_FUNCTIONAL_NOT_BLIND'
  executionIdentity?: { taskId: string; runId: string; requestId: string; mode: 'LIVE_MODEL_DIAGNOSIS' | 'OFFLINE_SIMULATED_PROVIDER'; billing: string }
  inputDigest?: string; diagnosisId?: string; requestIds?: string[]; firstFailure?: string
  rootCauseStatus: 'NOT_VERIFIED'; repairStatus: 'NOT_RUN'; authority: 'NONE_READ_ONLY'
  responseValidation: 'ARCHIVED_CONTRACT_RECORDED_BINDING_REVALIDATED' | 'NOT_VERIFIED' | 'NOT_APPLICABLE'
  conclusion?: { status: 'HYPOTHESES' | 'INSUFFICIENT_EVIDENCE' | 'NOT_APPLICABLE'; explanation: string; missingEvidence: string[] }
  candidates: { id: string; description: string; status: 'HYPOTHESIS'; supportingEvidence: string[]; opposingEvidence: string[]; missingEvidence: string[]; verification: string }[]
  suggestions: { description: string; evidenceReferences: string[] }[]
  repairDirections: { hypothesisId: string; prerequisite: string; suggestion: string; executionStatus: 'NOT_RUN' }[]
  evidence: { id: string; fields: Record<string, string | number | boolean | null> }[]
  sourceDigests?: { sha256: string; evidenceIds: string[] }[]
  checks: { checkId: string; name: string; status: DiagnosticStatus; actual: string }[]
  conflict?: boolean
}
export type TaskList = { schemaVersion: 1; tasks: TaskSummary[]; notices: string[]; streaming: 'SNAPSHOT_POLLING_ONLY' | 'READ_ONLY_SSE' }
export type DisplayProgressEvent = {
  sequence: number; taskId: string; runId: string; role: 'SUPERVISOR' | 'EXECUTOR'; providerId: string; requestId: string
  timestamp: string; phase: 'started' | 'delta' | 'completed' | 'failed' | 'plan_validated' | 'candidate_validated'
  text?: string; code?: string; receivedChars?: number; outputIndex?: number; contentIndex?: number; displayOnly: true
}

export type DiagnosticStatus = 'PASS' | 'FAIL' | 'NOT_RUN' | 'NOT_APPLICABLE' | 'INSUFFICIENT_EVIDENCE'
export type EvaluationStatus = 'PASS' | 'FAIL' | 'NOT_SCORABLE' | 'NOT_APPLICABLE' | 'NOT_RUN' | 'BLOCKED'
export type EvaluationLayer = 'AGENT' | 'HARNESS' | 'TRAJECTORY' | 'TASK_OUTCOME' | 'DIAGNOSIS' | 'PRECHECK'
export type EvaluationItem = {
  evaluationId: string; taskId: string; runId: string; evaluationTarget: string; layer: EvaluationLayer
  criterionId: string; criterionVersion: '1'; criterionDescription: string; method: string
  evidenceReferences: string[]; evaluatorType: 'DETERMINISTIC_PROJECTION'
  observedResult: string; scoringEligibility: 'ELIGIBLE' | 'INSUFFICIENT_EVIDENCE' | 'NOT_APPLICABLE' | 'NOT_RUN' | 'BLOCKED'
  resultStatus: EvaluationStatus; unscorableReason: string | null; executionMode: TaskSummary['executionMode']
  reviewedStatus?: 'ARCHIVED_REVIEW_NOT_INDEPENDENT_EVALUATION'
  evaluatedAt: null; numerator: number; denominator: 0 | 1; sampleDefinition: string; hardSafetyConstraint: boolean
}
export type EvaluationResult = {
  schemaVersion: 1; ruleSetVersion: '1'; evaluationId: string; taskId: string; runId: string; executionMode: TaskSummary['executionMode']
  evaluatedAt: null; timingPolicy: 'ON_READ_NO_PERSISTED_EVALUATION_TIMESTAMP'; displayOnly: true
  proofScope: TaskSummary['executionMode']
  validationDecision: {
    source: 'EXISTING_RESULT_PROJECTION' | 'NOT_AVAILABLE'; validator: string | null; checkpoint: string | null
    status: 'RECORDED_ACCEPTED' | 'RECORDED_REJECTED' | 'NOT_VERIFIED'; evidenceReferences: string[]
    authority: 'NONE_READ_ONLY'; cryptographicRevalidation: 'NOT_PERFORMED'
  }
  summary: { taskOutcome: string; explanation: string; safety: string; nextAction: string }
  items: EvaluationItem[]
  counts: { layer: EvaluationLayer; executionMode: TaskSummary['executionMode']; passed: number; failed: number; denominator: number; excluded: number; exclusionCounts: Record<string, number> }[]
  crossCutting: { evidenceReference: string; fields: Record<string, string | number | boolean | null> }[]
  statisticsNotice: string; diagnosticCaseId: string | null
}
export type RootCauseStatus = 'VERIFIED' | 'HYPOTHESIS' | 'NOT_VERIFIED'
export type ObservedEvent = {
  eventId: string; taskId: string; runId: string; requestId: string | null
  component: string; phase: string; eventType: string | null; code: string | null
  timestamp: string | null; ordinal: number; evidenceReference: string
  stage?: string; causeEventId?: string | null
}
export type DiagnosticCheck = {
  checkId: string; ruleVersion: '1'; name: string; reason: string; method: string
  prerequisiteCheckIds: string[]; expected: string; actual: string; status: DiagnosticStatus
  evidenceReferences: string[]; sourceKind: 'DETERMINISTIC' | 'ARCHIVED_REVIEW'
  next: string
}
export type DiagnosticCase = {
  caseId: string; taskId: string; runId: string; kind: 'RESPONSES_SSE' | 'WINDOWS_VALIDATOR' | 'CODING_TRIAL'
  status: DiagnosticStatus; evidenceCutoff: 'HISTORICAL_REVIEW_NOT_BLIND_DIAGNOSIS' | 'CAPTURED_RUN_SNAPSHOT'
  capture?: { entryVersion?: 3; integrity: 'COMPLETE' | 'PARTIAL'; physicalRequests: number; billing: string; toolsExecuted: number | null; fileMutations: number | null; processExitCode: number | null; observationStatus: 'OBSERVED' }
  precheckCandidate?: { applicableKind: 'RESPONSES_SSE' | 'CODING_TRIAL'; triggerCheckIds: string[]; rootCauseVerified: false; automaticPromotion: 'FORBIDDEN'; repairStatus: 'NOT_RUN' }
  summary: { completed: string; failedStage: string; finishedWork: string[]; nextAction: string; noRepeat: string[] }
  observedEvents: ObservedEvent[]; checks: DiagnosticCheck[]
  finding: {
    symptom: string; firstObservedFailure: string; rootCause: string; rootCauseStatus: RootCauseStatus
    attributionSource: 'ARCHIVED_REVIEW' | 'NOT_VERIFIED'; evidenceReferences: string[]
    hypotheses: { description: string; status: 'HYPOTHESIS'; supportingEvidence: string[]; opposingEvidence: string[] }[]
    missingEvidence: string[]; secondaryEffects: string[]; propagation: string
  }
  history: { phase: 'FIRST_SNAPSHOT' | 'LATER_DIAGNOSIS' | 'REPAIR_REGRESSION' | 'FINAL_ACCEPTANCE'; status: DiagnosticStatus; description: string; evidenceReferences: string[] }[]
  aiDiagnosis: 'NOT_IMPLEMENTED'; displayOnly: true
}
