import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { HistoryStore } from '../src/web/history-store.js'
import { startWorkbenchConsole } from '../src/web/workbench-server.js'
import type { WorkbenchRunView, WorkbenchSettings, WorkbenchSettingsView } from '../src/web/workbench-contract.js'
import { verifyWorkbenchProviders } from '../src/web/workbench-provider-check.js'
import { WorkbenchStore, windowsWorkbenchCredentials } from '../src/web/workbench-store.js'

const key = 'SYNTHETIC_CREDENTIAL_NOT_FOR_PRODUCTION'
const accessToken = 'a'.repeat(64)
const configured: WorkbenchSettings = {
  providers: [
    { id: 'planner', name: 'Fixture Planner', baseUrl: 'https://planner.invalid/api/v1', enabled: true,
      protocol: 'openai-responses', models: ['plan-1'], chatOutputLimit: 'max_tokens' },
    { id: 'coding', name: 'Fixture Coding', baseUrl: 'https://coding.invalid/api', enabled: true,
      protocol: 'openai-compatible', models: ['code-1'], chatOutputLimit: 'max_completion_tokens' },
  ],
  roles: {
    SUPERVISOR: { providerId: 'planner', model: 'plan-1', temperature: null, maxInputTokens: 24000, maxOutputTokens: 4096, maxTotalTokens: 29000 },
    EXECUTOR: { providerId: 'coding', model: 'code-1', temperature: 0.25, maxInputTokens: 24000, maxOutputTokens: 4096, maxTotalTokens: 29000 },
  },
}

test('desktop settings, Windows DPAPI, catalog, frozen drafts and both real adapters', { skip: process.platform !== 'win32' }, async () => {
  const temp = path.resolve(os.tmpdir())
  const root = await mkdtemp(path.join(temp, 'causetrail-workbench-test-'))
  const data = path.join(root, 'data'), dist = path.join(root, 'dist')
  const credentials = windowsWorkbenchCredentials()
  let catalogCalls = 0
  const fixture: typeof fetch = async (target, options) => {
    catalogCalls++
    assert.equal(target, 'https://coding.invalid/api/v1/models')
    assert.equal(options?.method, 'GET')
    assert.equal(options?.redirect, 'error')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + key)
    return Response.json({ data: [{ id: 'code-2' }, { id: 'code-2' }, { id: key }] })
  }
  let web: Awaited<ReturnType<typeof startWorkbenchConsole>> | undefined
  try {
    await mkdir(path.join(dist, 'assets'), { recursive: true })
    await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>CauseTrail</title>')
    const store = new WorkbenchStore(data, credentials, fixture)
    const server = await startWorkbenchConsole({ store: new HistoryStore(path.join(root, 'outputs'), path.join(root, 'controller')),
      distRoot: dist, port: 0, workbench: { store, accessToken } })
    web = server
    const get = (route: string, token = accessToken) => fetch(server.url + '/api/workbench/' + route,
      { headers: { 'x-causetrail-workbench': token } })
    const post = (route: string, value: unknown, origin = server.url) => fetch(server.url + '/api/workbench/' + route, {
      method: 'POST', headers: { 'x-causetrail-workbench': accessToken, 'content-type': 'application/json', origin },
      body: JSON.stringify(value),
    })
    assert.equal((await fetch(server.url)).status, 200)
    assert.equal((await get('settings', 'wrong')).status, 403)
    assert.equal((await post('settings', {}, 'https://outside.invalid')).status, 403)
    const initial = await (await get('settings')).json() as WorkbenchSettingsView
    const write = await post('settings', { revision: initial.revision, settings: configured, credential: { providerId: 'coding', value: key } })
    assert.equal(write.status, 200)
    const settings = await write.json() as WorkbenchSettingsView
    assert.deepEqual(settings.credentialProviders, ['coding'])
    assert.equal(await (await post('settings', { revision: initial.revision, settings: configured })).json()
      .then(value => value.error), 'WORKBENCH_SETTINGS_CHANGED')
    assert.equal((await readFile(path.join(data, 'settings.json'), 'utf8')).includes(key), false)
    assert.equal(JSON.stringify(settings).includes(key), false)
    assert.deepEqual(await new WorkbenchStore(data, credentials, fixture).read(), settings)
    assert.deepEqual(await (await post('catalog', { revision: settings.revision, providerId: 'coding' })).json(), ['code-2'])
    assert.equal(catalogCalls, 1)
    assert.equal((await post('drafts', { revision: settings.revision, workspace: root, objective: 'Keep the configured role bindings.', maxRunTokens: 1 })).status, 400)
    const reply = await post('drafts', { revision: settings.revision, workspace: root, objective: 'Prepare a scoped Coding run.', maxRunTokens: 60000 })
    assert.equal(reply.status, 201)
    const frozen = await reply.json() as WorkbenchRunView
    assert.equal(frozen.run.approved, false)
    assert.equal(frozen.run.roles.SUPERVISOR.endpoint, 'https://planner.invalid/api/v1/responses')
    assert.equal(frozen.run.roles.EXECUTOR.endpoint, 'https://coding.invalid/api/v1/chat/completions')
    assert.equal(frozen.run.roles.EXECUTOR.outputLimitParameter, 'max_completion_tokens')
    assert.equal(JSON.stringify(frozen).includes(key), false)
    const checked = await (await post('drafts/' + frozen.run.runId + '/verify', {})).json()
    assert.equal(checked.status, 'PASS_OFFLINE')
    assert.equal(checked.modelRequests, 0)
    assert.equal(checked.reportedTokens, 4)
    assert.equal(catalogCalls, 1)
    assert.equal((await post('drafts/' + frozen.run.runId + '/start', {})).status, 404)
    const edited = structuredClone(configured)
    edited.providers[1].baseUrl = 'https://other.invalid/v1'
    edited.providers[1].name = 'Edited'
    edited.providers[1].chatOutputLimit = 'max_tokens'
    const changed = await (await post('settings', { revision: settings.revision, settings: edited })).json() as WorkbenchSettingsView
    assert.deepEqual(changed.credentialProviders, [])
    assert.equal(changed.providers[1].name, 'Edited')
    assert.deepEqual(await new WorkbenchStore(data, credentials, fixture).draft(frozen.run.runId), frozen)
    const after = await store.freeze({ revision: changed.revision, workspace: root, objective: 'Use a different HTTP contract.', maxRunTokens: 60000 })
    assert.equal(after.run.roles.EXECUTOR.outputLimitParameter, 'max_tokens')
    assert.equal((await verifyWorkbenchProviders(after)).status, 'PASS_OFFLINE')
    const malformed = await verifyWorkbenchProviders(frozen, () => new Response('not-json'))
    assert.equal(malformed.roles[0].code, 'PROVIDER_PROTOCOL_ERROR')
    const missing = await verifyWorkbenchProviders(frozen, (_, selection) => Response.json({ model: selection.model }))
    assert.equal(missing.roles[0].code, 'PROVIDER_USAGE_UNKNOWN')
    assert.equal(missing.unresolvedTokens, 28096)
    const mismatch = await verifyWorkbenchProviders(frozen, () => Response.json({ model: 'unapproved-alias' }))
    assert.equal(mismatch.roles[0].code, 'PROVIDER_MODEL_MISMATCH')
    const over = await verifyWorkbenchProviders(frozen, (role, selection) => role === 'SUPERVISOR'
      ? Response.json({ id: 'fixture', model: selection.model, status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'fixture' }] }] })
      : Response.json({ model: selection.model, usage: { prompt_tokens: 1734, completion_tokens: 7471, total_tokens: 9205 } }))
    assert.equal(over.roles[1].code, 'PROVIDER_OUTPUT_LIMIT_EXCEEDED')
    assert.equal(over.roles[1].reportedOutputTokens, 7471)
    assert.equal(over.reportedTokens, 9207)
  } finally {
    await web?.close()
    assert.equal(path.dirname(path.resolve(root)), temp)
    assert.match(path.basename(root), /^causetrail-workbench-test-/)
    await rm(root, { recursive: true, force: true })
  }
})
