import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { build } from 'esbuild'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'
import { buildFormalJointAssets } from '../scripts/build-joint-validator-test-only.js'
import { jointCodePaths } from '../src/multi-agent/trial-joint-assets.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { TRIAL_LIMITS } from '../src/multi-agent/trial-limits.js'
import { TTL_STARTER, TTL_REQUIREMENTS } from '../src/multi-agent/real-model-coding-trial-task.js'
import { offlineFeeGrant } from './trial-bounded-fee-fixture.js'
import type { TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { formalLiveIdentity, formalLiveTask, FORMAL_FEE_AUTHORITY } from '../src/multi-agent/trial-formal-live.js'

const output = path.resolve('../outputs/minicode-mainline-t2-trusted-execution-v1-ef7771729c2e40d289788c450277cebe/same-run-windows-joint-test-only-fb6e52210ab34fe4bb9f8287a40b7ff2')
const formalIdentity = formalLiveIdentity('246c5b60634943caab804eecf9d01137')
const version = formalIdentity.versionRoot
const fixedNode = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\recovery-2ea4f98f43b64fa99ce3cbcf58b85ae8\\code\\node.exe'
const sid = (suffix: string) => 'S-1-5-21-4275230604-61085315-700931950-' + suffix
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const candidate = `export class TTLCache<K,V>{
 private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
 set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
 has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
 get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
 delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}`

for (const testOnly of [true, false]) it(`continuous production jointControllerMain ${testOnly ? 'WINDOWS_JOINT_TEST_ONLY' : 'LIVE'} OFFLINE with OS boundaries only`, async () => {
  const directory = fs.mkdtempSync(path.join(output, 'continuous-entry-'))
  const code = path.join(directory, 'code')
  await buildFormalJointAssets({ output: code, versionRoot: version, nodePath: fixedNode })
  assert.equal(fs.readFileSync(path.join(code, 'src/multi-agent/controller.mjs'), 'utf8').includes('__jointEntryOs'), false)
  const contract = JSON.parse(fs.readFileSync(path.join(code, 'build-contract.json'), 'utf8'))
  const environment = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: directory, TMP: directory }
  const initGuard = pathToFileURL(path.resolve('test/t2-host-initialization-guard.mjs')).href
  for (const role of ['controller', 'validator']) {
    const filename = path.join(code, `src/multi-agent/${role}.mjs`), content = fs.readFileSync(filename, 'utf8')
    const tree = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const call = tree.statements.find(statement => ts.isExpressionStatement(statement) && ts.isAwaitExpression(statement.expression))!
    assert.ok(call)
    const initialization = path.join(directory, `${role}-static-initialization-only.mjs`)
    fs.writeFileSync(initialization, content.slice(0, call.getStart(tree)) + content.slice(call.end), { flag: 'wx' })
    const checked = spawnSync(fixedNode, ['--import', initGuard, initialization], { cwd: directory, env: environment, windowsHide: true, encoding: 'utf8', timeout: 15000 })
    assert.equal(checked.status, 0, checked.stderr)
  }
  const denied = spawnSync(fixedNode, [path.join(code, 'src/multi-agent/controller.mjs')], { cwd: directory, env: environment, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(denied.status, 1); assert.match(denied.stderr, /JOINT_ENTRY_REJECTED/)
  fs.writeFileSync(path.join(directory, 'fixed-initialization.json'), JSON.stringify({ grade: 'PASS_OFFLINE', assets: 13,
    inputs: contract.inputs.length, controllerMainOrdinaryPathExit: denied.status, workerMainStarted: false,
    initializationMirrors: 'Only terminal await removed; unchanged program dependencies loaded by original fixed Node' }), { flag: 'wx' })
  const mirror = path.join(directory, 'entry-os-network-substituted.mjs')
  const moduleResult = await build({ bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(jointCodePaths(version).controller).href) },
    banner: { js: 'import {createRequire as fixtureRequire} from "node:module"; const require=fixtureRequire(import.meta.url);' },
    stdin: { contents: 'export * from "./src/multi-agent/trial-joint-controller.ts"; export * from "./src/multi-agent/independent-coding-validator-v1.ts"; export * from "./src/multi-agent/trial-joint-readiness.ts";', resolveDir: process.cwd(), loader: 'ts' },
    plugins: [{ name: 'test-os-only', setup(builder) {
      builder.onResolve({ filter: /^node:(fs|fs\/promises|child_process|readline\/promises|os)$/ }, args => args.namespace === 'entry-os' ? undefined : { path: args.path, namespace: 'entry-os' })
      builder.onLoad({ filter: /.*/, namespace: 'entry-os' }, args => {
        const names = args.path === 'node:fs' ? ['readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'lstatSync', 'statSync', 'readdirSync', 'realpathSync', 'existsSync', 'openSync']
          : args.path === 'node:fs/promises' ? ['readFile', 'writeFile', 'appendFile', 'mkdir', 'lstat', 'stat', 'readdir', 'realpath', 'open']
            : args.path === 'node:child_process' ? ['spawn', 'execFileSync'] : args.path === 'node:os' ? ['tmpdir', 'homedir'] : ['createInterface']
        return { loader: 'js', contents: `import original from ${JSON.stringify(args.path)}; export default {...original,...globalThis.__jointEntryOs[${JSON.stringify(args.path)}]}; export * from ${JSON.stringify(args.path)}; ` + names.map(name =>
          `export const ${name}=globalThis.__jointEntryOs[${JSON.stringify(args.path)}][${JSON.stringify(name)}];`).join('') }
      })
    } }] })
  fs.writeFileSync(mirror, moduleResult.outputFiles[0].contents, { flag: 'wx' })
  const scenarios = testOnly ? ['normal', 'validator-rejected', 'checkpoint-rejected', 'missing-result', 'duplicate-result', 'wrong-worker-identity', 'cross-run', 'candidate-digest', 'wrong-purpose'] : ['normal']
  for (const scenario of scenarios) {
    const taskId = testOnly ? 'offline-continuous-' + scenario : formalIdentity.taskId, runId = testOnly ? 'offline-run-' + scenario : formalIdentity.runId
    const paths = jointCodePaths(version), session = path.join(version, 'control', runId, 'session')
    const realRoot = path.join(directory, scenario)
    const map = (filename: any): any => {
      if (filename instanceof URL) filename = filename.protocol === 'file:' ? decodeURIComponent(filename.pathname).replace(/^\//, '') : filename
      if (typeof filename !== 'string') return filename
      if (filename === path.join(version, 'code') || filename.startsWith(path.join(version, 'code') + path.sep)) return path.join(code, path.relative(path.join(version, 'code'), filename))
      if (filename === version || filename.startsWith(version + path.sep)) return path.join(realRoot, path.relative(version, filename))
      return filename
    }
    const unmap = (filename: string) => filename.startsWith(realRoot) ? version + filename.slice(realRoot.length)
      : filename.startsWith(code) ? path.join(version, 'code') + filename.slice(code.length) : filename
    const parent = (filename: any) => typeof filename === 'string' && version.startsWith(filename + path.sep)
    const fakeDirectory = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true, size: 0 }
    const sync: any = {}
    for (const name of ['readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'lstatSync', 'statSync', 'readdirSync', 'existsSync', 'openSync']) {
      sync[name] = (filename: any, ...args: any[]) => parent(filename) && ['lstatSync', 'statSync'].includes(name)
        ? fakeDirectory : (fs as any)[name](map(filename), ...args)
    }
    sync.realpathSync = Object.assign((filename: string) => parent(filename) || filename === 'C:\\offline-temp' ? filename : unmap(fs.realpathSync(map(filename))),
      { native: (filename: string) => parent(filename) || filename === 'C:\\offline-temp' ? filename : unmap(fs.realpathSync.native(map(filename))) })
    const promises: any = {}
    for (const name of ['readFile', 'writeFile', 'appendFile', 'mkdir', 'lstat', 'stat', 'readdir', 'open']) {
      promises[name] = async (filename: any, ...args: any[]) => parent(filename) && ['lstat', 'stat'].includes(name)
        ? fakeDirectory : (fsp as any)[name](map(filename), ...args)
    }
    promises.realpath = async (filename: string) => parent(filename) ? filename : unmap(await fsp.realpath(map(filename)))
    const task: TrialTask = { taskId, runId, objective: 'Implement generic TTLCache', requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER,
      sourcePath: path.join(session, 'workspace/src/ttl-cache.ts'), runnerPath: path.join(session, 'workspace/check.mjs'),
      runnerSha256: contract.runnerSha256, modelTimeoutMs: TRIAL_LIMITS.timeoutMs, network: { mode: 'DIRECT' } }
    if (!testOnly) Object.assign(task, formalLiveTask(runId))
    const grant = offlineFeeGrant(task)
    if (!testOnly) {
      grant.authorityId = FORMAL_FEE_AUTHORITY
      for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) grant.roles[role].billing.reviewedBy = FORMAL_FEE_AUTHORITY
    }
    const deployment = { executionMode: testOnly ? 'WINDOWS_JOINT_TEST_ONLY_V1' : 'FORMAL_WINDOWS_JOINT_V1', layout: 'JOINT_CODE_V1', versionRoot: version, taskId, runId,
      taskDigest: sha256Canonical(task), attempts: { A: `${runId}-attempt-A`, B: `${runId}-attempt-B` }, sourceFile: 'src/ttl-cache.ts',
      runnerSha256: task.runnerSha256, files: contract.files,
      command: { program: paths.node, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 32768 },
      budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0, maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 } }
    fs.mkdirSync(map(path.join(session, 'workspace/src')), { recursive: true })
    fs.mkdirSync(map(path.join(version, 'control', runId, 'input')), { recursive: true })
    fs.mkdirSync(map(path.join(version, 'evidence')), { recursive: true })
    fs.writeFileSync(path.join(realRoot, 'OFFLINE_EVIDENCE_SCOPE.json'), JSON.stringify({ evidenceMode: 'OFFLINE_ONLY_NOT_A_PASS_VERDICT',
      scope: 'All Token, Job, identity, ACL, process, Pipe and model network observations below are isolated OS/network substitutes. Production protocol signatures use ephemeral test-instance authority, not a LIVE trust root.',
      paidRequests: 0, windowsRoleProcessesStarted: 0, taskId, runId }))
    const store = (filename: string, value: unknown) => fs.writeFileSync(map(filename), JSON.stringify(value))
    fs.writeFileSync(map(task.sourcePath), TTL_STARTER)
    fs.copyFileSync(path.join(code, 'runtime/ttl-runner.mjs'), map(task.runnerPath))
    store(path.join(session, 'task.json'), task)
    store(path.join(session, 'freeze.json'), { taskDigest: sha256Canonical(task), sourceSha256: hash(TTL_STARTER), runnerSha256: task.runnerSha256 })
    store(path.join(version, 'code/assets.json'), deployment)
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      store(path.join(version, `code/billing-${role.toLowerCase()}.json`), grant.roles[role].billing)
      grant.roles[role].evidenceSha256 = hash(fs.readFileSync(map(path.join(version, `code/billing-${role.toLowerCase()}.json`))))
    }
    store(path.join(version, 'code/joint-authorization.json'), { protocol: 'formal-joint-controller-v1', sessionRoot: session,
      deploymentDigest: sha256Canonical(deployment), ...(testOnly ? { testOnly: { mode: 'WINDOWS_JOINT_TEST_ONLY_V1',
        candidateSource: candidate, candidateSha256: hash(candidate), snapshotSha256: sha256Canonical({ 'src/ttl-cache.ts': candidate,
          'check.mjs': fs.readFileSync(map(task.runnerPath), 'utf8') }), issuedAt: new Date(Date.now() - 1000).toISOString(),
        expiresAt: new Date(Date.now() + 3600000).toISOString(), maxPaidRequests: 0 } } : { feeGrant: grant }),
      humanPolicy: 'EXPLICIT_TERMINAL_EACH_CHECKPOINT', maximumRuns: 1 })
    fs.writeFileSync(path.join(realRoot, 'OFFLINE_TEST_INPUTS.json'), JSON.stringify({ scope: 'TEST_INPUT_SNAPSHOT_NOT_FORMAL_FREEZE',
      task, deployment, feeGrant: grant, buildContractSha256: hash(fs.readFileSync(path.join(code, 'build-contract.json'))) }), { flag: 'wx' })
    const evidence: any[] = [], pipes = new Map<string, any>()
    let nextPid = 800000, active: any, isolated: any, sends = 0
    const event = (kind: string, data: any = {}) => evidence.push({ kind, taskId, runId, proof: 'OFFLINE_OS_NETWORK_SUBSTITUTION', ...data })
    const spawn = (_program: string, args: string[], options: any) => {
      const child: any = new EventEmitter()
      Object.assign(child, { pid: nextPid++, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
      let closed = false
      event('OS_SUBSTITUTE_PROCESS_CREATED', { pid: child.pid })
      const close = () => { if (closed) return; closed = true; setImmediate(() => { event('OS_SUBSTITUTE_PROCESS_CLOSED', { pid: child.pid }); child.emit('exit', 0, null); child.emit('close', 0, null); child.stdout.end(); child.stderr.end() }) }
      child.kill = () => { close(); return true }
      const line = (value: any) => child.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value) + '\n')
      const argument = (name: string) => args[args.indexOf(name) + 1]
      const text = args.includes('-EncodedCommand') ? Buffer.from(argument('-EncodedCommand'), 'base64').toString('utf16le') : ''
      const nonce = /-Nonce '([a-f0-9]+)'/.exec(text)?.[1]
      const frame = (value: any) => {
        const packet = { nonce, ownerPid: child.pid, ...value }
        line(text.includes('-NativeCandidateOwner') ? 'T2OWNER\t' + JSON.stringify(packet) : packet)
      }
      let onLine: (body: string) => void
      if (args.includes('-Mode')) {
        const pipe = argument('-PipeName'), peer = argument('-ExecutorSid')
        let waiting: ((value: any) => void) | undefined
        pipes.set(pipe, { ask: (body: unknown) => new Promise(resolve => { waiting = resolve; setImmediate(() => line('AUTH\t' + peer + '\t' + Buffer.from(JSON.stringify(body)).toString('base64'))) }) })
        onLine = body => { const accept = waiting; waiting = undefined; accept?.(JSON.parse(Buffer.from(body, 'base64').toString())) }
        setImmediate(() => line('READY\t' + Buffer.from('OFFLINE_SIMULATED_OS_DACL').toString('base64')))
        event('PIPE_OS_BOUNDARY', { pipe, peer })
      } else if (text.includes('-NativeCandidateOwner')) {
        event('SID1036_NATIVE_FACTORY_OS_BOUNDARY', { pid: child.pid, temp: options.env.TEMP })
        assert.equal(options.env.TEMP, session)
        const token = (pid: number) => ({ pid, sid: sid('1035'), elevated: false, integritySid: 'S-1-16-8192', createdAt: new Date().toISOString() })
        setImmediate(() => { frame({ kind: 'OWNER_READY', controller: token(process.pid), owner: token(child.pid) }); frame({ kind: 'OWNER_CREDENTIALS_READY' }) })
        const reply = (kind: string, value: any) => frame({ kind: 'REPLY', executionId: active.dispatch.executionId, replyKind: kind, value })
        onLine = body => {
          const message = JSON.parse(body)
          if (message.kind === 'OWNER_CLOSE') { close(); return }
          if (message.kind === 'LAUNCH') {
            active = message
            assert.equal(message.candidateSha256, hash(candidate))
            assert.equal(message.dispatch.command, paths.node)
            assert.equal(message.dispatch.workingDirectory, path.dirname(task.runnerPath))
            assert.equal(message.dispatch.environment.NODE_OPTIONS, `--import=${pathToFileURL(paths.preload).href}`)
            event('CANDIDATE_LAUNCH', { candidateSha256: message.candidateSha256, approvalId: message.dispatch.approvedCandidate.approvalId,
              runnerSha256: message.dispatch.approvedCandidate.runnerSha256, snapshotSha256: message.dispatch.approvedCandidate.snapshotSha256,
              attemptId: message.dispatch.binding.attemptId, requestDigest: message.dispatch.requestDigest })
            reply('OBSERVED', { proof: 'WINDOWS_EXTERNAL_TOKEN', pid: 810001, createdAt: new Date().toISOString(), sid: sid('1036'), elevated: false,
              integrity: 'Medium', assetsVerified: true, requestDigest: message.dispatch.requestDigest, bindingDigest: message.dispatch.bindingDigest })
          }
          if (message.kind === 'START') {
            event('CANDIDATE_START_OS_BOUNDARY', { executionId: message.executionId })
            fs.writeFileSync(map(path.join(path.dirname(task.runnerPath), 'fixed-input.json')), active.dispatch.environment.MINICODE_CODING_FILES)
            fs.mkdirSync(map(path.join(path.dirname(task.runnerPath), 'data')), { recursive: true })
            store(path.join(path.dirname(task.runnerPath), 'data/candidate-result.json'), { offlineOsSubstitute: true })
            reply('RESULT', { backend: 'host', exitCode: 0, stdout: 'OFFLINE_OS_SUBSTITUTED_EXIT_NOT_REAL_CANDIDATE_PROOF', stderr: '', timedOut: false, durationMs: 1, stdoutTruncated: false, stderrTruncated: false })
            reply('EXIT', { pid: 810001, exitCode: 0, terminated: true, cause: 'NATURAL' })
          }
          if (message.kind === 'CLEANUP') {
            event('CANDIDATE_CLEANUP_OS_BOUNDARY', { executionId: message.executionId })
            reply('CLEANUP', { pid: 810001, terminated: true, forced: false, handlesClosed: true, descendantsRemaining: 0 })
          }
        }
      } else {
        assert.ok(text.includes('trial-windows-validator-host.ps1'))
        event('SID1034_NATIVE_FACTORY_OS_BOUNDARY', { pid: child.pid })
        let pipe = '', launched = false
        const ticks = '638900000000000000'
        const worker = { pid: 810002, startTicks: ticks, terminated: true }
        let cleanupSent = false
        const finish = () => {
          if (cleanupSent) return
          cleanupSent = true
          event('VALIDATOR_CLEANUP_OS_BOUNDARY', { workerCreated: launched })
          if (launched) frame({ kind: 'CLEANUP', ...worker, forced: false, jobOwned: true, jobActive: 0 })
          close()
        }
        child.stdin.on('end', finish)
        onLine = body => {
          const message = JSON.parse(body)
          if (message.operation === 'CONFIGURE') {
            pipe = message.pipe
            frame({ kind: 'SUPERVISOR_READY', controllerPid: process.pid, controllerSid: sid('1035'), elevated: false,
              integrity: 'S-1-16-8192', supervisorSid: sid('1035'), controllerStartTicks: ticks, supervisorStartTicks: ticks })
          }
          if (message.operation === 'LAUNCH') {
            launched = true
            frame({ kind: 'WORKER_CREATED', ...worker, gateReleased: false })
            frame({ kind: 'WORKER_TOKEN', ...worker, sid: sid(scenario === 'wrong-worker-identity' ? '1036' : '1034'), elevated: false, integrity: 'S-1-16-8192', jobMember: true })
          }
          if (message.operation === 'START') void (async () => {
            event('VALIDATOR_START_OS_BOUNDARY', { pid: worker.pid })
            if (scenario === 'missing-result') { frame({ kind: 'EXIT', ...worker, cause: 'NATURAL', exitCode: 0 }); return }
            const packet = await pipes.get(pipe).ask({ operation: 'REQUEST' })
            const snapshot = JSON.parse(fs.readFileSync(map(path.join(version, 'control', runId, 'input/snapshot.json')), 'utf8'))
            assert.equal(sha256Canonical(snapshot), packet.binding.snapshotDigest)
            const tamper = structuredClone(snapshot)
            tamper.artifacts.find((item: any) => item.kind === 'TEST_COMMAND').exitCode = 9
            const bad = await isolated.inspectIndependentCodingSnapshotV1(tamper)
            assert.equal(bad.acceptance, 'VALIDATOR_REJECTED')
            if (scenario === 'cross-run') snapshot.request.formal.runId = 'wrong-run'
            if (scenario === 'candidate-digest') snapshot.request.formal.candidateSha256 = '0'.repeat(64)
            if (scenario === 'wrong-purpose') snapshot.request.purpose = 'FORMAL_WINDOWS_JOINT_V1'
            const validation = await isolated.inspectIndependentCodingSnapshotV1(scenario === 'validator-rejected' ? tamper : snapshot)
            event('INDEPENDENT_VALIDATOR', { acceptance: validation.acceptance, reason: validation.reason, binding: packet.binding,
              candidateSha256: snapshot.request.formal.candidateSha256, runnerSha256: snapshot.request.formal.runnerSha256,
              snapshotSha256: snapshot.request.formal.snapshotSha256, evidenceDigest: snapshot.executionAttestation.payload.evidenceDigest })
            const message = { operation: 'RESULT', binding: packet.binding, validation, tamperRejected: true }
            const response = await pipes.get(pipe).ask(message)
            if (scenario === 'normal' || scenario === 'checkpoint-rejected' || scenario === 'duplicate-result') assert.equal(response.status, 'CONSUMED')
            if (scenario === 'duplicate-result') await pipes.get(pipe).ask(message)
            frame({ kind: 'EXIT', ...worker, cause: 'NATURAL', exitCode: 0 })
          })().catch(error => { event('WORKER_OS_SUBSTITUTE_ERROR', { error: String(error) }); frame({ kind: 'EXIT', ...worker, cause: 'NATURAL', exitCode: 1 }) })
          if (message.operation === 'CLEANUP') {
            finish()
          }
        }
      }
      let buffered = ''
      child.stdin.on('data', (bytes: Buffer) => { buffered += bytes.toString(); let index: number; while ((index = buffered.indexOf('\n')) >= 0) { const body = buffered.slice(0, index); buffered = buffered.slice(index + 1); onLine(body) } })
      return child
    }
    const transport: typeof fetch = async (_target, init) => {
      assert.equal(testOnly, false, 'TEST_ONLY_MUST_NOT_CALL_MODEL_NETWORK')
      sends++
      const body = JSON.parse(String(init?.body)), supervisor = body.model === grant.roles.SUPERVISOR.model
      assert.equal(String(_target), grant.roles[supervisor ? 'SUPERVISOR' : 'EXECUTOR'].endpoint)
      const contract = supervisor ? JSON.parse(body.input.find((item: any) => item.role === 'user').content) : undefined
      const plan = supervisor ? { schemaVersion: '1.0', planId: 'offline-continuous-plan', objective: contract.task.objective,
        assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
        steps: ['A', 'B'].map(stepId => ({ id: stepId, title: 'TTL ' + stepId, description: 'Offline current candidate', dependsOn: stepId === 'A' ? [] : ['A'],
          allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'], expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
          successCriteria: [{ id: 'criterion-' + stepId, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) } : undefined
      const answer = supervisor ? { binding: contract.binding, plan, stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] } : { source: candidate }
      event('MODEL_NETWORK_SUBSTITUTE', { model: body.model, ordinal: sends, maxOutputTokens: body.max_output_tokens,
        streaming: body.stream, toolTypes: (body.tools ?? []).map((tool: any) => tool.type) })
      return new Response(JSON.stringify({ id: 'offline-continuous-' + sends, model: body.model, status: 'completed',
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
    }
    const osBoundary = { 'node:fs': sync, 'node:fs/promises': promises, 'node:os': { tmpdir: () => process.env.TEMP ?? 'C:\\offline-temp', homedir: () => realRoot },
      'node:child_process': { spawn, execFileSync: (_program: string, args: string[]) => args.includes('-Command') ? 'BOUNDARY_OK'
        : JSON.stringify({ pid: process.pid, sid: sid('1035'), createdAt: new Date().toISOString() }) },
      'node:readline/promises': { createInterface: () => ({ close() {}, question: async (prompt: string) => {
        event('HUMAN_TERMINAL_SUBSTITUTE', { prompt })
        if (prompt.includes('AUTHORIZE ')) return `AUTHORIZE ${runId} ${sha256Canonical(grant)}`
        if (prompt.includes('Type APPROVE ')) return 'APPROVE ' + /Type APPROVE ([a-f0-9]+)/.exec(prompt)![1]
        if (scenario === 'checkpoint-rejected' && prompt.includes('TASK_FINAL')) return 'REJECT'
        return `${testOnly ? 'APPROVE_TEST_ONLY' : 'APPROVE_CONTINUE'} ${runId} ${prompt.includes('TASK_FINAL') ? 'TASK_FINAL' : 'STEP_LOCAL'}`
      } }) } }
    const descriptors = ['execPath', 'argv', 'env', 'exitCode'].map(key => Object.getOwnPropertyDescriptor(process, key))
    const tty = [Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')]
    const originalFetch = globalThis.fetch, originalLog = console.log, originalError = console.error
    const previousExitCode = process.exitCode
    Reflect.set(globalThis, '__jointEntryOs', osBoundary)
    try {
      Object.defineProperty(process, 'execPath', { value: paths.node, configurable: true })
      Object.defineProperty(process, 'argv', { value: [paths.node, paths.controller], configurable: true })
      Object.defineProperty(process, 'env', { value: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', MINICODE_SUPERVISOR_API_KEY: 'OFFLINE_TEST_SENTINEL', MINICODE_EXECUTOR_API_KEY: 'OFFLINE_TEST_SENTINEL' }, configurable: true })
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      globalThis.fetch = transport
      console.log = (...args) => event('CONTROLLER_STDOUT', { text: args.join(' ') })
      console.error = (...args) => event('CONTROLLER_STDERR', { text: args.join(' ') })
      const instance = path.join(directory, scenario + '-entry.mjs')
      fs.copyFileSync(mirror, instance)
      isolated = await import(pathToFileURL(instance).href)
      await isolated.jointControllerMain()
      event('FINAL_OFFLINE_EXIT', { exitCode: process.exitCode, sends })
      if (testOnly && scenario === 'normal') {
        const proof = await isolated.verifyJointControllerDeployment()
        assert.throws(() => isolated.assertJointLiveReady({ deployment: proof, budget: {} }), /TRIAL_JOINT_TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED/)
        isolated.consumeJointTestOnlyDeployment(proof)
        assert.throws(() => isolated.consumeJointTestOnlyDeployment(proof), /TRIAL_JOINT_TEST_ONLY_CAPABILITY_REQUIRED/)
        await isolated.jointControllerMain()
        assert.equal(process.exitCode, 1)
        assert.equal(sends, 0)
        event('TEST_ONLY_REPLAY_AND_LIVE_PROMOTION_REJECTED', { paidSends: sends })
      }
      assert.equal(process.env.TEMP, undefined)
      assert.equal(process.env.TMP, undefined)
    } finally {
      console.log = originalLog; console.error = originalError; globalThis.fetch = originalFetch
      for (const [index, key] of ['execPath', 'argv', 'env', 'exitCode'].entries()) {
        if (descriptors[index]) Object.defineProperty(process, key, descriptors[index]!); else Reflect.deleteProperty(process, key)
      }
      process.exitCode = previousExitCode
      for (const [index, stream] of [process.stdin, process.stdout].entries()) {
        if (tty[index]) Object.defineProperty(stream, 'isTTY', tty[index]!); else Reflect.deleteProperty(stream, 'isTTY')
      }
      Reflect.deleteProperty(globalThis, '__jointEntryOs')
      fs.writeFileSync(path.join(directory, scenario + '-boundary-events.jsonl'), evidence.map(value => JSON.stringify(value)).join('\n') + '\n', { flag: 'wx' })
    }
    const exit = evidence.find(item => item.kind === 'FINAL_OFFLINE_EXIT')
    const journal = fs.readFileSync(map(path.join(version, 'evidence', `joint-controller-${runId}.jsonl`)), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const final = journal.find(item => item.event.kind === 'CONTROLLER_EXIT_DECISION').event
    assert.equal(exit.exitCode, scenario === 'normal' ? 0 : 1, JSON.stringify({ final, errors: evidence.filter(item => item.kind === 'CONTROLLER_STDERR' || item.kind === 'INDEPENDENT_VALIDATOR') }))
    if (scenario === 'normal') assert.equal(final.resourcesClosed, true)
    assert.deepEqual(evidence.filter(item => item.kind === 'OS_SUBSTITUTE_PROCESS_CREATED').map(item => item.pid).sort(),
      evidence.filter(item => item.kind === 'OS_SUBSTITUTE_PROCESS_CLOSED').map(item => item.pid).sort())
    assert.equal(final.outcome.coordinatorStatus === 'completed', scenario === 'normal')
    assert.equal(final.outcome.status === 'TASK_COMPLETED', scenario === 'normal')
    assert.equal(evidence.filter(item => item.kind === 'SID1036_NATIVE_FACTORY_OS_BOUNDARY').length, 1)
    assert.equal(evidence.filter(item => item.kind === 'SID1034_NATIVE_FACTORY_OS_BOUNDARY').length, 1)
    assert.equal(sends, testOnly ? 0 : 2)
    const launch = evidence.find(item => item.kind === 'CANDIDATE_LAUNCH')
    assert.equal(launch.attemptId, `${runId}-attempt-B`)
    assert.equal(launch.candidateSha256, hash(candidate))
    assert.equal(launch.runnerSha256, task.runnerSha256)
    assert.equal(journal.find(item => item.event.kind === 'RUN_TEMP_BOUNDARY_BOUND').event.root, session)
    if (scenario === 'normal') {
      assert.equal(final.mode, testOnly ? 'WINDOWS_JOINT_TEST_ONLY_V1' : 'FORMAL_WINDOWS_JOINT_V1')
      if (testOnly) {
        assert.equal(journal.filter(item => item.event.kind === 'DETERMINISTIC_TEST_ONLY_INPUT').length, 2)
        assert.equal(journal.find(item => item.event.kind === 'API_AUTHORIZATION_VALIDATED').event.detail.kind, 'TEST_ONLY')
        assert.equal(final.status, 'TEST_ONLY_COMPLETED_PENDING_EXTERNAL_REVIEW')
      }
      assert.equal(evidence.filter(item => item.kind === 'CANDIDATE_START_OS_BOUNDARY').length, 1)
      assert.equal(evidence.filter(item => item.kind === 'VALIDATOR_START_OS_BOUNDARY').length, 1)
      const validation = evidence.find(item => item.kind === 'INDEPENDENT_VALIDATOR')
      assert.equal(validation.acceptance, 'VALIDATOR_ACCEPTED')
      assert.equal(validation.binding.taskId, taskId); assert.equal(validation.binding.runId, runId)
      assert.equal(validation.candidateSha256, launch.candidateSha256)
      assert.equal(validation.runnerSha256, launch.runnerSha256)
      assert.equal(validation.snapshotSha256, launch.snapshotSha256)
      assert.equal(validation.evidenceDigest, validation.binding.evidenceDigest)
      assert.equal(final.outcome.approval.validation.acceptance, 'VALIDATOR_ACCEPTED')
      assert.equal(final.outcome.approval.checkpoint, 'CHECKPOINT_APPROVED')
      assert.equal(final.outcome.approval.controlResult.controlDecisionAccepted, true)
    }
    if (scenario === 'wrong-worker-identity') {
      assert.equal(final.outcome.reason, 'TRIAL_WORKER_SUPERVISION_REJECTED')
      const nativeEvents = fs.readFileSync(map(path.join(version, 'control', runId, 'native-supervision.jsonl')), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(nativeEvents.find(item => item.kind === 'FIRST_ERROR').code, 'TRIAL_NATIVE_VALIDATOR_TOKEN_REJECTED')
      assert.equal(evidence.some(item => item.kind === 'INDEPENDENT_VALIDATOR'), false)
    }
    console.log('CONTINUOUS_ENTRY_OFFLINE', JSON.stringify({ scenario, taskId, runId, exitCode: exit.exitCode, directory }))
  }
})
