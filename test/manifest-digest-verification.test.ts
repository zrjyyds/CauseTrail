import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import os from 'node:os'
import path from 'node:path'

import {
  assertCanonicalManifestDigest,
  loadAndVerifyCanonicalManifest,
  rawManifestFileSha256,
} from '../scripts/reliability/manifest-integrity.js'
import { canonicalJson, loadManifest, manifestDigest } from '../scripts/reliability/manifest.js'
import { main } from '../scripts/run-reliability-benchmark.js'
import type { BenchmarkManifest } from '../scripts/reliability/benchmark-types.js'

const repoRoot = path.resolve(process.cwd())
const manifestPath = path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json')
const expectedCanonicalDigest = 'sha256:14bfadb764b75529d53cc3a5f0bf619ee0a96c1690380fa97f7355b01adccf6b'
const expectedRawDigest = '9fb4efd8731be95a0122169a23e2af1b2a200e91ba6291a1dbb9f0ab2f45f0d9'

function reorderObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reorderObject)
  if (typeof value !== 'object' || value === null) return value
  const entries = Object.entries(value).reverse().map(([key, nested]) => [key, reorderObject(nested)])
  return Object.fromEntries(entries)
}

describe('BENCHMARK_V1 manifest digest verification', () => {
  it('MDV01 records the raw file digest as a diagnostic value', async () => {
    assert.equal(await rawManifestFileSha256(manifestPath), expectedRawDigest)
  })

  it('MDV02 returns the frozen canonical digest from the production loader', async () => {
    const loaded = await loadAndVerifyCanonicalManifest({ manifestPath, expectedCanonicalDigest })
    assert.equal(loaded.canonical_manifest_digest, expectedCanonicalDigest)
    assert.equal(loaded.raw_file_sha256, expectedRawDigest)
    assert.equal(loaded.raw_hash_diagnostic_only, true)
  })

  it('MDV03 accepts the current manifest at the canonical integrity gate', async () => {
    await assert.doesNotReject(() => loadAndVerifyCanonicalManifest({ manifestPath, expectedCanonicalDigest }))
  })

  it('MDV04 does not reject a raw-versus-canonical digest difference', async () => {
    const loaded = await loadAndVerifyCanonicalManifest({ manifestPath, expectedCanonicalDigest })
    assert.notEqual(loaded.raw_file_sha256, loaded.canonical_manifest_digest.slice('sha256:'.length))
  })

  it('MDV05 keeps canonical digest stable when object keys are reordered', async () => {
    const loaded = await loadManifest(manifestPath)
    const reordered = reorderObject(loaded.manifest) as BenchmarkManifest
    assert.equal(manifestDigest(reordered), loaded.digest)
  })

  it('MDV06 keeps canonical digest stable when JSON whitespace changes', async () => {
    const loaded = await loadManifest(manifestPath)
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-manifest-whitespace-'))
    try {
      const compactPath = path.join(tempRoot, 'compact.json')
      const prettyPath = path.join(tempRoot, 'pretty.json')
      await writeFile(compactPath, JSON.stringify(loaded.manifest), 'utf8')
      await writeFile(prettyPath, `${JSON.stringify(loaded.manifest, null, 4)}\n`, 'utf8')
      const compact = await loadManifest(compactPath)
      const pretty = await loadManifest(prettyPath)
      assert.equal(compact.digest, loaded.digest)
      assert.equal(pretty.digest, loaded.digest)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('MDV07 changes the canonical digest when a semantic field changes', async () => {
    const loaded = await loadManifest(manifestPath)
    const mutated: BenchmarkManifest = {
      ...loaded.manifest,
      fixture_version: `${loaded.manifest.fixture_version}-semantic-change`,
    }
    assert.notEqual(manifestDigest(mutated), loaded.digest)
  })

  it('MDV08 fails closed for a wrong expected canonical digest', async () => {
    await assert.rejects(
      () => loadAndVerifyCanonicalManifest({ manifestPath, expectedCanonicalDigest: `sha256:${'0'.repeat(64)}` }),
      /BENCHMARK_MANIFEST_MISMATCH/,
    )
  })

  it('MDV09 labels expected, observed canonical and raw diagnostic domains separately', () => {
    assert.throws(
      () => assertCanonicalManifestDigest({
        manifestPath,
        observedCanonicalDigest: expectedCanonicalDigest,
        expectedCanonicalDigest: `sha256:${'0'.repeat(64)}`,
        rawFileSha256: expectedRawDigest,
      }),
      error => {
        const message = error instanceof Error ? error.message : String(error)
        return message.includes('expected_canonical_manifest_digest=sha256:')
          && message.includes(`observed_canonical_manifest_digest=${expectedCanonicalDigest}`)
          && message.includes(`raw_file_sha256=${expectedRawDigest}`)
          && message.includes('raw_hash_authoritative=false')
      },
    )
  })

  it('MDV10 leaves the formal manifest file bytes untouched', async () => {
    const bytes = await readFile(manifestPath)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedRawDigest)
  })

  it('MDV11 full preflight writes the canonical digest and no canonical records', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-manifest-preflight-'))
    try {
      await main([
        '--full',
        '--dry-run',
        '--preflight',
        '--output-root',
        tempRoot,
        '--allow-real-hard-kill',
      ])
      const entries = await import('node:fs/promises').then(fs => fs.readdir(tempRoot))
      assert.equal(entries.length, 1)
      const outputRoot = path.join(tempRoot, entries[0]!)
      const provenance = JSON.parse(await readFile(path.join(outputRoot, 'provenance.json'), 'utf8')) as Record<string, unknown>
      const summary = JSON.parse(await readFile(path.join(outputRoot, 'preflight-summary.json'), 'utf8')) as Record<string, unknown>
      assert.equal(provenance.manifest_digest, expectedCanonicalDigest)
      assert.equal(summary.canonical_records, 0)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('MDV12 keeps canonical authorization independent from raw-byte hashing', async () => {
    const loaded = await loadAndVerifyCanonicalManifest({ manifestPath, expectedCanonicalDigest })
    assert.equal(loaded.canonical_matches_expected, true)
    assert.equal(loaded.raw_hash_diagnostic_only, true)
    assert.equal(canonicalJson(loaded.manifest).includes(expectedRawDigest), false)
  })
})
