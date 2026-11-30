import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
const [operation,root]=process.argv.slice(2)
if(process.argv.length!==4||!path.isAbsolute(root))throw Error('CHECK_CAPTURE_ARGUMENTS')
const commands={offline:['--import','tsx','--test','test/current-user-trust.test.ts'],
  typecheck:['node_modules/typescript/bin/tsc','--noEmit','--pretty','false'],
  'docker-validator':['--import','tsx','scripts/verify-current-user-docker-validator.ts',root],
  prepare:['--import','tsx','scripts/prepare-current-user-e2e.ts',root]}
if(!Object.hasOwn(commands,operation))throw Error('UNKNOWN_CHECK')
const child=spawnSync(process.execPath,commands[operation],{windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:360000,maxBuffer:16777216})
for(const [stream,bytes]of [['stdout',child.stdout],['stderr',child.stderr]])writeFileSync(path.join(root,operation+'.'+stream+'.raw.log'),bytes??Buffer.alloc(0),{flag:'wx'})
const report={operation,pid:child.pid,exitCode:child.status,signal:child.signal,error:child.error?.name??null,captureComplete:!child.error,
  status:child.status===0&&!child.error&&!child.signal?'PASS_TEST_ONLY':'BLOCKED',retryAllowed:false}
writeFileSync(path.join(root,operation+'.capture.json'),JSON.stringify(report,null,2),{flag:'wx'})
console.log(JSON.stringify(report));if(report.status!=='PASS_TEST_ONLY')process.exitCode=1
