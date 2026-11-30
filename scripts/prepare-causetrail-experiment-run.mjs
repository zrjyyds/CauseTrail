import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const [output, experiment] = process.argv.slice(2)
assert.ok(path.isAbsolute(output) && path.isAbsolute(experiment) && !existsSync(output) && process.argv.length === 4)
const schema = JSON.parse(readFileSync(experiment, 'utf8')).schema
const repair = schema === 'causetrail.signal-k-repair-evidence.v1'
const ordinary = schema === 'causetrail.workbench-project-task.v1'
execFileSync(process.execPath, ['--import', 'tsx', 'scripts/prepare-p2-2-production-handoff.mjs', output,
  ordinary ? '--workbench' : repair ? '--e3-repair' : '--e3-reuse', experiment],
  { cwd: source, stdio: 'inherit', windowsHide: true })
const at = name => path.join(output, name)
const parse = filename => JSON.parse(readFileSync(filename, 'utf8'))
const sha = filename => createHash('sha256').update(readFileSync(filename)).digest('hex')
const config = parse(at('HANDOFF_INPUTS.json')), index = at('grant-request/REQUEST_INDEX.json'), requestSha256 = sha(index)
const dispatcher = at('Frozen-Run-Dispatch.mjs'), dispatcherSha256 = sha(dispatcher)
assert.ok(config.acceptedVersion && (ordinary ? config.ordinary.input : repair ? config.repair : config.experiment).sha256 === sha(experiment))
assert.equal(sha(at('candidate/controller.mjs')), 'ddcb1a00c596bb12a9324963d403b57e34ca3341e739c7edde7671f164707b25')
assert.equal(sha(config.node.path), config.node.sha256)
const check = (label, mode, expected = 0) => {
  const observed = spawnSync(config.node.path, [dispatcher, mode, requestSha256], { encoding: 'buffer', windowsHide: true, timeout: 120000 })
  writeFileSync(at(label + '.stdout.log'), observed.stdout ?? Buffer.alloc(0), { flag: 'wx' })
  writeFileSync(at(label + '.stderr.log'), observed.stderr ?? Buffer.alloc(0), { flag: 'wx' })
  assert.equal(observed.status, expected, label)
  assert.equal(observed.error, undefined)
  assert.equal(observed.signal, null)
  return (expected === 0 ? observed.stdout : observed.stderr).toString('utf8')
}
assert.equal(JSON.parse(check('ACCEPTED_RUNTIME_PREFLIGHT', 'verify-requests')).scope, 'ACCEPTED_VERSION_NEW_RUN_INPUTS')
check('EXISTING_DOCKER_PREFLIGHT', 'verify-prerequisites')
if (!repair && !ordinary) assert.deepEqual(JSON.parse(check('EXPERIMENT_INPUTS_PREFLIGHT', 'verify-experiment-inputs')),
  { status: 'PASS_OFFLINE', inheritedPilot: 9, inheritedFormal: 5, pendingRequests: 14, modelRequests: 0 })
assert.deepEqual(JSON.parse(check('UNSIGNED_EXECUTION_PREFLIGHT', 'verify-background', 1)),
  { status: 'BLOCKED', code: 'P2_BACKGROUND_SIGNATURE_REQUIRED', automaticRetries: 0 })
assert.ok(config.requiredAbsent.every(filename => !existsSync(filename)) && !existsSync(at('signed-grants')))

const quote = value => "'" + value.replaceAll("'", "''") + "'"
const invocation = stage => `& ${quote(config.node.path)} ${quote(dispatcher)} ${stage} ${quote(requestSha256)}`
const pinCheck = `if ((Get-FileHash -LiteralPath ${quote(config.node.path)}).Hash -ine ${quote(config.node.sha256)} -or `
  + `(Get-FileHash -LiteralPath ${quote(dispatcher)}).Hash -ine ${quote(dispatcherSha256)}) { exit 1 }`
const entry = at(ordinary ? 'RUN_APPROVED_TASK.cmd' : repair ? 'RUN_APPROVED_E3_REPAIR.cmd' : 'RUN_APPROVED_EXPERIMENTS.cmd')
const command = `${pinCheck}; ${invocation('initialize-background')}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
  + `${invocation('workflow-background')}; exit $LASTEXITCODE`
assert.equal(sha(config.powershell.path), config.powershell.sha256)
writeFileSync(entry, ['@echo off', 'setlocal', `"${config.powershell.path}" -NoLogo -NoProfile -Command "${command}"`,
  'exit /b %ERRORLEVEL%', ''].join('\r\n'), { flag: 'wx' })
console.log(JSON.stringify({ status: 'READY_FOR_OWNER_APPROVAL', entry, entrySha256: sha(entry), requestSha256,
  ...(ordinary ? { taskSha256: config.ordinary.input.sha256 } :
    repair ? { repairEvidenceSha256: config.repair.sha256 } : { experimentSha256: config.experiment.sha256 }),
  version: config.versionId, runId: config.runId, attemptId: config.attemptId }))
