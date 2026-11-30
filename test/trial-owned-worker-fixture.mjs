import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'

const [nonce, scenario] = process.argv.slice(2)
const emit = message => process.stdout.write(JSON.stringify(message) + '\n')
if (scenario === 'early') process.exit(3)
emit({ operation: 'READY', nonce: scenario === 'bad-ready' ? 'wrong' : nonce,
  pid: scenario === 'bad-pid' ? process.pid + 1 : process.pid })
const input = createInterface({ input: process.stdin })
let requested = false, resultSent = false
const request = () => { requested = true; emit({ operation: 'REQUEST' }) }
input.on('line', line => {
  const message = JSON.parse(line)
  if (message.operation === 'START') {
    if (scenario === 'hang' || scenario === 'cleanup-failure') return
    if (scenario === 'disconnect') { process.stdout.end(); return }
    if (scenario === 'tree' || scenario === 'orphan') {
      const descendant = spawn(process.execPath, ['--import', new URL('./coding-v2-network-guard.mjs', import.meta.url).href,
        '-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true, windowsHide: true, cwd: process.cwd() })
      descendant.once('spawn', () => emit({ operation: 'TREE_READY' }))
      descendant.once('error', error => {
        process.stderr.write(JSON.stringify({ code: error.code, executableExists: existsSync(process.execPath),
          cwdExists: existsSync(process.cwd()), systemRootPresent: !!process.env.SystemRoot }) + '\n')
        emit({ operation: 'FIXTURE_SPAWN_FAILED' })
      })
      return
    }
    if (scenario === 'fake-exit') { emit({ operation: 'EXIT', pid: process.pid, exitCode: 0 }); return }
    request(); return
  }
  if (message.operation === 'TREE_ALLOWED') {
    if (scenario === 'tree') return
    request(); return
  }
  if (requested && !resultSent) {
    resultSent = true
    emit({ operation: 'RESULT', binding: message.binding, validation: message.fixtureValidation, tamperRejected: true })
    return
  }
  if (message.status === 'CONSUMED') {
    if (scenario === 'replay') { emit({ operation: 'REQUEST' }); return }
    process.exit(scenario === 'nonzero' ? 7 : 0)
  }
})
setInterval(() => {}, 1000)
