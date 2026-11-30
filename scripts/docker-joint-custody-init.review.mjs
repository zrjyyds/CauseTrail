import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

export async function generateDockerJointCustodyMaterial(keyId, consumePrivateBytes) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(keyId) || typeof consumePrivateBytes !== 'function') throw new Error('DOCKER_JOINT_CUSTODY_INPUT_REJECTED')
  const pair = generateKeyPairSync('ed25519')
  const secret = Buffer.from(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
  try {
    await consumePrivateBytes(secret)
    return Object.freeze({ keyId, publicKeySpki: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      publicKeySha256: createHash('sha256').update(spki).digest('hex') })
  } finally { secret.fill(0) }
}

function writePrivatePipe(pipeName, secret) {
  return new Promise((resolve, reject) => {
    const socket = connect('\\\\.\\pipe\\' + pipeName)
    const timer = setTimeout(() => socket.destroy(new Error('DOCKER_JOINT_CUSTODY_PIPE_TIMEOUT')), 5000)
    socket.once('error', reject)
    socket.once('connect', () => {
      const header = Buffer.alloc(4); header.writeUInt32LE(secret.length)
      socket.write(header); socket.end(secret)
    })
    socket.once('close', hadError => { clearTimeout(timer); if (!hadError) resolve() })
  })
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const root = 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1'
    const [pipeName, keyId] = process.argv.slice(2)
    if (process.platform !== 'win32' || fileURLToPath(import.meta.url) !== root + '\\docker-joint-custody-init.mjs'
      || process.execPath !== root + '\\docker-joint-bootstrap-node.exe' || process.execArgv.length || process.argv.length !== 4
      || process.env.NODE_OPTIONS || process.env.NODE_PATH || (!/^CauseTrailDockerJointCustody-[a-f0-9]{32}$/.test(pipeName ?? '') && pipeName !== '--verify-fixed-key')) {
      throw new Error('DOCKER_JOINT_CUSTODY_FIXED_INSTALLED_SOURCE_REQUIRED')
    }
    let value
    if (pipeName === '--verify-fixed-key') {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(keyId ?? '')) throw new Error('DOCKER_JOINT_CUSTODY_INPUT_REJECTED')
      const bytes = readFileSync('C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\keys\\docker-joint-delegated-ed25519.pem')
      try {
        const privateKey = createPrivateKey(bytes), publicKey = createPublicKey(privateKey)
        if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('DOCKER_JOINT_CUSTODY_KEY_TYPE_REJECTED')
        value = { keyId, publicKeySpki: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          publicKeySha256: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex') }
      } finally { bytes.fill(0) }
    } else value = await generateDockerJointCustodyMaterial(keyId, bytes => writePrivatePipe(pipeName, bytes))
    process.stdout.write(JSON.stringify(value))
  } catch {
    process.stderr.write('DOCKER_JOINT_CUSTODY_HELPER_FAILED\n')
    process.exitCode = 1
  }
}
