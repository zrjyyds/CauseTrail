import { createIndependentReviewAuthority, type ExecutorReviewRequest } from './independent-review-authority.js'
import { assessReviewerDeployment, snapshotReviewerDeployment, type ReviewerDeploymentConfig } from './reviewer-deployment-config.js'
import { types } from 'node:util'

const MAX_COMMAND_BYTES = 65_536
/** Only a bounded JSON data snapshot may cross into the existing authority. */
function snapshotCommand(value: unknown): unknown {
  let nodes = 0, textBytes = 0
  const seen = new Set<object>()
  function copy(input: unknown, depth: number): unknown {
    if (++nodes > 4096 || depth > 32) throw new Error('INVALID_COMMAND_FRAME')
    if (typeof input === 'string') {
      textBytes += Buffer.byteLength(input, 'utf8')
      if (textBytes > MAX_COMMAND_BYTES) throw new Error('INVALID_COMMAND_FRAME')
      return input
    }
    if (input === null || typeof input === 'boolean' || (typeof input === 'number' && Number.isFinite(input))) return input
    if (typeof input !== 'object' || types.isProxy(input) || seen.has(input)) throw new Error('INVALID_COMMAND_FRAME')
    const array = Array.isArray(input)
    if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('INVALID_COMMAND_FRAME')
    const keys = Reflect.ownKeys(input)
    if (keys.length > 4096) throw new Error('INVALID_COMMAND_FRAME')
    const descriptors = Object.getOwnPropertyDescriptors(input)
    if (keys.some(key => typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value')
      || (key !== 'length' && !descriptors[key].enumerable))) throw new Error('INVALID_COMMAND_FRAME')
    seen.add(input)
    let result: unknown
    if (array) {
      const length = descriptors.length?.value
      if (!Number.isSafeInteger(length) || length > 4096 || keys.length !== length + 1) throw new Error('INVALID_COMMAND_FRAME')
      const values: unknown[] = []
      for (let index = 0; index < length; index++) {
        if (!Object.hasOwn(descriptors, index)) throw new Error('INVALID_COMMAND_FRAME')
        values.push(copy(descriptors[index].value, depth + 1))
      }
      result = values
    } else {
      const object: Record<string, unknown> = Object.create(null)
      for (const key of keys as string[]) {
        textBytes += Buffer.byteLength(key, 'utf8')
        if (textBytes > MAX_COMMAND_BYTES) throw new Error('INVALID_COMMAND_FRAME')
        object[key] = copy(descriptors[key].value, depth + 1)
      }
      result = object
    }
    seen.delete(input)
    return result
  }
  const result = copy(value, 0)
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_COMMAND_BYTES) throw new Error('INVALID_COMMAND_FRAME')
  return result
}

/** Owned by the independent control process. Production OS/peer authentication
 * is not supplied by this interface; tests may connect separate local processes.
 * No private-key or signer callback is given to the Executor-side adapter. */
export type ReviewerTestProcessTransport = Readonly<{
  sendRequest: (request: ExecutorReviewRequest, signal: AbortSignal) => Promise<void>
  subscribe: (handlers: Readonly<{
    command: (signedCommand: unknown) => void
    unavailable: () => void
  }>) => () => void
}>

/** Bridges the frozen V1 TRIAL authority, not a scoped Coding grant issuer.
 * The public source is suitable only for the original trial Host contract.
 * Broad Coding scope manifests must remain preparatory until a separately
 * audited versioned policy contract exists. LIVE_GATED is never opened here. */
export function createReviewerTestProcessChannel(options: Readonly<{
  config: ReviewerDeploymentConfig
  transport: ReviewerTestProcessTransport
  clock?: () => Date
}>) {
  let config: ReviewerDeploymentConfig
  try { config = snapshotReviewerDeployment(options.config) }
  catch { throw new Error('REVIEWER_TEST_CHANNEL_CONFIGURATION_REJECTED') }
  const assessment = assessReviewerDeployment(config)
  if (assessment.status !== 'TEST_CHANNEL_CONFIGURED' || config.mode !== 'TEST_ONLY') {
    throw new Error('REVIEWER_TEST_CHANNEL_CONFIGURATION_REJECTED')
  }
  let closed = false, receivedCommands = 0, acceptedCommands = 0, deliveredRequests = 0
  let unsubscribe: (() => void) | undefined
  const authority = createIndependentReviewAuthority({
    trustRoot: config.trustRoot,
    clock: options.clock,
    async deliverRequest(request, signal) {
      if (closed || signal.aborted) throw new Error('REVIEWER_CHANNEL_UNAVAILABLE')
      deliveredRequests++
      try { await options.transport.sendRequest(request, signal) }
      catch { close(); throw new Error('REVIEWER_CHANNEL_UNAVAILABLE') }
    },
  })
  function close() {
    if (closed) return
    closed = true
    authority.invalidate()
    try { unsubscribe?.() } catch { /* Authority remains invalidated. */ }
  }
  try {
    unsubscribe = options.transport.subscribe({
      command(value) {
        if (closed) return
        receivedCommands++
        try {
          if (authority.submit(snapshotCommand(value))) acceptedCommands++
          else close()
        } catch { close() }
      },
      unavailable: close,
    })
    if (closed) unsubscribe()
  } catch { close() }
  return Object.freeze({
    reviewSource: authority.reviewSource,
    close,
    summary: () => Object.freeze({
      protocol: 'FROZEN_V1_TRIAL_ONLY' as const,
      mode: 'TEST_ONLY' as const,
      closed, deliveredRequests, receivedCommands, acceptedCommands,
      realIndependentReviewReady: 'NO' as const,
      keyIsolation: 'NOT_VERIFIED' as const,
      scopedCodingAuthorization: 'UNSUPPORTED' as const,
    }),
  })
}
