import { runAgentTurn } from '../agent-loop.js'
import type { AgentStep, ChatMessage, ModelAdapter } from '../types.js'
import type { AgentContext } from './agent-context.js'
import type { WorkloadAdmissionGuard } from './durable-state/process-lifecycle.js'
import {
  assertRuntimeInvocationIdentityMatchesAgentContext,
  runtimeInvocationIdentityFromAgentContext,
  RuntimeInvocationPreDispatchError,
  withRuntimeExecutionDispatchGuard,
  type RuntimeInvocationIdentity,
} from './context/index.js'
import {
  BudgetExceeded,
  BudgetManager,
  BudgetReconciliationRequired,
  BudgetedModelAdapter,
  createBudgetOperationId,
  createBudgetOperationSequence,
  createBudgetedToolRegistry,
} from './budget/index.js'
import {
  assertScopedModelBinding,
  createScopedModelSession,
  PermissionDenied,
  ScopedToolRegistry,
} from './permission/index.js'
import {
  getProviderModelIdentity,
  getRuntimeInvocationIdentity,
  ModelRouterNotConfiguredError,
  type ExplicitModelRoute,
  type ModelRouter,
} from './provider/index.js'
import {
  AgentLoopTraceBridge,
  TraceCollector,
  composeAgentLoopObservers,
  createRuntimeErrorMetadata,
  traceCorrelationFromAgentContext,
  type AgentRuntimeEventInput,
} from './trace/index.js'

export type AgentTurnArguments = Parameters<typeof runAgentTurn>[0]

export type AgentRuntimeTurnOptions = Readonly<{
  /** Stable caller-owned ID is required when replay must be idempotent. */
  operation_id?: string
  /** Trusted control gates, unlike fail-open telemetry observers. */
  before_model_request?: () => void | Promise<void>
  /** Synchronous trusted source check propagated through budget waits to actual dispatch. */
  execution_authorization?: () => void
  /** Runs after existing Budget settlement and before any model-directed tool execution. */
  validate_model_step?: (step: AgentStep) => void | Promise<void>
}>

export type RoutedAgentTurnArguments = Omit<AgentTurnArguments, 'model'>

export type RoutedAgentRuntimeTurnOptions = AgentRuntimeTurnOptions & Readonly<{
  /** Omit only when the Router has an explicit binding for this Agent role. */
  route?: ExplicitModelRoute
}>

/**
 * Context-aware adapter boundary. The legacy adapter deliberately keeps the
 * stable runAgentTurn kernel context-agnostic.
 */
export type ContextualAgentTurnKernel = (
  context: AgentContext,
  args: AgentTurnArguments,
) => Promise<ChatMessage[]>

export const legacyAgentTurnKernel: ContextualAgentTurnKernel = (
  _context,
  args,
) => runAgentTurn(args)

/**
 * Context-aware Runtime facade. Default CLI/TTY entrypoints intentionally do
 * not use it yet. Phase 9.2.2 composes legacy and Runtime trace observers here
 * without changing runAgentTurn's signature, messages, or return value.
 */
export class AgentRuntime {
  readonly context: AgentContext
  readonly invocationIdentity: RuntimeInvocationIdentity
  readonly trace: TraceCollector
  readonly budget?: BudgetManager
  readonly router?: ModelRouter
  private readonly kernel: ContextualAgentTurnKernel
  private readonly sequenceState = { turn: 0 }

  constructor(
    context: AgentContext,
    kernel: ContextualAgentTurnKernel = legacyAgentTurnKernel,
    trace: TraceCollector = new TraceCollector(context.run),
    budget?: BudgetManager,
    router?: ModelRouter,
    private readonly executionGuard?: (operation: string) => void,
    private readonly workloadGuard?: WorkloadAdmissionGuard,
  ) {
    this.context = context
    this.invocationIdentity = runtimeInvocationIdentityFromAgentContext(context)
    this.kernel = kernel
    trace.assertRun(context.run)
    this.trace = trace
    if (budget) {
      budget.assertContext(context)
      budget.connectTrace(trace)
      this.budget = budget
    }
    this.router = router
    Object.freeze(this)
  }

  async runRoutedTurn(
    args: RoutedAgentTurnArguments,
    options: RoutedAgentRuntimeTurnOptions = {},
  ): Promise<ChatMessage[]> {
    this.executionGuard?.('routed agent turn')
    const router = this.router
    if (!router) throw new ModelRouterNotConfiguredError()
    const route = options.route
      ?? router.routeForAgent(this.context.identity.agent_role)
    const model = args.tools instanceof ScopedToolRegistry
      ? createScopedModelSession(
          args.tools,
          scopedTools => router.createModelAdapter(
            route,
            this.invocationIdentity,
            scopedTools,
          ),
        ).model
      : router.createModelAdapter(route, this.invocationIdentity, args.tools)
    const routedInvocationIdentity = getRuntimeInvocationIdentity(model)
    if (!routedInvocationIdentity) {
      throw new TypeError(
        'ModelRouter returned an adapter without Runtime invocation identity',
      )
    }
    const routedModelIdentity = getProviderModelIdentity(model)
    if (!routedModelIdentity) {
      throw new TypeError(
        'ModelRouter returned an adapter without physical model identity',
      )
    }
    assertRuntimeInvocationIdentityMatchesAgentContext(
      routedInvocationIdentity,
      this.context,
    )
    return this.runTurn({
      ...args,
      model,
      // Route selection is authoritative for context preparation. Callers do
      // not need to duplicate modelName and cannot accidentally compact for a
      // different model than the Provider request.
      modelName: routedModelIdentity.model_id,
    }, options)
  }

  async runTurn(
    args: AgentTurnArguments,
    options: AgentRuntimeTurnOptions = {},
  ): Promise<ChatMessage[]> {
    this.executionGuard?.('agent turn')
    if (args.tools instanceof ScopedToolRegistry) {
      args.tools.assertRuntime(this.context, this.trace)
    }
    assertScopedModelBinding(args.model, args.tools)
    await this.safeRootTrace({
      event_type: 'RUN_STARTED',
      status: 'STARTED',
    })
    await this.safeRootTrace({
      event_type: 'TASK_RECEIVED',
      status: 'OBSERVED',
    })

    const emitter = this.trace.bind(
      this.context.identity,
      traceCorrelationFromAgentContext(this.context),
    )
    const runtimeBridge = new AgentLoopTraceBridge(
      emitter,
      getProviderModelIdentity(args.model),
    )
    const observer = composeAgentLoopObservers(
      args.observer,
      runtimeBridge,
    )

    try {
      const kernelArgs = await this.withBudget(args, options)
      const messages = await this.kernel(this.context, {
        ...kernelArgs,
        model: this.guardModel(kernelArgs.model, options),
        observer,
      })
      this.executionGuard?.('agent turn completion')
      await this.safeRootTrace({
        event_type: 'RUN_COMPLETED',
        status: 'SUCCEEDED',
      })
      return messages
    } catch (error) {
      if (
        error instanceof BudgetExceeded
        || error instanceof BudgetReconciliationRequired
        || error instanceof PermissionDenied
      ) {
        try {
          await runtimeBridge.blockOpenOperations(error)
        } catch {
          // Runtime trace remains best effort; accounting error is preserved.
        }
        await this.safeRootTrace({
          event_type: 'RUN_COMPLETED',
          status: 'BLOCKED',
        })
        throw error
      }
      try {
        await runtimeBridge.failOpenOperations(error)
        await emitter.append({
          event_type: 'ERROR_OCCURRED',
          status: 'FAILED',
          error_metadata: createRuntimeErrorMetadata(error, 'AGENT_RUNTIME_ERROR'),
        })
      } catch {
        // Runtime trace is best effort and must not replace the original error.
      }
      await this.safeRootTrace({
        event_type: 'RUN_COMPLETED',
        status: 'FAILED',
      })
      throw error
    }
  }

  private guardModel(model: ModelAdapter, options: AgentRuntimeTurnOptions): ModelAdapter {
    const guard = this.executionGuard
    const invocationIdentity = this.invocationIdentity
    const workloadGuard = this.workloadGuard
    if (guard === undefined && workloadGuard === undefined
      && !options.before_model_request && !options.execution_authorization && !options.validate_model_step) return model
    // Preserve model identity symbols and provider bindings on the adapter.
    return new Proxy(model, {
      get(target, property) {
        if (property === 'next') {
          return async (...args: Parameters<ModelAdapter['next']>) => {
            guard?.('model request')
            await workloadGuard?.assertProviderDispatch()
            await options.before_model_request?.()
            guard?.('model request')
            const assertDispatch = () => {
              try { guard?.('model dispatch'); options.execution_authorization?.() } catch (error) {
                throw new RuntimeInvocationPreDispatchError(invocationIdentity,
                  error instanceof Error ? error.message : 'Execution lifecycle no longer permits dispatch')
              }
            }
            assertDispatch()
            const step = await withRuntimeExecutionDispatchGuard(assertDispatch, () => target.next(...args))
            await options.validate_model_step?.(step)
            guard?.('model response')
            options.execution_authorization?.()
            return step
          }
        }
        return Reflect.get(target, property, target)
      },
    })
  }

  private async withBudget(
    args: AgentTurnArguments,
    options: AgentRuntimeTurnOptions,
  ): Promise<AgentTurnArguments> {
    if (!this.budget) return args

    this.sequenceState.turn += 1
    const turnOperationId = options.operation_id ?? createBudgetOperationId({
      run_id: this.context.run.run_id,
      agent_id: this.context.identity.agent_id,
      kind: 'TURN',
      parent_operation_id: 'agent-runtime-turn',
      sequence: this.sequenceState.turn,
    })
    await this.budget.consume({
      operation_id: turnOperationId,
      kind: 'TURN',
    }, { turns: 1 })

    const sequence = createBudgetOperationSequence({
      run_id: this.context.run.run_id,
      identity: this.context.identity,
      parent_operation_id: turnOperationId,
    })
    const executionFactSource = args.tools instanceof ScopedToolRegistry ? args.tools.executionFactSource : undefined
    const tools = args.tools instanceof ScopedToolRegistry
      ? args.tools.withExecutionDelegate(base => createBudgetedToolRegistry({
          base,
          budget: this.budget as BudgetManager,
          sequence,
          workloadGuard: this.workloadGuard,
          executionGuard: this.executionGuard,
          executionFactSource,
        }))
      : createBudgetedToolRegistry({
          base: args.tools,
          budget: this.budget,
          sequence,
          workloadGuard: this.workloadGuard,
          executionGuard: this.executionGuard,
        })

    return {
      ...args,
      model: new BudgetedModelAdapter(
        args.model,
        this.budget,
        sequence,
        this.invocationIdentity,
      ),
      tools,
    }
  }

  private async safeRootTrace(input: AgentRuntimeEventInput): Promise<void> {
    try {
      await this.trace.append(input)
    } catch {
      // Runtime trace is best effort and must not affect the Agent kernel.
    }
  }
}
