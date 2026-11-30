import { readFileSync, realpathSync, appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Module, { isBuiltin, register } from 'node:module'
import { isMainThread } from 'node:worker_threads'

let configuration
export function initialize(data) { configuration = data }
function check(filename, kind) {
  const relative = path.relative(configuration.root, filename).split(path.sep).join('/')
  const entry = configuration.files.find(file => file.source === relative)
  if (!entry || realpathSync(filename) !== filename
    || createHash('sha256').update(readFileSync(filename)).digest('hex') !== entry.sha256) {
    throw new Error('JOINT_RELOCATION_MODULE_BOUNDARY_REJECTED')
  }
  appendFileSync(configuration.trace, JSON.stringify({ kind, file: filename }) + '\n')
}
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context)
  if (!isBuiltin(result.url)) {
    if (!result.url.startsWith('file:')) throw new Error('JOINT_RELOCATION_MODULE_BOUNDARY_REJECTED')
    check(fileURLToPath(result.url), 'ESM_RESOLVE')
  }
  return result
}
export async function load(url, context, nextLoad) {
  if (!isBuiltin(url)) check(fileURLToPath(url), 'ESM_LOAD')
  return nextLoad(url, context)
}
if (isMainThread) {
  configuration = JSON.parse(readFileSync(process.env.JOINT_RELOCATION_CONFIGURATION, 'utf8'))
  const original = Module._resolveFilename
  Module._resolveFilename = function (...args) {
    const filename = original.apply(this, args)
    if (!isBuiltin(filename)) check(filename, 'CJS_RESOLVE')
    return filename
  }
  register(import.meta.url, { data: configuration })
}
