import { Agent, Pool, buildConnector } from 'undici'
import { createLiveALoopbackProxyFetch, parseLiveALoopbackProxyURL } from './live-a-loopback-proxy.js'
import { observeTrialConnector, rememberTrialProxyFailure } from './trial-network-diagnostics.js'

export type TrialNetworkConfiguration = Readonly<{ mode: 'HTTP_CONNECT'; proxyUrl: string } | { mode: 'DIRECT' }>

export function parseTrialNetwork(value: unknown): TrialNetworkConfiguration {
  if (!value || typeof value !== 'object') throw new Error('TRIAL_NETWORK_CONFIGURATION_REQUIRED')
  const record = value as Record<string, unknown>
  if (record.mode === 'DIRECT' && Object.keys(record).length === 1) return Object.freeze({ mode: 'DIRECT' })
  if (record.mode === 'HTTP_CONNECT' && Object.keys(record).sort().join() === 'mode,proxyUrl') {
    try {
      const proxyUrl = parseLiveALoopbackProxyURL(record.proxyUrl)
      if (proxyUrl) return Object.freeze({ mode: 'HTTP_CONNECT', proxyUrl })
    } catch { throw new Error('TRIAL_NETWORK_CONFIGURATION_REJECTED') }
  }
  throw new Error('TRIAL_NETWORK_CONFIGURATION_REJECTED')
}

export async function createTrialNetworkRoute(nativeFetch: typeof fetch, configuration: unknown) {
  const network = parseTrialNetwork(configuration)
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('TRIAL_TLS_VERIFICATION_REQUIRED')
  if (network.mode === 'HTTP_CONNECT') {
    const route = await createLiveALoopbackProxyFetch(nativeFetch, network.proxyUrl)
    return Object.freeze({ ...route, fetchImpl: (async (target, init) => {
      try { return await route.fetchImpl(target, init) }
      catch (error) { rememberTrialProxyFailure(error); throw error }
    }) as typeof fetch })
  }
  // Keep the default per-origin Pool and TLS session cache boundaries.
  const dispatcher = new Agent({ factory: (origin, options) => new Pool(origin,
    { ...options, connect: observeTrialConnector(buildConnector({})) }) })
  return Object.freeze({ fetchImpl: ((target, init) => nativeFetch(target, { ...init, dispatcher } as RequestInit)) as typeof fetch,
    dispose() { void dispatcher.destroy().catch(() => undefined) } })
}
