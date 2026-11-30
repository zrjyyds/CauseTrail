import type { IndependentCodingSnapshot, IndependentCodingValidation } from './independent-coding-validator-v1.js'
import { createWindowsValidatorDeliveryGate, createWindowsValidatorSession } from './windows-independent-validator-session.js'
import { assertNativeValidatorPreparation, type NativeValidatorPreparation } from './trial-native-validator.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { isWindowsCodingMode } from './coding-authorization-v2.js'

const deliveries = new WeakSet<object>()
export type TrialValidatorDelivery = Readonly<{ validation: IndependentCodingValidation; evidenceDigest: string; native: boolean }>
export function assertTrialValidatorDelivery(value: TrialValidatorDelivery | undefined, validation: IndependentCodingValidation): void {
  if (!value || !deliveries.has(value) || sha256Canonical(value.validation) !== sha256Canonical(validation)
    || (['FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(validation.mode) && !value.native)) throw new Error('VALIDATOR_AUTHENTICATED_DELIVERY_REQUIRED')
}

export type TrialWindowsValidatorLaunchRequest = ReturnType<ReturnType<typeof createWindowsValidatorSession>['request']>

export type TrialWindowsValidatorChannel = Readonly<{
  prepareLaunch: () => TrialWindowsValidatorLaunchRequest
  request: (authenticatedSid: string) => ReturnType<ReturnType<typeof createWindowsValidatorSession>['request']>
  consume: (authenticatedSid: string, message: unknown) => IndependentCodingValidation
  workerExited: (exitCode: number | null) => void
  fail: (error: Error) => void
  signal: AbortSignal
}>

export type TrialWindowsValidatorPreparation = NativeValidatorPreparation | Readonly<{
  mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR'
  expectedSid: string
  timeoutMs?: number
  transport: (channel: TrialWindowsValidatorChannel) => Promise<void>
}>

export function assertTrialWindowsValidatorPreparation(value: TrialWindowsValidatorPreparation): void {
  if (value?.mode === 'WINDOWS_SUPERVISED_TEST_ONLY' || value?.mode === 'WINDOWS_SUPERVISED_JOINT') { assertNativeValidatorPreparation(value); return }
  if (!value || value.mode !== 'OFFLINE_INJECTED_WINDOWS_VALIDATOR' || typeof value.expectedSid !== 'string'
    || !/^S-1-(?:\d+-)+\d+$/.test(value.expectedSid) || typeof value.transport !== 'function'
    || !Number.isSafeInteger(value.timeoutMs ?? 25000) || (value.timeoutMs ?? 25000) < 1
    || (value.timeoutMs ?? 25000) > 25000) throw new Error('TRIAL_WINDOWS_VALIDATOR_PREPARATION_REQUIRED')
}

export function snapshotTrialWindowsValidatorPreparation(value: TrialWindowsValidatorPreparation): TrialWindowsValidatorPreparation {
  assertTrialWindowsValidatorPreparation(value)
  return value.mode === 'OFFLINE_INJECTED_WINDOWS_VALIDATOR' ? Object.freeze({ ...value }) : value
}

export async function runTrialWindowsValidatorGate(snapshot: IndependentCodingSnapshot, options: TrialWindowsValidatorPreparation, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) throw new Error('TRIAL_WINDOWS_VALIDATOR_CANCELLED')
  assertTrialWindowsValidatorPreparation(options)
  const frozenSnapshot = structuredClone(snapshot)
  if (isWindowsCodingMode(snapshot.request.formal?.executionMode)) {
    if (options.mode !== 'WINDOWS_SUPERVISED_JOINT') throw new Error('VALIDATOR_NATIVE_FORMAL_PREPARATION_REQUIRED')
    assertNativeValidatorPreparation(options)
  }
  let delivered: IndependentCodingValidation | undefined
  const session = createWindowsValidatorSession(frozenSnapshot, options.expectedSid)
  const delivery = createWindowsValidatorDeliveryGate()
  const controller = new AbortController()
  const abortFromParent = () => { controller.abort(); fail(new Error('TRIAL_WINDOWS_VALIDATOR_CANCELLED')) }
  if (parentSignal?.aborted) controller.abort()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  let closed = false
  let failure: Error | undefined
  let launchPrepared = false
  const fail = (error: Error) => { failure ??= error; session.fail(); delivery.fail(failure) }
  const guard = <Value>(operation: () => Value): Value => {
    if (closed) throw new Error('TRIAL_WINDOWS_VALIDATOR_CHANNEL_CLOSED')
    try { return operation() } catch (error) {
      fail(error instanceof Error ? error : new Error('TRIAL_WINDOWS_VALIDATOR_CHANNEL_FAILED'))
      throw error
    }
  }
  const channel: TrialWindowsValidatorChannel = Object.freeze({
    prepareLaunch: () => guard(() => {
      if (launchPrepared) throw new Error('TRIAL_WINDOWS_VALIDATOR_LAUNCH_ALREADY_PREPARED')
      launchPrepared = true
      return structuredClone({ binding: session.binding, snapshot: frozenSnapshot })
    }),
    request: sid => guard(() => session.request(sid)),
    consume: (sid, message) => guard(() => {
      const validation = session.consume(sid, message)
      delivered = validation
      delivery.resultConsumed()
      return validation
    }),
    workerExited: exitCode => guard(() => delivery.workerExited(exitCode)),
    fail: error => guard(() => fail(error)), signal: controller.signal,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('TRIAL_WINDOWS_VALIDATOR_RESULT_TIMEOUT')
      fail(error)
      reject(error)
    }, options.timeoutMs ?? 25000)
  })
  try {
    const transfer = Promise.resolve().then(() => options.transport(channel)).catch(error => {
      fail(error instanceof Error ? error : new Error('TRIAL_WINDOWS_VALIDATOR_TRANSPORT_FAILED'))
      throw error
    })
    await Promise.race([Promise.all([transfer, delivery.completed]), timeout])
    if (failure) throw failure
    if (!delivered) throw new Error('VALIDATOR_DELIVERY_MISSING')
    const value = Object.freeze({ validation: delivered, evidenceDigest: sha256Canonical(frozenSnapshot.artifacts), native: options.mode === 'WINDOWS_SUPERVISED_JOINT' })
    deliveries.add(value)
    return value
  } finally { closed = true; clearTimeout(timer); controller.abort(); parentSignal?.removeEventListener('abort', abortFromParent) }
}
