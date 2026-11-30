import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { JOINT_CODE_FILES, jointCodePaths } from '../src/multi-agent/trial-joint-assets.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { assertJointLiveReady } from '../src/multi-agent/trial-joint-readiness.js'
import type { TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { offlineFeeGrant } from './trial-bounded-fee-fixture.js'
import { TRIAL_LIMITS } from '../src/multi-agent/trial-limits.js'
import { formalLiveIdentity, formalLiveTask, FORMAL_FEE_AUTHORITY } from '../src/multi-agent/trial-formal-live.js'

it('production admission OFFLINE: isolated OS and terminal substitutions, conditional success, replay and trust-root separation', async () => {
  const parent = path.resolve('../outputs/minicode-mainline-t2-trusted-execution-v1-ef7771729c2e40d289788c450277cebe/final-live-admission-e02ff3098b8e45e182ac93793adc64dd')
  const directory = mkdtempSync(path.join(parent, 'admission-os-substitute-'))
  const identity = formalLiveIdentity('fabc5400863349f2ba2f90a520e84491')
  const root = identity.versionRoot, paths = jointCodePaths(root), sessionRoot = identity.sessionRoot
  const task: TrialTask = formalLiveTask(identity.runId)
  const grant = offlineFeeGrant(task)
  grant.authorityId = FORMAL_FEE_AUTHORITY
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) grant.roles[role].billing.reviewedBy = FORMAL_FEE_AUTHORITY
  const files = new Map<string, Buffer>()
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const pins = JOINT_CODE_FILES.map(filename => {
    const bytes = Buffer.from('OFFLINE_VIRTUAL_ASSET:' + filename)
    files.set(path.join(root, 'code', filename), bytes)
    return { path: filename, length: bytes.length, sha256: hash(bytes) }
  })
  const deployment = { executionMode: 'FORMAL_WINDOWS_JOINT_V1', layout: 'JOINT_CODE_V1', versionRoot: root,
    taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task), files: pins }
  const store = (filename: string, value: unknown) => files.set(filename, Buffer.from(JSON.stringify(value)))
  store(path.join(root, 'code/assets.json'), deployment)
  store(path.join(sessionRoot, 'task.json'), task)
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const filename = path.join(root, `code/billing-${role.toLowerCase()}.json`)
    store(filename, grant.roles[role].billing)
    grant.roles[role].evidenceSha256 = hash(files.get(filename)!)
  }
  store(path.join(root, 'code/joint-authorization.json'), { protocol: 'formal-joint-controller-v1', sessionRoot,
    deploymentDigest: sha256Canonical(deployment), feeGrant: grant, humanPolicy: 'EXPLICIT_TERMINAL_EACH_CHECKPOINT', maximumRuns: 1 })
  let probes = 0
  const osBoundary = {
    lstat: async (filename: string) => ({ isSymbolicLink: () => false, isFile: () => files.has(filename),
      size: files.get(filename)?.length, mtimeMs: 1, ino: 1 }),
    readFile: async (filename: string) => { assert.ok(files.has(filename), filename); return files.get(filename)! },
    realpath: async (filename: string) => filename,
    execFileSync: (program: string, _args: string[], options: { input: string }) => {
      assert.equal(program, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      const request = JSON.parse(options.input)
      assert.equal(request.pins.length, 17)
      assert.equal(request.mutableDirectories.length, 3)
      for (const pin of request.pins) assert.equal(pin.sha256, hash(files.get(pin.path)!))
      probes++
      return JSON.stringify({ pid: process.pid, sid: 'S-1-5-21-4275230604-61085315-700931950-1035', createdAt: new Date().toISOString() })
    },
    createInterface: () => ({ question: async () => `AUTHORIZE ${task.runId} ${sha256Canonical(grant)}`, close() {} }),
  }
  const result = await build({ bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    banner: { js: 'import {createRequire as offlineRequire} from "node:module"; const require=offlineRequire(import.meta.url);' },
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(paths.controller).href) },
    stdin: { contents: 'export * from "./src/multi-agent/trial-joint-readiness.ts"; export * from "./src/multi-agent/trial-live-consent.ts"', resolveDir: process.cwd(), loader: 'ts' },
    plugins: [{ name: 'isolated-os-boundaries-only', setup(builder) {
      builder.onResolve({ filter: /^node:(fs\/promises|child_process|readline\/promises)$/ }, args => args.namespace === 'offline-os' ? undefined : { path: args.path, namespace: 'offline-os' })
      builder.onLoad({ filter: /.*/, namespace: 'offline-os' }, args => ({ loader: 'js', contents:
        `export * from ${JSON.stringify(args.path)}; ` + (args.path === 'node:fs/promises' ? ['lstat', 'readFile', 'realpath'] : args.path === 'node:child_process' ? ['execFileSync'] : ['createInterface'])
          .map(name => `export const ${name}=(...args)=>globalThis.__isolatedJointOs.${name}(...args);`).join('') }))
    } }] })
  const mirror = path.join(directory, 'production-admission-os-substitute.mjs')
  writeFileSync(mirror, result.outputFiles[0].contents, { flag: 'wx' })
  const descriptors = [Object.getOwnPropertyDescriptor(process, 'execPath')!, Object.getOwnPropertyDescriptor(process, 'argv')!,
    Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')]
  Reflect.set(globalThis, '__isolatedJointOs', osBoundary)
  try {
    Object.defineProperty(process, 'execPath', { value: paths.node, configurable: true })
    Object.defineProperty(process, 'argv', { value: [paths.node, paths.controller], configurable: true })
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    const isolated = await import(pathToFileURL(mirror).href)
    const proof = await isolated.verifyJointControllerDeployment()
    const consent = await isolated.confirmBoundedTrialInTerminal(proof)
    await assert.rejects(isolated.confirmBoundedTrialInTerminal(proof), /CONFIRMATION_REPLAY/)
    const admission = isolated.assertJointLiveReady({ deployment: proof, budget: consent })
    isolated.assertJointLiveAdmission(admission, task, consent)
    assert.equal(probes, 1)
    assert.throws(() => isolated.assertJointLiveReady({ deployment: proof, budget: consent }), /NOT_VERIFIED/)
    assert.throws(() => isolated.assertJointLiveAdmission(admission, { ...task, runId: 'cross-run' }, consent), /CAPABILITY_REQUIRED/)
    assert.throws(() => isolated.assertJointLiveAdmissionOrigin({ kind: admission.kind }), /CAPABILITY_REQUIRED/)
    assert.throws(() => assertJointLiveReady({ deployment: proof, budget: consent }), /NOT_VERIFIED/)
    writeFileSync(path.join(directory, 'deployment-probe.ps1'), isolated.JOINT_DEPLOYMENT_PROBE, { flag: 'wx' })
    console.log('PASS_OFFLINE_ADMISSION_OS_SUBSTITUTED_NO_WINDOWS_OR_MODEL', directory)
  } finally {
    Object.defineProperty(process, 'execPath', descriptors[0]!)
    Object.defineProperty(process, 'argv', descriptors[1]!)
    if (descriptors[2]) Object.defineProperty(process.stdin, 'isTTY', descriptors[2]); else Reflect.deleteProperty(process.stdin, 'isTTY')
    if (descriptors[3]) Object.defineProperty(process.stdout, 'isTTY', descriptors[3]); else Reflect.deleteProperty(process.stdout, 'isTTY')
    Reflect.deleteProperty(globalThis, '__isolatedJointOs')
  }
})
