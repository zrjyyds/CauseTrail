import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { codingSha256, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createWindowsReviewerBroker, connectWindowsCodingV2Pipe, assertCurrentWindowsSid, assertWindowsIntegrationWorkspace, createWindowsTestKeyPair, type WindowsCodingV2PipeRequest } from '../src/multi-agent/windows-coding-v2-ipc.js'
import { authenticatedWindowsPipeClient } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import type { OfflineCodingV2HostOptions } from '../src/multi-agent/coding-v2-trusted-host.js'
import type { CodingV2Request } from '../src/multi-agent/coding-authorization-v2.js'

const REVIEWER_SID = 'S-1-5-21-4275230604-61085315-700931950-1032'
const EXECUTOR_SID = 'S-1-5-21-4275230604-61085315-700931950-1033'
const guard = new URL('../test/coding-v2-network-guard.mjs', import.meta.url).href

function argument(name: string, fallback?: string): string {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback ?? (() => { throw new Error(`MISSING_${name}`) })()
}

function fixedBinding(): CodingBinding {
  return { taskId: 'windows-coding-v2-task', runId: 'windows-coding-v2-run', planDigest: codingSha256('fixed-windows-coding-v2-plan'), planRevision: 1,
    domainAttemptId: 'windows-coding-v2-domain', stepId: 'A', attemptId: 'windows-coding-v2-attempt', handoffDigest: 'windows-coding-v2-handoff', approvalRef: 'windows-coding-v2-review' }
}

async function makeHost(root: string, publicKey: import('node:crypto').KeyObject): Promise<OfflineCodingV2HostOptions> {
  const sourcePath = path.join(root, 'src', 'calculator.ts')
  const runnerPath = path.join(root, 'check.mjs')
  const markerPath = path.join(root, 'executed.txt')
  const source = await readFile(sourcePath)
  const runner = await readFile(runnerPath)
  const marker = await readFile(markerPath)
  return { ...fixedBinding(), workspaceRoot: root, reviewerKeyId: 'test-windows-reviewer-key', reviewerPublicKey: publicKey,
    files: [{ path: 'src/calculator.ts', access: 'WRITE', sha256: codingSha256(source) }, { path: 'check.mjs', access: 'READ', sha256: codingSha256(runner) }, { path: 'executed.txt', access: 'WRITE', sha256: codingSha256(marker) }],
    budget: { maxOperations: 4, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0, maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 },
    command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192 }, nodeOptions: '--import=' + guard,
    windowsIntegrationTestRoot: 'C:\\MiniCodeCodingV2Acceptance' }
}

async function reviewer(): Promise<void> {
  assertCurrentWindowsSid(REVIEWER_SID)
  const root = path.resolve(argument('--workspace', 'C:\\MiniCodeCodingV2Acceptance'))
  const pipe = argument('--pipe')
  assertWindowsIntegrationWorkspace(root)
  const keys = createWindowsTestKeyPair()
  const host = await makeHost(root, keys.publicKey)
  const broker = await createWindowsReviewerBroker({ pipeName: pipe, host, binding: fixedBinding(), reviewerKeyId: 'test-windows-reviewer-key', reviewerPrivateKey: keys.privateKey, reviewerPublicKey: keys.publicKey, expectedExecutorSid: EXECUTOR_SID })
  console.log(JSON.stringify({ role: 'reviewer-and-trusted-broker', sid: REVIEWER_SID, pipe, reviewerKeyId: 'test-windows-reviewer-key', privateKeyExposed: false, peerAuthentication: broker.peerAuthentication, pipeDacl: broker.pipeDacl, pipeSecurityDescriptor: broker.pipeSecurityDescriptor, workspace: root }))
  process.on('SIGINT', () => { broker.close(); process.exit(0) })
  await new Promise<void>(() => undefined)
}

async function executor(): Promise<void> {
  assertCurrentWindowsSid(EXECUTOR_SID)
  const pipe = argument('--pipe')
  const rejected = async (request: WindowsCodingV2PipeRequest) => {
    try { await connectWindowsCodingV2Pipe(pipe, request) } catch (error) {
      console.log(JSON.stringify({ expectedRejection: true, error: error instanceof Error ? error.message : 'REJECTED' })); return
    }
    throw new Error('EXPECTED_REJECTION_NOT_OBSERVED')
  }
  if (process.argv.includes('--negative-only')) {
    await rejected({ protocol: 'minicode-windows-coding-v2-ipc-1', type: 'execute', authorization: { approved: true, publicKey: 'forged' }, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: 'UNAUTHORIZED' } } })
    return
  }
  const description = await connectWindowsCodingV2Pipe(pipe, { protocol: 'minicode-windows-coding-v2-ipc-1', type: 'describe' }) as { request: CodingV2Request }
  const reviewed = await connectWindowsCodingV2Pipe(pipe, { protocol: 'minicode-windows-coding-v2-ipc-1', type: 'review', request: description.request }) as { authorization: unknown }
  await rejected({ protocol: 'minicode-windows-coding-v2-ipc-1', type: 'review', request: description.request })
  await rejected({ protocol: 'minicode-windows-coding-v2-ipc-1', type: 'execute', authorization: { ...(reviewed.authorization as object), signature: 'A'.repeat(86) }, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: 'UNAUTHORIZED' } } })
  const source = 'export function add(a: number, b: number): number { return a + b }\n'
  const changed = await connectWindowsCodingV2Pipe(pipe, { protocol: 'minicode-windows-coding-v2-ipc-1', type: 'execute', authorization: reviewed.authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: source } } })
  const tested = await connectWindowsCodingV2Pipe(pipe, { protocol: 'minicode-windows-coding-v2-ipc-1', type: 'execute', authorization: reviewed.authorization, operation: { tool: 'run_command', input: { command: description.request.scope.command.program, args: [...description.request.scope.command.args], cwd: '.' } } })
  console.log(JSON.stringify({ role: 'executor', sid: EXECUTOR_SID, privateKeyAvailable: false, changed, tested }))
}

async function bootstrap(): Promise<void> {
  const root = path.resolve(argument('--workspace', path.join(os.tmpdir(), 'minicode-windows-coding-v2-workspace')))
  await mkdir(path.join(root, 'src'), { recursive: true })
  if (!existsSync(path.join(root, 'src', 'calculator.ts'))) await writeFile(path.join(root, 'src', 'calculator.ts'), 'export function add(a: number, b: number): number { return a - b }\n')
  if (!existsSync(path.join(root, 'check.mjs'))) await writeFile(path.join(root, 'check.mjs'), "import fs from 'node:fs'; if (fs.readFileSync('src/calculator.ts','utf8').includes('a + b')) { fs.writeFileSync('executed.txt','1'); process.exitCode=0 } else process.exitCode=1\n")
  if (!existsSync(path.join(root, 'executed.txt'))) await writeFile(path.join(root, 'executed.txt'), '0')
  console.log(JSON.stringify({ workspace: root, note: 'Apply the documented ACL manually before starting the two accounts.' }))
}

const role = process.argv[2]
if (role === 'reviewer') await reviewer()
else if (role === 'executor') await executor()
else if (role === 'bootstrap') {
  if (path.resolve(argument('--workspace', 'C:\\MiniCodeCodingV2Acceptance')).toLowerCase() === 'c:\\minicodecodingv2acceptance') throw new Error('EXISTING_ACCEPTANCE_WORKSPACE_BOOTSTRAP_FORBIDDEN')
  await bootstrap()
} else if (role === 'inspect') {
  console.log(await authenticatedWindowsPipeClient(argument('--pipe'), { reviewerSid: REVIEWER_SID, executorSid: EXECUTOR_SID }, '', true))
} else if (role === 'unauthorized-peer-probe') {
  try { await connectWindowsCodingV2Pipe(argument('--pipe'), { protocol: 'minicode-windows-coding-v2-ipc-1', type: 'review', request: { role: 'executor', sid: EXECUTOR_SID } }) }
  catch (error) { console.log(JSON.stringify({ expectedPeerRejection: true, error: error instanceof Error ? error.message : 'REJECTED' })); process.exit(0) }
  throw new Error('UNAUTHORIZED_PEER_NOT_REJECTED')
} else throw new Error('USAGE: reviewer|executor|inspect|unauthorized-peer-probe')
