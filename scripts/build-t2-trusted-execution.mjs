import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import process, { env, stdout } from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(source, 'package.json'))
const { build, version: esbuildVersion } = require('esbuild')
const ts = require('typescript')
const originalRun = '3c826f7984244ba4adc084075be75005'
export const banner = 'import {createRequire as t2CreateRequire} from "node:module"; const require=t2CreateRequire(import.meta.url);'
export const nodeSha256 = '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94'
export const sha256 = content => createHash('sha256').update(content).digest('hex')
export const buildOptions = Object.freeze({ bundle: true, platform: 'node', format: 'esm', target: 'node20',
  metafile: true, write: false, logLevel: 'silent', banner: { js: banner } })

export function initializationOnly(bundle) {
  const tree = ts.createSourceFile('t2-host.mjs', bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(tree.parseDiagnostics.length, 0, 'BUNDLE_PARSE_FAILED')
  const last = tree.statements.at(-1)
  assert.ok(ts.isExpressionStatement(last) && ts.isAwaitExpression(last.expression), 'MAIN_BOUNDARY_MISSING')
  const call = last.expression.expression
  assert.ok(ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'main'
    && call.arguments.length === 0, 'MAIN_BOUNDARY_CHANGED')
  const removed = bundle.slice(last.getStart(tree), last.end)
  assert.match(removed, /^await main\(\);?$/)
  return { text: bundle.slice(0, last.getStart(tree)) + bundle.slice(last.end),
    removed, start: last.getStart(tree), end: last.end }
}

function assertOrdinaryPath(directory) {
  const allowed = path.resolve(source, '../outputs') + path.sep
  assert.ok(path.resolve(directory).startsWith(allowed), 'ORDINARY_OUTPUTS_ONLY')
  let current = path.resolve(directory)
  while (current !== path.dirname(current)) {
    if (fs.existsSync(current)) assert.ok(!fs.lstatSync(current).isSymbolicLink(), 'OUTPUT_REPARSE_REJECTED')
    current = path.dirname(current)
  }
}

function bind(text, runId) {
  assert.ok(text.includes(originalRun), 'SOURCE_RUN_BINDING_CHANGED')
  const bound = text.replaceAll(originalRun, runId).replaceAll('rerun-v2-', 'recovery-')
  assert.ok(!bound.includes(originalRun) && !bound.includes('rerun-v2-'))
  return bound
}

export async function buildT2({ output, runId, nodePath }) {
  assert.match(runId, /^[a-f0-9]{32}$/)
  assert.ok(![originalRun, 'ef7771729c2e40d289788c450277cebe', '208083362b05431daceb4fbd54caa171',
    'ba073955201445c294dbeb81cccb6fb2', '5914b6aca80f46b9acc7b8e688075457',
    'd57740d735444860a9fe11cdf23b8019'].includes(runId), 'CONSUMED_RUN_REJECTED')
  assertOrdinaryPath(output)
  assert.equal(sha256(fs.readFileSync(nodePath)), nodeSha256, 'FIXED_NODE_MISMATCH')
  const stage = path.join(output, 'staged-code')
  assert.equal(fs.existsSync(stage), false, 'NO_STAGE_OVERWRITE')
  const versionRoot = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\recovery-' + runId
  assert.equal(fs.existsSync(versionRoot), false, 'PROTECTED_VERSION_ALREADY_EXISTS')
  const taskId = 'MINICODE_MAINLINE_T2_TRUSTED_EXECUTION_V1'
  const attempts = { A: 't2-recovery-' + runId + '-A', B: 't2-recovery-' + runId + '-B' }
  const write = (relative, content) => {
    const destination = path.join(output, relative)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, content, { flag: 'wx' })
  }
  const hostPath = 'scripts/t2-trusted-execution-host.ts'
  const supervisorPath = 'scripts/t2-trusted-execution-supervisor.ps1'
  const host = bind(fs.readFileSync(path.join(source, hostPath), 'utf8'), runId)
  const supervisor = bind(fs.readFileSync(path.join(source, supervisorPath), 'utf8'), runId)
  assert.ok(host.includes(versionRoot.replaceAll('\\', '\\\\')) && supervisor.includes(versionRoot))
  const hostTree = ts.createSourceFile(hostPath, host, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  assert.equal(hostTree.parseDiagnostics.length, 0, 'HOST_SOURCE_PARSE_FAILED')
  for (const statement of hostTree.statements.slice(0, -1)) {
    assert.ok(ts.isImportDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement), 'UNREVIEWED_TOP_LEVEL_EFFECT')
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) assert.ok(ts.isStringLiteral(declaration.initializer), 'NON_LITERAL_TOP_LEVEL_STATE')
    }
  }
  const result = await build({ ...buildOptions, stdin: { contents: host, resolveDir: path.join(source, 'scripts'),
    sourcefile: 't2-trusted-execution-host.ts', loader: 'ts' }, absWorkingDir: source,
    outfile: path.join(stage, 'src/multi-agent/t2-host.mjs') })
  assert.equal(result.outputFiles.length, 1)
  for (const item of Object.values(result.metafile.outputs)) {
    assert.ok(item.imports.every(dependency => dependency.external && isBuiltin(dependency.path)), 'NON_BUILTIN_RUNTIME_IMPORT')
  }
  const bundle = result.outputFiles[0].text
  assert.ok(bundle.startsWith(banner + '\n'), 'BANNER_MISSING')
  assert.ok(bundle.includes('PATH: path') && bundle.includes('"System32"'), 'MINIMAL_PATH_MISSING')
  assert.ok(bundle.includes('SERVER_HELPER_SPAWNED') && bundle.includes('BROKER_READY'), 'STARTUP_CONTRACT_MISSING')
  const pins = Object.keys(result.metafile.inputs).map(relative => ({ path: relative,
    sha256: sha256(fs.readFileSync(path.resolve(source, relative))) }))
  for (const input of ['package.json', 'package-lock.json', require.resolve('esbuild'),
    require.resolve('@esbuild/win32-x64/esbuild.exe'), require.resolve('typescript')]) {
    const relative = path.relative(source, path.resolve(source, input))
    pins.push({ path: relative, sha256: sha256(fs.readFileSync(path.resolve(source, relative))) })
  }
  pins.push({ path: 'scripts/build-t2-trusted-execution.mjs', sha256: sha256(fs.readFileSync(fileURLToPath(import.meta.url))) })
  write('reviewed-host.ts', host)
  write('staged-code/src/multi-agent/t2-host.mjs', result.outputFiles[0].contents)
  write('staged-code/scripts/t2-trusted-execution-supervisor.ps1', supervisor)
  write('staged-code/node.exe', fs.readFileSync(nodePath))
  const copies = [['test/coding-v2-network-guard.mjs', 'coding-v2-network-guard.mjs'],
    ...['t2-candidate-bootstrap.mjs', 't2-broker-probe.ps1', 't2-owned-process-native.cs',
      'windows-coding-v2-pipe-native.ps1', 'windows-coding-v2-pipe-native.cs'].map(name => ['scripts/' + name, 'scripts/' + name])]
  for (const [input, destination] of copies) {
    const content = fs.readFileSync(path.join(source, input))
    write('staged-code/' + destination, content)
    pins.push({ path: input, sha256: sha256(content) })
  }
  pins.push({ path: supervisorPath, sha256: sha256(fs.readFileSync(path.join(source, supervisorPath))) })
  const files = ['node.exe', 'coding-v2-network-guard.mjs', 'src/multi-agent/t2-host.mjs',
    'scripts/t2-trusted-execution-supervisor.ps1', ...copies.slice(1).map(([, destination]) => destination)].map(relative => {
    const content = fs.readFileSync(path.join(stage, relative))
    return { path: relative, length: content.length, sha256: sha256(content) }
  })
  assert.equal(files.length, 9)
  const manifest = { taskId, runId, versionRoot, attempts,
    candidateSha256: sha256('export function add(a, b) { return a + b }\n'), files,
    command: { program: path.join(versionRoot, 'code/node.exe'), args: ['check.mjs'], cwd: '.', timeoutMs: 15000, maxOutputBytes: 8192 },
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0,
      maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 } }
  const isolated = initializationOnly(bundle)
  write('initialization/src/multi-agent/t2-host.mjs', isolated.text)
  write('initialization/src/multi-agent/t2-host-without-banner.mjs', isolated.text.slice(banner.length + 1))
  const bootstrap = fs.readFileSync(path.join(stage, 'scripts/t2-candidate-bootstrap.mjs'), 'utf8')
  assert.ok(bootstrap.includes("PATH: path.join(process.env.SystemRoot ?? 'C:\\\\Windows', 'System32')"))
  assert.ok(bootstrap.includes('BROKER_PROBE_EXITED_BEFORE_ALLOW'))
  const systemRoot = env.SystemRoot ?? 'C:\\Windows'
  const environment = { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: env.TEMP, TMP: env.TMP, PATH: path.join(systemRoot, 'System32') }
  const guard = path.join(source, 'test/t2-host-initialization-guard.mjs')
  pins.push({ path: 'test/t2-host-initialization-guard.mjs', sha256: sha256(fs.readFileSync(guard)) })
  const checks = []
  for (const [label, relative] of [['FIXED_FULL_CLOSURE', 'initialization/src/multi-agent/t2-host.mjs'],
    ['MISSING_BANNER_FULL_CLOSURE', 'initialization/src/multi-agent/t2-host-without-banner.mjs']]) {
    const execution = spawnSync(nodePath, ['--import', pathToFileURL(guard).href, path.join(output, relative)], {
      cwd: output, env: environment, windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 })
    checks.push({ label, exitCode: execution.status, signal: execution.signal, errorCode: execution.error?.code,
      stdout: execution.stdout, stderr: execution.stderr, sha256: sha256(fs.readFileSync(path.join(output, relative))) })
  }
  write('initialization-results.json', JSON.stringify(checks, null, 2) + '\n')
  assert.equal(checks[0].errorCode, undefined)
  assert.equal(checks[0].exitCode, 0, checks[0].stderr)
  assert.equal(checks[0].stdout, '')
  assert.equal(checks[0].stderr, '')
  assert.equal(checks[1].errorCode, undefined)
  assert.equal(checks[1].exitCode, 1)
  assert.match(checks[1].stderr, /Dynamic require of "node:assert" is not supported/)
  const syntax = spawnSync(nodePath, ['--check', path.join(stage, 'src/multi-agent/t2-host.mjs')], {
    env: environment, windowsHide: true, encoding: 'utf8', timeout: 10000 })
  assert.equal(syntax.error, undefined)
  assert.equal(syntax.status, 0, syntax.stderr)
  for (const pin of pins) assert.equal(sha256(fs.readFileSync(path.resolve(source, pin.path))), pin.sha256, 'INPUT_CHANGED_DURING_BUILD')
  write('staged-code/assets.json', JSON.stringify(manifest, null, 2) + '\n')
  write('bundle-meta.json', JSON.stringify(result.metafile, null, 2) + '\n')
  write('build-contract.json', JSON.stringify({ taskId, runId, versionRoot, attempts, buildOptions,
    esbuildVersion, typescriptVersion: ts.version, nodeSha256, nodePath, pins, transformedHostSha256: sha256(host),
    productionHostSha256: sha256(bundle), manifestSha256: sha256(fs.readFileSync(path.join(stage, 'assets.json'))),
    initialization: { ...isolated, text: undefined, outputSha256: sha256(isolated.text),
      difference: 'Only the terminal await main() statement is removed; all preceding bytes and static dependencies are unchanged. import.meta.url uses an ordinary isolated mirror, not the protected version.' },
    status: 'PASS_OFFLINE_ONLY', windowsIdentityIpcTokenJob: 'NOT_VERIFIED', deployed: false, supervisorStarted: false,
    environmentNames: Object.keys(environment) }, null, 2) + '\n')
  stdout.write('PASS_OFFLINE_FULL_HOST_DEPENDENCY_INITIALIZATION\n')
  return manifest
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 8, 'REQUIRED: --output DIR --run-id HEX --node FIXED_NODE')
  const options = Object.fromEntries([2, 4, 6].map(index => [process.argv[index], process.argv[index + 1]]))
  assert.deepEqual(Object.keys(options).sort(), ['--node', '--output', '--run-id'])
  await buildT2({ output: path.resolve(options['--output']), runId: options['--run-id'], nodePath: options['--node'] })
}
