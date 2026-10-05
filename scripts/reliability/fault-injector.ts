import type { ScenarioId } from './benchmark-types.js'
import { buildExactHardKillPlan } from './adapters.js'

export type FaultPlan = {
  scenario_id: ScenarioId
  fault_class: string
  fault_stage: string | null
  real_hard_kill: boolean
  safety_requirements: string[]
}

export type FaultInjectionResult = {
  executed: boolean
  recovery_authority_used: false
  plan: FaultPlan
  classification: 'PASS' | 'SAFETY_ABORT' | 'PRECONDITION_FAILED'
  reason: string
}

export interface FaultInjector {
  plan(scenarioId: ScenarioId): FaultPlan
  inject(args: {
    scenarioId: ScenarioId
    execute: boolean
    pid?: number
    allowRealHardKill?: boolean
    platform?: NodeJS.Platform
  }): Promise<FaultInjectionResult>
}

export class ContractFaultInjector implements FaultInjector {
  constructor(private readonly plans: Record<ScenarioId, FaultPlan>) {}

  plan(scenarioId: ScenarioId): FaultPlan {
    const plan = this.plans[scenarioId]
    if (!plan) throw new Error('No fault plan for ' + scenarioId)
    return plan
  }

  async inject(args: {
    scenarioId: ScenarioId
    execute: boolean
    pid?: number
    allowRealHardKill?: boolean
    platform?: NodeJS.Platform
  }): Promise<FaultInjectionResult> {
    const plan = this.plan(args.scenarioId)
    if (!args.execute) {
      return {
        executed: false,
        recovery_authority_used: false,
        plan,
        classification: 'SAFETY_ABORT',
        reason: 'REAL_FAULT_DISABLED',
      }
    }
    if (plan.real_hard_kill) {
      if (args.pid === undefined) throw new Error('EXACT_PID_REQUIRED')
      buildExactHardKillPlan({
        pid: args.pid,
        allowRealHardKill: args.allowRealHardKill === true,
        platform: args.platform,
      })
    }
    return {
      executed: true,
      recovery_authority_used: false,
      plan,
      classification: 'PASS',
      reason: 'FAULT_DELEGATED_TO_SCENARIO_ADAPTER',
    }
  }
}
