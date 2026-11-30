import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { readFixedRunCandidateFile } from '../src/multi-agent/docker-joint-automation.js'

it('ordinary fixed candidate reader accepts only canonical single-link regular files', () => {
  const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'fixed-run-readonly-fixture-'))
  const source = path.join(root, 'candidate.ts'), second = path.join(root, 'second.ts')
  writeFileSync(source, 'fixed bytes', { flag: 'wx' })
  assert.equal(readFixedRunCandidateFile(source, 64).toString(), 'fixed bytes')
  assert.throws(() => readFixedRunCandidateFile(source, 1), /FILE_IDENTITY_REJECTED/)
  mkdirSync(path.join(root, 'sub'))
  assert.throws(() => readFixedRunCandidateFile(root + path.sep + 'sub' + path.sep + '..' + path.sep + 'candidate.ts', 64), /PATH_CANONICAL_REQUIRED/)
  linkSync(source, second)
  assert.throws(() => readFixedRunCandidateFile(source, 64), /FILE_IDENTITY_REJECTED/)
  assert.throws(() => readFixedRunCandidateFile(second, 64), /FILE_IDENTITY_REJECTED/)
  assert.throws(() => readFixedRunCandidateFile(root, 65536))
  // Keep the ordinary fixture for inspection; no production paths are touched.
})
