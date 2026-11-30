// OFFLINE only. No production source, key or authority is loaded by this helper.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { tsImport } from 'tsx/esm/api'
const contract = await tsImport('../src/multi-agent/docker-joint-admission-self-test.ts', import.meta.url)
let input = ''
for await (const chunk of process.stdin) input += chunk.toString('utf8')
const { bundle, request } = JSON.parse(input)
const fixture = JSON.parse(readFileSync(new URL('./fixture.json', pathToFileURL(bundle.runRoot + '/')), 'utf8'))
const authorization = contract.signDockerJointAdmissionSelfTest(bundle, request, fixture.offlineTemporaryPrivateKey)
if (fixture.injectRevocationAfterSigning === true) writeFileSync(path.join(fixture.config.receiptsRoot, bundle.taskGrant.grantId + '.run.revoked'), '{}', { flag: 'wx' })
process.stdout.write(JSON.stringify(authorization))
