import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

it('read-only credential diagnosis preserves Node quoting and parses JSONL one row at a time in WinPS5.1', () => {
  assert.equal(process.platform, 'win32')
  const temp = mkdtempSync(path.join(os.tmpdir(), 'ct-credential-diagnostic-'))
  const fixture = path.join(temp, 'diagnostic-fixture.ps1')
  const budget = path.join(temp, 'budget.jsonl'), journal = path.join(temp, 'controller.jsonl')
  const state = { taskId: 'TEST_ONLY_TASK', runId: 'TEST_ONLY_RUN', firstError: null,
    requests: [{ requestId: 'offline-request', role: 'SUPERVISOR', status: 'NOT_SENT', dispatched: false, usageStatus: 'PENDING' }] }
  writeFileSync(budget, '\ufeff' + [JSON.stringify({ sequence: 2, kind: 'IGNORED', state }), '',
    JSON.stringify({ sequence: 3, kind: 'REQUEST_NOT_SENT', state }), '{DIAGNOSTIC_RAW_LINE_SENTINEL',
    JSON.stringify({ sequence: 4, kind: 'RUN_FAILED', state: { ...state, firstError: { code: 'TRIAL_CREDENTIAL_UNAVAILABLE' } } })].join('\r\n'))
  const common = { taskId: state.taskId, runId: state.runId }
  writeFileSync(journal, [JSON.stringify({ ...common, event: { kind: 'IGNORED' } }), ' ',
    JSON.stringify({ ...common, event: { kind: 'FIRST_ERROR', error: { code: 'TRIAL_CREDENTIAL_UNAVAILABLE', reason: 'DIAGNOSTIC_RAW_LINE_SENTINEL' } } }),
    'null', JSON.stringify({ ...common, event: { kind: 'CONTROLLER_EXIT_DECISION', status: 'BLOCKED_OR_FAILED_NO_RETRY', exitCode: 1, resourcesClosed: true } })].join('\n'))
  // Execute the candidate's actual functions, projections, probe assignment and native
  // invocation, without running its fixed production-path or identity-reading top level.
  writeFileSync(fixture, '\ufeff' + String.raw`
param([string]$Candidate,[string]$Node,[string]$Budget,[string]$Journal)
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($Candidate,[ref]$tokens,[ref]$errors)
if($errors.Count -ne 0){throw 'CANDIDATE_PARSE_FAILED'}
foreach($name in @('Safe-Code','Read-JsonLines')){
 $functions=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
 if($functions.Count -ne 1){throw 'FUNCTION_BOUNDARY_CHANGED'}
 . ([scriptblock]::Create($functions[0].Extent.Text))
}
$commands=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -ceq 'Read-JsonLines'},$true))
if($commands.Count -ne 2){throw 'FOUR_FILE_DIAGNOSIS_BOUNDARY_CHANGED'}
$relative='budget.jsonl';$file=$Budget
. ([scriptblock]::Create($commands[0].Extent.Text))
$relative='controller.jsonl';$file=$Journal
. ([scriptblock]::Create($commands[1].Extent.Text))
$assignments=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$probe'},$true))
if($assignments.Count -ne 1){throw 'PROBE_BOUNDARY_CHANGED'}
. ([scriptblock]::Create($assignments[0].Extent.Text))
$native=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.CommandAst] -and $n.Extent.Text -ceq '& $node -e $probe'},$true))
if($native.Count -ne 1){throw 'NATIVE_BOUNDARY_CHANGED'}
. ([scriptblock]::Create($native[0].Extent.Text))
if($LASTEXITCODE -ne 0){throw 'PROBE_CHILD_FAILED'}
`, { flag: 'wx' })
  for (const scenario of ['missing', 'present']) {
    const env = { ...process.env, PSModulePath: 'C:/Windows/System32/WindowsPowerShell/v1.0/Modules' }
    for (const key of ['MINICODE_SUPERVISOR_API_KEY', 'MINICODE_EXECUTOR_API_KEY', 'OPENAI_API_KEY', 'ARK_API_KEY', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]
    const values = scenario === 'present' ? ['OFFLINE_' + randomUUID(), 'OFFLINE ' + randomUUID()] : []
    if (values.length) { env.MINICODE_SUPERVISOR_API_KEY = values[0]; env.MINICODE_EXECUTOR_API_KEY = values[1] }
    const execution = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', fixture, '-Candidate', path.resolve('scripts/Read-CauseTrailCredentialEvidence.ps1'),
        '-Node', process.execPath, '-Budget', budget, '-Journal', journal],
      { env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.equal(execution.status, 0, 'DIAGNOSTIC_OFFLINE_PROCESS_FAILED:' + scenario)
    assert.equal(execution.stderr, '', 'DIAGNOSTIC_STDERR_MUST_BE_EMPTY:' + scenario)
    assert.ok(!execution.stdout.includes('DIAGNOSTIC_RAW_LINE_SENTINEL'))
    for (const value of values) assert.ok(!execution.stdout.includes(value))
    const rows = execution.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    const errors = rows.filter(row => row.errorType === 'JSONL_PARSE_FAILED')
    assert.deepEqual(errors.map(row => [row.file, row.line, row.state]),
      [['budget.jsonl', 4, 'NOT_VERIFIED'], ['controller.jsonl', 4, 'NOT_VERIFIED']])
    const budgets = rows.filter(row => row.type === 'BUDGET')
    assert.deepEqual(budgets.map(row => row.sequence), [3, 4])
    assert.equal(budgets[0].firstError, null)
    assert.equal(budgets[1].firstError, 'TRIAL_CREDENTIAL_UNAVAILABLE')
    assert.deepEqual(budgets[1].requests, state.requests)
    const controllers = rows.filter(row => row.type === 'CONTROLLER')
    assert.deepEqual(controllers.map(row => row.kind), ['FIRST_ERROR', 'CONTROLLER_EXIT_DECISION'])
    assert.equal(controllers[0].reason, 'OTHER_CODE_REDACTED')
    assert.equal(controllers[1].resourcesClosed, true)
    const probe = rows.at(-1)
    assert.equal(probe.scope, 'CURRENT_PROCESS_ONLY_NOT_HISTORICAL')
    assert.deepEqual(probe.rows, [
      { role: 'SUPERVISOR', present: scenario === 'present', admissible: scenario === 'present' },
      { role: 'EXECUTOR', present: scenario === 'present', admissible: false }
    ])
  }
})
