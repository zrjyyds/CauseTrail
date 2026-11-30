import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { codingSha256, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createWindowsReviewerBroker, connectWindowsCodingV2Pipe as nativeConnect, currentWindowsSid, WINDOWS_CODING_V2_IPC_PROTOCOL, type WindowsCodingV2PipeRequest } from '../src/multi-agent/windows-coding-v2-ipc.js'
import type { OfflineCodingV2HostOptions } from '../src/multi-agent/coding-v2-trusted-host.js'

describe('Windows Coding V2 IPC contract', () => {
  it('keeps private signing material in the service and rejects unsigned operations', async () => {
    if (process.platform !== 'win32') return
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-windows-ipc-minicode-'))
    const keys = generateKeyPairSync('ed25519')
    await mkdir(path.join(root, 'src'))
    const source = 'export function add(a: number, b: number): number { return a - b }\n'
    const runner = "import fs from 'node:fs'; fs.writeFileSync('executed.txt', '1'); process.exitCode = 0\n"
    await writeFile(path.join(root, 'src', 'calculator.ts'), source)
    await writeFile(path.join(root, 'check.mjs'), runner)
    await writeFile(path.join(root, 'executed.txt'), '0')
    const pipe = `\\\\?\\pipe\\minicode-tsx-test-${process.pid}-${Date.now()}.pipe`
    const binding: CodingBinding = { taskId: 'ipc-task', runId: 'ipc-run', planDigest: codingSha256('fixed-plan'), planRevision: 1, domainAttemptId: 'ipc-domain', stepId: 'A', attemptId: 'ipc-attempt', handoffDigest: 'ipc-handoff', approvalRef: 'ipc-review' }
    const host: OfflineCodingV2HostOptions = { taskId: binding.taskId, runId: binding.runId, planDigest: binding.planDigest, planRevision: 1, workspaceRoot: root, reviewerKeyId: 'test-windows-ipc-key', reviewerPublicKey: keys.publicKey,
      files: [{ path: 'src/calculator.ts', access: 'WRITE', sha256: codingSha256(source) }, { path: 'check.mjs', access: 'READ', sha256: codingSha256(runner) }, { path: 'executed.txt', access: 'WRITE', sha256: codingSha256('0') }],
      budget: { maxOperations: 4, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0, maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 },
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 2000, maxOutputBytes: 8192 }, nodeOptions: '--import=' + new URL('./coding-v2-network-guard.mjs', import.meta.url).href }
    const sid = currentWindowsSid()
    const connectWindowsCodingV2Pipe = (name: string, request: WindowsCodingV2PipeRequest) => nativeConnect(name, request, { reviewerSid: sid, executorSid: sid })
    const broker = await createWindowsReviewerBroker({ pipeName: pipe, host, binding, reviewerKeyId: 'test-windows-ipc-key', reviewerPrivateKey: keys.privateKey, reviewerPublicKey: keys.publicKey, expectedExecutorSid: sid, expectedReviewerSid: sid })
    try {
      const description = await connectWindowsCodingV2Pipe(pipe, { protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, type: 'describe' }) as { request: unknown }
      await assert.rejects(() => connectWindowsCodingV2Pipe(pipe, { protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, type: 'execute', operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: 'bad' } } }))
      const reviewed = await connectWindowsCodingV2Pipe(pipe, { protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, type: 'review', request: description.request }) as { authorization: unknown; privateKeyExposed: boolean }
      assert.equal(reviewed.privateKeyExposed, false)
      await connectWindowsCodingV2Pipe(pipe, { protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, type: 'execute', authorization: reviewed.authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: source.replace('a - b', 'a + b') } } })
      assert.match(await readFile(path.join(root, 'src', 'calculator.ts'), 'utf8'), /a \+ b/)
      await assert.rejects(() => connectWindowsCodingV2Pipe(pipe, { protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, type: 'execute', authorization: reviewed.authorization, operation: { tool: 'write_file', input: { path: '../escape.txt', content: 'x' } } }))
    } finally { broker.close(); await rm(root, { recursive: true, force: true }) }
  })
})
