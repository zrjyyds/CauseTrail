import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { isBuiltin } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [output, ...extra] = process.argv.slice(2)
assert.ok(output && !extra.length && path.dirname(output) === path.resolve(source, '../outputs'))
// The TypeScript scanner has an optional source-map hook, as in the portable Validator.
const optionalSourceMaps = { name: 'closed-optional-source-maps', setup(builder) {
  builder.onResolve({ filter: /^source-map-support$/ }, () => ({ path: 'source-map-support', namespace: 'closed-optional' }))
  builder.onLoad({ filter: /.*/, namespace: 'closed-optional' }, () => ({
    contents: 'throw new Error("OPTIONAL_SOURCE_MAPS_NOT_DEPLOYED")', loader: 'js',
  }))
} }
const banner = `import {createRequire as bundleRequire} from 'node:module';
import {fileURLToPath as bundlePath} from 'node:url';
import {dirname as bundleDir} from 'node:path';
const require=bundleRequire(import.meta.url);
const __filename=bundlePath(import.meta.url);
const __dirname=bundleDir(__filename);`
const result = await build({ absWorkingDir: source, outdir: output, outExtension: { '.js': '.mjs' },
  entryPoints: { C2_RUNNER: 'scripts/run-causetrail-c2.ts', C2_SCORE: 'scripts/score-causetrail-c2.ts' },
  bundle: true, platform: 'node', target: 'node20', format: 'esm', write: false, metafile: true,
  banner: { js: banner }, plugins: [optionalSourceMaps] })
assert.equal(result.outputFiles.length, 2)
for (const item of Object.values(result.metafile.outputs)) {
  assert.ok(item.imports.every(dependency => dependency.external && isBuiltin(dependency.path)), 'C2_NON_BUILTIN_BUNDLE_IMPORT')
}
mkdirSync(output)
const files = result.outputFiles.map(file => {
  writeFileSync(file.path, file.contents, { flag: 'wx' })
  return { path: file.path, sha256: createHash('sha256').update(file.contents).digest('hex') }
})
console.log(JSON.stringify({ status: 'UNDEPLOYED_BUILD', files }))
