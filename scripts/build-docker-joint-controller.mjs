import { build, version as esbuildVersion } from 'esbuild'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import process from 'node:process'
import console from 'node:console'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Ordinary compilation only. The emitted fixed entry is never imported here.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputRoot = path.resolve(source, '../outputs'), target = process.argv[2]
if (process.argv.length !== 3 || !target || !path.isAbsolute(target) || path.resolve(target) !== target) {
  throw new Error('DOCKER_CONTROLLER_BUILD_ABSOLUTE_NEW_DIRECTORY_REQUIRED')
}
const relative = path.relative(outputRoot, target)
if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
  throw new Error('DOCKER_CONTROLLER_BUILD_OUTPUT_SCOPE_REJECTED')
}
const parent = path.dirname(target)
if ((await lstat(parent)).isSymbolicLink() || await realpath(parent) !== parent) {
  throw new Error('DOCKER_CONTROLLER_BUILD_PARENT_REDIRECTED')
}
const entry = 'src/multi-agent/docker-joint-controller-entry.ts'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const loaded = new Map()
const compiled = await build({ entryPoints: [path.join(source, entry)], absWorkingDir: source,
  bundle: true, platform: 'node', target: 'node20', format: 'esm', metafile: true,
  write: false, logLevel: 'silent', outfile: path.join(target, 'controller.mjs'),
  banner: { js: 'import {createRequire as controllerRequire} from "node:module";const require=controllerRequire(import.meta.url);' },
  plugins: [{ name: 'pin-actual-build-bytes', setup(builder) {
    builder.onLoad({ filter: /\.(?:[cm]?js|tsx?|json)$/ }, async selected => {
      const bytes = await readFile(selected.path)
      loaded.set(selected.path, { bytes: bytes.length, sha256: sha256(bytes) })
      const extension = path.extname(selected.path)
      return { contents: bytes, loader: extension === '.ts' ? 'ts' : extension === '.tsx' ? 'tsx' : extension === '.json' ? 'json' : 'js' }
    })
  } }] })
if (compiled.outputFiles.length !== 1) throw new Error('DOCKER_CONTROLLER_BUILD_SINGLE_ENTRY_REQUIRED')
const externalImports = [...new Set(Object.values(compiled.metafile.outputs).flatMap(item => item.imports.map(value => value.path)))].sort()
if (!externalImports.every(isBuiltin)) throw new Error('DOCKER_CONTROLLER_BUILD_EXTERNAL_SOURCE_REJECTED')
const inputs = []
for (const input of Object.keys(compiled.metafile.inputs).sort()) {
  const pin = loaded.get(path.resolve(source, input))
  if (!pin) throw new Error('DOCKER_CONTROLLER_BUILD_INPUT_PIN_REQUIRED')
  inputs.push({ path: input.replaceAll('\\', '/'), ...pin })
}
for (const input of ['scripts/build-docker-joint-controller.mjs', 'package.json', 'package-lock.json']) {
  if (inputs.some(pin => pin.path === input)) continue
  const bytes = await readFile(path.join(source, input))
  inputs.push({ path: input, bytes: bytes.length, sha256: sha256(bytes) })
}
for (const input of inputs) {
  if (sha256(await readFile(path.resolve(source, input.path))) !== input.sha256) throw new Error('DOCKER_CONTROLLER_BUILD_SOURCE_DRIFT')
}
await mkdir(target, { recursive: false })
const bytes = compiled.outputFiles[0].contents
await writeFile(path.join(target, 'controller.mjs'), bytes, { flag: 'wx' })
const record = { protocol: 'causetrail-docker-joint-controller-build-v1', controllerEntry: 'controller.mjs',
  entryMode: 'FIXED_INSTALLED_CLI', sha256: sha256(bytes), bytes: bytes.length,
  build: { esbuildVersion, nodeVersion: process.version, target: 'node20', format: 'esm', entry, inputs, externalImports },
  singleModuleAuthorityGraph: true, runtimeStarted: false, modelsCalled: 0, dockerCommands: 0,
  deployed: false, reviewed: false, signed: false, formalAcceptance: 'NOT_VERIFIED' }
await writeFile(path.join(target, 'CONTROLLER_BUILD.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ status: 'FIXED_CONTROLLER_COMPILED_NOT_DEPLOYED', sha256: record.sha256, bytes: record.bytes }))
