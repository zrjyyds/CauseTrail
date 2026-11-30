import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { it } from 'node:test'
import { prepareSeparatedTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { buildPortableTTLValidatorAssets } from '../scripts/build-joint-validator-test-only.js'

const candidate = `export class TTLCache<K,V>{
 private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
 set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
 has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
 get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
 delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}`
let ready: ReturnType<typeof fixture> | undefined
async function fixture() {
  const parent = process.env.MINICODE_VALIDATOR_TEST_OUTPUT ?? path.resolve('../outputs')
  const root = await mkdtemp(path.join(parent, 'separated-ttl-'))
  const directory = path.join(root, 'assets')
  const portable = await buildPortableTTLValidatorAssets(directory)
  const assets = prepareSeparatedTTLValidatorAssets(portable.compiler)
  await writeFile(path.join(directory, 'ttl-controller.mjs'), assets.runner, { flag: 'wx' })
  await writeFile(path.join(directory, 'ttl-candidate-worker.mjs'), assets.candidateWorker, { flag: 'wx' })
  return { directory, assets }
}
const setup = () => ready ??= fixture()
async function execute(source: string) {
  const { directory, assets } = await setup()
  const result = spawnSync(process.execPath, ['ttl-controller.mjs'], { cwd: directory,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      MINICODE_CODING_FILES: JSON.stringify({ 'src/ttl-cache.ts': source }) },
    windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 131072 })
  return { result, assets }
}

it('separated TTL manifest places fixed assets in installation inventory and does not grant FORMAL', () => {
  const assets = prepareSeparatedTTLValidatorAssets('export default {}; export const libraries={};')
  assert.doesNotMatch(assets.runner, /new Function|eval\(/)
  assert.match(assets.candidateWorker, /new Function/)
  assert.equal(assets.contract.files.length, 3)
  assert.equal(assets.contract.directory, 'validator-assets')
  assert.equal(assets.contract.bridgeTransport, 'ASSET_REFERENCE_ONLY_NO_LARGE_COMPILER_TRANSFER')
  assert.equal(assets.contract.candidateIsolation, 'SEPARATE_PROCESS_TEST_ONLY')
  assert.equal(assets.contract.executionAuthority, 'NONE')
})

it('trusted TTL controller judges ten behavior cases outside the candidate process', async () => {
  const { result, assets } = await execute(candidate)
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, assets.expectedStdout)
  assert.equal(result.stderr, '')
})

it('TTL off-by-one behavior is rejected by the separate control process', async () => {
  const { result, assets } = await execute(candidate.replace('this.clock()>=entry.expires', 'this.clock()>entry.expires'))
  assert.equal(result.error, undefined); assert.equal(result.status, 1)
  assert.notEqual(result.stdout, assets.expectedStdout)
  assert.equal(result.stderr, '')
})

it('candidate exact legacy PASS stdout and process.exit cannot forge separate controller PASS', async () => {
  const { assets } = await setup()
  const forged = `(globalThis as any).process.stdout.write(${JSON.stringify(assets.expectedStdout)});(globalThis as any).process.exit(0);\n${candidate}`
  const { result } = await execute(forged)
  assert.equal(result.error, undefined); assert.notEqual(result.status, 0)
  assert.notEqual(result.stdout, assets.expectedStdout)
  assert.match(result.stderr, /ERR_ASSERTION/)
})
