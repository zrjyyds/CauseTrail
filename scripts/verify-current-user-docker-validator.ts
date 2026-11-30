import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CURRENT_USER_TRUST, createCurrentUserExecutionAuthority, regularBytes, sha, writeNew } from '../src/multi-agent/current-user-authority.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createDockerJointValidatorExecution } from '../src/multi-agent/validator-trusted-execution.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { TTL_DEFECTIVE_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
const root=process.argv[2]
assert.ok(root&&path.isAbsolute(root)&&process.argv.length===3)
const evidence=path.join(root,'real-validator-test');mkdirSync(evidence)
const deployment=JSON.parse(regularBytes(path.join(root,'WORKER_DEPLOYMENT.json')).toString('utf8'))
const compiler=regularBytes('C:\\Program Files\\CauseTrailMaintenanceAuthority-E2E-d5e0c188c963\\fixed-run-e2e-v1\\controller-package\\code\\validator-assets\\trusted\\ttl-compiler.mjs').toString('utf8')
const assets=prepareDockerTTLValidatorAssets(compiler),runId=randomUUID().replaceAll('-',''),taskId='USER_SEAM_TEST_'+runId
const source=TTL_DEFECTIVE_STARTER.replace('this.clock() > entry.expires','this.clock() >= entry.expires')
assert.notEqual(source,TTL_DEFECTIVE_STARTER)
const candidatePath=path.join(evidence,'candidate.ts');writeNew(candidatePath,source)
const candidateSha256=sha(source),installationDigest=sha('isolated-user-test-installation'),runGrantDigest=sha('isolated-user-test-grant'),requestDigest=sha('isolated-user-test-request')
const authority=createCurrentUserExecutionAuthority({trustModel:CURRENT_USER_TRUST,taskId,runId,authorizationId:randomUUID(),requestDigest,
  installationDigest,installationRoot:evidence,runGrantDigest,workerDeployment:deployment,workerDeploymentDigest:sha256Canonical(deployment),
  sandbox:{backend:'linux-docker',imageDigest:deployment.accessContract.imageId,configurationDigest:sha256Canonical(deployment)},
  testManifestDigest:assets.testManifestDigest,validatorAssetManifest:{protocol:'causetrail-validator-readonly-assets-v1',installationDigest,directory:'validator-assets',files:assets.contract.files},
  validatorAssetManifestDigest:sha256Canonical({protocol:'causetrail-validator-readonly-assets-v1',installationDigest,directory:'validator-assets',files:assets.contract.files}),
  workerAssetInventoryDigest:deployment.validatorAssets.manifestDigest,expiresAt:new Date(Date.now()+300000).toISOString()},()=>{
    assert.equal(sha(regularBytes(candidatePath)),candidateSha256)
  })
const validator=createDockerJointValidatorExecution({mode:'FORMAL',taskId,runId,candidatePath,candidateSha256,installationDigest,runGrantDigest,
  admissionRequestDigest:requestDigest,imageId:deployment.accessContract.imageId,runtimeSha256:deployment.nodeSha256,
  containerProgram:'/usr/local/bin/node',assets,protectedAuthority:authority,validForMs:300000})
const binding={taskId,runId,domainAttemptId:runId+'-attempt-B',planDigest:sha('test-plan'),planRevision:1,handoffDigest:sha('test-handoff'),stepId:'B',attemptId:runId+'-attempt-B',approvalRef:'ISOLATED_TEST_ONLY'}
let failure:unknown
try{
  validator.prepare(binding,candidateSha256)
  const receipt=await validator.run(binding,candidateSha256)
  validator.assertCurrent(binding,candidateSha256,receipt)
  assert.equal(receipt.dockerJoint?.checks,10);assert.equal(receipt.cleanupStatus,'success')
  assert.notEqual(receipt.dockerJoint?.compile.containerId,receipt.dockerJoint?.candidate.containerId)
  writeNew(path.join(evidence,'receipt.json'),JSON.stringify({status:'PASS_TEST_ONLY',scope:'REAL_DOCKER_NEW_USER_AUTHORITY_SEAM_ONLY',
    handWrittenTestCandidate:true,realModelsCalled:0,productInstalled:false,productionTaskStarted:false,receipt},null,2))
  for(const [phase,log] of Object.entries(receipt.dockerJoint!.logs)){
    writeNew(path.join(evidence,phase+'.stdout.raw.log'),log.stdout);writeNew(path.join(evidence,phase+'.stderr.raw.log'),log.stderr)
  }
}catch(error){failure=error;writeNew(path.join(evidence,'failure.json'),JSON.stringify({status:'BLOCKED',retryAllowed:false,error:String(error),stack:error instanceof Error?error.stack:null},null,2))}
try{await validator.closeAsync?.()}catch(error){failure=failure?new AggregateError([failure,error],'TEST_AND_CLEANUP_FAILED'):error}
if(failure)throw failure
console.log(JSON.stringify({status:'PASS_TEST_ONLY',scope:'REAL_INDEPENDENT_DOCKER_VALIDATOR_USER_SEAM',modelsCalled:0,productionInstallation:false}))
