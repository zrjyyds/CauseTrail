import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { banner, buildOptions, initializationOnly, buildT2 } from '../scripts/build-t2-trusted-execution.mjs'

test('consumed Run6 is rejected before paths or build inputs are accessed', async () => {
  await assert.rejects(buildT2({ runId: 'd57740d735444860a9fe11cdf23b8019' }), /CONSUMED_RUN_REJECTED/)
})

test('only terminal main invocation is omitted, preserving complete initialization bytes', () => {
  const prefix = banner + '\nimport fs from "node:fs";\nconst dependency = (() => 42)();\nasync function main() { fs.writeFileSync("never", dependency) }\n'
  const bundle = prefix + 'await main();\n'
  const isolated = initializationOnly(bundle)
  assert.equal(isolated.text, prefix + '\n')
  assert.equal(bundle.slice(0, isolated.start) + bundle.slice(isolated.end), isolated.text)
})

test('changed or absent entry boundary fails closed', () => {
  for (const bundle of ['await main(1);', 'main();', 'await other();', 'await main();\nconsole.log(1);', '']) {
    assert.throws(() => initializationOnly(bundle))
  }
})

test('only Host ESM build receives pinned CommonJS compatibility options', () => {
  assert.deepEqual({ format: buildOptions.format, platform: buildOptions.platform, target: buildOptions.target,
    bundle: buildOptions.bundle, write: buildOptions.write, banner: buildOptions.banner }, {
    format: 'esm', platform: 'node', target: 'node20', bundle: true, write: false, banner: { js: banner },
  })
  assert.equal('external' in buildOptions, false)
})

test('initialization guard denies startup, writes, stdin registration and dependency fallback', () => {
  const guard = new URL('./t2-host-initialization-guard.mjs', import.meta.url).href
  for (const code of [
    'import { spawn } from "node:child_process"; spawn("T2_MUST_NOT_START")',
    'import { writeFileSync } from "node:fs"; writeFileSync("T2_MUST_NOT_WRITE", "x")',
    'import { createInterface } from "node:readline"; createInterface({input:process.stdin})',
    'import { createRequire } from "node:module"; createRequire(import.meta.url)("undici")',
  ]) {
    const result = spawnSync(process.execPath, ['--import', guard, '--input-type=module', '--eval', code], {
      encoding: 'utf8', windowsHide: true, timeout: 5000,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /T2_INITIALIZATION_SIDE_EFFECT_DENIED/)
    assert.match(result.stderr, /T2_INITIALIZATION_DENIED_COUNT=1/)
  }
})
