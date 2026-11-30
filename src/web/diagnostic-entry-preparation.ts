import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = fileURLToPath(new URL('../../', import.meta.url))
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export async function diagnosticSourcePins() {
  const names = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'package.json', 'package-lock.json'], { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean).sort()
  return Promise.all(names.map(async name => ({ path: name, sha256: sha(await readFile(path.join(root, name))) })))
}
export async function verifyDiagnosticPreparation(directory: string) {
  const metadata = JSON.parse(await readFile(path.join(directory, 'diagnostic-v3-preparation.json'), 'utf8'))
  const coding = metadata.kind === 'CODING'
  if (metadata.version !== 3 || metadata.sourceEntry !== (coding ? 'scripts/run-real-model-coding-trial.ts' : 'scripts/prepare-real-streaming-trial.ts') || typeof metadata.outputsRoot !== 'string'
    || !path.isAbsolute(metadata.outputsRoot) || metadata.manifestSha256 !== sha(await readFile(path.join(directory, coding ? 'freeze.json' : 'frozen-trial.json')))) throw new Error('V3_NEW_PREPARATION_REQUIRED')
  const manifest = JSON.parse(await readFile(path.join(directory, coding ? 'task.json' : 'frozen-trial.json'), 'utf8'))
  if (coding && metadata.taskSha256 !== sha(await readFile(path.join(directory, 'task.json')))) throw new Error('V3_TASK_CHANGED')
  const expectedPins = coding ? metadata.sourcePins : manifest.sourcePins
  if (!Array.isArray(expectedPins) || expectedPins.length === 0 || JSON.stringify(expectedPins) !== JSON.stringify(await diagnosticSourcePins())) throw new Error('SOURCE_PINS_CHANGED_REPREPARE_REQUIRED')
  for (const pin of expectedPins) {
    const relative = path.relative(root, path.resolve(root, pin.path))
    if (relative.startsWith('..') || path.isAbsolute(relative) || sha(await readFile(path.join(root, relative))) !== pin.sha256) throw new Error('SOURCE_PINS_CHANGED_REPREPARE_REQUIRED')
  }
  return { metadata, manifest }
}
