import { withPhysicalAttemptBudget, PhysicalAttemptAdmissionError, type PhysicalAttemptPermit } from './physical-attempt-budget.js'
import { BudgetExceeded } from './budget-types.js'
import type { ToolContext, ToolRegistry, ToolResult } from '../../tool.js'
import { observeScopedToolDispatchResult, type ScopedToolRegistry } from '../permission/scoped-tool-registry.js'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
} from '../../types.js'
import { estimateMessagesTokens } from '../../utils/token-estimator.js'
import { ProviderError } from '../provider/provider-errors.js'
import type { AgentIdentity } from '../identity.js'
import type { WorkloadAdmissionGuard } from '../durable-state/process-lifecycle.js'
import {
  RuntimeInvocationDispatchError,
  RuntimeInvocationAmbiguousError,
  RuntimeInvocationLifecycle,
  assertRuntimeExecutionDispatch,
  assertRuntimeInvocationIdentityMatchesAgentContext,
  createRuntimeInvocationIdentity,
  type RuntimeInvocationIdentity,
} from '../context/index.js'
import {
  BudgetManager,
  BudgetReconciliationRequired,
} from './budget-manager.js'
import {
  createBudgetOperationId,
  type BudgetOperationKind,
  type BudgetUsage,
} from './budget-types.js'

export type BudgetOperationSequence = Readonly<{
  next(kind: BudgetOperationKind): string
}>

export function createBudgetOperationSequence(input: {
  run_id: string
  identity: AgentIdentity
  parent_operation_id: string
}): BudgetOperationSequence {
  let sequence = 0
  return Object.freeze({
    next(kind: BudgetOperationKind): string {
      sequence += 1
      return createBudgetOperationId({
        run_id: input.run_id,
        agent_id: input.identity.agent_id,
        kind,
        parent_operation_id: input.parent_operation_id,
        sequence,
      })
    },
  })
}

function estimateStepOutputTokens(step: AgentStep): number {
  try {
    return Math.ceil(JSON.stringify({ ...step, provider_telemetry: undefined }).length / 3)
  } catch {
    return 0
  }
}

function actualModelUsage(
  step: AgentStep,
  estimatedInputTokens: number,
): { usage: Partial<BudgetUsage>; quality: 'ACTUAL' | 'ESTIMATED' } {
  if (step.usage) {
    return {
      usage: {
        input_tokens: step.usage.inputTokens,
        output_tokens: step.usage.outputTokens,
        provider_attempts: step.provider_telemetry?.physical_attempts.length ?? 1,
      },
      quality: 'ACTUAL',
    }
  }
  return {
    usage: {
      input_tokens: estimatedInputTokens,
      output_tokens: estimateStepOutputTokens(step),
      provider_attempts: step.provider_telemetry?.physical_attempts.length ?? 1,
    },
    quality: 'ESTIMATED',
  }
}

/**
 * Reserves the logical request's first physical Attempt; additional HTTP dispatches
 * acquire separate Attempt reservations through the invocation-local budget scope.
 */
export class BudgetedModelAdapter implements ModelAdapter {
  constructor(
    private readonly base: ModelAdapter,
    private readonly budget: BudgetManager,
    private readonly sequence: BudgetOperationSequence,
    invocationIdentity: RuntimeInvocationIdentity,
    private readonly workloadGuard?: WorkloadAdmissionGuard,
  ) {
    this.invocationIdentity = createRuntimeInvocationIdentity(invocationIdentity)
    assertRuntimeInvocationIdentityMatchesAgentContext(
      this.invocationIdentity,
      budget.contextIdentity,
    )
  }

  private readonly invocationIdentity: RuntimeInvocationIdentity

  async next(
    messages: ChatMessage[],
    options?: ModelRequestOptions,
  ): Promise<AgentStep> {
    await this.workloadGuard?.assertProviderDispatch()
    const operationId = this.sequence.next('MODEL_REQUEST')
    const lifecycle = new RuntimeInvocationLifecycle(this.invocationIdentity)
    const inputTokens = estimateMessagesTokens(messages)
    const remaining = await this.budget.remaining()
    const estimate: Partial<BudgetUsage> = {
      input_tokens: inputTokens,
      // Reserving the whole bounded remainder prevents concurrent oversubscription
      // when the adapter exposes no per-request output cap.
      output_tokens: remaining.output_tokens ?? 0,
      provider_attempts: 1,
    }
    const receipt = await this.budget.reserve({
      operation_id: operationId,
      kind: 'MODEL_REQUEST',
    }, estimate)
    if (!receipt.acquired) {
      throw new BudgetReconciliationRequired(receipt.reservation)
    }
    const reservation = receipt.reservation
    lifecycle.markReserved(operationId, reservation.reservation_id)
    lifecycle.markDispatching()

    let observedPhysicalBudget = false
    let physicalSent = 0
    let prepaidClaimed = false
    const admitPhysical = async (): Promise<PhysicalAttemptPermit> => {
      observedPhysicalBudget = true
      let retryReservation: string | undefined
      if (prepaidClaimed) {
        try {
          const extra = await this.budget.reserve({ operation_id: this.sequence.next('PROVIDER_RETRY'), kind: 'PROVIDER_RETRY' }, { provider_attempts: 1 })
          if (!extra.acquired) throw new PhysicalAttemptAdmissionError('PHYSICAL_ATTEMPT_RECONCILIATION_REQUIRED')
          retryReservation = extra.reservation.reservation_id
        } catch (error) {
          if (error instanceof BudgetExceeded) throw new PhysicalAttemptAdmissionError('REQUEST_BUDGET_EXCEEDED')
          throw error
        }
      }
      prepaidClaimed = true
      let started = false
      return Object.freeze({
        reservationId: retryReservation ?? reservation.reservation_id,
        start: () => { started = true; physicalSent++ },
        finish: async (unsent: boolean) => {
          if (started && unsent) physicalSent--
          if (retryReservation) {
            if (unsent) await this.budget.release(retryReservation, 'physical retry was not dispatched')
            else await this.budget.commit(retryReservation, { provider_attempts: 1 }, 'ACTUAL')
          }
        },
      })
    }
    const logicalAttempts = () => observedPhysicalBudget ? Math.min(physicalSent, 1) : undefined
    let step: AgentStep
    try {
      assertRuntimeExecutionDispatch()
      step = await withPhysicalAttemptBudget(admitPhysical, () => this.base.next(messages, options))
    } catch (caught) {
      const error = caught instanceof RuntimeInvocationDispatchError && physicalSent > 0 ? new RuntimeInvocationAmbiguousError(
        this.invocationIdentity, 'A physical retry was refused after earlier dispatched work', { cause: caught }) : caught
      if (error instanceof RuntimeInvocationDispatchError || (observedPhysicalBudget && physicalSent === 0)) {
        if (error instanceof RuntimeInvocationDispatchError) assertRuntimeInvocationIdentityMatchesAgentContext(
          error.invocation_identity,
          this.budget.contextIdentity,
        )
        lifecycle.markDispatchFailed()
        try {
          await this.budget.release(
            reservation.reservation_id,
            'model provider dispatch failed',
          )
        } catch (settlementError) {
          throw new AggregateError(
            [error, settlementError],
            'Provider dispatch and Budget release both failed',
          )
        }
        lifecycle.markReleased()
        throw error
      }

      // Without a definitive non-dispatch signal the physical outcome may be
      // billable, so preserve the previous conservative settlement rule.
      await this.budget.commit(
        reservation.reservation_id,
        {
          ...reservation.estimate,
          input_tokens: inputTokens * Math.max(physicalSent, 1),
          output_tokens: (estimate.output_tokens ?? 0) * Math.max(physicalSent, 1),
          ...(logicalAttempts() !== undefined ? { provider_attempts: logicalAttempts() }
            : error instanceof ProviderError && error.telemetry ? { provider_attempts: error.telemetry.physical_attempts.length } : {}),
        },
        'ESTIMATED',
      )
      lifecycle.markCommitted()
      throw error
    }

    const actual = actualModelUsage(step, inputTokens)
    // Final successful usage does not measure earlier failed HTTP attempts.
    const reportedAttempts = observedPhysicalBudget ? physicalSent : step.provider_telemetry?.physical_attempts.length ?? 1
    if (reportedAttempts > 1) {
      actual.usage = { ...actual.usage,
        input_tokens: (actual.usage.input_tokens ?? 0) + inputTokens * (reportedAttempts - 1),
        output_tokens: (actual.usage.output_tokens ?? 0) + (estimate.output_tokens ?? 0) * (reportedAttempts - 1) }
      actual.quality = 'ESTIMATED'
    }
    if (logicalAttempts() !== undefined) actual.usage = { ...actual.usage, provider_attempts: logicalAttempts() }
    await this.budget.commit(
      reservation.reservation_id,
      actual.usage,
      actual.quality,
    )
    lifecycle.markCommitted()
    return step
  }
}

/** Preserve the concrete ToolRegistry surface while intercepting execute only. */
export function createBudgetedToolRegistry(input: {
  base: ToolRegistry
  budget: BudgetManager
  sequence: BudgetOperationSequence
  workloadGuard?: WorkloadAdmissionGuard
  executionGuard?: (operation: string) => void
  executionFactSource?: ScopedToolRegistry
}): ToolRegistry {
  return new Proxy(input.base, {
    get(target, property, receiver) {
      if (property !== 'execute') return Reflect.get(target, property, receiver)
      return async (
        toolName: string,
        toolInput: unknown,
        context: ToolContext,
      ): Promise<ToolResult> => {
        await input.workloadGuard?.assertMutation()
        const operationId = input.sequence.next('TOOL_CALL')
        const receipt = await input.budget.reserve({
          operation_id: operationId,
          kind: 'TOOL_CALL',
          tool_name: toolName,
        }, { tool_calls: 1 })
        if (!receipt.acquired) {
          throw new BudgetReconciliationRequired(receipt.reservation)
        }
        const reservation = receipt.reservation
        let dispatched = false
        try {
          input.executionGuard?.('tool dispatch')
          dispatched = true
          const { result, execution } = input.executionFactSource
            ? await observeScopedToolDispatchResult(input.executionFactSource, toolName, () => target.execute(toolName, toolInput, context))
            : { result: await target.execute(toolName, toolInput, context), execution: undefined }
          if (execution?.fact === 'NOT_EXECUTED' && execution.outcome === 'NOT_STARTED') {
            await input.budget.release(reservation.reservation_id, 'trusted tool boundary confirmed nonexecution')
          } else {
            // Missing/unknown facts retain conservative dispatch accounting;
            // ordinary failures must never imply a refund or replay license.
            await input.budget.commit(reservation.reservation_id, { tool_calls: 1 })
          }
          return result
        } catch (error) {
          if (dispatched) {
            await input.budget.commit(
              reservation.reservation_id,
              { tool_calls: 1 },
            )
          } else {
            await input.budget.release(
              reservation.reservation_id,
              'tool call was not dispatched',
            )
          }
          throw error
        }
      }
    },
  })
}
