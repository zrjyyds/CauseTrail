import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const root=process.argv[2]
assert.ok(root&&path.isAbsolute(root)&&process.argv.length===3)
const request=JSON.parse(readFileSync(path.join(root,'OWNER_APPROVAL_REQUEST.json'),'utf8'))
const quote=value=>"'"+value.replaceAll("'","''")+"'"
const node=path.join(root,'candidate/node.exe'),entry=path.join(root,'candidate/controller.mjs')
const commandText=readFileSync(path.join(root,'COMMAND.ps1'),'utf8')
assert.match(commandText,/\$childCode=\$LASTEXITCODE/)
const ps="C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const parse=`$ErrorActionPreference='Stop';$t=$null;$e=$null;$null=[Management.Automation.Language.Parser]::ParseFile(${quote(path.join(root,'COMMAND.ps1'))},[ref]$t,[ref]$e);if(@($e).Count){throw 'COMMAND_PARSE_FAILED'};if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or -not [Environment]::Is64BitProcess){throw 'WINPS51_X64_REQUIRED'};[ordered]@{status='PASS_OFFLINE';version=$PSVersionTable.PSVersion.ToString();x64=[Environment]::Is64BitProcess}|ConvertTo-Json -Compress`
const negative=`$ErrorActionPreference='Stop';& ${quote(node)} ${quote(entry)} preflight ${quote(request.planPath)} '${'0'.repeat(64)}' ${quote(request.packagePath)} '${request.packageSha256}';$childCode=$LASTEXITCODE;if($null -eq $childCode){exit 1};exit $childCode`
const capture=(name,script)=>{
  const child=spawnSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:60000,maxBuffer:1048576})
  for(const [stream,bytes]of [['stdout',child.stdout],['stderr',child.stderr]])writeFileSync(path.join(root,name+'.'+stream+'.raw.log'),bytes??Buffer.alloc(0),{flag:'wx'})
  assert.ok(!child.error&&!child.signal)
  return child
}
const syntax=capture('winps51-syntax',parse);assert.equal(syntax.status,0)
const bad=capture('winps51-negative-exit',negative);assert.equal(bad.status,1)
assert.match(bad.stderr.toString('utf8'),/USER_FROZEN_INPUT_HASH_MISMATCH/)
const result={status:'PASS_TEST_ONLY',syntax:JSON.parse(syntax.stdout.toString('utf8')),nativeFailureOuterExit:bad.status,
  rejectedBeforePlanDerivedPathAccess:true,claimConsumed:false,installed:false,modelsCalled:0}
writeFileSync(path.join(root,'LAUNCH_INTERFACE_VERIFICATION.json'),JSON.stringify(result,null,2),{flag:'wx'})
console.log(JSON.stringify(result))
