import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CURRENT_USER_TRUST, parseCurrentUserPlan, currentUserPlanSchema, writeNew, sha,
  readCurrentUserExecution, type CurrentUserExecutionAuthority } from '../src/multi-agent/current-user-authority.js'
import { assertDockerExecutionAuthority } from '../src/multi-agent/docker-execution-authority.js'
import { assertProtectedDockerJointControllerAuthority } from '../src/multi-agent/controller-installation.js'
import { inspectUserPackage, userPackageSchema } from '../src/multi-agent/current-user-controller-entry.js'
import { runAutomationSchema, currentUserAutomationSchema } from '../src/multi-agent/docker-joint-run-policy.js'

const sid='S-1-5-21-1129238343-2084924112-3802484063-1002',base=path.resolve(os.tmpdir(),'user-trust-base')
const plan={schema:'causetrail.current-user.run-plan.v1',trustModel:CURRENT_USER_TRUST,taskId:'USER_TASK',runId:'a'.repeat(32),ownerSid:sid,
  versionId:'user-test',installationRoot:path.join(base,'Programs','CauseTrail','versions','user-test'),dataRoot:path.join(base,'CauseTrail'),
  issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString(),maximumUses:1,automaticRetries:0,
  purposes:['USER_INSTALL_ACCEPT','USER_ADMISSION_FINALIZE','USER_TASK_GRANT_START','PAID_SUPERVISOR','PAID_EXECUTOR','INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR'],
  limits:{tokens:221056,supervisorRequests:3,executorRequests:8,durationMs:2700000},packageSha256:'b'.repeat(64)}
test('current-user plan accepts the exact new scope',()=>assert.equal(parseCurrentUserPlan(plan,base,sid).runId,plan.runId))
test('old system grant cannot become a current-user plan',()=>assert.throws(()=>currentUserPlanSchema.parse({schema:'causetrail.fixed-run.signing-delegation.v1'})))
test('current-user plan rejects different Owner SID',()=>assert.throws(()=>parseCurrentUserPlan(plan,base,sid.replace('1002','1003'))))
test('current-user plan rejects system or arbitrary target',()=>assert.throws(()=>parseCurrentUserPlan({...plan,installationRoot:'C:\\Program Files\\CauseTrail'},base,sid)))
test('expired authorization cannot be replayed',()=>assert.throws(()=>parseCurrentUserPlan(plan,base,sid,Date.now()+7200000)))
test('budget and request scope cannot be enlarged',()=>assert.throws(()=>currentUserPlanSchema.parse({...plan,limits:{...plan.limits,tokens:500000}})))
test('automatic retry cannot be enabled',()=>assert.throws(()=>currentUserPlanSchema.parse({...plan,automaticRetries:1})))
test('serialized user capability does not enter either registry',()=>{
  const forged={kind:'CURRENT_USER_EXECUTION_AUTHORITY',assertCurrent(){}} as CurrentUserExecutionAuthority
  assert.throws(()=>readCurrentUserExecution(forged));assert.throws(()=>assertDockerExecutionAuthority(forged,{}))
  assert.throws(()=>assertProtectedDockerJointControllerAuthority(forged as never))
})
test('consumed owner claim bytes cannot be overwritten by writeNew',()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'ct-user-claim-test-')),file=path.join(root,'claim.json')
  try{writeNew(file,'original');assert.throws(()=>writeNew(file,'changed'));assert.equal(readFileSync(file,'utf8'),'original')}
  finally{rmSync(root,{recursive:true})}
})
test('package rejects traversal before accessing a derived target',()=>{
  assert.throws(()=>inspectUserPackage(base,{schema:'causetrail.current-user.package.v1',versionId:'v',installationDigest:'a'.repeat(64),
    files:[{path:'../must-not-read',bytes:1,sha256:'b'.repeat(64)}]}),/USER_PACKAGE_PATH_REJECTED/)
})
test('changed or truncated file fails length and digest binding',()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'ct-user-package-test-'))
  try{writeNew(path.join(root,'changed'),'x');assert.throws(()=>inspectUserPackage(root,{schema:'causetrail.current-user.package.v1',versionId:'v',
    installationDigest:'a'.repeat(64),files:[{path:'changed',bytes:2,sha256:sha('xy')}]}),/USER_PACKAGE_BYTES_REJECTED/)}
  finally{rmSync(root,{recursive:true})}
})
test('unknown package fields fail closed',()=>assert.throws(()=>userPackageSchema.parse({schema:'causetrail.current-user.package.v1',allowUnpinned:true})))
test('new automation schema does not alter old frozen Run acceptance',()=>{
  const value={schema:'causetrail.current-user.automation.v1',taskId:'USER_TASK',runId:'a'.repeat(32),baseHead:'a'.repeat(40),
    initialSha256:'a'.repeat(64),runnerSha256:'a'.repeat(64),testManifestDigest:'a'.repeat(64),imageId:'sha256:'+'a'.repeat(64),
    candidatePath:'src/ttl-cache.ts',candidateReview:'FIXED_TTL_SCOPE_ONLY',checkpoint:'TRUSTED_DOCKER_VALIDATOR_REQUIRED',maximumCandidates:1,maximumUses:1,automaticRetries:0}
  assert.doesNotThrow(()=>currentUserAutomationSchema.parse(value));assert.throws(()=>runAutomationSchema.parse(value))
})
