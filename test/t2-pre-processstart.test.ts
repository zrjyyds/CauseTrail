import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prestart } from './t2-pre-processstart-fixture.js'

test('actual pre-start body reaches the exact Process.Start boundary with live WRITE pin and ACL application explicitly withheld', { skip: process.platform !== 'win32' }, () => {
  console.log('OFFLINE_PRESTART_PARENT', JSON.stringify({ node: process.version, pathPresent: process.env.PATH !== undefined,
    environmentKeys: Object.keys(process.env).filter(key => ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].includes(key)).sort(),
    stageProvided: process.env.MINICODE_T2_PRESTART_STAGE !== undefined }))
  const result = prestart('valid')
  assert.equal(result.status, 0, JSON.stringify(result.output))
  assert.equal(result.output.status, 'OFFLINE_STOP_AT_EXACT_PROCESS_START')
  assert.equal(result.output.events.length, 1)
  assert.equal(result.output.events[0].kind, 'HOST_DISPATCH')
})

test('actual pre-start body rejects changed on-disk source despite an unchanged approved snapshot', { skip: process.platform !== 'win32' }, () => {
  const result = prestart('source-change')
  assert.equal(result.status, 1, JSON.stringify(result.output))
  assert.equal(result.output.code, 'PRESTART_WORKSPACE_CONTENT_REJECTED')
})

test('actual pre-start body rejects snapshot, SHA, Attempt, checker, environment and reparse substitution', { skip: process.platform !== 'win32' }, () => {
  for (const [mode, code] of [
    ['snapshot-change', 'PRESTART_WORKSPACE_CONTENT_REJECTED'], ['late-change', 'PRESTART_WORKSPACE_PIN_REJECTED'], ['bad-sha', 'CANDIDATE_SHA_REJECTED'],
    ['bad-attempt', 'FIXED_DISPATCH_REJECTED'], ['checker-change', 'FIXED_DISPATCH_REJECTED'],
    ['bad-env', 'CANDIDATE_ENVIRONMENT_REJECTED'], ['reparse', 'PRESTART_WORKSPACE_REPARSE_REJECTED'],
  ] as const) {
    const result = prestart(mode)
    assert.equal(result.status, 1, JSON.stringify(result.output))
    assert.equal(result.output.code, code)
  }
})
