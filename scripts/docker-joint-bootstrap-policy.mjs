import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import process from 'node:process'
import { readFile, writeFile, mkdir, lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, TextDecoder } from 'node:util'

export const BOOTSTRAP_PINS = Object.freeze({
  oldPolicySha256: '98ef5bd2d1736cb35e039f89cdf8e899e1351e9b708212d21dc353df31d68f3a',
  oldModuleSha256: 'f60cc11d03ca1a92a0b7be8335b5b7bdfe97c6e965cedbc32100e275791748d9',
  newModuleSha256: 'c7fad3e16a132b97805d742b8800215c5bf2e94dd267e65fcb4c743e869c87df',
  wrapperSha256: 'c669bfda2435e1d884c81362fe2f0a2f4065f1354683578931e5c8797b166c05',
  reviewIndexSha256: 'e74dd2b7b2fdf3664112839a3f7d0ff7fb6be9fc4c0769c7bc5ff46c0ab1ce92',
  protectedPackageIndexSha256: '1193a36886c212a590ff848fcd028ed7b46515d21dd6bb8f110b0f9a63574f62',
})
const maximumBytes = 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = code => { throw new Error(code) }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const pointer = name => name.replaceAll('~', '~0').replaceAll('/', '~1')

// JSON.parse alone discards duplicate members. Scan the exact UTF-8 source
// before parsing and retain value spans so no unapproved bytes need rewriting.
function inspectJson(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > maximumBytes) fail('BOOTSTRAP_POLICY_JSON_SIZE_REJECTED')
  let source
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { fail('BOOTSTRAP_POLICY_UTF8_REQUIRED') }
  if (source.charCodeAt(0) === 0xfeff || source.includes('\0')) fail('BOOTSTRAP_POLICY_UTF8_REQUIRED')
  let index = 0, count = 0
  const nodes = new Map()
  const white = () => { while (/\s/.test(source[index] ?? '') && index < source.length) index++ }
  const string = () => {
    const start = index
    if (source[index++] !== '"') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
    while (index < source.length) {
      const next = source[index++]
      if (next === '"') {
        try { return JSON.parse(source.slice(start, index)) } catch { fail('BOOTSTRAP_POLICY_JSON_REJECTED') }
      }
      if (next.charCodeAt(0) < 32) fail('BOOTSTRAP_POLICY_JSON_REJECTED')
      if (next === '\\') {
        if (source[index] === 'u') {
          if (!/^[a-fA-F0-9]{4}$/.test(source.slice(index + 1, index + 5))) fail('BOOTSTRAP_POLICY_JSON_REJECTED')
          index += 5
        } else if ('"\\/bfnrt'.includes(source[index] ?? '') && index < source.length) index++
        else fail('BOOTSTRAP_POLICY_JSON_REJECTED')
      }
    }
    fail('BOOTSTRAP_POLICY_JSON_REJECTED')
  }
  const value = (location, depth) => {
    white()
    if (depth > 64 || ++count > 100000) fail('BOOTSTRAP_POLICY_JSON_COMPLEXITY_REJECTED')
    const start = index
    if (source[index] === '{') {
      index++; white()
      const names = new Set()
      if (source[index] !== '}') while (true) {
        white(); const name = string(), insensitive = name.toLowerCase()
        if (names.has(insensitive)) fail('BOOTSTRAP_POLICY_DUPLICATE_JSON_KEY')
        names.add(insensitive); white()
        if (source[index++] !== ':') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
        value(location + '/' + pointer(name), depth + 1); white()
        if (source[index] === '}') break
        if (source[index++] !== ',') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
      }
      if (source[index++] !== '}') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
    } else if (source[index] === '[') {
      index++; white(); let item = 0
      if (source[index] !== ']') while (true) {
        value(location + '/' + item++, depth + 1); white()
        if (source[index] === ']') break
        if (source[index++] !== ',') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
      }
      if (source[index++] !== ']') fail('BOOTSTRAP_POLICY_JSON_REJECTED')
    } else if (source[index] === '"') string()
    else {
      const atom = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(source.slice(index))?.[0]
      if (!atom) fail('BOOTSTRAP_POLICY_JSON_REJECTED')
      index += atom.length
    }
    nodes.set(location, { start, end: index })
  }
  value('', 0); white()
  if (index !== source.length) fail('BOOTSTRAP_POLICY_JSON_REJECTED')
  let parsed
  try { parsed = JSON.parse(source) } catch { fail('BOOTSTRAP_POLICY_JSON_REJECTED') }
  return { source, value: parsed, nodes }
}

export function parseStrictJson(bytes) { return inspectJson(bytes).value }

function validateOldPolicy(policy) {
  const hash = /^[a-f0-9]{64}$/, sid = /^S-1-5-21-(\d+-){3}\d+$/
  if (!isObject(policy) || !['causetrail.maintenance.policy.v1', 'causetrail.maintenance.policy.v2'].includes(policy.schema)
    || policy.environment !== 'PRODUCTION' || typeof policy.enabled !== 'boolean'
    || !/^[a-f0-9]{32}$/.test(policy.hostId ?? '') || !/^maintenance-[A-Za-z0-9-]+$/.test(policy.keyId ?? '')
    || !sid.test(policy.maintenanceSid ?? '') || !sid.test(policy.approverSid ?? '') || policy.maintenanceSid === policy.approverSid
    || !isObject(policy.publicKey) || typeof policy.publicKey.modulus !== 'string' || typeof policy.publicKey.exponent !== 'string'
    || !hash.test(policy.publicKeySha256 ?? '') || !isObject(policy.codeHashes)
    || policy.codeHashes['CauseTrail.Maintenance.psm1'] !== BOOTSTRAP_PINS.oldModuleSha256
    || policy.codeHashes['invoke-causetrail-maintenance.ps1'] !== BOOTSTRAP_PINS.wrapperSha256
    || !/^[a-f0-9]{32}$/.test(policy.runId ?? '') || typeof policy.taskId !== 'string'
    || typeof policy.target !== 'string' || typeof policy.runRoot !== 'string') fail('BOOTSTRAP_POLICY_REQUIRED_FIELDS_REJECTED')
  const fingerprint = sha256(Buffer.from('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + policy.publicKey.modulus + '\n' + policy.publicKey.exponent))
  if (fingerprint !== policy.publicKeySha256 || Buffer.from(policy.publicKey.modulus, 'base64').length < 384
    || Buffer.from(policy.publicKey.modulus, 'base64').toString('base64') !== policy.publicKey.modulus
    || Buffer.from(policy.publicKey.exponent, 'base64').toString('base64') !== policy.publicKey.exponent) fail('BOOTSTRAP_POLICY_RSA_SOURCE_REJECTED')
  if (policy.schema === 'causetrail.maintenance.policy.v2' && (policy.executionMode !== 'FORMAL_WINDOWS_JOINT_V1'
    || policy.taskId !== 'CAUSETRAIL_JOINT_LIVE_' + policy.runId
    || policy.target !== 'C:\\Program Files\\MiniCodeJointController\\versions\\joint-live-' + policy.runId
    || policy.runRoot !== 'D:\\MiniCode\\minicode-reproduction\\outputs\\formal-live-' + policy.runId
    || !hash.test(policy.jointAuthorizationSha256 ?? ''))) fail('BOOTSTRAP_POLICY_WINDOWS_SCOPE_REJECTED')
}

export function maintenancePolicyFieldDiff(before, after, location = '') {
  if (isDeepStrictEqual(before, after)) return []
  if (isObject(before) && isObject(after)) {
    const names = new Set([...Object.keys(before), ...Object.keys(after)])
    return [...names].flatMap(name => maintenancePolicyFieldDiff(before[name], after[name], location + '/' + pointer(name)))
  }
  return [{ path: location, before, after }]
}

export function assertMaintenancePolicyMigration(before, after, { moduleSha256, enabled }) {
  const expected = globalThis.structuredClone(before)
  expected.enabled = enabled
  expected.codeHashes['CauseTrail.Maintenance.psm1'] = moduleSha256
  if (!isDeepStrictEqual(after, expected)) fail('BOOTSTRAP_POLICY_UNAPPROVED_FIELD_CHANGE')
  const diff = maintenancePolicyFieldDiff(before, after)
  if (diff.some(change => !['/enabled', '/codeHashes/CauseTrail.Maintenance.psm1'].includes(change.path))) fail('BOOTSTRAP_POLICY_UNAPPROVED_FIELD_CHANGE')
  return diff
}

export function migrateMaintenancePolicy({ oldPolicyBytes, expectedOldPolicySha256 = BOOTSTRAP_PINS.oldPolicySha256,
  oldModuleBytes, newModuleBytes, oldWrapperBytes, targetEnabled }) {
  if (!(oldPolicyBytes instanceof Uint8Array)) fail('POLICY_SOURCE_UNAVAILABLE')
  if (sha256(oldPolicyBytes) !== expectedOldPolicySha256) fail('BOOTSTRAP_POLICY_OLD_SHA_MISMATCH')
  if (sha256(oldModuleBytes) !== BOOTSTRAP_PINS.oldModuleSha256 || sha256(newModuleBytes) !== BOOTSTRAP_PINS.newModuleSha256) fail('BOOTSTRAP_POLICY_MODULE_BYTES_MISMATCH')
  if (sha256(oldWrapperBytes) !== BOOTSTRAP_PINS.wrapperSha256) fail('BOOTSTRAP_POLICY_WRAPPER_BYTES_MISMATCH')
  const document = inspectJson(oldPolicyBytes), before = document.value
  validateOldPolicy(before)
  if (targetEnabled !== undefined && typeof targetEnabled !== 'boolean') fail('BOOTSTRAP_POLICY_ENABLED_VALUE_REJECTED')
  const finalEnabled = targetEnabled ?? before.enabled
  const editStage = (moduleSha256, enabled) => {
    const replacements = [{ path: '/enabled', value: enabled }, { path: '/codeHashes/CauseTrail.Maintenance.psm1', value: moduleSha256 }]
      .map(item => ({ ...item, ...document.nodes.get(item.path), text: JSON.stringify(item.value) })).sort((a, b) => a.start - b.start)
    let cursor = 0, edited = ''
    for (const item of replacements) {
      if (!Number.isInteger(item.start) || item.start < cursor) fail('BOOTSTRAP_POLICY_EDIT_PATH_REJECTED')
      edited += document.source.slice(cursor, item.start) + item.text; cursor = item.end
    }
    edited += document.source.slice(cursor)
    const bytes = Buffer.from(edited, 'utf8'), after = parseStrictJson(bytes)
    const diff = assertMaintenancePolicyMigration(before, after, { moduleSha256, enabled })
    return { bytes, sha256: sha256(bytes), diff }
  }
  const disabledOld = editStage(BOOTSTRAP_PINS.oldModuleSha256, false)
  const disabledMigrated = editStage(BOOTSTRAP_PINS.newModuleSha256, false)
  const target = editStage(BOOTSTRAP_PINS.newModuleSha256, finalEnabled)
  return { schema: 'causetrail.docker-joint.bootstrap.maintenance-policy-migration.v1', sourceSha256: sha256(oldPolicyBytes),
    disabledOld, disabledMigrated, target,
    preservationProof: { allowedPaths: ['/enabled', '/codeHashes/CauseTrail.Maintenance.psm1'],
      untouchedFieldsPreserved: true, unmodifiedByteSegmentsPreserved: true, originalEnabled: before.enabled, targetEnabled: finalEnabled,
      originalWrapperSha256: before.codeHashes['invoke-causetrail-maintenance.ps1'],
      oldModuleSha256: BOOTSTRAP_PINS.oldModuleSha256, newModuleSha256: BOOTSTRAP_PINS.newModuleSha256,
      keyIdPreserved: before.keyId === parseStrictJson(target.bytes).keyId,
      productionSourceHashMatched: sha256(oldPolicyBytes) === BOOTSTRAP_PINS.oldPolicySha256,
      authorityEstablished: false } }
}

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
async function repositoryFile(filename) {
  const absolute = path.resolve(filename), relative = path.relative(repository, absolute)
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) fail('BOOTSTRAP_PREPARE_REPOSITORY_INPUT_REQUIRED')
  let cursor = repository
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) fail('BOOTSTRAP_PREPARE_REPARSE_REJECTED')
  }
  const stat = await lstat(absolute)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024 || await realpath(absolute) !== absolute) fail('BOOTSTRAP_PREPARE_FILE_REJECTED')
  return readFile(absolute)
}

export async function prepareMaintenancePolicyFromFiles({ oldPolicyPath, frozenRoot, outputDirectory }) {
  const indexPath = path.join(frozenRoot, 'FINAL_REVIEW_INDEX.json'), indexBytes = await repositoryFile(indexPath)
  if (sha256(indexBytes) !== BOOTSTRAP_PINS.reviewIndexSha256) fail('BOOTSTRAP_PREPARE_FROZEN_INDEX_MISMATCH')
  const index = parseStrictJson(indexBytes)
  const checkedFile = async name => {
    const pin = index.files.find(file => file.path === name)
    if (!pin) fail('BOOTSTRAP_PREPARE_FROZEN_PIN_MISSING')
    const bytes = await repositoryFile(path.join(frozenRoot, name))
    if (bytes.length !== pin.bytes || sha256(bytes) !== pin.sha256) fail('BOOTSTRAP_PREPARE_FROZEN_FILE_MISMATCH')
    return bytes
  }
  const newModuleBytes = await checkedFile('protected-review-package/authority/CauseTrail.Maintenance.psm1')
  const oldModuleBytes = await checkedFile('protected-review-package/inputs/CauseTrail.Maintenance.base.psm1')
  const oldWrapperBytes = await checkedFile('protected-review-package/authority/invoke-causetrail-maintenance.ps1')
  if (!oldPolicyPath) return { status: 'POLICY_SOURCE_UNAVAILABLE', expectedOldPolicySha256: BOOTSTRAP_PINS.oldPolicySha256,
    targetPolicySha256: null, productionResourcesRead: 0, filesWritten: 0 }
  let oldPolicyBytes
  try { oldPolicyBytes = await repositoryFile(oldPolicyPath) }
  catch (error) { if (error.code === 'ENOENT') fail('POLICY_SOURCE_UNAVAILABLE'); throw error }
  const migrated = migrateMaintenancePolicy({ oldPolicyBytes, oldModuleBytes, newModuleBytes, oldWrapperBytes })
  const summary = { status: 'POLICY_PREPARED_NOT_DEPLOYED', sourcePath: path.resolve(oldPolicyPath), sourceSha256: migrated.sourceSha256,
    stages: Object.fromEntries(['disabledOld', 'disabledMigrated', 'target'].map(name => [name, { sha256: migrated[name].sha256, diff: migrated[name].diff }])),
    preservationProof: migrated.preservationProof, productionResourcesRead: 0, filesWritten: 0 }
  if (outputDirectory) {
    const target = path.resolve(outputDirectory), relative = path.relative(repository, target)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
      || await realpath(path.dirname(target)) !== path.dirname(target)) fail('BOOTSTRAP_PREPARE_REPOSITORY_OUTPUT_REQUIRED')
    let cursor = repository
    for (const part of path.relative(repository, path.dirname(target)).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part)
      if ((await lstat(cursor)).isSymbolicLink()) fail('BOOTSTRAP_PREPARE_REPARSE_REJECTED')
    }
    await mkdir(target, { recursive: false })
    for (const [name, value] of Object.entries({ 'maintenance-policy.old-disabled.json': migrated.disabledOld.bytes,
      'maintenance-policy.migrated-disabled.json': migrated.disabledMigrated.bytes, 'maintenance-policy.target.json': migrated.target.bytes,
      'POLICY_DIFF_AND_PRESERVATION.json': Buffer.from(JSON.stringify(summary, null, 2) + '\n') })) {
      await writeFile(path.join(target, name), value, { flag: 'wx' })
    }
    summary.filesWritten = 4
  }
  return summary
}

export async function runPolicyPreparationCli(args) {
  if (args.length % 2 || args.some((argument, index) => index % 2 === 0 && !['--old-policy', '--frozen-root', '--output'].includes(argument))) fail('BOOTSTRAP_POLICY_PREPARE_ARGUMENTS_REJECTED')
  const values = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, index) => [args[index * 2], args[index * 2 + 1]]))
  if (Object.keys(values).length !== args.length / 2 || !values['--frozen-root']) fail('BOOTSTRAP_POLICY_PREPARE_ARGUMENTS_REJECTED')
  return prepareMaintenancePolicyFromFiles({ oldPolicyPath: values['--old-policy'], frozenRoot: values['--frozen-root'], outputDirectory: values['--output'] })
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runPolicyPreparationCli(process.argv.slice(2))
    console.log(JSON.stringify(result))
    if (result.status === 'POLICY_SOURCE_UNAVAILABLE') process.exitCode = 2
  } catch (error) {
    console.error(JSON.stringify({ status: 'NOT_PREPARED', error: error instanceof Error ? error.message : 'BOOTSTRAP_POLICY_PREPARE_FAILED' }))
    process.exitCode = 1
  }
}
