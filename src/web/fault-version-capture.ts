import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { versionObservationSchema, type VersionObservation } from './fault-context.js'

export type FaultVersionSources = { root: string; files: { id: string; kind: VersionObservation['entries'][number]['kind']; relative: string }[] }
export function prepareFaultVersions(sources: FaultVersionSources) {
  const frozen = structuredClone(sources)
  const initialRoot = lstatSync(frozen.root)
  if (frozen.files.length > 12 || new Set(frozen.files.map(file => file.id)).size !== frozen.files.length) throw new Error('FAULT_VERSION_SCOPE_REJECTED')
  for (const file of frozen.files) {
    if (!versionObservationSchema.shape.entries.element.shape.id.safeParse(file.id).success) throw new Error('FAULT_VERSION_SCOPE_REJECTED')
    if (!/^[\w-]+(?:\/[\w.-]+)*\.(?:ts|tsx|js|mjs|cjs|json)$/.test(file.relative)
      || file.relative.split('/').some(part => part === '..' || part === '.')
      || /secret|credential|password|token|private|\.env/i.test(file.relative)) throw new Error('FAULT_VERSION_SCOPE_REJECTED')
  }
  return (eventId: string, observedAt: string): VersionObservation => versionObservationSchema.parse({
    eventId, observedAt, source: 'LOCAL_CAPTURE_FIRST_FAILURE', entries: frozen.files.map(file => {
      let descriptor: number | undefined
      try {
        const root = realpathSync(frozen.root)
        let current = path.resolve(frozen.root)
        for (let ancestor = current;; ancestor = path.dirname(ancestor)) {
          if (lstatSync(ancestor).isSymbolicLink()) throw new Error('LINK')
          if (path.dirname(ancestor) === ancestor) break
        }
        const rootStat = lstatSync(current)
        if (rootStat.ino !== initialRoot.ino || rootStat.dev !== initialRoot.dev) throw new Error('ROOT_CHANGED')
        if (lstatSync(current).isSymbolicLink()) throw new Error('LINK')
        for (const part of file.relative.split('/')) {
          current = path.join(current, part)
          if (lstatSync(current).isSymbolicLink()) throw new Error('LINK')
        }
        const relative = path.relative(root, realpathSync(current))
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('SCOPE')
        descriptor = openSync(current, 'r')
        const before = fstatSync(descriptor)
        if (!before.isFile() || before.size > 2 * 1024 * 1024) throw new Error('SIZE')
        const bytes = readFileSync(descriptor)
        const after = fstatSync(descriptor)
        if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error('CHANGED')
        return { id: file.id, kind: file.kind, sha256: createHash('sha256').update(bytes).digest('hex'),
          status: 'VERIFIED_AT_OBSERVATION', reason: 'CAPTURED_BYTES_AT_FAILURE_OBSERVATION' }
      } catch {
        return { id: file.id, kind: file.kind, sha256: null, status: 'NOT_VERIFIED', reason: 'SOURCE_UNAVAILABLE' }
      } finally { if (descriptor !== undefined) closeSync(descriptor) }
    }),
  })
}
