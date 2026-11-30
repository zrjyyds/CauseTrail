// Only this regression runs; real protected state, signatures and deployment are never invoked.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { checkDockerJointBootstrapPins } from '../scripts/check-docker-joint-bootstrap-pins.mjs'

const output = 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-install-fixed-pins-recovery-20261110'
const finalRoot = path.join(output, 'bootstrap-package-final')
const oldRoot = 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-validator-first-error-fix-20261109\\bootstrap-package'
const oldSha = 'b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a'
const runRoot = path.join(output, 'fixed-pin-regression-' + randomUUID())
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value))
const parse = bytes => JSON.parse(bytes.toString('utf8'))
const records = []
await mkdir(runRoot, { recursive: false })
const oldPlanBytes = await readFile(path.join(oldRoot, 'BOOTSTRAP_PLAN.json'))
const finalPlanBytes = await readFile(path.join(finalRoot, 'BOOTSTRAP_PLAN.json'))
const finalPlan = parse(finalPlanBytes)
const finalSha = hash(finalPlanBytes)
async function check(name, action) {
  try { await action(); records.push({ name, status: 'PASS_OFFLINE' }) }
  catch (error) { records.push({ name, status: 'FAIL_OFFLINE', code: error.code ?? error.message, details: error.details ?? null }) }
}
async function reject(action, field) {
  let failure
  try { await action() } catch (error) { failure = error }
  assert.ok(failure, 'EXPECTED_FIXED_PIN_REJECTION')
  if (field) assert.match(failure.details?.field ?? '', field)
}

await check('legacy-actual-final-bytes-reproduce-installation-pin-conflict', async () => {
  assert.equal(hash(oldPlanBytes), oldSha)
  await assert.rejects(checkDockerJointBootstrapPins({ planRoot: oldRoot, planSha256: oldSha }), error => {
    assert.equal(error.code, 'BOOTSTRAP_FIXED_MIGRATION_PINS_REQUIRED')
    assert.deepEqual(error.details.mismatches, [{ field: 'installationDigest',
      embedded: 'f8f1fcca29cbcc2687b25853d9c9d41712d20e15b0f005421947246723d5fb0a',
      final: 'd211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b' }])
    awaitlessWrite('LEGACY_REJECTION.json', error)
    return true
  })
})
// Keep safe failure details as post-fix observations, never as a reconstructed T0 log.
function awaitlessWrite() { /* The final CHECK_RESULTS records this case; no source evidence is changed. */ }
await check('actual-new-signing-package-all-fixed-pins-pass', async () => {
  const result = await checkDockerJointBootstrapPins({ planRoot: finalRoot, planSha256: finalSha })
  assert.equal(result.status, 'PASS_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY')
  assert.equal(result.source, 'FINAL_ON_DISK_BYTES_NOT_A_SUBSTITUTED_FIXTURE')
  await writeFile(path.join(runRoot, 'ACTUAL_FINAL_PACKAGE_CHECK.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
})

const cloneRoot = path.join(runRoot, 'negative-fixture')
await mkdir(cloneRoot)
for (const pin of finalPlan.files) {
  const target = path.join(cloneRoot, pin.path)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, await readFile(path.join(finalRoot, pin.path)), { flag: 'wx' })
}
const plan = structuredClone(finalPlan)
plan.packageRoot = cloneRoot
plan.stablePackageRoot = path.join(cloneRoot, 'stable-review-package')
const entryName = plan.entry.source
let entry = (await readFile(path.join(cloneRoot, entryName))).toString('utf8')
const assignment = /^\$script:BootstrapFixedPinsJson\s*=\s*'((?:[^']|'')*)'\s*\r?$/m
const matched = entry.match(assignment)
assert.ok(matched, 'NEW_FINAL_RENDERED_PROFILE_REQUIRED')
const profile = JSON.parse(matched[1].replaceAll("''", "'"))
profile.packageRoot = cloneRoot
entry = entry.replace(assignment, "$script:BootstrapFixedPinsJson='" + JSON.stringify(profile).replaceAll("'", "''") + "'")
const transitionName = plan.policyStages.transitionReuse.path
const transition = parse(await readFile(path.join(cloneRoot, transitionName)))
transition.stableDeployment.packageRoot = plan.stablePackageRoot
async function replacePin(name, bytes) {
  await writeFile(path.join(cloneRoot, name), bytes)
  const pin = plan.files.find(pin => pin.path === name)
  pin.sha256 = hash(bytes); pin.bytes = bytes.length
  return pin
}
await replacePin(entryName, Buffer.from(entry))
plan.entrySha256 = hash(Buffer.from(entry)); plan.entry.sha256 = plan.entrySha256
const transitionPin = await replacePin(transitionName, encode(transition))
plan.policyStages.transitionReuse.sha256 = transitionPin.sha256
plan.policyStages.transitionReuse.bytes = transitionPin.bytes
async function runFixture() {
  const bytes = encode(plan)
  await writeFile(path.join(cloneRoot, 'BOOTSTRAP_PLAN.json'), bytes)
  return checkDockerJointBootstrapPins({ planRoot: cloneRoot, planSha256: hash(bytes) })
}
await check('negative-fixture-rebased-from-real-package-is-valid-before-mutation', runFixture)
await check('installation-digest-mismatch-rejected', async () => {
  const old = plan.frozen.installationDigest; plan.frozen.installationDigest = '0'.repeat(64)
  try { await reject(runFixture, /installationDigest/) } finally { plan.frozen.installationDigest = old }
})
await check('request-digest-mismatch-rejected', async () => {
  const old = plan.frozen.requestDigest; plan.frozen.requestDigest = '0'.repeat(64)
  try { await reject(runFixture, /requestDigest/) } finally { plan.frozen.requestDigest = old }
})
await check('package-root-mismatch-rejected', async () => {
  const old = plan.packageRoot; plan.packageRoot += '-wrong'
  try { await reject(runFixture, /packageRoot/) } finally { plan.packageRoot = old }
})
await check('critical-file-raw-sha-mismatch-rejected', async () => {
  const name = 'authority/invoke-causetrail-maintenance.ps1', target = path.join(cloneRoot, name), bytes = await readFile(target)
  const changed = Buffer.from(bytes); changed[0] ^= 1
  await writeFile(target, changed)
  try { await reject(runFixture, /invoke-causetrail-maintenance\.ps1\.sha256/) } finally { await writeFile(target, bytes) }
})
await check('old-version-inline-installation-pin-in-new-profile-rejected', async () => {
  const oldEntrySha = plan.entrySha256, oldPin = structuredClone(plan.files.find(pin => pin.path === entryName))
  const staleProfile = { ...profile, installationDigest: 'f8f1fcca29cbcc2687b25853d9c9d41712d20e15b0f005421947246723d5fb0a' }
  const staleEntry = entry.replace(assignment, "$script:BootstrapFixedPinsJson='" + JSON.stringify(staleProfile).replaceAll("'", "''") + "'")
  const pin = await replacePin(entryName, Buffer.from(staleEntry)); plan.entrySha256 = pin.sha256; plan.entry.sha256 = pin.sha256
  try { await reject(runFixture, /fixedProfile.installationDigest/) }
  finally { await writeFile(path.join(cloneRoot, entryName), Buffer.from(entry)); Object.assign(pin, oldPin); plan.entrySha256 = oldEntrySha; plan.entry.sha256 = oldEntrySha }
})

const harness = String.raw`param([string]$Source,[string]$Root,[string]$Expected,[string]$ExpectedResult)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:BootstrapUtf8=[Text.UTF8Encoding]::new($false,$true)
$script:BootstrapFixedPinsJson=''
$tokens=$null;$errors=$null
$text=[IO.File]::ReadAllText($Source)
$ast=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)
if(@($errors).Count -ne 0){throw 'FIXTURE_SOURCE_PARSE_FAILED'}
foreach($name in @('Require-Bootstrap','Get-BootstrapHash','Read-BootstrapJson','Assert-BootstrapNoReparse','Read-BootstrapPlan')){
 $found=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
 if($found.Count -ne 1){throw 'FIXTURE_PURE_FUNCTION_REQUIRED'}
 . ([scriptblock]::Create($found[0].Extent.Text))
}
$match=[regex]::Match($text,"(?m)^\`$script:BootstrapFixedPinsJson\s*=\s*'((?:[^']|'')*)'\s*\r?$")
if($match.Success){$script:BootstrapFixedPinsJson=$match.Groups[1].Value.Replace("''", "'")}
try{$result=Read-BootstrapPlan $Root $Expected;if($ExpectedResult -cne 'PASS'){throw 'FIXTURE_EXPECTED_REJECTION_NOT_OBSERVED'};[pscustomobject]@{status='PASS_OFFLINE_READPLAN_ACCEPTED';deploymentId=$result.deploymentId;productionOperations=0}|ConvertTo-Json}
catch{if($_.Exception.Message -cne $ExpectedResult){throw};[pscustomobject]@{status='PASS_OFFLINE_READPLAN_EXPECTED_REJECTION';firstUnderlyingError=$_.Exception.Message;productionOperations=0}|ConvertTo-Json}
`
const harnessPath = path.join(runRoot, 'readplan-pure-functions.ps1')
await writeFile(harnessPath, harness, { flag: 'wx' })
async function powershellReadPlan(name, root, sha256, result) {
  const proc = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-File', harnessPath, '-Source', path.join(root, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1'),
    '-Root', root, '-Expected', sha256, '-ExpectedResult', result], { windowsHide: true, timeout: 30000, maxBuffer: 65536 })
  await writeFile(path.join(runRoot, name + '.stdout.raw'), proc.stdout ?? Buffer.alloc(0), { flag: 'wx' })
  await writeFile(path.join(runRoot, name + '.stderr.raw'), proc.stderr ?? Buffer.alloc(0), { flag: 'wx' })
  assert.equal(proc.error, undefined)
  assert.equal(proc.status, 0, proc.stderr?.toString())
  assert.equal(proc.stderr.length, 0)
}
await check('actual-legacy-winps51-readplan-rejects-before-side-effects', () => powershellReadPlan('legacy-readplan', oldRoot, oldSha, 'BOOTSTRAP_FIXED_MIGRATION_PINS_REQUIRED'))
await check('actual-final-winps51-readplan-accepts-new-fixed-contract', () => powershellReadPlan('final-readplan', finalRoot, finalSha, 'PASS'))
await check('actual-final-package-and-old-plan-remain-byte-identical-after-regression', async () => {
  assert.equal(hash(await readFile(path.join(oldRoot, 'BOOTSTRAP_PLAN.json'))), oldSha)
  assert.equal(hash(await readFile(path.join(finalRoot, 'BOOTSTRAP_PLAN.json'))), finalSha)
  await checkDockerJointBootstrapPins({ planRoot: finalRoot, planSha256: finalSha })
})
const report = { schema: 'causetrail.bootstrap-fixed-pin-regression.v1', utc: new Date().toISOString(),
  status: records.some(record => record.status !== 'PASS_OFFLINE') ? 'FAIL_OFFLINE' : 'PASS_OFFLINE',
  passed: records.filter(record => record.status === 'PASS_OFFLINE').length, failed: records.filter(record => record.status !== 'PASS_OFFLINE').length,
  oldPlanSha256: oldSha, finalPlanRoot: finalRoot, finalPlanSha256: finalSha,
  checkerSha256: hash(await readFile(new URL('../scripts/check-docker-joint-bootstrap-pins.mjs', import.meta.url))),
  testSha256: hash(await readFile(new URL(import.meta.url))), records, runRoot,
  productionSignatures: 0, protectedWrites: 0, claimConsumptions: 0, installInvocations: 0, wslInvocations: 0,
  scope: 'ACTUAL_FINAL_PACKAGE_POSITIVE_AND_PURE_FROZEN_READPLAN_PLUS_ORDINARY_NEGATIVE_COPIES_ONLY' }
await writeFile(path.join(runRoot, 'CHECK_RESULTS.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
console.log(JSON.stringify(report, null, 2))
if (report.failed) process.exitCode = 1
