import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { AgentLoopObserver, AgentLoopTraceEvent } from '../debug/harness-trace.js'
import type { AgentStep, ChatMessage } from '../types.js'
import type { RuntimeEvent } from '../runtime/trace/runtime-event.js'
import type { RealE2EConfig, RealE2EScenario } from './e2e-config.js'

export const E2E_EVIDENCE_VERSION = 'REAL_PROVIDER_SAFE_EVIDENCE_V1' as const
export const evidenceHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const id = z.string().min(1).max(256)
const order = z.number().int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const SafeValueSchema = z.object({ text: z.string().max(1024).nullable(), sha256: digest.nullable(),
  status: z.enum(['RETAINED', 'REDACTED']) }).strict()
export type SafeE2EValue = z.infer<typeof SafeValueSchema>
const ArgsSchema = z.union([
  z.object({ path: z.enum(['input.txt', 'output.txt']) }).strict(),
  z.object({ path: z.literal('output.txt'), content: z.literal('42\n') }).strict(),
  z.object({ command: z.literal('node'), args: z.tuple([z.literal('-e'), z.literal('console.log(6 * 7)')]) }).strict(),
])
const CallSchema = z.object({ tool_call_ref: id, tool_name: z.enum(['read_file', 'write_file', 'run_command']),
  arguments: ArgsSchema.nullable(), argument_sha256: digest.nullable() }).strict()
const SubmittedResultSchema = z.object({ tool_call_ref: id, tool_name: id, result: SafeValueSchema,
  is_error: z.boolean() }).strict()
const ModelSchema = z.object({ turn: order, request_order: order, response_order: order,
  logical_request_ref: id, physical_attempt_refs: z.array(id).max(10), request_ids: z.array(id).max(10),
  finish_reason: z.string().max(32).nullable(), response_type: z.enum(['assistant', 'tool_calls']),
  completion_status: z.literal('NORMALIZED_RESPONSE'), text: SafeValueSchema.nullable(),
  tool_calls: z.array(CallSchema).max(3), submitted_tool_results: z.array(SubmittedResultSchema).max(3),
}).strict()
const ToolSchema = CallSchema.extend({ start_order: order, execution_order: order.nullable(),
  result_order: order.nullable(), schema_validation: z.boolean(), role_permission: z.boolean(),
  dispatch: z.literal('ScopedToolRegistry'), result: SafeValueSchema.nullable(), ok: z.boolean().nullable(),
  shell: z.object({ command_id: z.literal('NODE_MULTIPLY_6_7'), command: z.literal('node'),
    args: z.tuple([z.literal('-e'), z.literal('console.log(6 * 7)')]), policy: z.literal('ALLOWED'),
    exit_code: z.number().int().nullable(), stdout: SafeValueSchema, stderr: SafeValueSchema,
    captured_at: z.string().datetime() }).strict().nullable(),
  file: z.object({ workspace: id, relative_path: z.enum(['input.txt', 'output.txt']),
    exists: z.boolean(), actual: SafeValueSchema, expected: z.literal('42\n'),
    expected_sha256: digest, verified: z.boolean(), captured_at: z.string().datetime() }).strict().nullable(),
}).strict()
export const RealE2EEvidenceSchema = z.object({
  schema_version: z.literal('REAL_PROVIDER_E2E_V1'), evidence_version: z.literal(E2E_EVIDENCE_VERSION),
  evidence_id: id, execution_id: id, scenario_id: id, provider: id, model: id, workspace: id,
  evidence_type: z.literal('BOUNDED_SYNTHETIC_TASK_RECEIPT'), captured_at: z.string().datetime(),
  source_event_refs: z.array(z.object({ event_id: id, sequence: order, event_type: id }).strict()).max(200),
  expected_observation: z.object({ final_text: z.literal('MINICODE_OK'), file_content: z.literal('42\n'),
    shell_stdout: z.literal('42'), policy: z.literal('REAL_PROVIDER_E2E_V1') }).strict(),
  actual_observation: z.object({ models: z.array(ModelSchema).max(4), tools: z.array(ToolSchema).max(3),
    stream: z.object({ stream_established: z.boolean(), delta_event_count: order, reconstructed_text: SafeValueSchema,
      terminal_completion_observed: z.boolean(), finish_reason: z.string().max(32).nullable(),
      completion_status: z.enum(['COMPLETED', 'INCOMPLETE']),
      proof_source: z.literal('EXISTING_SSE_PARSER_NORMAL_RETURN_AND_FINISH_REASON') }).strict(),
  }).strict(),
  verification_result: z.enum(['CAPTURED', 'INCOMPLETE']), capture_failures: order,
  sanitization_status: z.enum(['PASS', 'REDACTED']),
}).strict()
export type RealE2EEvidence = z.infer<typeof RealE2EEvidenceSchema>
type ToolReceipt = RealE2EEvidence['actual_observation']['tools'][number]

/** Only fixed synthetic task material may leave the harness. Unknown payloads are not hashed. */
export function safeE2EValue(value: unknown, credential = ''): SafeE2EValue {
  const denied = { text: null, sha256: null, status: 'REDACTED' as const }
  if (typeof value !== 'string' || value.length > 1024 || (credential && value.includes(credential))) return denied
  if (/authorization|bearer\s|api[_-]?key|MINICODE_TEST_SECRET_SENTINEL|-----BEGIN/i.test(value)) return denied
  const normalized = value.trim()
  const approved = ['', 'MINICODE_OK', '42'].includes(normalized)
    || /^FILE: (input|output)\.txt\nOFFSET: 0\nEND: 3\nTOTAL_CHARS: 3\nTRUNCATED: no\n42\n$/.test(value)
    || ['Applied reviewed changes to output.txt', 'No changes needed for output.txt'].includes(value)
  if (!approved) return denied
  return { text: value, sha256: evidenceHash(value), status: 'RETAINED' }
}

export type E2EToolExecutionReceipt = {
  name: 'read_file' | 'write_file' | 'run_command'
  ok: boolean
  output: string
  file?: { relativePath: 'input.txt' | 'output.txt'; actual: string; exists: boolean }
  shell?: { exitCode: number | null; stdout: string; stderr: string }
}

/** Observer failures become incomplete evidence; the Runtime's best-effort observer cannot hide them. */
export class E2EEvidenceCollector implements AgentLoopObserver {
  private sequence = 0
  private failures = 0
  private redacted = false
  private models: RealE2EEvidence['actual_observation']['models'] = []
  private tools: ToolReceipt[] = []
  private pending = new Map<number, { order: number; results: z.infer<typeof SubmittedResultSchema>[] }>()
  private deltaCount = 0
  private deltaText = ''
  constructor(private readonly input: { config: RealE2EConfig; scenario: RealE2EScenario;
    executionId: string; workspace: string; checkTool: (name: string, input: unknown) => { schema: boolean; permission: boolean } }) {}

  private safe(value: unknown): SafeE2EValue {
    const result = safeE2EValue(value, this.input.config.credential)
    if (result.status !== 'RETAINED') this.redacted = true
    return result
  }

  private safeId(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value)
      || value.includes(this.input.config.credential) || /MINICODE_TEST_SECRET_SENTINEL/i.test(value)) {
      throw new Error('E2E_CAPTURE_ID_INVALID')
    }
    return value
  }

  private call(call: { id: string; toolName: string; input: unknown }): z.infer<typeof CallSchema> {
    const parsed = ArgsSchema.safeParse(call.input)
    if (!parsed.success) this.redacted = true
    return CallSchema.parse({ tool_call_ref: this.safeId(call.id), tool_name: this.safeId(call.toolName),
      arguments: parsed.success ? parsed.data : null,
      argument_sha256: parsed.success ? evidenceHash(JSON.stringify(parsed.data)) : null })
  }

  onEvent(event: AgentLoopTraceEvent): void {
    try {
      const sequence = ++this.sequence
      const turn = Number(event.turn_index)
      if (event.event_type === 'model_request') {
        const messages = event.model_messages as ChatMessage[]
        this.pending.set(turn, { order: sequence, results: messages.filter(m => m.role === 'tool_result').map(m => ({
          tool_call_ref: this.safeId(m.toolUseId), tool_name: this.safeId(m.toolName),
          result: this.safe(m.content), is_error: m.isError,
        })) })
      } else if (event.event_type === 'model_response') {
        const response = event.response as AgentStep
        const telemetry = response.provider_telemetry
        const request = this.pending.get(turn)
        if (!telemetry || !request || this.models.length >= 4) throw new Error('E2E_CAPTURE_MISSING_REQUEST')
        this.models.push({ turn, request_order: request.order, response_order: sequence,
          logical_request_ref: this.safeId(telemetry.logical_request_id),
          physical_attempt_refs: telemetry.physical_attempts.map(a => this.safeId(a.physical_attempt_id)),
          request_ids: telemetry.physical_attempts.flatMap(a => a.request_id ? [this.safeId(a.request_id)] : []),
          finish_reason: telemetry.finish_reason ?? null, completion_status: 'NORMALIZED_RESPONSE',
          response_type: response.type, text: response.type === 'assistant' ? this.safe(response.content) : null,
          tool_calls: response.type === 'tool_calls' ? response.calls.map(c => this.call(c)) : [],
          submitted_tool_results: request.results,
        })
      } else if (event.event_type === 'tool_call_started') {
        if (this.tools.length >= 3) throw new Error('E2E_CAPTURE_TOOL_BOUND')
        const call = this.call({ id: String(event.tool_call_id), toolName: String(event.tool_name), input: event.tool_input })
        const decision = this.input.checkTool(call.tool_name, event.tool_input)
        this.tools.push({ ...call, start_order: sequence, execution_order: null, result_order: null,
          schema_validation: decision.schema, role_permission: decision.permission,
          dispatch: 'ScopedToolRegistry', result: null, ok: null, shell: null, file: null })
      } else if (event.event_type === 'tool_call_completed') {
        const tool = this.tools.find(t => t.tool_call_ref === event.tool_call_id && t.result_order === null)
        if (!tool || tool.execution_order === null) throw new Error('E2E_CAPTURE_MISSING_TOOL')
        tool.result_order = sequence
      }
    } catch { this.failures++ }
  }

  onTextDelta(delta: string): void {
    this.deltaCount++
    if (this.deltaCount > 1024 || this.deltaText.length + delta.length > 1024) { this.failures++; return }
    this.deltaText += delta
  }

  onToolExecution = (receipt: E2EToolExecutionReceipt): void => {
    try {
      const tool = this.tools.find(t => t.tool_name === receipt.name && t.execution_order === null)
      if (!tool) throw new Error('E2E_CAPTURE_UNLINKED_EXECUTION')
      tool.execution_order = ++this.sequence
      tool.ok = receipt.ok
      tool.result = this.safe(receipt.output)
      if (receipt.shell) tool.shell = { command_id: 'NODE_MULTIPLY_6_7', command: 'node',
        args: ['-e', 'console.log(6 * 7)'], policy: 'ALLOWED', exit_code: receipt.shell.exitCode,
        stdout: this.safe(receipt.shell.stdout), stderr: this.safe(receipt.shell.stderr), captured_at: new Date().toISOString() }
      if (receipt.file) tool.file = { workspace: this.input.workspace, relative_path: receipt.file.relativePath,
        exists: receipt.file.exists, actual: this.safe(receipt.file.actual), expected: '42\n',
        expected_sha256: evidenceHash('42\n'), verified: receipt.file.exists && receipt.file.actual === '42\n',
        captured_at: new Date().toISOString() }
    } catch { this.failures++ }
  }

  snapshot(events: readonly RuntimeEvent[]): RealE2EEvidence {
    const final = this.models.at(-1)
    const streamCompleted = this.input.scenario === 'RP02' && final?.response_type === 'assistant'
      && final.finish_reason === 'stop' && this.deltaCount > 0
    const reconstructed = this.safe(this.deltaText)
    return RealE2EEvidenceSchema.parse({ schema_version: 'REAL_PROVIDER_E2E_V1', evidence_version: E2E_EVIDENCE_VERSION,
      evidence_id: `evidence-${this.input.executionId}`, execution_id: this.input.executionId,
      scenario_id: this.input.scenario, provider: this.input.config.provider, model: this.input.config.model,
      workspace: this.input.workspace, evidence_type: 'BOUNDED_SYNTHETIC_TASK_RECEIPT', captured_at: new Date().toISOString(),
      source_event_refs: events.map(e => ({ event_id: e.event_id, sequence: e.sequence, event_type: e.event_type })),
      expected_observation: { final_text: 'MINICODE_OK', file_content: '42\n', shell_stdout: '42', policy: 'REAL_PROVIDER_E2E_V1' },
      actual_observation: { models: this.models, tools: this.tools, stream: { stream_established: this.deltaCount > 0,
        delta_event_count: this.deltaCount,
        reconstructed_text: reconstructed, terminal_completion_observed: Boolean(streamCompleted),
        finish_reason: final?.finish_reason ?? null, completion_status: streamCompleted ? 'COMPLETED' : 'INCOMPLETE',
        proof_source: 'EXISTING_SSE_PARSER_NORMAL_RETURN_AND_FINISH_REASON' } },
      verification_result: this.failures === 0 ? 'CAPTURED' : 'INCOMPLETE', capture_failures: this.failures,
      sanitization_status: this.redacted ? 'REDACTED' : 'PASS',
    })
  }
}

export async function writeE2EEvidence(directory: string, evidence: RealE2EEvidence, credential: string): Promise<string> {
  const text = JSON.stringify(RealE2EEvidenceSchema.parse(evidence), null, 2) + '\n'
  if (text.length > 65536 || (credential && text.includes(credential))) throw new Error('SECRET_HYGIENE_FAILURE')
  const file = path.join(directory, 'evidence.json')
  await writeFile(file, text, { flag: 'wx' })
  return evidenceHash(text)
}

/** Readback only; never reconstruct an actual value from its expected fixture. */
export async function readE2EFileObservation(workspace: string, name: 'input.txt' | 'output.txt') {
  const file = path.join(workspace, name)
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024) {
      return { relativePath: name, actual: '', exists: false }
    }
    return { relativePath: name, actual: await readFile(file, 'utf8'), exists: true }
  } catch { return { relativePath: name, actual: '', exists: false } }
}
