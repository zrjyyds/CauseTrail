import { z } from 'zod'

import {
  ArtifactRefSchema,
  BudgetLimitsSchema,
  type ArtifactRef,
  type BudgetLimits,
} from '../../integration/supervisor-contract-v1/index.js'
import {
  canonicalJson,
  sha256Canonical,
} from '../../integration/supervisor-contract-v1/semantics.js'
import { assertRuntimeIdentifier } from '../identity.js'

export const EXECUTION_DOMAIN_SCHEMA_VERSION =
  'minicode-execution-domain/v1' as const

const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)

const BoundedTextSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value))

const HandoffInputSchema = z.object({
  name: IdentifierSchema,
  ref: IdentifierSchema.optional(),
  value: BoundedTextSchema.optional(),
}).strict().superRefine((value, context) => {
  if ((value.ref === undefined) === (value.value === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'handoff input must contain exactly one of ref or value',
    })
  }
})

const HandoffCriterionSchema = z.object({
  id: IdentifierSchema,
  description: BoundedTextSchema,
}).strict()

const HandoffCoreSchema = z.object({
  schema_version: z.literal(EXECUTION_DOMAIN_SCHEMA_VERSION),
  handoff_id: IdentifierSchema,
  assignment_id: IdentifierSchema,
  handoff_revision: z.number().int().nonnegative(),
  task_id: IdentifierSchema,
  parent_task_id: IdentifierSchema,
  source_agent_id: IdentifierSchema,
  target_agent_id: IdentifierSchema.optional(),
  target_role: z.literal('executor').optional(),
  objective: BoundedTextSchema,
  constraints: z.array(BoundedTextSchema).max(64),
  inputs: z.array(HandoffInputSchema).max(64),
  artifact_refs: z.array(ArtifactRefSchema).max(256),
  allowed_tools: z.array(IdentifierSchema).max(256),
  resource_scope_ref: IdentifierSchema,
  budget_ref: IdentifierSchema,
  budget_limit: BudgetLimitsSchema,
  expected_outputs: z.array(BoundedTextSchema).max(64),
  acceptance_criteria: z.array(HandoffCriterionSchema).min(1).max(64),
  mandatory_checkpoints: z.array(IdentifierSchema).max(64),
  context_refs: z.array(IdentifierSchema).max(256),
  dependency_refs: z.array(IdentifierSchema).max(256),
  created_from_checkpoint: IdentifierSchema.optional(),
  previous_contract_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  revision_reason: BoundedTextSchema.optional(),
  supersedes_handoff_id: IdentifierSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.target_agent_id === undefined && value.target_role === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['target_role'],
      message: 'handoff must identify a target agent or target role',
    })
  }

  if (value.handoff_revision === 0) {
    for (const field of [
      'previous_contract_digest',
      'revision_reason',
      'supersedes_handoff_id',
    ] as const) {
      if (value[field] !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is valid only for a revised handoff`,
        })
      }
    }
  } else {
    if (value.previous_contract_digest === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['previous_contract_digest'],
        message: 'revised handoff requires previous_contract_digest',
      })
    }
    if (value.revision_reason === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['revision_reason'],
        message: 'revised handoff requires revision_reason',
      })
    }
    if (value.supersedes_handoff_id === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['supersedes_handoff_id'],
        message: 'revised handoff requires supersedes_handoff_id',
      })
    }
  }
})

const HandoffContractSchema = HandoffCoreSchema.extend({
  contract_digest: z.string().regex(/^[a-f0-9]{64}$/),
})

export type HandoffInput = Readonly<{
  name: string
  ref?: string
  value?: string
}>

export type HandoffCriterion = Readonly<{
  id: string
  description: string
}>

export type HandoffCore = Readonly<{
  schema_version: typeof EXECUTION_DOMAIN_SCHEMA_VERSION
  handoff_id: string
  assignment_id: string
  handoff_revision: number
  task_id: string
  parent_task_id: string
  source_agent_id: string
  target_agent_id?: string
  target_role?: 'executor'
  objective: string
  constraints: readonly string[]
  inputs: readonly HandoffInput[]
  artifact_refs: readonly ArtifactRef[]
  allowed_tools: readonly string[]
  resource_scope_ref: string
  budget_ref: string
  budget_limit: BudgetLimits
  expected_outputs: readonly string[]
  acceptance_criteria: readonly HandoffCriterion[]
  mandatory_checkpoints: readonly string[]
  context_refs: readonly string[]
  dependency_refs: readonly string[]
  created_from_checkpoint?: string
  previous_contract_digest?: string
  revision_reason?: string
  supersedes_handoff_id?: string
}>

export type HandoffContract = HandoffCore & Readonly<{
  contract_digest: string
}>

export type CreateHandoffContractInput = HandoffCore

export class HandoffContractError extends Error {
  readonly code: string = 'HANDOFF_CONTRACT_FAILURE'

  constructor(message: string) {
    super(message)
    this.name = 'HandoffContractError'
  }
}

export class HandoffDigestMismatchError extends HandoffContractError {
  readonly code = 'HANDOFF_DIGEST_MISMATCH' as const

  constructor(expected: string, actual: string) {
    super(`handoff contract digest mismatch: expected ${expected}, received ${actual}`)
    this.name = 'HandoffDigestMismatchError'
  }
}

function freezeBudgetLimits(value: BudgetLimits): BudgetLimits {
  const normalized: BudgetLimits = {
    ...(value.max_turns === undefined ? {} : { max_turns: value.max_turns }),
    ...(value.max_tool_calls === undefined ? {} : { max_tool_calls: value.max_tool_calls }),
    ...(value.max_input_tokens === undefined ? {} : { max_input_tokens: value.max_input_tokens }),
    ...(value.max_output_tokens === undefined ? {} : { max_output_tokens: value.max_output_tokens }),
    ...(value.max_cost === undefined
      ? {}
      : {
          max_cost: Object.freeze({
            currency: value.max_cost.currency,
            amount_micros: value.max_cost.amount_micros,
          }),
        }),
    ...(value.max_provider_attempts === undefined
      ? {}
      : { max_provider_attempts: value.max_provider_attempts }),
    ...(value.max_agent_attempts === undefined
      ? {}
      : { max_agent_attempts: value.max_agent_attempts }),
    ...(value.max_revisions === undefined
      ? {}
      : { max_revisions: value.max_revisions }),
  }
  return Object.freeze(normalized)
}

function freezeArtifactRef(artifact: ArtifactRef): ArtifactRef {
  return Object.freeze({ ...artifact })
}

function normalizeCore(value: unknown): HandoffCore {
  const parsed = HandoffCoreSchema.parse(value)
  const core: HandoffCore = {
    schema_version: parsed.schema_version,
    handoff_id: parsed.handoff_id,
    assignment_id: parsed.assignment_id,
    handoff_revision: parsed.handoff_revision,
    task_id: parsed.task_id,
    parent_task_id: parsed.parent_task_id,
    source_agent_id: parsed.source_agent_id,
    ...(parsed.target_agent_id === undefined
      ? {}
      : { target_agent_id: parsed.target_agent_id }),
    ...(parsed.target_role === undefined
      ? {}
      : { target_role: parsed.target_role }),
    objective: parsed.objective,
    constraints: Object.freeze([...parsed.constraints]),
    inputs: Object.freeze(parsed.inputs.map(input => Object.freeze({ ...input }))),
    artifact_refs: Object.freeze(parsed.artifact_refs.map(freezeArtifactRef)),
    allowed_tools: Object.freeze([...new Set(parsed.allowed_tools)].sort()),
    resource_scope_ref: parsed.resource_scope_ref,
    budget_ref: parsed.budget_ref,
    budget_limit: freezeBudgetLimits(parsed.budget_limit),
    expected_outputs: Object.freeze([...parsed.expected_outputs]),
    acceptance_criteria: Object.freeze(
      parsed.acceptance_criteria.map(criterion => Object.freeze({ ...criterion })),
    ),
    mandatory_checkpoints: Object.freeze([...new Set(parsed.mandatory_checkpoints)].sort()),
    context_refs: Object.freeze([...new Set(parsed.context_refs)].sort()),
    dependency_refs: Object.freeze([...new Set(parsed.dependency_refs)].sort()),
    ...(parsed.created_from_checkpoint === undefined
      ? {}
      : { created_from_checkpoint: parsed.created_from_checkpoint }),
    ...(parsed.previous_contract_digest === undefined
      ? {}
      : { previous_contract_digest: parsed.previous_contract_digest }),
    ...(parsed.revision_reason === undefined
      ? {}
      : { revision_reason: parsed.revision_reason }),
    ...(parsed.supersedes_handoff_id === undefined
      ? {}
      : { supersedes_handoff_id: parsed.supersedes_handoff_id }),
  }
  return Object.freeze(core)
}

function assertCoreIdentifiers(core: HandoffCore): void {
  for (const [field, value] of Object.entries({
    handoff_id: core.handoff_id,
    assignment_id: core.assignment_id,
    task_id: core.task_id,
    parent_task_id: core.parent_task_id,
    source_agent_id: core.source_agent_id,
    target_agent_id: core.target_agent_id,
    resource_scope_ref: core.resource_scope_ref,
    budget_ref: core.budget_ref,
    created_from_checkpoint: core.created_from_checkpoint,
    supersedes_handoff_id: core.supersedes_handoff_id,
  })) {
    if (value !== undefined) assertRuntimeIdentifier(`handoff.${field}`, value)
  }
}

export function handoffCoreDigest(core: HandoffCore): string {
  return sha256Canonical(core)
}

export function createHandoffContract(
  input: CreateHandoffContractInput,
): HandoffContract {
  let core: HandoffCore
  try {
    core = normalizeCore(input)
    assertCoreIdentifiers(core)
  } catch (error) {
    if (error instanceof HandoffContractError) throw error
    throw new HandoffContractError(
      `invalid handoff contract: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return Object.freeze({
    ...core,
    contract_digest: handoffCoreDigest(core),
  })
}

export function parseHandoffContract(value: unknown): HandoffContract {
  let parsed: z.infer<typeof HandoffContractSchema>
  try {
    parsed = HandoffContractSchema.parse(value)
  } catch (error) {
    throw new HandoffContractError(
      `invalid handoff contract: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const { contract_digest: receivedDigest, ...parsedCore } = parsed
  const core = normalizeCore(parsedCore)
  const expected = handoffCoreDigest(core)
  if (receivedDigest !== expected) {
    throw new HandoffDigestMismatchError(expected, receivedDigest)
  }
  return Object.freeze({ ...core, contract_digest: receivedDigest })
}

export function serializeHandoffContract(contract: HandoffContract): string {
  return canonicalJson(parseHandoffContract(contract))
}

export function deserializeHandoffContract(serialized: string): HandoffContract {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new HandoffContractError(
      `handoff contract is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseHandoffContract(value)
}
