// Deterministic ordinary-only gate. Synthetic authorization exists only under Temp.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const P=path.resolve(process.argv[2]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const hash=b=>createHash('sha256').update(b).digest('hex');
const s=read(path.join(P,'PREPARATION_STATE.json')),cfg=read(path.join(P,'CONFIGURATION_REVIEW.json'));
const snapshot=read(path.join(P,'SOURCE_SNAPSHOT.json'));
assert.equal(snapshot.files,snapshot.entries.length,'SNAPSHOT_DECLARED_COUNT_MISMATCH');
assert.equal(snapshot.digest,hash(Buffer.from(JSON.stringify(snapshot.entries))),'SNAPSHOT_DIGEST_MISMATCH');
assert.deepEqual(cfg.sourceSnapshot,{files:snapshot.entries.length,digest:snapshot.digest});
for(const item of snapshot.entries){const bytes=fs.readFileSync(path.join(source,item.path));assert.equal(bytes.length,item.length);assert.equal(hash(bytes),item.sha256,item.path);}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ct-policy-contract-'));
const save=(rel,v)=>{const p=path.join(root,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v,null,2)+'\n',{flag:'wx'});};
save('TEST_ONLY.json',{status:'SYNTHETIC_OFFLINE_NOT_AUTHORIZATION',package:P,formalTokens:0,protectedAccess:0});
const {renderFormalPackage,readFormalReference}=await import(pathToFileURL(path.join(source,'scripts/prepare-causetrail-formal-live.ts')));
const token=structuredClone(cfg.tokenFieldsForReview),now=Date.now()-1000;
Object.assign(token,{grantId:'00000000-0000-4000-8000-000000000001',issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+8*3600000).toISOString()});
const contract=read(path.join(s.assets,'build-contract.json'));
assert.ok(contract.inputs.some(pin=>pin.file==='src/multi-agent/trial-provider-credentials.ts'),'ACTUAL_CREDENTIAL_RESOLVER_BUILD_INPUT_REQUIRED');
assert.equal(new Set(contract.inputs.map(pin=>pin.file)).size,contract.inputs.length,'DUPLICATE_BUILD_INPUT');
for(const pin of contract.inputs)assert.equal(hash(fs.readFileSync(path.resolve(source,pin.file))),pin.sha256,'BUILD_INPUT_CHANGED:'+pin.file);
assert.equal(contract.files.length,13,'FIXED_CODE_LAYOUT_CHANGED');
const files=renderFormalPackage({reference:readFormalReference(),output:s.candidate,runId:s.runId,contract,assets:new Map(contract.files.map(v=>[v.path,fs.readFileSync(path.join(s.assets,v.path))])),grant:token});
for(const [rel,bytes] of files){const dest=path.join(root,'candidate-live-window-8h-01',rel);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,bytes,{flag:'wx'});}
fs.mkdirSync(path.join(root,'ordinary-assets'));fs.copyFileSync(path.join(s.assets,'build-contract.json'),path.join(root,'ordinary-assets/build-contract.json'));
save('live-window-inputs-8h-01/TOKEN_V2.json',token);
const jointHash=hash(files.get('authorization-request-final/code/joint-authorization.json'));
save('live-window-inputs-8h-01/RESULT.json',{status:'FRESH_CANDIDATE_NOT_APPROVED_NO_JIT',runId:s.runId,tokenSha256:hash(fs.readFileSync(path.join(root,'live-window-inputs-8h-01/TOKEN_V2.json'))),jointSha256:jointHash,grantId:token.grantId,expiresAt:token.expiresAt});
const pins=read(path.join(P,'STATIC_DEPLOYMENT_CODE_PINS.json'));
for(const [key,file] of Object.entries({launcher:'launch-approved-deployment.ps1',deployment:'deploy-approved-joint-test-only.ps1',helper:'DeploymentAccess.cs'}))assert.equal(hash(files.get('maintenance-package/'+file)),pins[key],key);
const scope=JSON.parse(files.get('authorization-request-final/SCOPE.json').toString());
assert.equal(scope.initialFiles.length,6);assert.equal(scope.assets.length,13);
// Fixed JOINT_CODE_V1 layout: validate the actual renderer manifest, not the source inventory.
const acl=[...files.keys()].find(k=>k.endsWith('ACL_PLAN.json'));
assert.equal(scope.directoriesToCreate.length+1,15,'FIXED_DIRECTORY_LAYOUT_CHANGED');
assert.equal(scope.assets.length+2+scope.initialFiles.length,21,'FIXED_FILE_LAYOUT_CHANGED');
assert.equal(scope.directoriesToCreate.length+1+scope.assets.length+2+scope.initialFiles.length,36,'FIXED_OBJECT_LAYOUT_CHANGED');
const rules=JSON.parse(files.get(acl).toString()).rules;
assert.ok(rules.length>0);
save('FIXTURE.json',{package:P,source,root,jointHash,sourceFiles:snapshot.files,codeFiles:contract.files.length,buildInputs:contract.inputs.length,initialFiles:scope.initialFiles.length,renderedFiles:files.size,aclPlan:acl??null});
const env={...process.env,PSModulePath:'C:/Windows/System32/WindowsPowerShell/v1.0/Modules'};delete env.NODE_PATH;delete env.NODE_OPTIONS;
const ps=spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(source,'test/causetrail-policy-contract.test.ps1'),'-Fixture',path.join(root,'FIXTURE.json')],{env,encoding:'utf8',windowsHide:true,timeout:120000});
fs.writeFileSync(path.join(root,'powershell.stdout.txt'),ps.stdout??'',{flag:'wx'});fs.writeFileSync(path.join(root,'powershell.stderr.txt'),ps.stderr??'',{flag:'wx'});
if(ps.status!==0){console.error(JSON.stringify({status:'FAILED_OFFLINE',root,exit:ps.status,error:ps.error?.code,stderr:ps.stderr,stdout:ps.stdout}));process.exit(1);}
const result=read(path.join(root,'RESULT.json'));
console.log(JSON.stringify({...result,fixture:root,sourceFiles:snapshot.files,buildInputs:contract.inputs.length,codeFiles:contract.files.length,formalTokens:0,protectedWrites:0,modelCalls:0}));
