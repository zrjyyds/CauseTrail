import type { Dispatcher } from 'undici'

/** Strict spelling avoids URL normalization accepting alternate IPs or hidden credentials. */
export function parseLiveALoopbackProxyURL(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value !== value.trim()
    || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/?$/.test(value)) {
    throw new Error('LIVE_A_PROXY_CONFIGURATION_INVALID')
  }
  const port = Number(value.match(/:([0-9]+)\/?$/)![1])
  if (port > 65535) throw new Error('LIVE_A_PROXY_CONFIGURATION_INVALID')
  const parsed = new URL(value)
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('LIVE_A_PROXY_CONFIGURATION_INVALID')
  }
  return value
}

/** Session-private adapter. No environment, global dispatcher, credential or network probing. */
export async function createLiveALoopbackProxyFetch(nativeFetch: typeof fetch, configured: unknown) {
  const uri = parseLiveALoopbackProxyURL(configured)
  if (uri === undefined) return Object.freeze({ fetchImpl: nativeFetch, dispose() {} })
  let dispatcher: Dispatcher
  try {
    const { ProxyAgent } = await import('undici')
    dispatcher = new ProxyAgent({ uri })
  } catch { throw new Error('LIVE_A_PROXY_UNAVAILABLE') }
  let disposed = false
  const fetchImpl: typeof fetch = (url, init) => {
    if (disposed) throw new Error('LIVE_A_PROXY_CLOSED')
    const options: RequestInit & { dispatcher: Dispatcher } = { ...init, dispatcher }
    // Preserve the original Promise and synchronous throws. Never fall back to direct Fetch.
    return nativeFetch(url, options)
  }
  return Object.freeze({ fetchImpl, dispose() {
    if (disposed) return
    disposed = true
    // Called after Bootstrap has finished/disposed. Destroy also bounds lingering requests;
    // graceful close could wait indefinitely for a noncooperative response body.
    try { void dispatcher.destroy().then(undefined, () => undefined) } catch { /* Cleanup never replaces the session result. */ }
  } })
}
