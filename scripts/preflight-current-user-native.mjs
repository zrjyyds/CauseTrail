import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const root=process.argv[2]
if(!root||!path.isAbsolute(root)||process.argv.length!==3)throw Error('NATIVE_PREFLIGHT_ROOT')
const approval=JSON.parse(readFileSync(path.join(root,'OWNER_APPROVAL_REQUEST.json'),'utf8'))
if(approval.approved!==false)throw Error('UNEXPECTED_APPROVAL_STATE')
const child=spawnSync(path.join(root,'candidate/node.exe'),[path.join(root,'candidate/controller.mjs'),'preflight',
  approval.planPath,approval.planSha256,approval.packagePath,approval.packageSha256],{windowsHide:true,stdio:['ignore','pipe','pipe'],
  timeout:60000,maxBuffer:1048576,env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,LOCALAPPDATA:process.env.LOCALAPPDATA}})
for(const [name,bytes]of [['stdout',child.stdout],['stderr',child.stderr]])writeFileSync(path.join(root,'native-preflight.'+name+'.raw.log'),bytes??Buffer.alloc(0),{flag:'wx'})
const report={status:child.status===0&&!child.error&&!child.signal&&child.stderr.length===0?'PASS_OFFLINE':'BLOCKED',pid:child.pid,
  exitCode:child.status,error:child.error?.name??null,signal:child.signal,captureComplete:!child.error,approved:false,productionOperations:0}
writeFileSync(path.join(root,'NATIVE_PREFLIGHT.json'),JSON.stringify(report,null,2),{flag:'wx'})
console.log(JSON.stringify(report));if(report.status!=='PASS_OFFLINE')process.exitCode=1
