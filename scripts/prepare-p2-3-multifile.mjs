import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const [output, mode, ...extra] = process.argv.slice(2)
const background = mode === '--background'
assert.ok(process.platform === 'win32' && !extra.length && (mode === undefined || background)
  && output && path.isAbsolute(output) && !existsSync(output))
const sha = filename => createHash('sha256').update(readFileSync(filename)).digest('hex')
const at = name => path.join(output, name)
const read = name => JSON.parse(readFileSync(at(name), 'utf8'))
const node = process.execPath, env = process.env
const checkedRun = (label, executable, argv, childEnv = env) => {
  const result = spawnSync(executable, argv, { cwd: source, env: childEnv, maxBuffer: 8 * 1024 * 1024, timeout: 180000, windowsHide: true })
  if (!existsSync(output)) {
    process.stderr.write(result.stderr ?? Buffer.alloc(0))
    throw new Error('P2_PREPARE_STAGE_FAILED_' + label)
  }
  writeFileSync(at(label + '.stdout.log'), result.stdout ?? Buffer.alloc(0), { flag: 'wx' })
  writeFileSync(at(label + '.stderr.log'), result.stderr ?? Buffer.alloc(0), { flag: 'wx' })
  writeFileSync(at(label + '.result.json'), JSON.stringify({ exitCode: result.status, signal: result.signal,
    error: result.error?.code ?? null }) + '\n', { flag: 'wx' })
  if (result.status !== 0 || result.signal || result.error) throw new Error('P2_PREPARE_STAGE_FAILED_' + label)
}

checkedRun('BUILD', node, ['scripts/prepare-p2-2-production-handoff.mjs', output, background ? '--background' : '--candidate-receipt'])
const config = read('HANDOFF_INPUTS.json'), request = at('grant-request/REQUEST_INDEX.json'), requestSha = sha(request)
const dispatch = at('Frozen-Run-Dispatch.mjs'), dispatchSha = sha(dispatch)
assert.equal(sha(config.node.path), config.node.sha256)
checkedRun('TYPECHECK', node, ['node_modules/typescript/bin/tsc', '--noEmit'])
let fixtureRoot
if (background) {
  assert.equal(sha(at('candidate/controller.mjs')), 'ddcb1a00c596bb12a9324963d403b57e34ca3341e739c7edde7671f164707b25')
  checkedRun('TARGETED_TESTS', config.node.path, ['--import', 'tsx', '--test', 'test/p2-3-owner-workflow.test.mjs',
    'test/workbench-background.test.ts', 'test/p2-3-background-approval.test.mjs'], { ...env, CAUSETRAIL_P2_HANDOFF_TEST_ROOT: output })
  checkedRun('WEB_CHECK', node, ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'web/tsconfig.json'])
  checkedRun('WEB_BUILD', node, ['web/node_modules/vite/bin/vite.js', 'build', 'web'])
} else {
  fixtureRoot = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'causetrail-p2-3-formal-'))
  checkedRun('TARGETED_TESTS', config.node.path, ['--import', 'tsx', '--test', '--test-name-pattern',
  'actual formal Host|shipment label|Frozen Capture|Frozen applicant|Owner workflow|Codex2API Executor response|Candidate receipt survives|workspace tool reaches|multi-file failure capture|two private Bridge receipts|new user path cannot turn missing independent evidence', '--',
  'test/current-user-grant.test.ts', 'test/p1-2b-coding-pipeline.test.ts', 'test/p2-2-production-handoff.test.ts',
  'test/p2-3-owner-workflow.test.mjs', 'test/trial-token-budget.test.ts', 'test/docker-joint-bridge-binding.test.ts',
  'test/p1-3-diagnostic-unavailable.test.ts', 'test/docker-joint-validator.test.ts', 'test/current-user-automation.test.ts'], {
  ...env, CAUSETRAIL_P2_HANDOFF_TEST_ROOT: output, CAUSETRAIL_RUN_INPUT_TEST_ROOT: fixtureRoot,
  CAUSETRAIL_GRANT_TEST_CAPTURE: at('FORMAL_HOST_TEST_OPERATIONS.json'),
})
}
checkedRun('WINDOWS_PREFLIGHT', config.node.path, [dispatch, 'version-preflight', requestSha])
checkedRun('WSL_READONLY', config.node.path, [dispatch, 'verify-prerequisites', requestSha])

const quote = value => "'" + value.replaceAll("'", "''") + "'"
const launch = stage => `if ((Get-FileHash -LiteralPath ${quote(config.node.path)} -Algorithm SHA256).Hash -ine ${quote(config.node.sha256)} -or `
  + `(Get-FileHash -LiteralPath ${quote(dispatch)} -Algorithm SHA256).Hash -ine ${quote(dispatchSha)}) { exit 1 }; `
  + `& ${quote(config.node.path)} ${quote(dispatch)} ${stage} ${quote(requestSha)}; exit $LASTEXITCODE`
const entry = at(background ? 'INITIALIZE_CAUSETRAIL.cmd' : 'OPEN_CAUSETRAIL_E2E.cmd')
assert.equal(sha(config.powershell.path), config.powershell.sha256)
const writeCmd = (filename, command) => writeFileSync(filename, ['@echo off', 'setlocal', command, 'exit /b %ERRORLEVEL%', ''].join('\r\n'), { flag: 'wx' })
const writeStage = (filename, stage) => writeCmd(filename, `"${config.powershell.path}" -NoLogo -NoProfile -Command "${launch(stage)}"`)
writeStage(entry, background ? 'initialize-background' : 'workflow')
if (background) {
  const task = read('grant-request/run-input/task.json'), index = read('grant-request/REQUEST_INDEX.json')
  const settings = at('WORKBENCH_RUN.json')
  writeFileSync(settings, JSON.stringify({ schema: 'causetrail.workbench-background.v1', runId: index.runId, attemptId: index.attemptId,
    objective: task.objective, workspace: path.dirname(task.runnerPath), expiresAt: index.expiresAt,
    node: { path: config.node.path, sha256: config.node.sha256 }, dispatcher: { path: dispatch, sha256: dispatchSha },
    request: { path: request, sha256: requestSha } }, null, 2) + '\n', { flag: 'wx' })
  writeStage(at('REVOKE_CAUSETRAIL.cmd'), 'revoke-background')
  writeCmd(at('OPEN_CAUSETRAIL_WORKBENCH.cmd'), `call "${path.join(source, 'scripts/Open-CauseTrail-Workbench.cmd')}" --background-run "${settings}" --background-sha256 ${sha(settings)}`)
}
console.log(JSON.stringify({ status: 'READY_FOR_OWNER_APPROVAL', request, requestSha256: requestSha,
  entry, entrySha256: sha(entry), fixtureRoot }))
