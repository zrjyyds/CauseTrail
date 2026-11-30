import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import ts from 'typescript'
import { buildPortableTTLValidatorAssets } from '../scripts/build-joint-validator-test-only.js'
import { TTL_DEFECTIVE_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
import { TTL_DOCKER_CAPABILITY_GUARD, TTL_DOCKER_CAPABILITY_REQUIREMENTS } from '../src/multi-agent/ttl-docker-capability-contract.js'
import { createDockerTTLBehaviorInput, evaluateDockerTTLBehaviorOutput, inspectDockerTTLCompileOutput,
  prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { createDockerJointValidatorExecution } from '../src/multi-agent/validator-trusted-execution.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const fixed = TTL_DEFECTIVE_STARTER.replace('this.clock() > entry.expires', 'this.clock() >= entry.expires')
const outputParent = path.resolve('../outputs/causetrail-docker-joint-closure-20261107')
let setup: ReturnType<typeof fixture> | undefined
async function fixture() {
  await mkdir(outputParent, { recursive: true })
  const root = await mkdtemp(path.join(outputParent, 'validator-observation-'))
  const compilerRoot = path.join(root, 'compiler-assets')
  const portable = await buildPortableTTLValidatorAssets(compilerRoot)
  const assets = prepareDockerTTLValidatorAssets(portable.compiler)
  await writeFile(path.join(compilerRoot, 'ttl-compile.mjs'), assets.compileRunner, { flag: 'wx' })
  await writeFile(path.join(root, 'test-manifest.json'), JSON.stringify(assets.contract, null, 2) + '\n', { flag: 'wx' })
  return { root, compilerRoot, assets }
}
const ready = () => setup ??= fixture()
async function compile(source: string, label: string) {
  const prepared = await ready(), nonce = randomUUID()
  const root = await mkdtemp(path.join(prepared.root, label + '-'))
  await mkdir(path.join(root, 'src'))
  await writeFile(path.join(root, 'src/ttl-cache.ts'), source, { flag: 'wx' })
  await writeFile(path.join(root, 'validator-challenge.json'), JSON.stringify({ protocol: 'causetrail-ttl-compile-challenge-v1',
    nonce, candidateSha256: sha(source) }), { flag: 'wx' })
  const argv = [path.join(prepared.compilerRoot, 'ttl-compile.mjs')]
  const result = spawnSync(process.execPath, argv, { cwd: root, windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, encoding: 'utf8', timeout: 15000, maxBuffer: 262144 })
  await writeFile(path.join(root, 'compile.stdout'), result.stdout ?? '', { flag: 'wx' })
  await writeFile(path.join(root, 'compile.stderr'), result.stderr ?? '', { flag: 'wx' })
  await writeFile(path.join(root, 'compile-exit.json'), JSON.stringify({ scope: 'LOCAL_NODE_OFFLINE_NOT_DOCKER',
    program: process.execPath, argv, cwd: root, pid: process.pid, status: result.status, signal: result.signal,
    sourceSha256: sha(source), stdoutSha256: sha(result.stdout ?? ''), stderrSha256: sha(result.stderr ?? ''),
    firstError: result.error?.message ?? result.stderr?.split(/\r?\n/).find(line => /Error:|AssertionError/.test(line)) ?? null,
    error: result.error?.message ?? null }, null, 2) + '\n', { flag: 'wx' })
  return { ...prepared, root, nonce, source, result }
}
async function collect(compilation: Awaited<ReturnType<typeof compile>>, adapterOverride?: string) {
  const { root: compilationRoot, assets, nonce, result, source } = compilation
  const root = await mkdtemp(path.join(compilationRoot, 'collector-'))
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
  const compiled = inspectDockerTTLCompileOutput(result.stdout, nonce, sha(source))
  await writeFile(path.join(root, 'ttl-candidate-worker.mjs'), assets.candidateWorker, { flag: 'wx' })
  await writeFile(path.join(root, 'ttl-candidate-adapter.mjs'), adapterOverride ?? assets.candidateAdapter, { flag: 'wx' })
  await writeFile(path.join(root, 'validator-candidate-input.json'), JSON.stringify(createDockerTTLBehaviorInput(compiled.compiled, nonce)), { flag: 'wx' })
  const observed = spawnSync(process.execPath, ['ttl-candidate-worker.mjs'], { cwd: root, windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, encoding: 'utf8', timeout: 10000, maxBuffer: 262144 })
  await writeFile(path.join(root, 'collector.stdout'), observed.stdout ?? '', { flag: 'wx' })
  await writeFile(path.join(root, 'collector.stderr'), observed.stderr ?? '', { flag: 'wx' })
  await writeFile(path.join(root, 'collector-exit.json'), JSON.stringify({ scope: 'LOCAL_NODE_OFFLINE_NOT_DOCKER', status: observed.status,
    signal: observed.signal, error: observed.error?.message ?? null, untrustedAdapterFaultInjection: adapterOverride !== undefined,
    stdoutSha256: sha(observed.stdout ?? ''),
    stderrSha256: sha(observed.stderr ?? '') }, null, 2) + '\n', { flag: 'wx' })
  return observed
}

it('TTL collector is separate from candidate evaluation and contract declares the restricted source capability', () => {
  const assets = prepareDockerTTLValidatorAssets('export default {}; export const libraries={};')
  assert.equal(assets.contract.files.length, 4)
  assert.equal(assets.contract.observationIsolation, 'CAPABILITY_CHECKED_TTL_CHILD_WITH_TRUSTED_STEP_COLLECTOR')
  assert.deepEqual(assets.contract.capabilityRequirements, TTL_DOCKER_CAPABILITY_REQUIREMENTS)
  assert.equal(assets.contract.capabilityGuardSha256, sha(TTL_DOCKER_CAPABILITY_GUARD))
  assert.doesNotMatch(assets.candidateWorker, /new Function|eval\(/)
  assert.match(assets.candidateWorker, /kind:'CALL'/)
  assert.match(assets.candidateAdapter, /new Function/)
  assert.match(assets.compileRunner, /TTL_DOCKER_CAPABILITY_SUBSET_REJECTED/)
  assert.ok(assets.compileRunner.indexOf('TTL_DOCKER_CAPABILITY_SUBSET_REJECTED') < assets.compileRunner.indexOf('ts.transpileModule('))
})

it('real sealed compiler and step collector accept the valid TTL subset and ten actual behavior cases', async test => {
  const compilation = await compile(fixed, 'valid')
  const result = await collect(compilation)
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '')
  assert.equal(evaluateDockerTTLBehaviorOutput(result.stdout, compilation.nonce).checks, 10)
  test.diagnostic(JSON.stringify({ root: compilation.root, scope: 'LOCAL_SEALED_COMPILER_AND_PROCESS_COLLECTOR_ONLY',
    testManifestDigest: compilation.assets.testManifestDigest, dockerCalls: 0, modelCalls: 0 }))
})

it('real collector observes the original exact-expiry defect instead of granting a source-check PASS', async () => {
  const compilation = await compile(TTL_DEFECTIVE_STARTER, 'exact-expiry-defect')
  const result = await collect(compilation)
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
  assert.throws(() => evaluateDockerTTLBehaviorOutput(result.stdout, compilation.nonce), /BEHAVIOR_REJECTED/)
})

for (const [label, source] of [
  ['json-monkey-patch', `JSON.stringify = (..._args: any[]) => 'forged observations';\n${fixed}`],
  ['stdout-protocol-spoof', `(globalThis as any).process.stdout.write('{"protocol":"causetrail-ttl-step-v1","value":{"kind":"ok"}}');\n${fixed}`],
  ['dynamic-constructor', fixed.replace('const now =', `(this as any)['constructor']['constructor']('return process')();\n    const now =`)],
  ['builtin-write', fixed.replace('const now =', `(Number as any).isFinite = () => true;\n    const now =`)],
  ['clock-capability-alias', fixed.replace('const now =', `const stolen = this.clock;\n    const now =`)],
] as const) {
  it(`sealed compiler rejects ${label} before producing executable candidate output`, async () => {
    const compilation = await compile(source, label)
    assert.equal(compilation.result.error, undefined)
    assert.notEqual(compilation.result.status, 0)
    assert.equal(compilation.result.stdout, '')
    assert.match(compilation.result.stderr, /TTL_DOCKER_CAPABILITY_SUBSET_REJECTED/)
  })
}

it('AST capability gate rejects reflection, callbacks, assignment, mutation aliases and hidden initialization', () => {
  const check = new Function('ts', 'source', TTL_DOCKER_CAPABILITY_GUARD) as (parser: typeof ts, source: string) => void
  assert.doesNotThrow(() => check(ts, fixed))
  for (const source of [
    fixed.replace('this.entries.get(key)', 'this.entries["get"](key)'),
    fixed.replace('const now =', 'const stolen = this.entries; const now ='),
    fixed.replace('const now =', 'const f = () => 1; const now ='),
    fixed.replace('const now =', '(this as any).clock = () => 0; const now ='),
    fixed.replace('const now =', 'this.entries.set(key, {value, expires: 1}); (this as any).entries = new Map(); const now ='),
    fixed.replace('private readonly entries', 'static trap = Date.now(); private readonly entries'),
    fixed.replace('export class TTLCache<K, V>', 'export class TTLCache<K, V> extends Map<K,V>'),
    fixed.replace('return this.live(key)?.value', 'return (this.live(key) as any).constructor'),
    fixed.replace('return this.live(key)?.value', 'return ({get value(){return undefined}} as any).value'),
  ]) assert.throws(() => check(ts, source), /CAPABILITY_SUBSET_REJECTED/)
})

it('ordinary caller cannot upgrade the new fixed observation contract into FORMAL execution authority', () => {
  const assets = prepareDockerTTLValidatorAssets('export default {}; export const libraries={};')
  assert.throws(() => createDockerJointValidatorExecution({ mode: 'FORMAL', taskId: 'task', runId: 'run',
    candidatePath: path.resolve('candidate.ts'), candidateSha256: 'a'.repeat(64), installationDigest: 'b'.repeat(64),
    runGrantDigest: 'c'.repeat(64), admissionRequestDigest: 'd'.repeat(64), imageId: 'sha256:' + 'e'.repeat(64),
    runtimeSha256: 'f'.repeat(64), containerProgram: '/usr/local/bin/node', assets,
    protectedAuthority: {} as never }), /PROTECTED.*(REQUIRED|REJECTED)/)
  const changed = { ...assets, candidateAdapter: assets.candidateAdapter + '\n// caller replacement' }
  assert.throws(() => createDockerJointValidatorExecution({ mode: 'FORMAL', taskId: 'task', runId: 'run',
    candidatePath: path.resolve('candidate.ts'), candidateSha256: 'a'.repeat(64), installationDigest: 'b'.repeat(64),
    runGrantDigest: 'c'.repeat(64), admissionRequestDigest: 'd'.repeat(64), imageId: 'sha256:' + 'e'.repeat(64),
    runtimeSha256: 'f'.repeat(64), containerProgram: '/usr/local/bin/node', assets: changed }), /DEFINITION_REJECTED/)
})

let protocolSetup: ReturnType<typeof compile> | undefined
for (const attack of ['whole-observations', 'wrong-sequence', 'late-output', 'child-nonzero', 'child-stderr'] as const) {
  it(`collector protocol rejects ${attack} from a deliberately replaced TEST_ONLY child adapter`, async () => {
    const compilation = await (protocolSetup ??= compile(fixed, 'protocol-fault-injections'))
    const adapter = attack === 'whole-observations'
      ? `import readline from 'node:readline';for await(const line of readline.createInterface({input:process.stdin})){JSON.parse(line);process.stdout.write(JSON.stringify({observations:[],protocol:'causetrail-ttl-candidate-observations-v1'})+String.fromCharCode(10))}`
      : attack === 'wrong-sequence' ? compilation.assets.candidateAdapter.replaceAll('seq:request.seq,value', 'seq:request.seq+1,value')
        : compilation.assets.candidateAdapter + (attack === 'late-output' ? `\nprocess.stdout.write('unexpected late output'+String.fromCharCode(10))`
          : attack === 'child-nonzero' ? '\nprocess.exitCode=3' : `\nprocess.stderr.write('injected adapter failure'+String.fromCharCode(10))`)
    const result = await collect(compilation, adapter)
    assert.equal(result.error, undefined)
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /ERR_ASSERTION|SyntaxError/)
  })
}
