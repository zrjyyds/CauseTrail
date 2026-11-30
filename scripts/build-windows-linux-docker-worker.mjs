import { build, version as esbuildVersion } from 'esbuild'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import console from 'node:console'

// Build only: no WSL, Docker, deployment, sudo or runtime extraction occurs.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = path.resolve(process.argv[2] ?? '')
const relative = path.relative(source, target)
if (!process.argv[2] || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !relative) throw new Error('WORKER_BUILD_WORKSPACE_TARGET_REQUIRED')
const parent = path.dirname(target)
if (await realpath(parent) !== parent || (await lstat(parent)).isSymbolicLink()) throw new Error('WORKER_BUILD_REDIRECTED')
await mkdir(target, { recursive: false })
const compiled = await build({ entryPoints: [path.join(source, 'scripts/windows-linux-docker-worker.ts')], bundle: true,
  absWorkingDir: source, platform: 'node', target: 'node20', format: 'esm', write: false, logLevel: 'silent', metafile: true,
  banner: { js: 'import {createRequire as bridgeCreateRequire} from "node:module";const require=bridgeCreateRequire(import.meta.url);' } })
const bytes = compiled.outputFiles[0].contents
const sha256 = value => createHash('sha256').update(value).digest('hex')
const inputs = await Promise.all(Object.keys(compiled.metafile.inputs).sort().map(async input => {
  const content = await readFile(path.resolve(source, input))
  return { path: input.replaceAll('\\', '/'), bytes: content.length, sha256: sha256(content) }
}))
const dependencies = await Promise.all(['scripts/build-windows-linux-docker-worker.mjs', 'package.json', 'package-lock.json'].map(async input => {
  const content = await readFile(path.join(source, input))
  return { path: input, bytes: content.length, sha256: sha256(content) }
}))
const externalImports = [...new Set(Object.values(compiled.metafile.outputs).flatMap(output => output.imports.map(item => item.path)))].sort()
if (externalImports.some(value => !value.startsWith('node:'))) throw new Error('WORKER_BUILD_NON_NODE_EXTERNAL_REJECTED')
await writeFile(path.join(target, 'worker.mjs'), bytes, { flag: 'wx' })
await writeFile(path.join(target, 'WORKER_BUILD.json'), JSON.stringify({ protocol: 'causetrail-windows-linux-docker-test-only-v1',
  scope: 'TEST_ONLY', workerSha256: sha256(bytes), bytes: bytes.length,
  build: { nodeVersion: process.version, esbuildVersion, platform: 'node', target: 'node20', format: 'esm',
    entry: 'scripts/windows-linux-docker-worker.ts', inputs, dependencies, externalImports },
  requiredRuntime: 'Separately deployed pinned Linux Node >=20; Windows Node cannot execute on Linux',
  deployment: 'NOT_PERFORMED', windowsLinuxExecution: 'NOT_VERIFIED', formalAcceptance: 'NOT_VERIFIED' }, null, 2) + '\n', { flag: 'wx' })
console.log('TEST_ONLY_WORKER_BUNDLE_BUILT_NO_DEPLOYMENT')
