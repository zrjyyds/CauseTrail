import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { loadManifest } from './manifest.js'
import type { BenchmarkManifest } from './benchmark-types.js'

export type ManifestDigestVerification = Readonly<{
  manifest_path: string
  manifest: BenchmarkManifest
  raw_file_sha256: string
  raw_hash_diagnostic_only: true
  canonical_manifest_digest: string
  expected_canonical_digest: string
  canonical_matches_expected: boolean
}>

export async function rawManifestFileSha256(manifestPath: string): Promise<string> {
  const bytes = await readFile(path.resolve(manifestPath))
  return createHash('sha256').update(bytes).digest('hex')
}

export function assertCanonicalManifestDigest(args: Readonly<{
  manifestPath: string
  observedCanonicalDigest: string
  expectedCanonicalDigest: string
  rawFileSha256?: string
}>): void {
  if (args.observedCanonicalDigest === args.expectedCanonicalDigest) return
  const rawDiagnostic = args.rawFileSha256 ?? 'NOT_COLLECTED'
  throw new Error([
    'BENCHMARK_MANIFEST_MISMATCH',
    `manifest_path=${path.resolve(args.manifestPath)}`,
    `expected_canonical_manifest_digest=${args.expectedCanonicalDigest}`,
    `observed_canonical_manifest_digest=${args.observedCanonicalDigest}`,
    `raw_file_sha256=${rawDiagnostic}`,
    'raw_hash_authoritative=false',
  ].join(':'))
}

export async function loadAndVerifyCanonicalManifest(args: Readonly<{
  manifestPath: string
  expectedCanonicalDigest: string
}>): Promise<ManifestDigestVerification> {
  const manifestPath = path.resolve(args.manifestPath)
  const [loaded, rawFileSha256] = await Promise.all([
    loadManifest(manifestPath),
    rawManifestFileSha256(manifestPath),
  ])
  assertCanonicalManifestDigest({
    manifestPath,
    observedCanonicalDigest: loaded.digest,
    expectedCanonicalDigest: args.expectedCanonicalDigest,
    rawFileSha256,
  })
  return Object.freeze({
    manifest_path: manifestPath,
    manifest: loaded.manifest,
    raw_file_sha256: rawFileSha256,
    raw_hash_diagnostic_only: true,
    canonical_manifest_digest: loaded.digest,
    expected_canonical_digest: args.expectedCanonicalDigest,
    canonical_matches_expected: true,
  })
}
