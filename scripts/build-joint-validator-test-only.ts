import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire, isBuiltin } from 'node:module'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { build, version as esbuildVersion, type PluginBuild } from 'esbuild'
import ts from 'typescript'
import { NATIVE_VALIDATOR_FILES, assertNativeValidatorScope } from '../src/multi-agent/trial-native-validator.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { jointValidatorFixtureTask } from './joint-validator-test-only-fixture.js'
import { JOINT_CODE_FILES, jointCodePaths } from '../src/multi-agent/trial-joint-assets.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { preparePortableTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const recipe = pathToFileURL(path.join(source, 'scripts/build-t2-trusted-execution.mjs')).href
const { buildOptions, banner, nodeSha256, initializationOnly } = await import(recipe)
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const closedOptionalSourceMaps = { name: 'closed-optional-source-maps', setup(builder: PluginBuild) {
  builder.onResolve({ filter: /^source-map-support$/ }, () => ({ path: 'source-map-support', namespace: 'closed-optional' }))
  builder.onLoad({ filter: /.*/, namespace: 'closed-optional' }, () => ({ contents: 'throw new Error("OPTIONAL_SOURCE_MAPS_NOT_DEPLOYED")', loader: 'js' as const }))
} }
const jointBundleBanner = banner + '\nimport {fileURLToPath as jointFilename} from "node:url"; import {dirname as jointDirname} from "node:path"; const __filename=jointFilename(import.meta.url); const __dirname=jointDirname(__filename);'

/** Ordinary portable assets only. No candidate, Worker, WSL or Docker dispatch. */
export async function buildPortableTTLValidatorAssets(outputDirectory: string) {
  const output = path.resolve(outputDirectory)
  assert.ok(output.startsWith(path.resolve(source, '../outputs') + path.sep) && !existsSync(output), 'ORDINARY_NEW_OUTPUT_REQUIRED')
  for (let cursor = path.dirname(output); cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (existsSync(cursor)) assert.ok(!lstatSync(cursor).isSymbolicLink(), 'OUTPUT_REPARSE_REJECTED')
  }
  const require = createRequire(import.meta.url), compiler = require.resolve('typescript')
  const inputs = new Map<string, string>()
  const libraries = Object.fromEntries(readdirSync(path.dirname(compiler)).filter(file => /^lib\..*\.d\.ts$/.test(file)).map(file => {
    const input = path.join(path.dirname(compiler), file), content = readFileSync(input, 'utf8')
    inputs.set(input, hash(content)); return [file, content]
  }))
  const result = await build({ ...buildOptions, absWorkingDir: source, plugins: [closedOptionalSourceMaps],
    banner: { js: jointBundleBanner },
    stdin: { contents: `import ts from ${JSON.stringify(compiler.replaceAll('\\', '/'))}; export default ts; export const libraries=${JSON.stringify(libraries)};`,
      loader: 'ts', resolveDir: source, sourcefile: 'portable-ttl-compiler-entry.ts' },
    outfile: path.join(output, 'trusted/ttl-compiler.mjs') })
  assert.equal(result.outputFiles!.length, 1)
  for (const item of Object.values(result.metafile!.outputs)) assert.ok(item.imports.every(dependency => dependency.external && isBuiltin(dependency.path)), `NON_BUILTIN_RUNTIME_IMPORT:${JSON.stringify(item.imports)}`)
  for (const file of Object.keys(result.metafile!.inputs).filter(file => file !== 'portable-ttl-compiler-entry.ts' && file !== 'closed-optional:source-map-support')) inputs.set(file, hash(readFileSync(path.resolve(source, file))))
  for (const file of ['scripts/build-joint-validator-test-only.ts', 'scripts/build-t2-trusted-execution.mjs',
    'src/multi-agent/ttl-validator-assets.ts', 'src/multi-agent/real-model-coding-trial-task.ts',
    'package.json', 'package-lock.json', require.resolve('esbuild'),
    require.resolve(`@esbuild/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'}`)]) {
    inputs.set(file, hash(readFileSync(path.resolve(source, file))))
  }
  const assets = preparePortableTTLValidatorAssets(result.outputFiles![0].text)
  for (const [file, digest] of inputs) assert.equal(hash(readFileSync(path.resolve(source, file))), digest, 'BUILD_INPUT_CHANGED')
  const save = (relative: string, content: string) => {
    const destination = path.join(output, relative)
    mkdirSync(path.dirname(destination), { recursive: true }); writeFileSync(destination, content, { flag: 'wx' })
  }
  save('trusted/ttl-compiler.mjs', assets.compiler)
  save('ttl-runner.mjs', assets.runner)
  save('asset-contract.json', JSON.stringify({ ...assets.contract, assetDigest: assets.assetDigest }, null, 2) + '\n')
  save('build-contract.json', JSON.stringify({ status: 'ORDINARY_PORTABLE_ASSETS_NOT_DEPLOYED',
    assetDigest: assets.assetDigest, esbuildVersion, typescriptVersion: ts.version,
    dependencies: result.metafile, inputs: [...inputs].map(([file, sha256]) => ({ file, sha256 })),
    runtimePinned: false, candidateStarted: false, workerStarted: false, dockerStarted: false }, null, 2) + '\n')
  return assets
}
export async function buildFormalJointAssets(options: Readonly<{ output: string; versionRoot: string; nodePath: string }>) {
  const paths = jointCodePaths(options.versionRoot), output = path.resolve(options.output)
  assert.ok(output.startsWith(path.resolve(source, '../outputs') + path.sep) && !existsSync(output), 'ORDINARY_NEW_OUTPUT_REQUIRED')
  for (let cursor = path.dirname(output); cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (existsSync(cursor)) assert.ok(!lstatSync(cursor).isSymbolicLink(), 'OUTPUT_REPARSE_REJECTED')
  }
  assert.equal(hash(readFileSync(options.nodePath)), nodeSha256, 'FIXED_NODE_MISMATCH')
  const inputs = new Map<string, string>(), dependencies: unknown[] = []
  const save = (relative: string, content: string | Buffer) => {
    const destination = path.join(output, relative)
    mkdirSync(path.dirname(destination), { recursive: true }); writeFileSync(destination, content, { flag: 'wx' })
  }
  const bundle = async (contents: string, filename: string) => {
    const result = await build({ ...buildOptions, absWorkingDir: source,
      plugins: [closedOptionalSourceMaps],
      stdin: { contents, loader: 'ts', resolveDir: source, sourcefile: 'joint-asset-entry.ts' }, outfile: path.join(output, filename),
      banner: { js: jointBundleBanner } })
    for (const value of Object.values(result.metafile!.outputs)) assert.ok(value.imports.every(item => item.external && isBuiltin(item.path)), `NON_BUILTIN_DEPENDENCY:${JSON.stringify(value.imports)}`)
    for (const file of Object.keys(result.metafile!.inputs).filter(file => file !== 'joint-asset-entry.ts' && file !== 'closed-optional:source-map-support')) inputs.set(file, hash(readFileSync(path.resolve(source, file))))
    dependencies.push({ filename, imports: Object.values(result.metafile!.outputs).flatMap(value => value.imports), inputs: Object.keys(result.metafile!.inputs) })
    save(filename, Buffer.from(result.outputFiles![0].contents))
  }
  await bundle('export * from "./src/multi-agent/trial-joint-controller.ts"; import {jointControllerMain} from "./src/multi-agent/trial-joint-controller.ts"; async function main(){await jointControllerMain()} await main()', 'src/multi-agent/controller.mjs')
  await bundle('import "./scripts/windows-independent-validator-worker.ts"', 'src/multi-agent/validator.mjs')
  const require = createRequire(import.meta.url), compiler = require.resolve('typescript'), directory = path.dirname(compiler)
  const libraries = Object.fromEntries(readdirSync(directory).filter(file => /^lib\..*\.d\.ts$/.test(file)).map(file => {
    const content = readFileSync(path.join(directory, file), 'utf8'); inputs.set(path.join(directory, file), hash(content)); return [file, content]
  }))
  await bundle(`import ts from ${JSON.stringify(compiler.replaceAll('\\', '/'))}; export default ts; export const libraries=${JSON.stringify(libraries)};`, 'runtime/ttl-compiler.mjs')
  save('runtime/ttl-runner.mjs', createTTLRunner(pathToFileURL(paths.compiler).href, true))
  for (const file of JOINT_CODE_FILES.filter(file => file.startsWith('scripts/') || file === 'coding-v2-network-guard.mjs')) {
    const original = file === 'coding-v2-network-guard.mjs' ? 'test/coding-v2-network-guard.mjs' : file
    const content = readFileSync(path.join(source, original)); inputs.set(original, hash(content)); save(file, content)
  }
  save('node.exe', readFileSync(options.nodePath))
  inputs.set(options.nodePath, nodeSha256)
  for (const file of ['scripts/build-joint-validator-test-only.ts', 'scripts/build-t2-trusted-execution.mjs', 'src/multi-agent/real-model-coding-trial-task.ts', 'src/multi-agent/trial-joint-assets.ts', 'package.json', 'package-lock.json']) inputs.set(file, hash(readFileSync(path.join(source, file))))
  const files = JOINT_CODE_FILES.map(file => { const bytes = readFileSync(path.join(output, file)); return { path: file, length: bytes.length, sha256: hash(bytes) } })
  for (const [file, digest] of inputs) assert.equal(hash(readFileSync(path.resolve(source, file))), digest, 'BUILD_INPUT_CHANGED')
  save('build-contract.json', JSON.stringify({ layout: 'JOINT_CODE_V1', versionRoot: options.versionRoot, files,
    dependencies, inputs: [...inputs].map(([file, sha256]) => ({ file, sha256 })), nodeSha256, runnerSha256: files.find(file => file.path === 'runtime/ttl-runner.mjs')!.sha256,
    status: 'ORDINARY_ASSETS_ONLY_NOT_DEPLOYED', nativeStarted: false, roleMainExecuted: false }, null, 2))
  return { files, paths }
}

async function buildValidatorTestOnly() {
const [output, runId, nodePath] = process.argv.slice(2)
assert.equal(process.argv.length, 5, 'REQUIRED: OUTPUT RUN_ID FIXED_NODE')
assert.match(runId, /^[a-f0-9]{32}$/)
assert.ok(path.isAbsolute(output) && path.resolve(output).startsWith(path.resolve(source, '../outputs') + path.sep), 'ORDINARY_OUTPUTS_ONLY')
for (let current = path.resolve(output); current !== path.dirname(current); current = path.dirname(current)) {
  if (existsSync(current)) assert.ok(!lstatSync(current).isSymbolicLink(), 'OUTPUT_REPARSE_REJECTED')
}
const root = `C:\\Program Files\\MiniCodeJointController\\versions\\validator-${runId}`
assert.equal(existsSync(root), false, 'PROTECTED_VERSION_ALREADY_EXISTS')
assert.equal(hash(readFileSync(nodePath)), nodeSha256, 'FIXED_NODE_MISMATCH')
assert.equal(existsSync(output), false, 'NO_OUTPUT_OVERWRITE')
const stage = path.join(output, 'staged-code')
const save = (relative: string, content: string | Buffer) => {
  const file = path.join(output, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content, { flag: 'wx' })
}
const taskId = 'MINICODE_MAINLINE_VALIDATOR_SUPERVISION_TEST_ONLY'
const pins = new Map<string, string>()
const require = createRequire(import.meta.url)
for (const input of [require.resolve('esbuild'), require.resolve('@esbuild/win32-x64/esbuild.exe'), require.resolve('typescript')]) {
  pins.set(input, hash(readFileSync(input)))
}
const checks: unknown[] = []
for (const [entry, destination] of [['scripts/run-joint-validator-test-only.ts', NATIVE_VALIDATOR_FILES[0]],
  ['scripts/windows-independent-validator-worker.ts', NATIVE_VALIDATOR_FILES[1]]]) {
  const original = readFileSync(path.join(source, entry), 'utf8')
  let contents = original
  if (entry.includes('worker')) {
    const tree = ts.createSourceFile(entry, original, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const last = tree.statements.at(-1)!
    assert.equal(ts.transpileModule(original, { reportDiagnostics: true }).diagnostics?.length, 0)
    assert.ok(ts.isExpressionStatement(last) && ts.isAwaitExpression(last.expression))
    assert.ok(original.slice(last.getStart(tree), last.end).startsWith('await runWorker().catch('), 'WORKER_ENTRY_CHANGED')
    contents = original.slice(0, last.getStart(tree)) + '\nasync function main() {\n' + original.slice(last.getStart(tree), last.end) + '\n}\nawait main()\n'
  }
  const result = await build({ ...buildOptions, absWorkingDir: source,
    stdin: { contents, loader: 'ts', resolveDir: path.join(source, 'scripts'), sourcefile: path.basename(entry) }, outfile: path.join(stage, destination),
    define: { JOINT_TEST_ROOT: JSON.stringify(root), JOINT_TEST_RUN: JSON.stringify(runId), JOINT_TEST_TASK: JSON.stringify(taskId) } })
  assert.equal(result.outputFiles!.length, 1)
  for (const item of Object.values(result.metafile!.outputs)) {
    assert.ok(item.imports.every(dependency => dependency.external && isBuiltin(dependency.path)), 'NON_BUILTIN_RUNTIME_IMPORT')
  }
  for (const input of [...Object.keys(result.metafile!.inputs), entry]) pins.set(input, hash(readFileSync(path.resolve(source, input))))
  const bundle = result.outputFiles![0].text
  assert.ok(bundle.startsWith(banner + '\n'))
  save(`staged-code/${destination}`, bundle)
  const isolated = initializationOnly(bundle)
  const relative = `initialization/${destination}`
  save(relative, isolated.text)
  const guard = path.join(source, 'test/t2-host-initialization-guard.mjs')
  pins.set('test/t2-host-initialization-guard.mjs', hash(readFileSync(guard)))
  const execution = spawnSync(nodePath, ['--import', pathToFileURL(guard).href, path.join(output, relative)], {
    cwd: output, env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: process.env.TEMP, TMP: process.env.TMP },
    windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 })
  checks.push({ entry, destination, exitCode: execution.status, errorCode: execution.error?.name, stdout: execution.stdout,
    stderr: execution.stderr, bundleSha256: hash(bundle), mirrorSha256: hash(isolated.text), removed: isolated.removed,
    mainBoundary: { start: isolated.start, end: isolated.end },
    difference: entry.includes('worker') ? 'Worker terminal await/catch wrapped in main without changing static imports or executed statements; only terminal await main() removed from isolated mirror.'
      : 'Only terminal await main() removed. Full static dependency bytes retained; import.meta.url points to isolated ordinary mirror.' })
  assert.equal(execution.error, undefined)
  assert.equal(execution.status, 0, execution.stderr)
  assert.equal(execution.stdout, '')
  assert.equal(execution.stderr, '')
  save(`meta/${path.basename(destination)}.json`, JSON.stringify(result.metafile, null, 2))
}
for (const destination of NATIVE_VALIDATOR_FILES.slice(2)) {
  const input = destination === 'node/node.exe' ? nodePath : destination === 'controller/coding-v2-network-guard.mjs'
    ? path.join(source, 'test/coding-v2-network-guard.mjs') : path.join(source, destination)
  const bytes = readFileSync(input)
  save(`staged-code/${destination}`, bytes)
  pins.set(input, hash(bytes))
}
for (const input of ['scripts/build-joint-validator-test-only.ts', 'scripts/build-t2-trusted-execution.mjs', 'package.json', 'package-lock.json']) {
  pins.set(input, hash(readFileSync(path.join(source, input))))
}
for (const [input, digest] of pins) assert.equal(hash(readFileSync(path.resolve(source, input))), digest, 'INPUT_CHANGED_DURING_BUILD')
const task = jointValidatorFixtureTask(path.join(root, 'control', runId, 'input/session'), taskId, runId)
const deployment = { root, taskId, runId, taskDigest: sha256Canonical(task), attemptId: `${runId}-attempt-B`,
  assets: NATIVE_VALIDATOR_FILES.map(file => { const bytes = readFileSync(path.join(stage, file)); return { file, bytes: bytes.length, sha256: hash(bytes) } }) }
const digest = sha256Canonical(deployment)
assertNativeValidatorScope(deployment, digest)
save('staged-code/deployment.json', JSON.stringify(deployment, null, 2) + '\n')
save('initialization-results.json', JSON.stringify(checks, null, 2) + '\n')
save('task-preview.json', JSON.stringify(task, null, 2) + '\n')
save('build-contract.json', JSON.stringify({ buildOptions, esbuildVersion, typescriptVersion: ts.version, nodePath, nodeSha256,
  deploymentDigest: digest, manifestSha256: hash(readFileSync(path.join(stage, 'deployment.json'))),
  pins: [...pins].map(([file, sha256]) => ({ file, sha256 })),
  mode: 'WINDOWS_SUPERVISED_TEST_ONLY', candidateExecution: 'OFFLINE_MOCK', models: 'MOCK_PREFLIGHT',
  status: 'PASS_OFFLINE_INITIALIZATION_NOT_WINDOWS_PROOF', deployed: false, nativeWorkerStarted: false }, null, 2) + '\n')
console.log('PASS_OFFLINE_CONTROLLER_AND_WORKER_STATIC_INITIALIZATION_NOT_DEPLOYED')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--portable-ttl-validator-assets') {
    assert.equal(process.argv.length, 4, 'REQUIRED: --portable-ttl-validator-assets NEW_ORDINARY_OUTPUT')
    await buildPortableTTLValidatorAssets(process.argv[3])
  } else if (process.argv[2] === '--formal-assets') await buildFormalJointAssets({ output: process.argv[3], versionRoot: process.argv[4], nodePath: process.argv[5] })
  else await buildValidatorTestOnly()
}
