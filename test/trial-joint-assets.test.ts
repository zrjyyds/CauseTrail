import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { buildFormalJointAssets } from '../scripts/build-joint-validator-test-only.js'
import { JOINT_CODE_FILES, jointCodePaths } from '../src/multi-agent/trial-joint-assets.js'
import { jointValidatorDeployment } from '../src/multi-agent/trial-joint-controller.js'
import type { NativeCandidateDeployment } from '../src/multi-agent/trial-native-candidate.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'

it('joint fixed assets OFFLINE: common factories, sealed compiler libraries, fixed Node and static initialization', async () => {
  const parent = path.resolve('../outputs/minicode-mainline-t2-trusted-execution-v1-ef7771729c2e40d289788c450277cebe/final-live-admission-e02ff3098b8e45e182ac93793adc64dd')
  const output = path.join(mkdtempSync(path.join(parent, 'closed-assets-check-')), 'code')
  const versionRoot = 'C:\\Program Files\\MiniCodeJointController\\versions\\formal-assets-not-authorized'
  const nodePath = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\recovery-2ea4f98f43b64fa99ce3cbcf58b85ae8\\code\\node.exe'
  await buildFormalJointAssets({ output, versionRoot, nodePath })
  const contract = JSON.parse(readFileSync(path.join(output, 'build-contract.json'), 'utf8'))
  assert.equal(contract.files.length, JOINT_CODE_FILES.length)
  const paths = jointCodePaths(versionRoot)
  const deployment: NativeCandidateDeployment = { executionMode: 'FORMAL_WINDOWS_JOINT_V1', layout: 'JOINT_CODE_V1',
    taskId: 'OFFLINE_TASK', runId: 'OFFLINE_RUN', taskDigest: 'b'.repeat(64), versionRoot,
    attempts: { A: 'OFFLINE_RUN-attempt-A', B: 'OFFLINE_RUN-attempt-B' }, sourceFile: 'src/ttl-cache.ts',
    runnerSha256: codingSha256(readFileSync(path.join(output, 'runtime/ttl-runner.mjs'))),
    command: { program: paths.node, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 32768 },
    budget: {}, files: contract.files }
  const validator = jointValidatorDeployment(deployment)
  assert.deepEqual(validator.assets.map(file => file.file), JOINT_CODE_FILES.map(file => 'code/' + file))
  assert.equal(validator.assets.find(file => file.file === 'code/node.exe')!.sha256,
    deployment.files.find(file => file.path === 'node.exe')!.sha256)
  assert.throws(() => jointValidatorDeployment({ ...deployment, runnerSha256: 'e'.repeat(64) }), /ASSET_CONTRACT_REJECTED/)
  assert.throws(() => jointValidatorDeployment({ ...deployment, files: deployment.files.slice(1) }), /ASSET_CONTRACT_REJECTED/)
  const environment = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: os.tmpdir(), TMP: os.tmpdir() }
  const execute = (args: string[], cwd: string) => {
    const result = spawnSync(nodePath, args, { cwd, env: environment, encoding: 'utf8', windowsHide: true, timeout: 15000 })
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const guard = path.resolve('test/t2-host-initialization-guard.mjs')
  const controller = readFileSync(path.join(output, 'src/multi-agent/controller.mjs'), 'utf8')
  const controllerTree = ts.createSourceFile('controller.mjs', controller, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const terminal = controllerTree.statements.find(statement => ts.isExpressionStatement(statement) && ts.isAwaitExpression(statement.expression))!
  assert.ok(ts.isExpressionStatement(terminal) && ts.isAwaitExpression(terminal.expression))
  const controllerMirror = path.join(output, 'controller-initialization-only.mjs')
  writeFileSync(controllerMirror, controller.slice(0, terminal.getStart(controllerTree)) + controller.slice(terminal.end), { flag: 'wx' })
  assert.equal(execute(['--import', pathToFileURL(guard).href, controllerMirror], output), '')
  const denied = spawnSync(nodePath, [path.join(output, 'src/multi-agent/controller.mjs')], { cwd: output, env: environment, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(denied.status, 1); assert.match(denied.stderr, /JOINT_ENTRY_REJECTED/)
  const worker = readFileSync(path.join(output, 'src/multi-agent/validator.mjs'), 'utf8')
  const tree = ts.createSourceFile('validator.mjs', worker, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const last = tree.statements.at(-1)!
  assert.ok(ts.isExpressionStatement(last) && ts.isAwaitExpression(last.expression))
  const mirror = path.join(output, 'worker-initialization-only.mjs')
  writeFileSync(mirror, worker.slice(0, last.getStart(tree)) + worker.slice(last.end), { flag: 'wx' })
  assert.equal(execute(['--import', pathToFileURL(guard).href, mirror], output), '')
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'sealed-runner-offline-'))
  mkdirSync(path.join(workspace, 'src'))
  assert.equal(readFileSync(path.join(output, 'runtime/ttl-runner.mjs'), 'utf8'), createTTLRunner(pathToFileURL(paths.compiler).href, true))
  const testRunner = path.join(workspace, 'check.mjs')
  writeFileSync(testRunner, createTTLRunner(pathToFileURL(path.join(output, 'runtime/ttl-compiler.mjs')).href, true), { flag: 'wx' })
  const candidate = `export class TTLCache<K,V>{
    private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
    set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
    has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
    get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
    delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
  }`
  for (const content of [candidate, candidate.replace('private entries=', 'private entries = ')]) {
    writeFileSync(path.join(workspace, 'src/ttl-cache.ts'), content)
    assert.match(execute([testRunner], workspace), /TTL|passed|PASS/)
  }
  console.log(JSON.stringify({ proof: 'PASS_OFFLINE_ASSETS_NOT_DEPLOYED', output, files: contract.files.length,
    workerStarted: false, candidateIdentity: 'CURRENT_USER_OFFLINE_NOT_SID1036', runnerMirror: 'Only fixed compiler URI relocated; compiler and embedded libraries unchanged' }))
})
