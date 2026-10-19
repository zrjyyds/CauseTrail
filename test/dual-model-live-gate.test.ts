import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { evaluateDualModelRunGate, type DualModelBudgetLimits, type DualModelRunGateOptions } from '../src/multi-agent/dual-model-live-gate.js'

const budgetLimits: DualModelBudgetLimits = Object.freeze({ maxLogicalRequests: 24, maxPhysicalSends: 24,
  maxTokens: 24_000, maxToolCalls: 12, maxDurationMs: 60_000 })

describe('Dual-model mode preflight keeps unaccepted live deployment closed', () => {
  it('defaults to offline and grants no real execution authority', () => {
    const result = evaluateDualModelRunGate({ budgetLimits })
    assert.equal(result.mode, 'OFFLINE_MOCK')
    assert.equal(result.status, 'OFFLINE_ONLY')
    assert.equal(result.allowed, true)
    assert.deepEqual(result.reasons, [])
    assert.equal(result.realIndependentReviewReady, 'NO')
    assert.equal(result.realExecutorReadiness, 'NO_GO')
    assert.equal(result.realExecutorExecutionAuthorized, 'NO')
    assert.equal(result.monetaryHardCap, 'NOT_ENFORCED')
  })

  it('blocks LIVE_GATED even when all finite request, token and tool caps are supplied', () => {
    const result = evaluateDualModelRunGate({ mode: 'LIVE_GATED', budgetLimits })
    assert.equal(result.allowed, false)
    assert.equal(result.status, 'BLOCKED')
    assert.deepEqual(result.reasons, ['REAL_REVIEWER_DEPLOYMENT_NOT_ACCEPTED',
      'REAL_EXECUTION_AUTHORIZATION_NOT_AVAILABLE', 'LIVE_DUAL_MODEL_ADAPTER_NOT_ACCEPTED'])
  })

  it('requires explicit finite limits before allowing an offline composition', () => {
    const result = evaluateDualModelRunGate()
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('DUAL_MODEL_FINITE_BUDGET_REQUIRED'))
  })

  for (const key of Object.keys(budgetLimits) as (keyof DualModelBudgetLimits)[]) {
    it(`rejects invalid ${key} and refuses unlimited execution`, () => {
      for (const invalid of [0, -1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1, '100', undefined]) {
        const result = evaluateDualModelRunGate({ budgetLimits: { ...budgetLimits, [key]: invalid } as DualModelBudgetLimits })
        assert.equal(result.allowed, false)
        assert.ok(result.reasons.includes('DUAL_MODEL_FINITE_BUDGET_REQUIRED'))
      }
    })
  }

  it('rejects caller-provided acceptance and arbitrary authorization strings', () => {
    const result = evaluateDualModelRunGate({ mode: 'LIVE_GATED', budgetLimits,
      realReviewerDeployed: true, deploymentAcceptance: 'PASS', executionAuthorization: 'APPROVED',
    } as unknown as DualModelRunGateOptions)
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('DUAL_MODEL_CONFIGURATION_INVALID'))
    assert.equal(result.realExecutorExecutionAuthorized, 'NO')
  })

  it('does not execute approval or credential callbacks supplied as extra configuration', () => {
    let reached = 0
    const result = evaluateDualModelRunGate({ mode: 'LIVE_GATED', budgetLimits,
      authorize: () => { reached++; return 'APPROVED' }, readCredential: () => { reached++; return 'not-a-key' },
    } as unknown as DualModelRunGateOptions)
    assert.equal(result.allowed, false)
    assert.equal(reached, 0)
  })

  it('does not invoke configuration accessors while denying malformed input', () => {
    let reached = 0
    const options = { get mode() { reached++; return 'LIVE_GATED' as const }, budgetLimits }
    assert.equal(evaluateDualModelRunGate(options).allowed, false)
    assert.equal(reached, 0)
  })

  it('rejects invalid or inherited mode selection and never activates live implicitly', () => {
    assert.equal(evaluateDualModelRunGate({ mode: 'LIVE' as 'LIVE_GATED', budgetLimits }).allowed, false)
    const inherited: unknown = Object.assign(Object.create({ mode: 'LIVE_GATED' }), { budgetLimits })
    const result = evaluateDualModelRunGate(inherited as DualModelRunGateOptions)
    assert.equal(result.mode, 'OFFLINE_MOCK')
    assert.equal(result.realExecutorExecutionAuthorized, 'NO')
  })

  it('does not use environment flags as production deployment or execution approval', t => {
    const names = ['MINICODE_DUAL_MODEL_MODE', 'MINICODE_REAL_EXECUTION_AUTHORIZED', 'MINICODE_REAL_REVIEWER_DEPLOYED']
    const original = names.map(name => process.env[name])
    t.after(() => names.forEach((name, index) => {
      if (original[index] === undefined) delete process.env[name]
      else process.env[name] = original[index]
    }))
    process.env.MINICODE_DUAL_MODEL_MODE = 'LIVE_GATED'
    process.env.MINICODE_REAL_EXECUTION_AUTHORIZED = 'YES'
    process.env.MINICODE_REAL_REVIEWER_DEPLOYED = 'PASS'
    assert.equal(evaluateDualModelRunGate({ budgetLimits }).mode, 'OFFLINE_MOCK')
    assert.equal(evaluateDualModelRunGate({ mode: 'LIVE_GATED', budgetLimits }).allowed, false)
  })

  it('takes an immutable budget snapshot for downstream admission', () => {
    const mutable = { ...budgetLimits }
    const result = evaluateDualModelRunGate({ budgetLimits: mutable })
    mutable.maxTokens = 1_000_000
    assert.equal(result.budgetLimits?.maxTokens, 24_000)
    assert.ok(Object.isFrozen(result))
    assert.ok(Object.isFrozen(result.reasons))
    assert.ok(Object.isFrozen(result.budgetLimits))
  })
})
