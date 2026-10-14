import { createAgentContext, type AgentContext } from '../runtime/agent-context.js'
import { AgentRuntime } from '../runtime/agent-runtime.js'
import {
  BudgetManager, InMemoryBudgetLedgerStore, BUDGET_USAGE_KEYS, addBudgetUsage,
  createBudgetUsage, createBudgetGrant, createBudgetLedgerId, budgetGrantDigest,
  type BudgetUsage, type BudgetLimits, type BudgetGrant, type BudgetLedgerSnapshot,
} from '../runtime/budget/index.js'
import { ExecutionDomainRegistry, type ExecutionDomainAdmissionOptions } from '../runtime/execution-domain/index.js'
import { TraceCollector } from '../runtime/trace/index.js'
import type { ModelRouter } from '../runtime/provider/model-router.js'
import { assertRuntimeIdentifier } from '../runtime/identity.js'
import { INTEGRATION_SCHEMA_VERSION } from '../integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

export type StaticTaskBudgetInput = Readonly<{
  supervisorContext: AgentContext
  executorId: string
  authorizationId: string
  issuedAt: string
  deadline?: string
  taskCap: BudgetUsage
  supervisorAllocation: BudgetUsage
  executorAllocation: BudgetUsage
}>

export class StaticTaskBudgetError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'StaticTaskBudgetError' }
}

function limits(usage: BudgetUsage): BudgetLimits {
  return Object.freeze({ max_turns: usage.turns, max_tool_calls: usage.tool_calls,
    max_input_tokens: usage.input_tokens, max_output_tokens: usage.output_tokens,
    max_cost: Object.freeze({ currency: 'USD' as const, amount_micros: usage.cost_amount_micros }),
    max_provider_attempts: usage.provider_attempts, max_agent_attempts: usage.agent_attempts,
    max_revisions: usage.revisions })
}

// A claim survives individual Runtime instances. No reset/reallocation API exists.
// This is process-local control ownership, not durable or distributed authority.
const tasks = new Map<string, StaticTaskBudgetAllocation>()

/** Reuses the existing Registry and ledger store, while pinning both role grants. */
class AllocatedDomainRegistry extends ExecutionDomainRegistry {
  constructor(private readonly owner: StaticTaskBudgetAllocation,
    private readonly store: InMemoryBudgetLedgerStore) { super() }

  override async admit(options: ExecutionDomainAdmissionOptions) {
    if (budgetGrantDigest(createBudgetGrant(options.parent_budget_grant)) !== budgetGrantDigest(this.owner.supervisorGrant)
      || budgetGrantDigest(createBudgetGrant(options.child_budget_grant)) !== budgetGrantDigest(this.owner.executorGrant)
      || sha256Canonical(options.supervisor_context) !== sha256Canonical(this.owner.supervisorContext)) {
      throw new StaticTaskBudgetError('TASK_BUDGET_ADMISSION_BINDING_MISMATCH')
    }
    const handoff = options.handoff
    if (!handoff || typeof handoff !== 'object' || !('target_agent_id' in handoff)
      || handoff.target_agent_id !== this.owner.executorId) {
      throw new StaticTaskBudgetError('TASK_BUDGET_EXECUTOR_BINDING_MISMATCH')
    }
    return super.admit({ ...options, budget_store: this.store })
  }
}

/** Trusted composition entry: fixed allocations, two existing ledgers, no shared consumption ledger.
 * Raw independently constructed BudgetManagers/Runtimes are outside this boundary. */
export class StaticTaskBudgetAllocation {
  readonly supervisorContext: AgentContext
  readonly executorId: string
  readonly authorizationId: string
  readonly configurationDigest: string
  readonly taskCap: BudgetUsage
  readonly supervisorAllocation: BudgetUsage
  readonly executorAllocation: BudgetUsage
  readonly supervisorGrant: BudgetGrant
  readonly executorGrant: BudgetGrant
  readonly trace: TraceCollector
  readonly registry: ExecutionDomainRegistry
  private readonly store = new InMemoryBudgetLedgerStore()
  private supervisorManager?: Promise<BudgetManager>
  private runtime?: Promise<AgentRuntime>
  private router?: ModelRouter

  private constructor(input: StaticTaskBudgetInput, digest: string) {
    this.supervisorContext = input.supervisorContext
    this.executorId = input.executorId
    this.authorizationId = input.authorizationId
    this.configurationDigest = digest
    this.taskCap = input.taskCap
    this.supervisorAllocation = input.supervisorAllocation
    this.executorAllocation = input.executorAllocation
    const { task_id, run_id } = input.supervisorContext.run
    this.supervisorGrant = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `static-supervisor-${digest.slice(0, 32)}`, root_grant_id: `static-task-${digest.slice(0, 32)}`,
      allocation_sequence: 0, task_id, run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
      issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: input.issuedAt,
      ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      allocated_before: createBudgetUsage(), root_limits: limits(input.taskCap), limits: limits(input.supervisorAllocation) })
    this.executorGrant = createBudgetGrant({ ...this.supervisorGrant,
      grant_id: `static-executor-${digest.slice(0, 32)}`, parent_grant_id: this.supervisorGrant.grant_id,
      parent_usage_ack_id: `static-allocation-${digest.slice(0, 32)}`, allocation_sequence: 1,
      scope: 'REVISION_EXECUTION', revision_no: 1,
      allocated_before: input.supervisorAllocation, limits: limits(input.executorAllocation) })
    this.trace = new TraceCollector(input.supervisorContext.run)
    this.registry = new AllocatedDomainRegistry(this, this.store)
    // Configuration is immutable at runtime as well as in TypeScript; only caches change.
    for (const key of ['supervisorContext', 'executorId', 'authorizationId', 'configurationDigest',
      'taskCap', 'supervisorAllocation', 'executorAllocation', 'supervisorGrant', 'executorGrant', 'trace', 'registry']) {
      Object.defineProperty(this, key, { writable: false, configurable: false })
    }
  }

  static create(raw: StaticTaskBudgetInput): StaticTaskBudgetAllocation {
    const input: StaticTaskBudgetInput = Object.freeze({
      supervisorContext: createAgentContext(raw.supervisorContext), executorId: raw.executorId,
      authorizationId: raw.authorizationId, issuedAt: raw.issuedAt,
      ...(raw.deadline === undefined ? {} : { deadline: raw.deadline }),
      taskCap: createBudgetUsage(raw.taskCap), supervisorAllocation: createBudgetUsage(raw.supervisorAllocation),
      executorAllocation: createBudgetUsage(raw.executorAllocation),
    })
    assertRuntimeIdentifier('authorizationId', input.authorizationId)
    assertRuntimeIdentifier('executorId', input.executorId)
    if (input.supervisorContext.identity.agent_role !== 'supervisor'
      || input.supervisorContext.identity.agent_id === input.executorId) {
      throw new StaticTaskBudgetError('TASK_BUDGET_ROLE_IDENTITY_INVALID')
    }
    const allocated = addBudgetUsage(input.supervisorAllocation, input.executorAllocation)
    for (const key of BUDGET_USAGE_KEYS) if (allocated[key] > input.taskCap[key]) {
      throw new StaticTaskBudgetError(`TASK_BUDGET_ALLOCATION_EXCEEDED:${key}`)
    }
    const digest = sha256Canonical(input)
    const key = sha256Canonical([input.supervisorContext.run.task_id, input.supervisorContext.run.run_id])
    const previous = tasks.get(key)
    if (previous) {
      if (previous.configurationDigest !== digest) throw new StaticTaskBudgetError('TASK_BUDGET_ALLOCATION_CONFLICT')
      return previous
    }
    const allocation = new StaticTaskBudgetAllocation(input, digest)
    tasks.set(key, allocation)
    return allocation
  }

  /** Planning and review receive this same manager and continuous ledger. */
  supervisorBudget(): Promise<BudgetManager> {
    return this.supervisorManager ??= BudgetManager.create({ context: this.supervisorContext,
      budget_grant: this.supervisorGrant, store: this.store, trace: this.trace })
  }

  supervisorRuntime(router: ModelRouter): Promise<AgentRuntime> {
    if (this.router && this.router !== router) throw new StaticTaskBudgetError('TASK_BUDGET_ROUTER_CHANGED')
    this.router = router
    return this.runtime ??= this.supervisorBudget().then(budget =>
      new AgentRuntime(this.supervisorContext, undefined, this.trace, budget, router))
  }

  /** Independent snapshots, not an atomic live total-budget coordinator. */
  async snapshot() {
    const read = (grant: BudgetGrant) => this.store.read(createBudgetLedgerId({
      task_id: grant.task_id, run_id: grant.run_id, grant_id: grant.grant_id }))
    const [supervisor, executor] = await Promise.all([read(this.supervisorGrant), read(this.executorGrant)])
    const consumed = addBudgetUsage(supervisor?.consumed ?? createBudgetUsage(), executor?.consumed ?? createBudgetUsage())
    const reserved = addBudgetUsage(supervisor?.reserved ?? createBudgetUsage(), executor?.reserved ?? createBudgetUsage())
    const estimated = (ledger?: BudgetLedgerSnapshot) => ledger?.reservations.some(record =>
      record.state === 'COMMITTED' && record.accounting_quality === 'ESTIMATED')
      || ledger?.consumptions.some(record => record.accounting_quality === 'ESTIMATED') || false
    const exceeded = (ledger: BudgetLedgerSnapshot | undefined, cap: BudgetUsage) => Object.freeze(BUDGET_USAGE_KEYS.filter(key =>
      (ledger?.consumed[key] ?? 0) + (ledger?.reserved[key] ?? 0) > cap[key]))
    return Object.freeze({ taskId: this.supervisorGrant.task_id, runId: this.supervisorGrant.run_id,
      authorizationId: this.authorizationId, configurationDigest: this.configurationDigest,
      taskCap: this.taskCap, supervisorAllocation: this.supervisorAllocation, executorAllocation: this.executorAllocation,
      supervisor, executor, consumed, reserved,
      accountingExceeded: Object.freeze(BUDGET_USAGE_KEYS.filter(key => consumed[key] + reserved[key] > this.taskCap[key])),
      roleAccountingExceeded: Object.freeze({ supervisor: exceeded(supervisor, this.supervisorAllocation),
        executor: exceeded(executor, this.executorAllocation) }),
      hasEstimatedUsage: estimated(supervisor) || estimated(executor),
      realCostHardCap: 'NOT_SUPPORTED' as const, realDualModelE2E: 'NOT_VERIFIED' as const })
  }
}
