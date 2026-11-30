import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { it } from 'node:test'

const source = path.resolve(import.meta.dirname, '..')
const read = (name: string) => readFileSync(path.join(source, name), 'utf8')

it('only the nonsecret installation record changes to daily read access and ledger/key control stays separate', () => {
  const current = read('scripts/Controller.Reuse.Maintenance.review.ps1')
  const baseline = readFileSync(path.resolve(source,
    '../outputs/causetrail-admission-self-test-20261108/before-source/scripts/Controller.Reuse.Maintenance.review.ps1'), 'utf8')
  assert.equal(current, baseline.replace('New-MaintenanceReusableDirectory $recordRoot $policy $false',
    'New-MaintenanceReusableDirectory $recordRoot $policy $true'))
  assert.match(current, /\$readers=@\(\$Policy.dailySid,\$Policy.readbackSid\)/)
  assert.match(current, /FileSystemRights\]::ReadAndExecute/)
  assert.match(current, /\$metadata=@\('installation-request.json','installation.json'\)/)
  assert.match(current, /Join-Path \$recordRoot 'maintenance-claim.json'/)
  assert.doesNotMatch(current, /Join-Path \$recordRoot '.*(?:private|\.pem|key\.json)/)
})

it('Task and Folder gain only the independent SID1032 generic read ACE and XML stays byte-identical', () => {
  const current = read('scripts/Register-CauseTrailDockerJointAdmission.review.ps1')
  const baseline = readFileSync(path.resolve(source,
    '../outputs/causetrail-admission-self-test-20261108/before-source/scripts/Register-CauseTrailDockerJointAdmission.review.ps1'), 'utf8')
  const original = 'O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;S-1-5-21-4275230604-61085315-700931950-1001)'
  const proposed = original + '(A;;GR;;;S-1-5-21-4275230604-61085315-700931950-1032)'
  assert.equal(current, baseline.replace(original, proposed))
  assert.match(current, /RegisterTask\('DockerJointAdmissionV1',\$xml,2,/)
  assert.match(current, /\$folder.GetSecurityDescriptor\(7\) -ceq \$sddl/)
  assert.match(current, /\$script:Utf8.GetBytes\(\$task.Xml\)/)
  const priorXml = readFileSync(path.resolve(source,
    '../outputs/causetrail-admission-self-test-20261108/before-source/scripts/DockerJointAdmission.review.xml'))
  assert.deepEqual(readFileSync(path.join(source, 'scripts/DockerJointAdmission.review.xml')), priorXml)
})

it('Windows security descriptor parser confirms the reviewer ACE has no execute or write bits', () => {
  const sddl = /\$sddl='([^']+)'/.exec(read('scripts/Register-CauseTrailDockerJointAdmission.review.ps1'))![1]!
  const command = `$ErrorActionPreference='Stop';$d=[Security.AccessControl.RawSecurityDescriptor]::new('${sddl}');`
    + "$a=@($d.DiscretionaryAcl|Where-Object {$_.SecurityIdentifier.Value -eq 'S-1-5-21-4275230604-61085315-700931950-1032'});"
    + "if($a.Count -ne 1 -or $a[0].AccessMask -ne [int]::MinValue){throw 'REVIEWER_NOT_GENERIC_READ_ONLY'};"
    + "[Console]::Out.Write('REVIEWER_GENERIC_READ_ONLY')"
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'REVIEWER_GENERIC_READ_ONLY')
})
