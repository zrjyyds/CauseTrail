import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { byteSha } from './causetrail-experiment-diagnosis.js'

const source = path.resolve(import.meta.dirname, '..')
const outputs = path.resolve(source, '../outputs')
const handoff = path.join(outputs, 'causetrail-p2-3-final-workbench-20261128-01')
const runId = '1c5902e91b104a3393ae76f26ca44f16'
const local = path.join('C:\\Users\\anan\\AppData\\Local\\CauseTrail\\runs', runId)
const originals = {
  readback: path.join(handoff, 'owner-workflow-evidence/RUN_READBACK.json'),
  controller: path.join(local, 'controller-result.json'),
  candidate: path.join(local, 'evidence/automatic-candidate.json'),
  failure: path.join(local, 'diagnostics/failure-9d9c3a18-5503-4b7f-93eb-e9937b14dbd0.json'),
  docker: path.join(handoff, 'attempt-evidence/linux/docker-events.jsonl'),
  ledger: path.join(local, 'run-budget-v2.jsonl'),
}
export async function replayWorkbenchCompiler(target: string) {
  assert.ok(path.isAbsolute(target) && path.dirname(target) === outputs)
  const snapshot = Object.fromEntries(await Promise.all(Object.entries(originals).map(async ([name, file]) => [name, await readFile(file)])))
  const readback = JSON.parse(snapshot.readback.toString())
  const result = JSON.parse(snapshot.controller.toString()).result
  const failure = JSON.parse(snapshot.failure.toString()).error
  assert.equal(byteSha(snapshot.readback), 'e16d126f865e930e7a44a8e06aec5f2b6dae09a97bfa9c91fd39d0ccb1c55b79')
  assert.equal(readback.runId, runId)
  assert.equal(readback.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(result.reason, 'VALIDATOR_DOCKER_PHASE_REJECTED')
  assert.equal(result.candidateSha256, '3fc86b5fb41348644831b12feb3eeebc389c6d241bace6fb38691c6e89f6ba04')
  const events = snapshot.docker.toString().trim().split(/\r?\n/).map(line => JSON.parse(JSON.parse(line).payloadJson))
  const exits = events.filter(row => row.kind === 'REQUEST_COMPLETE').map(row => row.proof.containerExitCode)
  assert.deepEqual(exits, [0, 0, 0, 1])
  const files = ['src/label.ts', 'src/queue.ts']
  const candidate = await Promise.all(files.map(async name => [name, await readFile(path.join(local, 'workspace', name), 'utf8')]))
  assert.equal(byteSha(JSON.stringify(candidate)), result.candidateSha256)
  const assets = ['generic-compile.mjs', 'trusted/ttl-compiler.mjs']
  const compiler = await Promise.all(assets.map(async name => [name, await readFile(path.join(handoff, 'candidate/validator-assets', name))] as const))
  assert.deepEqual(compiler.map(([, bytes]) => byteSha(bytes)), [
    'e3b69d4a0cdd69055ee5df0999717dfecb354f67e2681786ba2c9001e9c45e38',
    '1b41277df8ecc87a2ac0bc78571ed474091b124d3feaa4e73a393f910c69aaa8',
  ])
  await mkdir(target)
  const replay = path.join(target, 'compiler-only')
  await mkdir(path.join(replay, 'src'), { recursive: true })
  await mkdir(path.join(replay, 'trusted'))
  for (const [name, bytes] of compiler) await writeFile(path.join(replay, name), bytes, { flag: 'wx' })
  for (const [name, body] of candidate) await writeFile(path.join(replay, name!), body!, { flag: 'wx' })
  await writeFile(path.join(replay, 'validator-challenge.json'), JSON.stringify({ protocol: 'causetrail-generic-ts-compile-v1',
    nonce: 'offline-replay', files, candidateSha256: result.candidateSha256 }), { flag: 'wx' })
  const observed = spawnSync(process.execPath, ['generic-compile.mjs'], { cwd: replay, encoding: 'utf8', timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } })
  const diagnostic = observed.stderr?.match(/AssertionError \[ERR_ASSERTION\]: (GENERIC_TS_[A-Z_]+(?::[A-Za-z]+)?)/)?.[1] ?? null
  await writeFile(path.join(replay, 'compile.stderr.log'), observed.stderr ?? '', { flag: 'wx' })
  const pins = Object.entries(originals).map(([name, file]) => ({ name, path: file, sha256: byteSha(snapshot[name]!) }))
  const assetPins = compiler.map(([name, bytes]) => ({ path: path.join(handoff, 'candidate/validator-assets', name), sha256: byteSha(bytes) }))
  const summary = { runId, attemptId: readback.attemptId, capturedAt: new Date().toISOString(), custody: 'POST_FAILURE_READ_ONLY_SNAPSHOT',
    pins, assetPins, candidateSha256: result.candidateSha256, originalContainerExits: exits, originalFailure: failure.details,
    replay: { exitCode: observed.status, signal: observed.signal, compilerDiagnostic: diagnostic, stderrSha256: byteSha(observed.stderr ?? ''),
      executedCandidate: false, modelRequests: 0 }, firstErrorDirectlyRetained: false }
  const proof = path.join(target, 'WORKBENCH_T0_RECONSTRUCTION.json')
  const proofBytes = JSON.stringify(summary, null, 2) + '\n'
  await writeFile(proof, proofBytes, { flag: 'wx' })
  return { status: diagnostic && observed.status === 1 ? 'COMPILER_REJECTION_REPRODUCED' : 'NOT_VERIFIED',
    diagnostic, proof, proofSha256: byteSha(proofBytes), realModelRequests: 0, authority: 'NONE_READ_ONLY' }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [target, ...extra] = process.argv.slice(2)
  assert.ok(target && !extra.length)
  console.log(JSON.stringify(await replayWorkbenchCompiler(target)))
}
