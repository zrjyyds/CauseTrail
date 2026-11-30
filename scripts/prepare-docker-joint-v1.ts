import { randomUUID, createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerJointTTLTask } from '../src/multi-agent/trial-formal-live.js'
import { tokenLimitsSchema, type TokenTrialGrant } from '../src/multi-agent/trial-token-contract.js'

/** Ordinary byte preparation only; no credentials, WSL, Docker or grants. */
export async function prepareDockerJointReviewInputs(outputRoot: string, compilerFile: string, limits?: TokenTrialGrant['limits']) {
  const target = path.resolve(outputRoot), parent = path.dirname(target)
  if (await realpath(parent) !== parent || (await lstat(parent)).isSymbolicLink()) throw new Error('DOCKER_JOINT_PREPARATION_PARENT_REJECTED')
  const compilerBytes = await readFile(compilerFile)
  if (!compilerBytes.equals(Buffer.from(compilerBytes.toString('utf8')))) throw new Error('DOCKER_JOINT_COMPILER_UTF8_REQUIRED')
  const assets = prepareDockerTTLValidatorAssets(compilerBytes.toString('utf8'))
  const runner = createDockerTTLDevelopmentRunner(), hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
  const runId = randomUUID().replaceAll('-', '')
  // This path is a proposal. The directory is created only after Run authorization.
  const runRoot = path.join(await realpath(os.tmpdir()), 'causetrail-docker-joint-' + runId)
  const proposal = prepareDockerJointTTLTask({ runId, runRoot, testManifestDigest: assets.testManifestDigest, runnerSha256: hash(runner), limits })
  await mkdir(target, { recursive: false })
  const files: Record<string, string> = {
    'TASK_PROPOSAL.json': JSON.stringify(proposal, null, 2) + '\n',
    'task.json': JSON.stringify(proposal.task, null, 2) + '\n',
    'initial-project/src/ttl-cache.ts': proposal.task.initialSource,
    'initial-project/check.mjs': runner,
    'validator-assets/trusted/ttl-compiler.mjs': assets.compiler,
    'validator-assets/ttl-compile.mjs': assets.compileRunner,
    'validator-assets/ttl-candidate-worker.mjs': assets.candidateWorker,
    'validator-assets/ttl-candidate-adapter.mjs': assets.candidateAdapter,
    'TEST_CONTRACT.json': canonicalJson(assets.contract),
  }
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(target, name)), { recursive: true })
    await writeFile(path.join(target, name), content, { flag: 'wx' })
  }
  const record = { protocol: 'causetrail-docker-joint-review-inputs-v1', status: 'REVIEW_INPUTS_ONLY',
    runId, taskId: proposal.task.taskId, taskDigest: proposal.taskDigest, runRoot,
    testManifestDigest: assets.testManifestDigest, contractSha256: sha256Canonical(assets.contract),
    compilerSourceSha256: hash(compilerBytes), executionAuthorized: false, baselineDockerFailure: 'NOT_VERIFIED',
    installationAuthority: 'NOT_VERIFIED', claim: 'NOT_CONSUMED', productionEntry: 'REQUIRES_PROTECTED_DEPLOYMENT_AND_BOUND_RUN_GRANT',
    files: Object.entries(files).map(([name, content]) => ({ path: name, bytes: Buffer.byteLength(content), sha256: hash(content) })) }
  await writeFile(path.join(target, 'REVIEW_INPUTS.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
  return record
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [outputRoot, compilerFile, limitsFile, ...extra] = process.argv.slice(2)
  if (!outputRoot || !compilerFile || extra.length) throw new Error('USAGE: prepare-docker-joint-v1.ts NEW_OUTPUT_DIRECTORY EXISTING_PORTABLE_COMPILER [EXPLICIT_TOKEN_LIMITS_JSON]')
  const limits = limitsFile ? tokenLimitsSchema.parse(JSON.parse(await readFile(limitsFile, 'utf8'))) : undefined
  const result = await prepareDockerJointReviewInputs(outputRoot, compilerFile, limits)
  console.log(JSON.stringify({ status: result.status, taskId: result.taskId, runId: result.runId, paidRequests: 0, dockerCommands: 0 }))
}
