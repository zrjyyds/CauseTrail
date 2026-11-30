import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'
import { createJointDeploymentManifest, JOINT_STAGE_LIMITS } from '../src/multi-agent/trial-joint-readiness.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

const [output, nodeTarget] = process.argv.slice(2)
if (!output || !nodeTarget || !path.isAbsolute(output) || !path.isAbsolute(nodeTarget)) {
  throw new Error('USAGE: prepare-joint-controller ABSOLUTE_NEW_OUTPUT ABSOLUTE_PROPOSED_NODE')
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
const entries = ['scripts/run-real-model-coding-trial.ts', 'src/multi-agent/trial-joint-controller.ts',
  'scripts/windows-independent-validator-worker.ts', relative(require.resolve('tsx')), relative(require.resolve('typescript'))]
const graph = await build({ absWorkingDir: root, entryPoints: entries, bundle: true, write: false,
  platform: 'node', format: 'esm', outdir: 'unused-joint-graph', metafile: true, logLevel: 'silent' })
const inputs = new Set(Object.keys(graph.metafile!.inputs))
for (const dependency of ['tsx', 'get-tsconfig', 'resolve-pkg-maps']) {
  const directory = path.join(root, 'node_modules', dependency, 'dist')
  for (const file of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (file.isFile() && /\.(?:cjs|mjs|js)$/.test(file.name)) inputs.add(relative(path.join(file.parentPath, file.name)))
  }
}
for (const input of [...inputs]) {
  if (!input.startsWith('node_modules/')) continue
  const parts = input.split('/')
  inputs.add(parts.slice(0, parts[1].startsWith('@') ? 3 : 2).join('/') + '/package.json')
}
const options: ts.CompilerOptions = { strict: true, noEmit: true, types: [], target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS }
const host = ts.createCompilerHost(options)
const virtual = path.join(root, '__joint_dependency_probe__.ts')
const original = host.getSourceFile.bind(host)
host.getSourceFile = (name, version, error, create) => name === virtual
  ? ts.createSourceFile(name, 'export class TTLCache<Key, Value> {}', version, true) : original(name, version, error, create)
for (const source of ts.createProgram([virtual], options, host).getSourceFiles()) {
  if (source.fileName !== virtual) inputs.add(relative(source.fileName))
}
for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'test/coding-v2-network-guard.mjs', 'test/offline-network-guard.mjs',
  'test/joint-relocation-boundary.mjs', 'test/joint-relocation-probe.ts',
  'scripts/windows-coding-v2-pipe-native.cs', 'scripts/windows-coding-v2-pipe-native.ps1',
  'scripts/run-windows-independent-validator-e2e.ps1',
  'scripts/trial-owned-process-host.ps1', 'test/trial-owned-worker-fixture.mjs',
  relative(require.resolve(`@esbuild/${process.platform}-${process.arch}/package.json`)).replace('package.json', process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild')]) {
  inputs.add(file)
}
inputs.add(relative(require.resolve(`@esbuild/${process.platform}-${process.arch}/package.json`)))
const manifest = await createJointDeploymentManifest({ sourceRoot: root, nodeSource: process.execPath, nodeTarget,
  files: [...inputs].sort().map(source => ({ role: 'CONTROLLER_PRIVATE', source: source.replaceAll('\\', '/'),
    target: 'controller/' + source.replaceAll('\\', '/') })) })
await mkdir(output)
await writeFile(path.join(output, 'deployment-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' })
await writeFile(path.join(output, 'preparation.json'), JSON.stringify({ status: 'NOT_VERIFIED',
  manifestDigest: sha256Canonical(manifest), sourceModuleGraph: 'STATIC_BUILD_INPUTS_PLUS_EXPLICIT_DYNAMIC_ASSETS',
  graphWarnings: graph.warnings.map(item => item.id), stages: JOINT_STAGE_LIMITS,
  workerDeployment: 'REUSE_EXISTING_WORKER_PINS_REQUIRES_NEW_TASK_REVIEW', intendedControllerScope: 'PRIVATE_NOT_DEPLOYED',
  moduleRelocation: 'NOT_VERIFIED', acl: 'NOT_VERIFIED', processIdentity: 'NOT_VERIFIED',
  realModelRequests: 0, protectedRuntimeChanged: false, liveEnabled: false }, null, 2), { flag: 'wx' })
console.log('JOINT_DEPENDENCY_INVENTORY_CREATED_NOT_A_DEPLOYMENT_ACCEPTANCE')
