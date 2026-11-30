import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { pinCodingFiles } from '../src/multi-agent/pinned-coding-files.js'
import type { NativeCandidateDeployment, NativeCandidateLaunchMessage } from '../src/multi-agent/trial-native-candidate.js'

const supervisor = readFileSync(process.env.MINICODE_T2_PRESTART_STAGE
  ? path.join(process.env.MINICODE_T2_PRESTART_STAGE, 'scripts/t2-trusted-execution-supervisor.ps1')
  : new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
const native = process.env.MINICODE_T2_PRESTART_STAGE
  ? path.join(process.env.MINICODE_T2_PRESTART_STAGE, 'scripts/t2-owned-process-native.cs')
  : new URL('../scripts/t2-owned-process-native.cs', import.meta.url)
const sourceText = 'export function add(a, b) { return a + b }\n'
const runner = "console.log('OFFLINE_NO_CANDIDATE_EXECUTION')\n"
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const controllerSid = 'S-1-5-21-4275230604-61085315-700931950-1035'
const candidateSid = 'S-1-5-21-4275230604-61085315-700931950-1036'
type Mode = 'valid' | 'source-change' | 'snapshot-change' | 'late-change' | 'bad-sha' | 'bad-attempt' | 'bad-env' | 'reparse' | 'checker-change'

export function prestart(mode: Mode, supplied?: { message: NativeCandidateLaunchMessage; deployment: NativeCandidateDeployment;
  currentApproval?: NativeCandidateLaunchMessage['dispatch']['approvedCandidate'] }) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'minicode-prestart-')))
  const workspace = supplied?.message.dispatch.workingDirectory ?? path.join(root, 'workspace')
  const code = path.join(root, 'code')
  if (!supplied) mkdirSync(path.join(workspace, 'input'), { recursive: true })
  mkdirSync(path.join(code, 'scripts'), { recursive: true })
  if (!supplied) {
    writeFileSync(path.join(workspace, 'check.mjs'), runner)
    writeFileSync(path.join(workspace, 'input/calculator.mjs'), sourceText)
  }
  const bootstrap = readFileSync(new URL('../scripts/t2-candidate-bootstrap.mjs', import.meta.url))
  writeFileSync(path.join(code, 'scripts/t2-candidate-bootstrap.mjs'), bootstrap)
  const staged = process.env.MINICODE_T2_PRESTART_STAGE
  const asset = { path: 'scripts/t2-candidate-bootstrap.mjs', length: bootstrap.length, sha256: codingSha256(bootstrap) }
  const manifest = supplied ? { ...supplied.deployment, files: [asset] } : staged ? JSON.parse(readFileSync(path.join(staged, 'assets.json'), 'utf8')) : {
    taskId: 'MINICODE_MAINLINE_T2_TRUSTED_EXECUTION_V1', runId: 'OFFLINE_PRESTART_NOT_A_WINDOWS_RUN',
    candidateSha256: codingSha256(sourceText), files: [{ path: 'scripts/t2-candidate-bootstrap.mjs', length: bootstrap.length, sha256: codingSha256(bootstrap) }],
    attempts: { B: 'OFFLINE_PRESTART_B' },
  }
  const environment = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: root, TMP: root,
    MINICODE_CODING_FILES: JSON.stringify({ 'input/calculator.mjs': sourceText }), ...(mode === 'bad-env' ? { PATH: 'UNTRUSTED_PATH' } : {}) }
  const program = staged ? path.join(staged, 'node.exe') : process.execPath
  const message = supplied?.message ?? { dispatch: { command: program, workingDirectory: workspace,
    args: ['--input-type=module', '--eval', runner], environment, timeoutMs: 15000, maxOutputBytes: 8192,
    binding: { taskId: manifest.taskId, runId: manifest.runId, attemptId: mode === 'bad-attempt' ? 'WRONG' : manifest.attempts.B },
    executionId: 'OFFLINE_PRESTART_EXECUTION', requestDigest: 'OFFLINE_REQUEST', bindingDigest: 'OFFLINE_BINDING' },
    scope: { command: { program, timeoutMs: 15000 } }, authorizationId: 'OFFLINE_NOT_A_CAPABILITY',
    candidateSha256: mode === 'bad-sha' ? '0'.repeat(64) : codingSha256(sourceText) }
  if (supplied) writeFileSync(path.join(code, 'assets.json'), JSON.stringify(manifest))
  const pins = supplied ? { close() {}, write() { throw new Error('SUPPLIED_HOST_OWNS_PINS') } }
    : pinCodingFiles(root, [{ path: 'workspace/input/calculator.mjs', access: 'WRITE', sha256: codingSha256(sourceText) }], 65536)
  if (!supplied) assert.equal(readFileSync(path.join(workspace, 'input/calculator.mjs'), 'utf8'), sourceText)
  let junction: string | undefined
  try {
    if (mode === 'source-change') pins.write(path.join(workspace, 'input/calculator.mjs'), sourceText.replace('a + b', 'a - b'))
    if (mode === 'checker-change') writeFileSync(path.join(workspace, 'check.mjs'), 'CHANGED')
    if (mode === 'reparse') {
      pins.close()
      mkdirSync(path.join(root, 'redirected'))
      writeFileSync(path.join(root, 'redirected/calculator.mjs'), sourceText)
      rmSync(path.join(workspace, 'input'), { recursive: true })
      junction = path.join(workspace, 'input')
      symlinkSync(path.join(root, 'redirected'), junction, 'junction')
    }
    const helpersStart = supervisor.indexOf('function Get-TextSha256(')
    const helpersEnd = supervisor.indexOf('\nAssert-Assets\n', helpersStart)
    const start = supervisor.indexOf("$stage = 'DISPATCH_VALIDATION'", helpersEnd)
    const end = supervisor.indexOf('$candidate = [Diagnostics.Process]::Start($childInfo)', start)
    assert.ok(helpersStart > 0 && helpersEnd > helpersStart && start > helpersEnd && end > start)
    const original = supervisor.slice(start, end)
    assert.ok(!original.includes('[Diagnostics.Process]::Start('))
    assert.match(supervisor.slice(helpersStart, helpersEnd), /Set-ScopedAccessControl \$workspace \$workspaceAcl/)
    assert.match(original, /Prepare-CandidateStart \$message/)
    assert.match(supervisor.slice(helpersStart, helpersEnd), /Get-ScopedAccessControl \$data \$accessControlSections/)
    assert.match(supervisor.slice(helpersStart, helpersEnd), /GetSecurityDescriptorSddlForm\(\$ownerAccessControlSections\)/)
    const setup = `
      Set-StrictMode -Version Latest; $ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';
      if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'WINPS51_REQUIRED' }
      foreach ($module in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Security','Microsoft.PowerShell.Management')) {
        Import-Module (Join-Path $PSHOME ('Modules\\'+$module+'\\'+$module+'.psd1')) -ErrorAction Stop
      }
      [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
      Add-Type -TypeDefinition ${quote(readFileSync(native, 'utf8'))};
      $controllerSid=${quote(controllerSid)}; $candidateSid=${quote(candidateSid)};
      $manifest=${quote(JSON.stringify(manifest))}|ConvertFrom-Json; $runId=$manifest.runId; $attemptId=$manifest.attempts.B;
      $dynamicCandidate=$${supplied ? 'true' : 'false'};
      $approvedCandidate=${quote(JSON.stringify(supplied?.currentApproval ?? supplied?.message.dispatch.approvedCandidate ?? null))}|ConvertFrom-Json;
      $code=${quote(staged ?? code)}; $message=${quote(JSON.stringify(message))}|ConvertFrom-Json;
      $info=@{FileName=${quote(program)}}; $active=$null; $candidateJob=$null; $stage='OFFLINE_PRESTART';
      $credential=@{Password=[Security.SecureString]::new()}; $env:COMPUTERNAME=[Environment]::MachineName;
      $script:aclCalls=0; $script:aclReadSections=[Collections.Generic.List[int]]::new(); $script:events=[Collections.Generic.List[object]]::new();
      function Record($value) { $script:events.Add($value)
        ${mode === 'late-change' ? `[IO.File]::WriteAllText((Join-Path ${quote(workspace)} 'fixed-input.json'),'CHANGED_AFTER_CAPTURE')` : ''}
      }
      function Get-ScopedAccessControl($LiteralPath,$Sections) {
        $script:aclReadSections.Add([int]$Sections)
        if (([int]$Sections -band [int][Security.AccessControl.AccessControlSections]::Audit) -ne 0) { throw 'SACL_READ_REQUESTED' }
        Get-Acl -LiteralPath $LiteralPath
      }
      function Set-ScopedAccessControl($LiteralPath,$AclObject) {
        $script:aclCalls++;
        if ($LiteralPath -ceq ${quote(workspace)}) {
          if (-not $AclObject.AreAccessRulesProtected -or $AclObject.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $controllerSid) { throw 'WORKSPACE_ACL_REJECTED' }
          $candidateRules=@($AclObject.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|Where-Object {$_.IdentityReference.Value -ceq $candidateSid});
          if ($candidateRules.Count -ne 1 -or $candidateRules[0].FileSystemRights -ne ([Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize)) { throw 'CANDIDATE_WORKSPACE_RIGHTS_REJECTED' }
        } elseif ($LiteralPath -ceq ${quote(path.join(workspace, 'data'))}) {
          $candidateRules=@($AclObject.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|Where-Object {$_.IdentityReference.Value -ceq $candidateSid});
          if ($candidateRules.Count -ne 1 -or $candidateRules[0].FileSystemRights -ne ([Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::Synchronize)) { throw 'CANDIDATE_DATA_RIGHTS_REJECTED' }
        } else { throw 'UNEXPECTED_ACL_TARGET' }
        ${mode === 'snapshot-change' ? `if($script:aclCalls -eq 2){[IO.File]::WriteAllText((Join-Path ${quote(workspace)} 'fixed-input.json'),'CHANGED')}` : ''}
      }
    `
    const boundary = `
      if($stage -cne 'CROSS_IDENTITY_PROCESS_START' -or $script:aclCalls -ne 2 -or $script:aclReadSections.Count -lt 5){throw 'BOUNDARY_NOT_REACHED'};
      if($childInfo.FileName -cne ${quote(program)} -or $childInfo.Arguments -cne ('"'+(Join-Path $code 'scripts\\t2-candidate-bootstrap.mjs')+'"') -or
        $childInfo.WorkingDirectory -cne ${quote(workspace)} -or $childInfo.UserName -cne 'MiniCodeCandidateT2' -or
        $childInfo.Domain -cne [Environment]::MachineName -or $childInfo.UseShellExecute -or -not $childInfo.CreateNoWindow -or $childInfo.LoadUserProfile -or
        -not $childInfo.RedirectStandardInput -or -not $childInfo.RedirectStandardOutput -or -not $childInfo.RedirectStandardError){throw 'START_INFO_REJECTED'};
      if($childInfo.EnvironmentVariables.ContainsKey('PATH') -or $childInfo.EnvironmentVariables['MINICODE_CODING_FILES'] -cne $message.dispatch.environment.MINICODE_CODING_FILES){throw 'START_ENV_REJECTED'};
      @{status='OFFLINE_STOP_AT_EXACT_PROCESS_START'; aclApplied=$false; nativeIdentity='NOT_VERIFIED'; pins=$workspacePins; events=$script:events; stage=$stage} | ConvertTo-Json -Depth 12 -Compress
    `
    const script = setup + supervisor.slice(helpersStart, helpersEnd) + '\ntry {\n' + original + boundary +
      '\n} catch { @{status="OFFLINE_REJECTED"; stage=$stage; type=$_.Exception.GetType().FullName; code=$_.Exception.Message}|ConvertTo-Json -Compress;exit 1 } finally {if($null -ne $candidateJob){$candidateJob.Dispose()};$credential.Password.Dispose()};exit 0'
    const scriptPath = path.join(root, 'offline-prestart.ps1')
    writeFileSync(scriptPath, '\ufeff' + script)
    const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath], {
        encoding: 'utf8', timeout: 20000, windowsHide: true,
        env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: supplied ? os.tmpdir() : root, TMP: supplied ? os.tmpdir() : root },
      })
    assert.ifError(result.error)
    const output = JSON.parse(result.stdout.trim())
    console.log('OFFLINE_PRESTART', mode, JSON.stringify({ status: output.status, stage: output.stage, code: output.code,
      aclApplied: output.aclApplied, nativeIdentity: output.nativeIdentity, pinCount: output.pins?.length, eventKinds: output.events?.map((event: { kind: string }) => event.kind) }))
    return { status: result.status, output }
  } finally {
    pins.close()
    if (junction) unlinkSync(junction)
    assert.equal(path.dirname(root), realpathSync(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('minicode-prestart-'))
    rmSync(root, { recursive: true, force: true })
  }
}
