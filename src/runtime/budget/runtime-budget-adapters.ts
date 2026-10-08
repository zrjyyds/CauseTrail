import type { ToolContext, ToolRegistry, ToolResult } from '../../tool.js'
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
  RuntimeInvocationLifecycle,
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
 * Accounts only the logical `ModelAdapter.next` boundary visible to Runtime.
 * Physical attempts are used when the Provider reports them; cost stays unmeasured.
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

    let step: AgentStep
    try {
      step = await this.base.next(messages, options)
    } catch (error) {
      if (error instanceof RuntimeInvocationDispatchError) {
        assertRuntimeInvocationIdentityMatchesAgentContext(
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
          ...(error instanceof ProviderError && error.telemetry ? {
            provider_attempts: error.telemetry.physical_attempts.length,
          } : {}),
        },
        'ESTIMATED',
      )
      lifecycle.markCommitted()
      throw error
    }

    const actual = actualModelUsage(step, inputTokens)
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
          dispatched = true
          const result = await target.execute(toolName, toolInput, context)
          await input.budget.commit(
            reservation.reservation_id,
            { tool_calls: 1 },
          )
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
