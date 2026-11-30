import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {readBoundSessionJournal} from '../scripts/causetrail-e2e/Inspect-FinalEvidence.template.mjs'
const root=fs.mkdtempSync(path.join(os.tmpdir(),'causetrail-final-evidence-test-only-'))
const run='00000000000000000000000000000001',task='CAUSETRAIL_JOINT_LIVE_'+run
const target=path.join(root,'MOCK_NOT_A_DEPLOYMENT'),session=path.join(target,'control',run,'session')
fs.mkdirSync(path.join(target,'code'),{recursive:true});fs.mkdirSync(session,{recursive:true});fs.mkdirSync(path.join(target,'evidence'))
const joint={protocol:'formal-joint-controller-v2',sessionRoot:session,feeGrant:{runId:run,taskId:task}}
const jointPath=path.join(target,'code/joint-authorization.json'),journal=path.join(session,'run-budget-v2.jsonl')
const accepted={status:'LIVE_DEPLOYMENT_INDEPENDENT_READBACK_OK_NOT_E2E',runId:run,target:path.win32.normalize(target),handleCleanupSucceeded:true,jointAuthorizationSha256:''}
function saveJoint(){const bytes=Buffer.from(JSON.stringify(joint));fs.writeFileSync(jointPath,bytes);accepted.jointAuthorizationSha256=createHash('sha256').update(bytes).digest('hex')}
let checks=0
saveJoint();fs.writeFileSync(journal,'TEST_ONLY_JOURNAL_CONTENT_NOT_AUTHORIZATION')
assert.equal(readBoundSessionJournal(target,run,task,accepted),'TEST_ONLY_JOURNAL_CONTENT_NOT_AUTHORIZATION');checks++
// An evidence-directory impostor cannot substitute for the actual session journal.
fs.writeFileSync(path.join(target,'evidence/run-budget-v2.jsonl'),'WRONG_LOCATION')
assert.equal(readBoundSessionJournal(target,run,task,accepted),'TEST_ONLY_JOURNAL_CONTENT_NOT_AUTHORIZATION');checks++
fs.renameSync(journal,journal+'.preserved')
assert.throws(()=>readBoundSessionJournal(target,run,task,accepted),/ENOENT/);checks++
fs.renameSync(journal+'.preserved',journal)
joint.sessionRoot=path.join(target,'evidence');saveJoint();assert.throws(()=>readBoundSessionJournal(target,run,task,accepted),/SESSION_ROOT_BINDING_MISMATCH/);checks++
joint.sessionRoot=session;joint.feeGrant.runId='OTHER_RUN';saveJoint();assert.throws(()=>readBoundSessionJournal(target,run,task,accepted));checks++
joint.feeGrant.runId=run;joint.feeGrant.taskId='OTHER_TASK';saveJoint();assert.throws(()=>readBoundSessionJournal(target,run,task,accepted));checks++
joint.feeGrant.taskId=task;saveJoint();accepted.jointAuthorizationSha256='0'.repeat(64);assert.throws(()=>readBoundSessionJournal(target,run,task,accepted),/INSTALLED_JOINT_HASH_MISMATCH/);checks++
saveJoint();accepted.handleCleanupSucceeded=false;assert.throws(()=>readBoundSessionJournal(target,run,task,accepted));checks++
// Retain the original final acceptance predicate and journal integrity gate byte-for-byte.
const base='D:/MiniCode/minicode-reproduction/outputs/formal-live-8875185879414f389d8fee76413f9742/eight-hour-execution-package-01/Inspect-FinalEvidence.mjs'
const old=fs.readFileSync(base,'utf8'),revised=fs.readFileSync(new URL('../scripts/causetrail-e2e/Inspect-FinalEvidence.template.mjs',import.meta.url),'utf8')
const predicate=text=>text.split(/\r?\n/).find(x=>x.startsWith('const passed='))
assert.equal(predicate(revised),predicate(old));checks++
assert.ok(revised.includes("journal=inspectTokenBudgetJournal(text,task,run)"));assert.ok(revised.includes("assert.equal(journal.integrity,'HASH_CHAIN_ONLY_NOT_AUTHORIZATION')"));checks++
console.log(JSON.stringify({status:'PASS_OFFLINE',checks,scope:'MOCK filesystem only; no Token, role, Grant or deployment',fixtures:root}))