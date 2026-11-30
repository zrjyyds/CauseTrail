import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import { preparePortableTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { buildPortableTTLValidatorAssets } from '../scripts/build-joint-validator-test-only.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectWindowsLinuxDockerTestInput, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL } from '../src/execution/windows-linux-docker-bridge.js'

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const candidate = `export class TTLCache<K,V>{
  private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
  set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
  has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
  get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
  delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}`

it('portable TTL assets bind compiler, runner, expected output and explicit non-authority', () => {
  const first = preparePortableTTLValidatorAssets('export default {}; export const libraries={};')
  const second = preparePortableTTLValidatorAssets('export default {}; export const libraries={ changed: true };')
  assert.match(first.runner, /from "\.\/trusted\/ttl-compiler\.mjs"/)
  assert.doesNotMatch(first.runner, /file:\/\/|[A-Z]:\\/)
  assert.equal(first.assetDigest, sha256Canonical(first.contract))
  assert.notEqual(first.assetDigest, second.assetDigest)
  assert.equal(first.contract.expectedStdoutSha256, sha256(first.expectedStdout))
  assert.equal(first.contract.candidateIsolation, 'SAME_NODE_PROCESS_TEST_ONLY')
  assert.equal(first.contract.executionAuthority, 'NONE')
  assert.equal(first.contract.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(first.contract.liveEnabled, false)
  assert.equal(Object.isFrozen(first.contract.files[0]), true)
})

it('portable TTL packaging rejects absent, special or unbounded compiler bytes', () => {
  for (const bytes of ['', 'bad\0asset', 'x'.repeat(16 * 1024 * 1024 + 1)]) {
    assert.throws(() => preparePortableTTLValidatorAssets(bytes), /COMPILER_ASSET_REJECTED/)
  }
})

it('sealed portable TTL build runs locally while current Bridge rejects its large compiler', async test => {
  const parent = process.env.MINICODE_VALIDATOR_TEST_OUTPUT ?? path.resolve('../outputs')
  const output = path.join(mkdtempSync(path.join(parent, 'portable-ttl-')), 'assets')
  const assets = await buildPortableTTLValidatorAssets(output)
  for (const file of assets.contract.files) {
    const bytes = readFileSync(path.join(output, file.path))
    assert.equal(bytes.length, file.bytes); assert.equal(sha256(bytes), file.sha256)
  }
  assert.equal(assets.contract.currentBridgeCompatibility, 'BLOCKED_ASSET_LIMIT')
  assert.throws(() => inspectWindowsLinuxDockerTestInput({ protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
    scope: 'TEST_ONLY', deploymentDigest: 'd'.repeat(64), requestId: 'portable-ttl', taskId: 'ttl-task', runId: 'ttl-run',
    imageId: 'sha256:' + 'e'.repeat(64), command: '/usr/local/bin/node', args: ['ttl-runner.mjs'],
    timeoutMs: 15000, maxOutputBytes: 8192,
    files: [{ path: 'trusted/ttl-compiler.mjs', content: assets.compiler, sha256: sha256(assets.compiler) }],
    environment: {} }), /BRIDGE_INPUT_FILE_REJECTED/)
  const execute = (source: string) => spawnSync(process.execPath, ['ttl-runner.mjs'], { cwd: output,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      MINICODE_CODING_FILES: JSON.stringify({ 'src/ttl-cache.ts': source }) },
    encoding: 'utf8', timeout: 15000, maxBuffer: 65536, windowsHide: true })
  const good = execute(candidate)
  assert.equal(good.error, undefined); assert.equal(good.status, 0, good.stderr)
  assert.equal(good.stdout, assets.expectedStdout); assert.equal(good.stderr, '')
  const bad = execute(candidate.replace('this.clock()>=entry.expires', 'this.clock()>entry.expires'))
  assert.equal(bad.error, undefined); assert.equal(bad.status, 1, bad.stderr)
  assert.notEqual(sha256(bad.stdout), assets.contract.expectedStdoutSha256)
  await assert.rejects(buildPortableTTLValidatorAssets(output), /ORDINARY_NEW_OUTPUT_REQUIRED/)
  test.diagnostic(JSON.stringify({ output, assetDigest: assets.assetDigest,
    compilerBytes: assets.contract.files[0].bytes, status: 'PASS_OFFLINE_PORTABLE_ASSETS_NOT_LINUX_RUNTIME',
    normalExit: good.status, badCandidateExit: bad.status, dockerStarted: false, workerStarted: false }))
})

it('same Node TTL candidate can forge exact runner output and remains explicitly TEST_ONLY', async test => {
  const parent = process.env.MINICODE_VALIDATOR_TEST_OUTPUT ?? path.resolve('../outputs')
  const output = path.join(mkdtempSync(path.join(parent, 'portable-ttl-forgery-')), 'assets')
  const assets = await buildPortableTTLValidatorAssets(output)
  const forged = `(globalThis as any).process.stdout.write(${JSON.stringify(assets.expectedStdout)}); (globalThis as any).process.exit(0);\n${candidate}`
  const execution = spawnSync(process.execPath, ['ttl-runner.mjs'], { cwd: output,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      MINICODE_CODING_FILES: JSON.stringify({ 'src/ttl-cache.ts': forged }) },
    encoding: 'utf8', timeout: 15000, maxBuffer: 65536, windowsHide: true })
  assert.equal(execution.error, undefined); assert.equal(execution.status, 0, execution.stderr)
  assert.equal(sha256(execution.stdout), assets.contract.expectedStdoutSha256)
  assert.equal(execution.stderr, '')
  assert.equal(assets.contract.candidateIsolation, 'SAME_NODE_PROCESS_TEST_ONLY')
  assert.equal(assets.contract.executionAuthority, 'NONE')
  assert.equal(assets.contract.formalAcceptance, 'NOT_VERIFIED')
  test.diagnostic(JSON.stringify({ output, finding: 'SAME_PROCESS_OUTPUT_FORGERY_CONFIRMED_SYNTHETIC_TEST_ONLY',
    formalAccepted: false, dockerStarted: false, workerStarted: false }))
})
