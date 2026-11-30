import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { runTrustedLiveJointController } from '../src/multi-agent/trial-joint-controller.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'

const configuration = JSON.parse(readFileSync(process.env.JOINT_RELOCATION_CONFIGURATION!, 'utf8'))
const require = createRequire(import.meta.url)
const attack = process.argv[2]
if (attack === 'esm-escape') await import(process.argv[3])
if (attack === 'cjs-escape') require(process.argv[3])
assert.throws(() => runTrustedLiveJointController(), /NOT_VERIFIED/)
const compiler = require.resolve('typescript')
assert.ok(compiler.startsWith(configuration.root + path.sep))
const runner = createTTLRunner(new URL('../node_modules/typescript/lib/typescript.js', import.meta.url).href)
assert.ok(!runner.includes(configuration.sourceRoot.replaceAll('\\', '/')))
const virtual = path.join(configuration.root, '__offline_probe__.ts')
const options: ts.CompilerOptions = { strict: true, types: [], target: ts.ScriptTarget.ES2022, noEmit: true }
const host = ts.createCompilerHost(options)
const original = host.getSourceFile.bind(host)
const libraries: string[] = []
host.getSourceFile = (name, version, error, create) => {
  if (path.resolve(name) === virtual) return ts.createSourceFile(name, 'const cache: Map<string, number> = new Map(); cache.set("a", 1)', version, true)
  const relative = path.relative(configuration.root, name).split(path.sep).join('/')
  const entry = configuration.files.find((file: { source: string }) => file.source === relative)
  assert.ok(entry && realpathSync(name) === path.resolve(name), 'STDLIB_OUTSIDE_MANIFEST:' + name)
  assert.equal(createHash('sha256').update(readFileSync(name)).digest('hex'), entry.sha256)
  libraries.push(name)
  return original(name, version, error, create)
}
assert.equal(ts.getPreEmitDiagnostics(ts.createProgram([virtual], options, host)).length, 0)
assert.ok(libraries.length > 30)
console.log(JSON.stringify({ status: 'PASS_OFFLINE', compiler, libraries: [...new Set(libraries)],
  probe: fileURLToPath(import.meta.url), liveEnabled: false, realModelRequests: 0, workerRuns: 0 }))
