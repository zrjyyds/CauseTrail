import path from 'node:path'
import { mkdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { config, evidence, signedDirectory, absent, assertUnused, requireOwner, need, pin, checked, canonical,
  parse, json, signedIndexPath, writeJson, reportFailure } from './Handoff-Common.mjs'
import { readRequests } from './Prepare-User-Release.mjs'
import { approveOwner, assertWindow, reviewDirectory } from './Owner-Approval.mjs'
import { baseEnvironment, readUserCredentials, readSignedGrants, readonlyDocker, requireGoodCapture } from './Dispatch-Support.mjs'
import { captureInvocation, captureRunProcess } from './Capture-Run.mjs'
import { publishReadback } from './Run-Readback.mjs'
import { runOwnerWorkflow } from './Owner-Workflow.mjs'
import { assertBackgroundApproval, revokeBackgroundRun } from './Owner-Batch-Approval.mjs'

const winToWsl = file => '/mnt/' + file[0].toLowerCase() + '/' + file.slice(3).replaceAll('\\', '/')
const log = label => path.join(config.output, 'handoff-logs', label)

function runtime(requests, installed) {
  const dir = installed ? config.installationRoot : path.dirname(requests.r.controller.path)
  const resolved = Object.fromEntries(['node.exe', 'controller.mjs'].map(name => {
    const item = requests.release.spec.files.find(pin => pin.path === name)
    const absolute = path.join(dir, name)
    checked({ ...item, path: absolute })
    return [name, absolute]
  }))
  return [resolved['node.exe'], resolved['controller.mjs']]
}

async function capture(requests, { mode, name = mode, installed = false, version = true, credentials, grant = false, launch = false }) {
  const [node, entry] = runtime(requests, installed)
  const { r } = requests, input = version ? r.installPlan : r.manifest, bundle = r.controllerPackage
  const directory = launch ? path.join(evidence, 'guardian-dispatch') : log(name)
  const args = [node, entry, mode, input.path, input.sha256, bundle.path, bundle.sha256, directory]
  if (grant) args.push(signedDirectory)
  if (launch) args.push(r.binding.path, r.binding.sha256)
  const invocation = captureInvocation(args)
  const result = await captureRunProcess({ ...invocation, env: credentials ?? baseEnvironment() })
  requireGoodCapture(result)
  const stdout = json(path.join(directory, 'stdout.raw.log'))
  need(pin(path.join(directory, 'stderr.raw.log')).bytes === 0, 'P2_CAPTURE_STDERR_PRESENT')
  return stdout
}

function verifyAssetRequest(requests, mode, approval) {
  const request = parse(checked(config.assetsRequest))
  const { session } = requests.values, d = session.deployment
  need(request.usesRunGrant === false && request.root === d.validatorAssets.root && request.distribution === d.distribution
    && request.linuxIdentity === d.accessContract.linuxUser && canonical(request.manifest) === canonical(config.assetManifest)
    && canonical(request.script) === canonical(config.staging), 'P2_ASSET_REQUEST_REJECTED')
  if (mode === 'deploy') {
    need(request.reuseExisting !== true && approval === 'APPROVE_VALIDATOR_ASSETS_' + config.assetsRequest.sha256,
      'P2_SEPARATE_ASSET_APPROVAL_REQUIRED')
    assertUnused()
  }
  checked(config.wsl); checked(request.script); checked(request.manifest)
  const result = spawnSync(config.wsl.path, ['--distribution', request.distribution, '--user', request.linuxIdentity, '--exec',
    '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', '/bin/bash', winToWsl(request.script.path), mode,
    winToWsl(request.manifest.path), request.manifest.sha256, request.root],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 90000,
    env: { ...baseEnvironment(), WSLENV: '' } })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  need(result.status === 0 && result.signal === null && !result.error && !result.stderr
    && result.stdout.trim() === (mode === 'deploy' ? 'VALIDATOR_ASSETS_STAGED_IN_NEW_DIRECTORY' : 'VALIDATOR_ASSET_BYTES_AND_MODES_VERIFIED'),
  'P2_VALIDATOR_ASSET_OPERATION_FAILED_STOP')
}

async function proxyPreclaim(requests) {
  const { r } = requests
  mkdirSync(evidence, { recursive: true })
  checked(config.tls.patch); checked(r.tls)
  const result = await captureRunProcess({ node: config.node.path, args: [config.tls.patch.path, '--capture-once', r.tls.path, r.tls.sha256],
    directory: path.join(evidence, 'supervisor-preclaim-dispatch'), timeoutMs: 35000, env: baseEnvironment(), stdin: 'ignore' })
  requireGoodCapture(result)
  verifyProxyEvidence()
}

function verifyProxyEvidence() {
  const p = json(path.join(evidence, 'supervisor-preclaim', 'SUPERVISOR_PRECLAIM_RESULT.json'))
  need(p.status === 'PASS_TEST_ONLY' && p.connectStatus === 200 && p.tls?.authorized && p.socketsClosed
    && p.tcpAttempts === 1 && p.connectRequests === 1 && p.targetHttpRequests === 0 && p.authorizationHeaders === 0
    && p.apiKeysRead === false && p.proxyUrl === 'http://127.0.0.1:7897' && p.targetAuthority === 'yunbay.xyz:443'
    && p.automaticRetries === 0 && p.directFallback === false, 'P2_SUPERVISOR_TLS_PRECLAIM_NOT_CONFIRMED')
}

async function verifyAccepted(requests, signed) {
  const accepted = pin(path.join(config.dataRoot, 'config', 'versions', config.versionId, 'accepted.json'))
  const state = parse(checked(accepted)), proof = state.grantProof
  const { r, payloads } = requests
  need(proof?.installPlanSha256 === r.installPlan.sha256 && (config.acceptedVersion
    ? canonical(config.acceptedVersion) === canonical(accepted) : [proof.install, proof.finalize].every((receipt, i) =>
    receipt.grantId === payloads[i].choice.grantId && receipt.scopeSha256 === payloads[i].choice.scopeSha256
    && receipt.envelopeSha256 === signed.value.files[i].sha256 && receipt.ownerDecisionSha256 === r.decision.sha256)),
  'P2_ACCEPTED_VERSION_GRANTS_REJECTED')
  const [, entry] = runtime(requests, true)
  const consumer = await import(pathToFileURL(entry).href)
  const input = consumer.loadRunInput({ localAppData: path.dirname(config.dataRoot), identity: consumer.currentUserIdentity,
    manifestPath: r.manifest.path, manifestSha256: r.manifest.sha256,
    controllerPackagePath: r.controllerPackage.path, controllerPackageSha256: r.controllerPackage.sha256 })
  try {
    input.assertGrantFinalized()
    input.assertUnused()
    need(input.acceptanceSha256 === accepted.sha256, 'P2_VERSION_ACCEPTANCE_CHANGED')
  } finally { input.close() }
  return accepted
}

async function experimentRunner() {
  const plan = parse(checked(config.experiment))
  need(plan.schema === 'causetrail.experiments-fixed-posts.v3', 'P2_EXPERIMENT_CONTRACT_REJECTED')
  checked(plan.runner)
  return { runner: await import(pathToFileURL(plan.runner.path).href),
    options: { plan: config.experiment.path, sha256: config.experiment.sha256,
      output: path.join(config.output, 'diagnosis-experiment-evidence') } }
}

async function requireExperimentCollection() {
  const { runner, options } = await experimentRunner()
  const { collected } = await runner.verifyExperimentCollection(options)
  need(collected.results.at(-1)?.arm === 'E3' && collected.results.at(-1)?.measurementStatus === 'MEASURABLE',
    'P2_SIGNAL_K_DIAGNOSIS_NOT_MEASURABLE')
}

async function dispatch(mode, requestDigest, argument, background = false) {
  requireOwner()
  const requests = readRequests()
  const { r } = requests
  need(requests.index.sha256 === requestDigest, 'P2_REQUEST_INDEX_PIN_REJECTED')
  if (mode === 'revoke-background') {
    need(config.background === true && argument === undefined, 'P2_BACKGROUND_DISABLED')
    revokeBackgroundRun()
    return
  }
  if (mode !== 'readback') assertWindow(r, mode === 'execute' ? 3000000 : 3600000)
  if (['initialize-background', 'verify-background', 'workflow-background'].includes(mode)) {
    need(config.background === true && argument === undefined, 'P2_BACKGROUND_DISABLED')
    assertUnused(); absent(evidence)
    absent(path.join(config.output, 'owner-one-click-evidence'))
    if (mode !== 'initialize-background') {
      need(existsSync(signedIndexPath), 'P2_BACKGROUND_SIGNATURE_REQUIRED')
      assertBackgroundApproval(requests, readSignedGrants(requests))
    }
    if (mode === 'verify-background') {
      console.log(JSON.stringify({ status: 'BACKGROUND_APPROVED', runId: r.runId, requestSha256: requestDigest }))
      return
    }
  }
  if (mode === 'workflow' || mode === 'workflow-background') {
    need(argument === undefined, 'P2_UNEXPECTED_ARGUMENT')
    const preauthorized = mode === 'workflow-background'
    need(!config.acceptedVersion || preauthorized, 'P2_ACCEPTED_VERSION_BACKGROUND_REQUIRED')
    assertUnused(); absent(evidence)
    if (!preauthorized) absent(signedDirectory)
    const workflowEvidence = path.join(config.output, 'owner-one-click-evidence')
    mkdirSync(workflowEvidence)
    const workflowIdentity = { taskId: r.taskId, runId: r.runId, attemptId: r.attemptId, versionId: config.versionId,
      requestSha256: requestDigest, bindingSha256: r.binding.sha256 }
    const record = event => writeJson(path.join(workflowEvidence, `${event.stage}.${event.state}.json`), {
      ...workflowIdentity, ...event, at: new Date().toISOString(),
    })
    const readOutcome = required => {
      const file = path.join(reviewDirectory, 'RUN_READBACK.json')
      if (!required) {
        try {
          if (!existsSync(file)) return null
          const proof = pin(file), outcome = parse(checked(proof))
          const code = outcome.firstProviderError ?? outcome.controllerReason
          return { ...proof, ...(/^[A-Z][A-Z0-9_]{1,180}$/.test(code ?? '') && { firstError: code }) }
        } catch { return null }
      }
      const proof = pin(file), outcome = parse(checked(proof))
      need(outcome.status === 'PASS' && outcome.formalAcceptance === 'PASS', 'P2_WORKFLOW_INDEPENDENT_PASS_REQUIRED')
      return proof
    }
    const readback = await runOwnerWorkflow({
      invoke: (next, digest) => dispatch(next, requestDigest, digest, preauthorized),
      readSignedDigest: () => readSignedGrants(readRequests()).index.sha256, record, readOutcome, preauthorized,
      reuseVersion: Boolean(config.acceptedVersion), diagnosis: Boolean(config.experiment),
    })
    console.log(JSON.stringify({ status: 'P2_OWNER_WORKFLOW_PASS', ...workflowIdentity, readback }))
    return
  }
  if (mode === 'version-preflight' || mode === 'verify-requests') {
    need(argument === undefined, 'P2_UNEXPECTED_ARGUMENT')
    assertUnused()
    if (config.acceptedVersion) {
      await verifyAccepted(requests)
      console.log(JSON.stringify({ status: 'PASS_OFFLINE', scope: 'ACCEPTED_VERSION_NEW_RUN_INPUTS',
        versionId: config.versionId, runId: r.runId, installed: false, runStarted: false, requestSha256: requestDigest }))
      return
    }
    const observed = await capture(requests, { mode: 'version-preflight', name: mode })
    need(observed.status === 'PASS_OFFLINE' && observed.scope === 'VERSION_INSTALL_INPUTS_ONLY'
      && observed.versionId === config.versionId && !observed.installed && !observed.runStarted, 'P2_VERSION_PREFLIGHT_REJECTED')
    console.log(JSON.stringify({ ...observed, requestSha256: requestDigest }))
    return
  }
  if (mode === 'verify-prerequisites') {
    need(argument === undefined, 'P2_UNEXPECTED_ARGUMENT')
    assertUnused()
    verifyAssetRequest(requests, 'check')
    readonlyDocker(requests)
    return
  }
  if (mode === 'verify-experiment-inputs') {
    need(config.experiment && argument === undefined, 'P2_EXPERIMENT_CONTRACT_REJECTED')
    assertUnused()
    const { runner, options } = await experimentRunner()
    const { pending, recovered, previous } = await runner.readExperimentPlan(checked(config.experiment), options.sha256)
    console.log(JSON.stringify({ status: 'PASS_OFFLINE', inheritedPilot: recovered.length, inheritedFormal: previous.length,
      pendingRequests: pending.length, modelRequests: 0 }))
    return
  }
  if (mode === 'verify-assets' || mode === 'deploy-assets') {
    verifyAssetRequest(requests, mode === 'verify-assets' ? 'check' : 'deploy', argument)
    return
  }
  if (mode === 'sign' || mode === 'initialize-background') {
    need(argument === undefined, 'P2_UNEXPECTED_ARGUMENT')
    need(!config.acceptedVersion || mode === 'initialize-background', 'P2_ACCEPTED_VERSION_BACKGROUND_REQUIRED')
    assertUnused(); absent(signedDirectory); absent(evidence)
    verifyAssetRequest(requests, 'check')
    mkdirSync(reviewDirectory)
    const signerMode = mode === 'sign' ? 'sign-five' : 'sign-five-background'
    const child = spawnSync(config.node.path, [path.join(config.output, 'Owner-Grant-Signer.mjs'), signerMode, requestDigest],
      { stdio: 'inherit', windowsHide: true })
    need(child.status === 0 && child.signal === null && !child.error, 'P2_SIGNER_FAILED_STOP')
    const current = readRequests(), signed = readSignedGrants(current)
    if (mode === 'initialize-background') assertBackgroundApproval(current, signed)
    console.log(JSON.stringify({ status: 'GRANTS_INDEPENDENT_SIGNATURE_READBACK_OK', count: signed.value.files.length, index: signed.index }))
    return
  }
  const readSigned = (accepted = false, consumedRun = false) => {
    const current = readRequests()
    need(current.index.sha256 === requestDigest, 'P2_REQUEST_INDEX_PIN_REJECTED')
    const grants = readSignedGrants(current, accepted, consumedRun)
    need(grants.index.sha256 === argument, 'P2_SIGNED_SET_PIN_REJECTED')
    return grants
  }
  if (mode === 'experiment-diagnosis') {
    need(background && config.experiment, 'P2_EXPERIMENT_AUTHORIZATION_REQUIRED')
    assertUnused()
    const authorize = () => assertBackgroundApproval(readRequests(), readSigned())
    authorize()
    const { runner, options } = await experimentRunner()
    await runner.executeExperimentDiagnosis({ ...options, authorize,
      credential: () => readUserCredentials().MINICODE_SUPERVISOR_API_KEY })
    return
  }
  if (mode === 'install') {
    need(!config.acceptedVersion, 'P2_ACCEPTED_VERSION_REINSTALL_REJECTED')
    assertUnused(); absent(evidence)
    const signed = readSigned()
    if (background) assertBackgroundApproval(requests, signed)
    else approveOwner('INSTALL_VERSION', requests, signed)
    assertUnused(); readSigned(); verifyAssetRequest(requests, 'check')
    readonlyDocker(requests)
    await proxyPreclaim(requests)
    const pinnedGrants = readSigned()
    if (background) assertBackgroundApproval(requests, pinnedGrants)
    const install = await capture(requests, { mode: 'version-install', grant: true })
    need(install.status === 'USER_VERSION_PENDING_FINALIZE', 'P2_INSTALL_RESULT_REJECTED')
    const inspection = await capture(requests, { mode: 'version-inspect', installed: true })
    need(inspection.status === 'USER_VERSION_INDEPENDENT_READBACK' && inspection.installationDigest === requests.release.spec.installationDigest
      && inspection.identity.sid === config.subject.sid && inspection.identity.integrityRid === 8192 && inspection.identity.sessionId === 1
      && inspection.identity.administrator === false, 'P2_VERSION_INSPECTION_REJECTED')
    if (background) assertBackgroundApproval(requests, readSigned(true))
    const finalized = await capture(requests, { mode: 'version-finalize', installed: true, grant: true })
    need(finalized.status === 'USER_VERSION_READBACK_ACCEPTED', 'P2_FINALIZE_RESULT_REJECTED')
    console.log(JSON.stringify({ status: finalized.status, acceptance: await verifyAccepted(requests, readSigned(true)) }))
    return
  }
  if (mode === 'execute') {
    need(!config.acceptedVersion || background, 'P2_ACCEPTED_VERSION_BACKGROUND_REQUIRED')
    if (config.experiment) await requireExperimentCollection()
    const signed = readSigned(true), accepted = await verifyAccepted(requests, signed)
    if (background) assertBackgroundApproval(requests, signed, 3000000)
    else approveOwner('EXECUTE', requests, signed, accepted)
    need(canonical(await verifyAccepted(requests, readSigned(true))) === canonical(accepted), 'P2_VERSION_ACCEPTANCE_CHANGED')
    if (config.acceptedVersion) await proxyPreclaim(requests)
    verifyProxyEvidence()
    verifyAssetRequest(requests, 'check')
    readonlyDocker(requests)
    const credentials = readUserCredentials()
    const preflight = await capture(requests, { mode: 'run-input-preflight', installed: true, version: false, credentials })
    need(preflight.status === 'PASS_OFFLINE' && preflight.scope === 'ACCEPTED_VERSION_RUN_INPUTS_AND_CREDENTIALS'
      && preflight.taskId === r.taskId && preflight.runId === r.runId && preflight.claimConsumed === false
      && preflight.modelsCalled === 0, 'P2_RUN_PREFLIGHT_REJECTED')
    assertWindow(r, 3000000)
    const pinnedGrants = readSigned(true)
    if (background) assertBackgroundApproval(requests, pinnedGrants, 3000000)
    writeJson(path.join(evidence, 'LAUNCH_ATTEMPT.json'), { runId: r.runId, attemptId: r.attemptId, signedSetSha256: signed.index.sha256,
      bindingSha256: r.binding.sha256, at: new Date().toISOString(), automaticRetries: 0 })
    try { await capture(requests, { mode: 'run-input-guardian', installed: true, version: false, credentials, grant: true, launch: true }) }
    catch (error) { await publishReadback(requests, signed, false); throw error }
    console.log(JSON.stringify({ status: 'GUARDIAN_EXITED_PENDING_INDEPENDENT_READBACK', runId: r.runId, attemptId: r.attemptId }))
    return
  }
  if (mode === 'readback') {
    const signed = readSigned(true, true)
    need(existsSync(path.join(evidence, 'LAUNCH_ATTEMPT.json')), 'P2_LAUNCH_EVIDENCE_REQUIRED')
    await publishReadback(requests, signed, true)
    return
  }
  throw new Error('P2_STAGE_REJECTED')
}

try {
  const [mode, requestDigest, argument, ...other] = process.argv.slice(2)
  need(!other.length && /^[a-f0-9]{64}$/.test(requestDigest ?? ''), 'P2_COMMAND_ARGUMENTS_REJECTED')
  await dispatch(mode, requestDigest, argument)
} catch (error) { reportFailure(error) }
