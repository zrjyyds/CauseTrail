import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { openWorkbenchBackground } from '../src/web/workbench-background.js'
import { HistoryStore } from '../src/web/history-store.js'
import { startWorkbenchConsole } from '../src/web/workbench-server.js'
import { WorkbenchStore } from '../src/web/workbench-store.js'

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

test('Workbench dispatches only the selected approved scope and requires both independent PASS fields', async t => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'ct-background-workbench-'))
  const file = (...segments: string[]) => path.join(root, ...segments)
  const runId = 'a'.repeat(32), attemptId = 'test-attempt', objective = 'Fixed test task'
  mkdirSync(file('grant-request')); mkdirSync(file('signed-grants'))
  const request = file('grant-request', 'REQUEST_INDEX.json'), script = file('Frozen-Run-Dispatch.mjs')
  const approval = file('signed-grants', 'BACKGROUND_APPROVAL.json')
  writeFileSync(request, '{}')
  writeFileSync(script, `import fs from 'node:fs';
    if (fs.readFileSync(${JSON.stringify(approval)}, 'utf8') !== 'fixture approved') process.exit(1);
    const [stage, requestSha256] = process.argv.slice(2);
    const runId = ${JSON.stringify(runId)}, attemptId = ${JSON.stringify(attemptId)};
    if (stage === 'verify-background') console.log(JSON.stringify({ status: 'BACKGROUND_APPROVED', runId, requestSha256 }));
    else if (stage === 'workflow-background') {
      fs.mkdirSync('owner-one-click-evidence'); fs.mkdirSync('owner-workflow-evidence');
      fs.writeFileSync('fixture-dispatched', '', { flag: 'wx' });
    } else process.exit(1);`)
  const pin = (name: string) => ({ path: name, sha256: sha(readFileSync(name)) })
  const config = file('WORKBENCH_RUN.json')
  writeFileSync(config, JSON.stringify({ schema: 'causetrail.workbench-background.v1', runId, attemptId, objective,
    workspace: file('workspace'), expiresAt: new Date(Date.now() + 7200000).toISOString(),
    node: pin(realpathSync(process.execPath)), dispatcher: pin(script), request: pin(request) }))
  const web = openWorkbenchBackground(config, pin(config).sha256)
  const token = 'b'.repeat(64)
  mkdirSync(file('dist', 'assets'), { recursive: true })
  writeFileSync(file('dist', 'index.html'), '<!doctype html><title>Workbench fixture</title>')
  const server = await startWorkbenchConsole({ port: 0, distRoot: file('dist'),
    store: new HistoryStore(file('outputs'), ''), workbench: { background: web, accessToken: token,
      store: new WorkbenchStore(file('settings'), { protect() { throw new Error('unexpected') }, unprotect() { throw new Error('unexpected') } }) } })
  t.after(server.close)
  const url = server.url + '/api/workbench/background'
  const get = () => fetch(url, { headers: { 'x-causetrail-workbench': token } })
  const post = (objective: string, origin = server.url) => fetch(url, { method: 'POST', body: JSON.stringify({ objective }),
    headers: { 'content-type': 'application/json', 'x-causetrail-workbench': token, origin } })
  assert.equal((await fetch(url)).status, 403)
  assert.equal((await post(objective, 'https://other.invalid')).status, 403)
  assert.equal((await (await get()).json()).status, 'AUTHORIZATION_REQUIRED')
  assert.equal((await (await post(objective)).json()).error, 'WORKBENCH_BACKGROUND_AUTHORIZATION_REQUIRED')
  writeFileSync(approval, 'forged')
  assert.equal((await (await post('Different task')).json()).error, 'WORKBENCH_BACKGROUND_SCOPE_REJECTED')
  await assert.rejects(web.start({ objective }), /AUTHORIZATION_REQUIRED/)
  writeFileSync(approval, 'fixture approved')
  const launch = await post(objective)
  assert.equal(launch.status, 202)
  assert.equal((await launch.json()).status, 'RUNNING')
  await assert.rejects(web.start({ objective }), /AUTHORIZATION_REQUIRED/)
  for (let n = 0; n < 40 && web.view().status === 'RUNNING'; n++) await pause(50)
  assert.equal(web.view().status, 'NOT_VERIFIED')
  assert.equal(readFileSync(file('fixture-dispatched')).length, 0)
  let approvalProcessAlive = true
  const observed = openWorkbenchBackground(config, pin(config).sha256, () => approvalProcessAlive)
  assert.equal(observed.view().status, 'RUNNING')
  await assert.rejects(observed.start({ objective }), /AUTHORIZATION_REQUIRED/)
  approvalProcessAlive = false
  assert.equal(observed.view().status, 'NOT_VERIFIED')
  const readback = file('owner-workflow-evidence', 'RUN_READBACK.json')
  const terminal = file('owner-one-click-evidence', 'terminal.PASS.json')
  const record = (formalAcceptance: string) => {
    writeFileSync(readback, JSON.stringify({ runId, attemptId, status: 'PASS', formalAcceptance }))
    writeFileSync(terminal, JSON.stringify({ runId, attemptId, state: 'PASS', requestSha256: pin(request).sha256, readback: pin(readback) }))
  }
  record('NOT_VERIFIED'); assert.equal(web.view().status, 'NOT_VERIFIED')
  record('PASS'); assert.equal(web.view().status, 'PASS')
  assert.equal(observed.view().status, 'PASS')
  approvalProcessAlive = true
  writeFileSync(readback, '{}'); assert.equal(web.view().status, 'NOT_VERIFIED')
  assert.equal(observed.view().status, 'NOT_VERIFIED')
})
