import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createJointDeploymentManifest, type JointDeploymentManifest } from './trial-joint-readiness.js'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function inspectSource(manifest: JointDeploymentManifest, digest: string) {
  if (sha256Canonical(manifest) !== digest || manifest.files.some(file => file.role !== 'CONTROLLER_PRIVATE'
    || file.target !== 'controller/' + file.source)) throw new Error('JOINT_RELOCATION_MANIFEST_REJECTED')
  const observed = await createJointDeploymentManifest({ sourceRoot: manifest.sourceRoot,
    nodeSource: manifest.node.source, nodeTarget: manifest.node.target, files: manifest.files })
  if (sha256Canonical(observed) !== digest) throw new Error('JOINT_RELOCATION_SOURCE_CHANGED')
}

export async function inspectOfflineJointCopy(manifest: JointDeploymentManifest, digest: string,
  root: string, node: string = process.execPath) {
  if (manifest.protocol !== 'minicode-joint-deployment-v1' || manifest.deployment !== 'NOT_VERIFIED'
    || sha256Canonical(manifest) !== digest) throw new Error('JOINT_RELOCATION_MANIFEST_REJECTED')
  if (node !== process.execPath || node !== manifest.node.source) throw new Error('JOINT_RELOCATION_NODE_PATH_REJECTED')
  if (!path.isAbsolute(root) || path.resolve(root) !== root || root === manifest.sourceRoot
    || manifest.files.some(file => file.role !== 'CONTROLLER_PRIVATE' || file.target !== 'controller/' + file.source)) {
    throw new Error('JOINT_RELOCATION_ROOT_REJECTED')
  }
  const observed = await createJointDeploymentManifest({ sourceRoot: root, nodeSource: node,
    nodeTarget: manifest.node.target, files: manifest.files })
  if (sha256Canonical(observed.files) !== sha256Canonical(manifest.files) || observed.node.sha256 !== manifest.node.sha256) {
    throw new Error('JOINT_RELOCATION_CONTENT_CHANGED')
  }
  const actual = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(file => !file.isDirectory()).map(file => path.relative(root, path.join(file.parentPath, file.name)).split(path.sep).join('/')).sort()
  if (sha256Canonical(actual) !== sha256Canonical(manifest.files.map(file => file.source).sort())) {
    throw new Error('JOINT_RELOCATION_UNLISTED_FILE')
  }
  return { status: 'OFFLINE_COPY_CONTENT_VERIFIED' as const, sourceManifestDigest: digest,
    acl: 'NOT_VERIFIED' as const, windowsIdentity: 'NOT_VERIFIED' as const, liveEnabled: false as const }
}

export async function createOfflineJointCopy(manifest: JointDeploymentManifest, digest: string) {
  await inspectSource(manifest, digest)
  const directory = await mkdtemp(path.join(os.tmpdir(), 'causetrail-relocation-'))
  const root = path.join(directory, 'controller')
  await mkdir(root)
  for (const file of manifest.files) {
    const bytes = await readFile(path.join(manifest.sourceRoot, file.source))
    if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) throw new Error('JOINT_RELOCATION_SOURCE_CHANGED')
    const target = path.join(root, file.source)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, bytes, { flag: 'wx' })
  }
  await inspectSource(manifest, digest)
  const inspection = await inspectOfflineJointCopy(manifest, digest, root)
  return { directory, root, inspection }
}
