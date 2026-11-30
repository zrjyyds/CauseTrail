export const workbenchRoles = ['SUPERVISOR', 'EXECUTOR'] as const
export type WorkbenchRole = typeof workbenchRoles[number]
export type WorkbenchProtocol = 'openai-responses' | 'openai-compatible'
export type ChatOutputLimit = 'max_tokens' | 'max_completion_tokens'
export type WorkbenchProvider = {
  id: string; name: string; baseUrl: string; protocol: WorkbenchProtocol; enabled: boolean
  models: string[]; chatOutputLimit: ChatOutputLimit
}
export type RoleSelection = {
  providerId: string; model: string; temperature: number | null
  maxInputTokens: number; maxOutputTokens: number; maxTotalTokens: number
}
export type WorkbenchSettings = { providers: WorkbenchProvider[]; roles: Partial<Record<WorkbenchRole, RoleSelection>> }
export type WorkbenchSettingsView = WorkbenchSettings & { revision: string; credentialProviders: string[] }
export type ResolvedWorkbenchRole = RoleSelection & {
  baseUrl: string; endpoint: string; protocol: WorkbenchProtocol
  outputLimitParameter: ChatOutputLimit | 'max_output_tokens'; usageFormat: 'RESPONSES' | 'PROMPT_COMPLETION'
}
export type WorkbenchRun = {
  schema: 'causetrail.workbench-run-draft.v1'; taskId: string; runId: string; workspace: string; objective: string
  createdAt: string; roles: Record<WorkbenchRole, ResolvedWorkbenchRole>; maxRunTokens: number
  maxRequestsPerRole: 1; automaticRetries: 0; approved: false
}
export type WorkbenchRunView = { run: WorkbenchRun; sha256: string }
export type WorkbenchCheck = { status: 'PASS_OFFLINE' | 'FAILED'; modelRequests: 0;
  reservedTokens: number; reportedTokens: number; unresolvedTokens: number;
  roles: { role: WorkbenchRole; code: string; requestSha256?: string; reportedOutputTokens?: number }[] }

export type WorkbenchBackgroundView = { runId: string; attemptId: string; objective: string; workspace: string; expiresAt: string;
  status: 'AUTHORIZATION_REQUIRED' | 'READY' | 'RUNNING' | 'PASS' | 'BLOCKED' | 'NOT_VERIFIED'; code?: string; ordinary?: boolean }

export type WorkbenchRunProgress = { runId: string; state: string; elapsedMs: number; reportedTokens: number; sends: number; unknownUsage: number;
  roles: { role: WorkbenchRole; status: string; usage: string }[]; operations: { kind: string; status: string }[] }

export type WorkbenchExperimentProgress = {
  state: 'COLLECTING' | 'COLLECTED' | 'SCORED'; slots: number; attempts: number; complete: number; unknown: number;
  reportedTokens: number; unknownUsage: number; latencyMs: number; carriedAttempts: number;
  last: { sample: string; arm: string; status: string } | null
}

export type ExtendedExperimentResults = {
  schema: 'causetrail.e2-extended-results.v1'; scoredSha256: string; planSha256: string;
  last: NonNullable<WorkbenchExperimentProgress['last']>;
  dataset: { cases: number; canonical: number; occurrences: number; verified: number; descriptive: number;
    types: Record<string, number>; modules: Record<string, number> };
  totals: { slots: number; attempts: number; complete: number; unknown: number; reportedTokens: number; unknownUsage: number; latencyMs: number };
  groups: { dimension: string; label: string; arms: { arm: string; slots: number; verified: number; matches: number;
    correctCitations: number; citations: number; unsupported: number; hypotheses: number; abstained: number;
    protocolFailures: number; unknown: number; suppressed: number; reportedTokens: number; unknownUsage: number; latencyMs: number }[] }[];
  rows: { sample: string; caseId: string; arm: string; module: string; category: string; exposure: string; cohort: string; t0: string;
    status: string; root: string; durationMs: number | null; usage: { total: number } | null; supportedCitations: number; citations: number;
    unsupportedHypotheses: number; hypotheses: number; referenceScope: string; referenceTier: string; abstained: boolean;
    diagnosis: { firstFailure: string; references: string[]; hypotheses: { description: string; supporting: string[]; opposing: string[] }[];
      evidence: { id: string; observation: string }[] } | null }[];
}

export type WorkbenchEvidenceView = {
  runs: { runId: string; attemptId: string; label: string; status: 'PASS' | 'BLOCKED'; formalAcceptance: string; endedAt: string
    checkpoint: string; coordinator: string; tokens: number | null; checks: number | null; changes: { path: string; diff: string }[]
    tools: { kind: string; file: string; startedAt: string; endedAt: string; exit: number | null }[]
    containers: number[]; roles: { role: WorkbenchRole; model: string; sends: number | null; tokens: number | null; durationMs: number | null }[]
    stages: string[]; validation: { compile: string; behavior: string; exit: number | null } | null; diagnosis: string;
    reason: string; evidenceSha256: string }[]
  arms: { arm: 'A' | 'B' | 'C'; cases: number; matched: number; citationMatches: number; citations: number; tokens: number; unknown: number }[]
}
