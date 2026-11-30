import path from 'node:path'
import { config, configPath, requestPath, requestDirectory, purposes, need, pin, checked, pinnedJson, canonical,
  canonicalSha, jsonBytes, parse, readPublic, raw } from './Handoff-Common.mjs'

// Same wire projection as the five-grant V1 PASS handoff.
export function deriveScopes(target, install, binding, manifest, plan, deployment, manifestPin, bindingPin, tokenPin, token) {
  const common = { ...target, taskId: plan.taskId, runId: plan.runId, attemptId: binding.attemptId,
    manifestSha256: manifestPin.sha256, planSha256: manifest.runPlanSha256, packageSha256: manifest.runPackageSha256,
    launchBindingSha256: bindingPin.sha256, automaticRetries: 0 }
  return {
    ...(!config.acceptedVersion && {
      INSTALL: { ...target, installPlanSha256: install.sha256, automaticRetries: 0, operation: 'INSTALL_FIXED_VERSION_AND_CAPTURE_INSPECTOR' },
      FINALIZE: { ...target, installPlanSha256: install.sha256, automaticRetries: 0, operation: 'ACCEPT_ONLY_AFTER_INDEPENDENT_READBACK' },
    }),
    TASK_START: { ...common, taskDigest: manifest.admissionTaskGrant.taskDigest, maximumCandidates: 1 },
    DOCKER_ENVIRONMENT: { ...common, workerDeploymentDigest: canonicalSha(deployment), sessionConfigSha256: binding.sessionConfig.sha256,
      imageId: manifest.admissionTaskGrant.imageId, testManifestDigest: manifest.admissionTaskGrant.testManifestDigest,
      operations: ['OBSERVE_READY', 'RUN_FIXED_CANDIDATE_AND_VALIDATOR', 'CLEAN_UP_RUN_OWNED_RESOURCES'] },
    PAID_MODEL_CALL: { ...common, tokenGrantSha256: tokenPin.sha256, tokenGrantDigest: canonicalSha(token),
      modelProviders: manifest.modelProviders, limits: token.limits, proxy: manifest.executorProxyContract },
  }
}

export function readRequests() {
  const index = pin(requestPath), r = pinnedJson(index)
  const fixed = pinnedJson(config.fixedPins)
  for (const file of fixed) checked(file)
  const root = readPublic()
  const controllerPackage = path.join(config.output, 'CONTROLLER_PACKAGE.json')
  need(r.schema === 'causetrail.user-grant-request-index.v1' && !r.startable && r.approved === false
    && r.rootSha256 === root.sha256 && root.sha256 === config.rootActivation.publicDer.sha256
    && r.taskId === config.taskId && r.runId === config.runId && r.attemptId === config.attemptId
    && r.controllerPackage.path === controllerPackage && r.controller.path === path.join(config.output, 'candidate', 'controller.mjs')
    && canonical(r.activation) === canonical(config.priorActivation), 'P2_REQUEST_CONTEXT_REJECTED')
  checked(r.activation)
  const names = { installPlan: 'VERSION_INSTALL_PLAN.json', runPlan: 'RUN_PLAN.json', runPackage: 'RUN_PACKAGE.json',
    manifest: 'RUN_INPUT_MANIFEST.json', token: 'run-input/token-grant.json', session: 'SESSION_CONFIG.json',
    binding: 'RUN_AUTHORIZATION_BINDING.json', tls: 'TLS_PRECLAIM_CONTRACT.json', scopes: 'GRANT_SCOPES.json', decision: 'OWNER_DECISION.json' }
  for (const [key, filename] of Object.entries(names)) {
    need(r[key].path === path.join(requestDirectory, filename), 'P2_REQUEST_PATH_REJECTED')
    checked(r[key])
  }
  const spec = pinnedJson(r.controllerPackage), install = pinnedJson(r.installPlan), plan = pinnedJson(r.runPlan)
  const manifest = pinnedJson(r.manifest), runPackage = pinnedJson(r.runPackage), token = pinnedJson(r.token)
  const session = pinnedJson(r.session), binding = pinnedJson(r.binding), decision = pinnedJson(r.decision)
  const task = parse(raw(path.join(requestDirectory, 'run-input', 'task.json')))
  const automation = parse(raw(path.join(requestDirectory, 'run-input', 'automation.json')))
  if (config.repair) {
    const repair = pinnedJson(config.repair)
    need(config.acceptedVersion && !config.experiment && repair.schema === 'causetrail.signal-k-repair-evidence.v1'
      && repair.classification === 'CANDIDATE_CAPABILITY_REJECTED' && repair.parentRunId !== r.runId
      && automation.initialSha256 === repair.candidateSha256 && automation.testManifestDigest === repair.testManifestDigest
      && canonical(task.requirements) === canonical(repair.modelVisibleRequirements), 'P2_REPAIR_TASK_BINDING_REJECTED')
  }
  const candidateRoot = path.dirname(r.controller.path)
  checked(r.controller)
  for (const row of spec.files) checked({ ...row, path: path.join(candidateRoot, row.path) })
  for (const row of runPackage.files) checked({ ...row, path: path.join(requestDirectory, 'run-input', row.path) })
  for (const row of [binding.guardian, binding.sessionConfig, ...Object.values(binding.observer).filter(x => typeof x === 'object'), ...binding.fixedAssets]) {
    need(pin(row.path).sha256 === row.sha256, 'P2_BINDING_ASSET_CHANGED')
  }
  need(binding.fixedAssets.some(row => row.path === configPath && row.sha256 === pin(configPath).sha256)
    && binding.fixedAssets.some(row => row.path === config.fixedPins.path && row.sha256 === config.fixedPins.sha256),
  'P2_BINDING_PIN_SET_REJECTED')
  const deployment = parse(raw(path.join(candidateRoot, 'worker.json')))
  const relaxed = token.limits.usageOverrunPolicy === 'WARN_AND_CONTINUE'
  const tokenLimit = relaxed ? 500000 : 221056
  const target = { versionId: spec.versionId, installationRoot: plan.installationRoot, installationDigest: spec.installationDigest,
    controllerPackageSha256: r.controllerPackage.sha256 }
  const accepted = config.acceptedVersion && pinnedJson(config.acceptedVersion)
  need(plan.versionId === spec.versionId && spec.versionId === config.versionId && plan.installationRoot === config.installationRoot
    && canonicalSha({ protocol: 'causetrail-controller-installation-v1', root: target.installationRoot,
      versionId: spec.versionId, controllerEntry: 'controller.mjs', files: spec.files }) === spec.installationDigest
    && (accepted ? accepted.status === 'USER_VERSION_READBACK_ACCEPTED' && accepted.versionId === spec.versionId
      && accepted.controllerPackageSha256 === r.controllerPackage.sha256 && accepted.grantProof.installPlanSha256 === r.installPlan.sha256
      : install.issuedAt === r.issuedAt && install.expiresAt === r.expiresAt)
    && [plan, token].every(x => x.issuedAt === r.issuedAt && x.expiresAt === r.expiresAt)
    && Date.parse(r.expiresAt) - Date.parse(r.issuedAt) === 28800000
    && [plan, manifest, binding, runPackage, session, automation, task, token].every(x => x.taskId === r.taskId && x.runId === r.runId)
    && binding.attemptId === r.attemptId && binding.manifestSha256 === r.manifest.sha256
    && binding.controllerPackageSha256 === r.controllerPackage.sha256 && binding.sessionConfig.sha256 === r.session.sha256
    && manifest.runPlanSha256 === r.runPlan.sha256 && [manifest.runPackageSha256, plan.packageSha256].every(h => h === r.runPackage.sha256)
    && manifest.controllerPackageSha256 === r.controllerPackage.sha256 && install.controllerPackageSha256 === r.controllerPackage.sha256
    && canonicalSha(task) === token.taskDigest && token.taskDigest === manifest.admissionTaskGrant.taskDigest
    && canonicalSha(token) === manifest.admissionTaskGrant.tokenGrantDigest
    && canonicalSha(automation) === manifest.admissionTaskGrant.automationDigest
    && canonical(automation) === canonical(manifest.automationPolicy)
    && canonical(deployment) === canonical(session.deployment) && session.scriptSha256 === deployment.independentObservation.scriptSha256
    && relaxed === spec.versionId.startsWith('user-p2-3-')
    && !!token.roles.EXECUTOR.responseContract === spec.versionId.startsWith('user-p2-3-exec-')
    && [token.limits.maxRunTokens, manifest.tokenBudget, plan.limits.tokens].every(limit => limit === tokenLimit)
    && token.limits.maxRunDurationMs === 2700000
    && token.limits.maxSupervisorRequests === 3 && token.limits.maxExecutorRequests === 8 && token.limits.maxAutomaticRetries === 0
    && token.limits.maxOutputTokensPerRequest === 4096 && token.extensionAuthority.extensible === false
    && manifest.admissionTaskGrant.maximumCandidates === 1 && manifest.admissionTaskGrant.automaticRetries === 0
    && token.riskAcceptance === 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP'
    && canonical(token.roles) === canonical(manifest.modelProviders), 'P2_REQUEST_BINDING_REJECTED')
  const scopes = deriveScopes(target, r.installPlan, binding, manifest, plan, deployment, r.manifest, r.binding, r.token, token)
  need(canonical(scopes) === canonical(pinnedJson(r.scopes)) && decision.ownerSid === config.subject.sid
    && decision.choices.length === purposes.length && r.payloads.length === purposes.length
    && new Set(decision.choices.map(item => item.grantId)).size === purposes.length, 'P2_UNSIGNED_SCOPE_REJECTED')
  const payloads = purposes.map((purpose, i) => {
    const choice = decision.choices[i], row = r.payloads[i], bytes = checked(row)
    need(row.path === path.join(requestDirectory, 'payloads', purpose + '.json') && choice.purpose === purpose
      && /^[a-f0-9-]{36}$/.test(choice.grantId) && choice.scopeSha256 === canonicalSha(scopes[purpose])
      && bytes.equals(jsonBytes({ ...choice, schema: 'causetrail.user-grant.v1', ownerDecisionSha256: r.decision.sha256,
        subject: config.subject, issuedAt: r.issuedAt, expiresAt: r.expiresAt, maximumUses: 1 })),
    'P2_UNSIGNED_PAYLOAD_REJECTED')
    return { purpose, choice, row, bytes }
  })
  return { index, r, scopes, payloads, release: { root, spec, a: { controller: r.controller, package: r.controllerPackage } },
    values: { binding, manifest, runPlan: plan, runPackage, token, installPlan: install, session, decision, task } }
}
