import assert from 'node:assert/strict'
import { it } from 'node:test'
import { captureTrustedAuthorization, type TrustedAuthorizationLookup } from '../src/multi-agent/trusted-authorization-lookup.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

it('coordinates explicitly while repeated lease assertions only read committed state', () => {
  const records = new Map([['approval', Object.freeze({ approved: true })]])
  let preparations = 0, reads = 0
  const source = trustedLookup(records), read = source.readCurrent!
  source.prepareCurrent = () => { preparations++ }
  source.readCurrent = ref => { reads++; return read(ref) }
  const lease = captureTrustedAuthorization(source, 'approval')
  assert.equal(preparations, 1)
  for (let i = 0; i < 5; i++) lease.assertCurrent()
  assert.equal(preparations, 1); assert.equal(reads, 6)
  lease.prepareCurrent(); lease.assertCurrent()
  assert.equal(preparations, 2); assert.equal(reads, 7)
})

it('preparation invalidates before capture and never permits a stale pure record to authorize', () => {
  const records = new Map([['approval', { approved: true }]])
  const source = trustedLookup(records)
  source.prepareCurrent = () => { records.delete('approval') }
  assert.throws(() => captureTrustedAuthorization(source, 'approval'), /AUTHORIZATION_UNAVAILABLE_OR_REVOKED/)
})

it('preparing all authorities before pure assertions catches a reentrant cross-authority revoke', () => {
  const records = new Map([['a', { approved: true }], ['b', { approved: true }]])
  const first = trustedLookup(records), second = trustedLookup(records)
  let revoke = false
  second.prepareCurrent = () => { if (revoke) records.delete('a') }
  const a = captureTrustedAuthorization(first, 'a'), b = captureTrustedAuthorization(second, 'b')
  revoke = true
  a.prepareCurrent(); b.prepareCurrent()
  assert.throws(() => a.assertCurrent(), /AUTHORIZATION_CHANGED_OR_REVOKED/)
  b.assertCurrent()
})

for (const mode of ['async-resolve', 'async-reject', 'invalid-result', 'throws'] as const) {
  it(`rejects ${mode} preparation before consuming a pure record`, async () => {
    let reads = 0
    const source = Object.assign(async () => ({ approved: true }), {
      readCurrent: () => { reads++; return { generation: '1', value: { approved: true } } },
      prepareCurrent: () => {
        if (mode === 'throws') throw new Error('PREPARATION_FAILED')
        if (mode === 'async-resolve') return Promise.resolve()
        if (mode === 'async-reject') return Promise.reject(new Error('LATE_PREPARATION_FAILED'))
        return true
      },
    }) as unknown as TrustedAuthorizationLookup<{ approved: boolean }>
    assert.throws(() => captureTrustedAuthorization(source, 'approval'), /PREPARATION/)
    assert.equal(reads, 0)
    await new Promise(resolve => setImmediate(resolve))
  })
}

it('pins both source capabilities and rejects equal-content generation replacement', () => {
  const value = Object.freeze({ approved: true }), records = new Map([['approval', value]])
  let prepares = 0
  const source = trustedLookup(records)
  source.prepareCurrent = () => { prepares++ }
  const lease = captureTrustedAuthorization(source, 'approval')
  source.prepareCurrent = () => { throw new Error('REPLACED_CAPABILITY') }
  source.readCurrent = () => { throw new Error('REPLACED_CAPABILITY') }
  lease.prepareCurrent(); lease.assertCurrent(); assert.equal(prepares, 2)
  records.set('approval', value)
  assert.throws(() => lease.assertCurrent(), /AUTHORIZATION_CHANGED_OR_REVOKED/)
})
