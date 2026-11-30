import assert from 'node:assert/strict'
import { it } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { assertNativeValidatorIdentity, assertNativeValidatorScope, assertNativeValidatorPreparation, assertNativeValidatorExit,
  createNativeValidatorPreparation, nativeValidatorBootstrap, JOINT_VALIDATOR_SID, NATIVE_VALIDATOR_FILES,
  type NativeValidatorDeployment, type NativeValidatorIdentity } from '../src/multi-agent/trial-native-validator.js'
import { assertTrialWindowsValidatorPreparation, snapshotTrialWindowsValidatorPreparation } from '../src/multi-agent/trial-windows-validator-gate.js'
import { runTrustedLiveJointController } from '../src/multi-agent/trial-joint-controller.js'

const identity: NativeValidatorIdentity = Object.freeze({ pid: 42, sid: JOINT_VALIDATOR_SID, elevated: false,
  integrity: 'S-1-16-8192', startTicks: '639285000000000000', jobMember: true, ownerPid: 41 })
const scope: NativeValidatorDeployment = Object.freeze({ root: 'C:\\Program Files\\MiniCodeJointController\\versions\\test-contract',
  taskId: 'task-offline', runId: 'run-offline', attemptId: 'run-offline-attempt-B', taskDigest: 'a'.repeat(64),
  assets: NATIVE_VALIDATOR_FILES.map(file => ({ file, bytes: 1, sha256: 'b'.repeat(64) })) })

for (const reader of ['Console.In', 'StreamReader'] as const) {
  it(`native assembly OFFLINE: WinPS51 ${reader} control-read contract, no Worker`, { skip: process.platform !== 'win32', timeout: 10000 }, async () => {
    const createReader = reader === 'Console.In' ? '[Console]::In'
      : 'New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding($false)))'
    const code = `$reader=${createReader}; [Console]::Out.WriteLine('BEFORE'); [Console]::Out.Flush();
      $pending=$reader.ReadLineAsync(); [Console]::Out.WriteLine('PENDING'); [Console]::Out.Flush();
      $value=$pending.GetAwaiter().GetResult(); [Console]::Out.WriteLine('DONE:'+$value); [Console]::Out.Flush()`
    const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
        PATH: 'C:\\Windows\\System32', TEMP: process.env.TEMP, TMP: process.env.TMP } })
    let output = '', errors = ''
    child.stdout.on('data', data => { output += String(data) })
    child.stderr.on('data', data => { errors += String(data) })
    child.stdin.on('error', () => undefined)
    const exited = once(child, 'close')
    const timer = setTimeout(() => child.kill(), 8000)
    try {
      const waitFor = async (text: string) => {
        const started = Date.now()
        while (!output.includes(text)) {
          if (child.exitCode !== null || Date.now() - started > 4000) throw new Error('CONTROL_PROBE_FAILED:' + errors)
          await delay(10)
        }
      }
      await waitFor('BEFORE')
      if (reader === 'StreamReader') await waitFor('PENDING')
      else { await delay(300); assert.equal(output.includes('PENDING'), false) }
      child.stdin.end('CLEANUP_TEST\n')
      const [exitCode] = await exited
      assert.equal(exitCode, 0, errors)
      assert.ok(output.includes('PENDING'))
      assert.ok(output.includes('DONE:CLEANUP_TEST'))
      const source = readFileSync(new URL('../scripts/trial-windows-validator-host.ps1', import.meta.url), 'utf8')
      assert.ok(!source.includes('[Console]::In.ReadLineAsync()'))
      assert.ok(source.includes('$controlReader.ReadLineAsync()'))
    } finally { clearTimeout(timer); if (child.exitCode === null) { child.stdin.end(); child.kill(); await exited } }
  })
}

it('native assembly OFFLINE: exact scope accepted as data only, developer Controller blocked before spawn', async () => {
  assertNativeValidatorScope(scope, sha256Canonical(scope))
  await assert.rejects(createNativeValidatorPreparation({ deployment: scope, deploymentDigest: sha256Canonical(scope) }),
    /FIXED_CONTROLLER_REQUIRED/)
})

for (const [name, patch] of Object.entries({ historicalRoot: { root: 'C:\\MiniCodeValidatorE2ETest' },
  developmentRoot: { root: 'D:\\MiniCode\\minicode-reproduction\\source' }, traversal: { root: scope.root + '\\..' },
  duplicate: { assets: scope.assets.map(() => scope.assets[0]) }, missing: { assets: scope.assets.slice(1) },
  writableModule: { assets: [...scope.assets.slice(1), { file: 'test/worker.ts', bytes: 1, sha256: 'b'.repeat(64) }] },
  missingDigest: { taskDigest: '' }, invalidRun: { runId: '../run' }, wrongAttempt: { attemptId: 'old-attempt-B' } })) {
  it(`native assembly OFFLINE: scope refuses ${name}`, () => {
    const changed = { ...scope, ...patch }
    assert.throws(() => assertNativeValidatorScope(changed, sha256Canonical(changed)), /DEPLOYMENT_REJECTED/)
  })
}
it('native assembly OFFLINE: changed manifest cannot retain old approval digest', () => {
  assert.throws(() => assertNativeValidatorScope({ ...scope, taskId: 'different' }, sha256Canonical(scope)), /DEPLOYMENT_REJECTED/)
})
it('native assembly OFFLINE: shared bootstrap pins candidate owner separately from Validator', () => {
  const candidate = scope.root + '\\code\\scripts\\t2-trusted-execution-supervisor.ps1'
  const validator = scope.root + '\\scripts\\trial-windows-validator-host.ps1'
  const script = Buffer.from(nativeValidatorBootstrap(candidate, 'a'.repeat(64), 'b'.repeat(32), 123, true), 'base64').toString('utf16le')
  assert.ok(script.includes(' -NativeCandidateOwner'))
  assert.ok(script.indexOf('Get-Acl') < script.indexOf('& $file'))
  assert.ok(script.indexOf('Get-FileHash') < script.indexOf('& $file'))
  assert.throws(() => nativeValidatorBootstrap(candidate, 'a'.repeat(64), 'b'.repeat(32), 123), /BOOTSTRAP_REJECTED/)
  assert.throws(() => nativeValidatorBootstrap(validator, 'a'.repeat(64), 'b'.repeat(32), 123, true), /BOOTSTRAP_REJECTED/)
  assert.throws(() => nativeValidatorBootstrap(candidate + "';EXECUTE", 'a'.repeat(64), 'b'.repeat(32), 123, true), /BOOTSTRAP_REJECTED/)
})
it('native assembly OFFLINE: bootstrap rejects path or command injection before PowerShell', () => {
  const file = scope.root + '\\scripts\\trial-windows-validator-host.ps1'
  const script = Buffer.from(nativeValidatorBootstrap(file, 'a'.repeat(64), 'b'.repeat(32), 123), 'base64').toString('utf16le')
  assert.ok(script.indexOf('Get-Acl') < script.indexOf('& $file'))
  assert.ok(script.indexOf('Get-FileHash') < script.indexOf('& $file'))
  assert.throws(() => nativeValidatorBootstrap(file + "';EXECUTE", 'a'.repeat(64), 'b'.repeat(32), 123), /BOOTSTRAP_REJECTED/)
  assert.throws(() => nativeValidatorBootstrap(file, 'a'.repeat(64), "';EXECUTE", 123), /BOOTSTRAP_REJECTED/)
})
for (const [name, patch] of Object.entries({ historicalSid1001: { sid: JOINT_VALIDATOR_SID.replace(/1034$/, '1001') },
  callerSid1035: { sid: JOINT_VALIDATOR_SID.replace(/1034$/, '1035') }, elevated: { elevated: true },
  wrongIntegrity: { integrity: 'S-1-16-12288' }, noJob: { jobMember: false }, wrongOwner: { ownerPid: 99 },
  missingTime: { startTicks: '' }, invalidPid: { pid: 0 } })) {
  it(`native assembly OFFLINE: external identity contract refuses ${name}`, () => {
    assert.throws(() => assertNativeValidatorIdentity({ ...identity, ...patch }, 41), /TOKEN_REJECTED/)
  })
}
it('native assembly OFFLINE: synthetic valid Token fields never mint a native capability', () => {
  assertNativeValidatorIdentity(identity, 41)
  const forged = { mode: 'WINDOWS_SUPERVISED_TEST_ONLY' as const, expectedSid: JOINT_VALIDATOR_SID,
    transport: async () => undefined } as const
  assert.throws(() => assertNativeValidatorPreparation(forged), /CAPABILITY_REQUIRED/)
  assert.throws(() => assertTrialWindowsValidatorPreparation(forged), /CAPABILITY_REQUIRED/)
  assert.throws(() => snapshotTrialWindowsValidatorPreparation(forged), /CAPABILITY_REQUIRED/)
  assert.throws(() => assertNativeValidatorPreparation(JSON.parse(JSON.stringify(forged))), /CAPABILITY_REQUIRED/)
  assert.throws(() => assertNativeValidatorPreparation({ ...identity }), /CAPABILITY_REQUIRED/)
})

for (const [name, patch] of Object.entries({ wrongPid: { pid: 99 }, reusedPid: { startTicks: '639285000000000001' },
  noExit: { terminated: false }, cleanup: { cause: 'CLEANUP' as const }, noCode: { exitCode: null } })) {
  it(`native assembly OFFLINE: exit attribution refuses ${name}`, () => {
    assert.throws(() => assertNativeValidatorExit({ pid: 42, startTicks: identity.startTicks, exitCode: 0,
      terminated: true, cause: 'NATURAL', ...patch }, identity), /EXIT_REJECTED/)
  })
}
it('native assembly OFFLINE: exit code preserved; LIVE refusal retained', () => {
  assertNativeValidatorExit({ pid: 42, startTicks: identity.startTicks, exitCode: 7, terminated: true, cause: 'NATURAL' }, identity)
  assert.throws(() => runTrustedLiveJointController(), /TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED/)
})
