import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { confirmLiveTrialInTerminal } from './trial-live-consent.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'
import type { TrialHumanPreview } from './same-process-trial-launcher.js'
import type { BudgetExtensionRequest } from './trial-token-budget.js'

export function assertTrialInteractiveTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('TRIAL_TRUSTED_TERMINAL_REQUIRED')
}

export function createTrialTerminalInteraction(root: string, mode: 'LIVE' | 'WINDOWS_JOINT_TEST_ONLY_V1' = 'LIVE') {
  assertTrialInteractiveTerminal()
  return Object.freeze({
    async budgetExtension(request: BudgetExtensionRequest, signal: AbortSignal) {
      assertTrialInteractiveTerminal()
      await writeFile(path.join(root, 'budget-extension-' + request.requestId + '.json'), JSON.stringify(request, null, 2) + '\n', { flag: 'wx' })
      console.log(JSON.stringify({ kind: 'PAUSED_AWAITING_HUMAN_APPROVAL', request }, null, 2))
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const answer = await terminal.question('Enter the signed budget-extension JSON file path, or REJECT: ', { signal })
        if (answer === 'REJECT') throw new Error('TRIAL_TOKEN_HUMAN_EXTENSION_DENIED')
        if (!path.isAbsolute(answer)) throw new Error('TRIAL_TOKEN_SIGNED_EXTENSION_FILE_REQUIRED')
        const stat = await lstat(answer)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error('TRIAL_TOKEN_SIGNED_EXTENSION_FILE_REJECTED')
        return JSON.parse(await readFile(answer, 'utf8'))
      } finally { terminal.close() }
    },
    confirmFees: () => confirmLiveTrialInTerminal(root),
    async checkpointDecision(phase: 'STEP_LOCAL' | 'TASK_FINAL', signal?: AbortSignal): Promise<'APPROVE_CONTINUE' | 'ESCALATE'> {
      assertTrialInteractiveTerminal()
      if (phase !== 'STEP_LOCAL' && phase !== 'TASK_FINAL') throw new Error('TRIAL_CHECKPOINT_PHASE_REQUIRED')
      const task = JSON.parse(await readFile(path.join(root, 'task.json'), 'utf8')) as TrialTask
      const frozen = JSON.parse(await readFile(path.join(root, 'freeze.json'), 'utf8')) as { taskDigest: string }
      if (sha256Canonical(task) !== frozen.taskDigest) throw new Error('TRIAL_CHECKPOINT_TASK_BINDING_REQUIRED')
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const expected = `${mode === 'LIVE' ? 'APPROVE_CONTINUE' : 'APPROVE_TEST_ONLY'} ${task.runId} ${phase}`
        const response = await terminal.question(`${mode} Task ${task.taskId}, Run ${task.runId}, Checkpoint ${phase}. Type ${expected} or REJECT: `, { signal })
        if (response === 'REJECT') return 'ESCALATE'
        if (response !== expected) throw new Error('TRIAL_HUMAN_CHECKPOINT_CONFIRMATION_REQUIRED')
        return 'APPROVE_CONTINUE'
      } finally { terminal.close() }
    },
    async reviewCandidate(preview: TrialHumanPreview, signal?: AbortSignal) {
      assertTrialInteractiveTerminal()
      await mkdir(path.join(root, 'draft'), { recursive: true })
      const tokenMode = !!preview.modelAccounting.runMetrics
      const suffix = tokenMode ? '-' + sha256Canonical(preview.provenance.logicalRequestId) : ''
      if (!/^[a-zA-Z0-9_.:-]*$/.test(suffix)) throw new Error('TRIAL_CANDIDATE_REQUEST_ID_REJECTED')
      await writeFile(path.join(root, 'draft/candidate' + suffix + '.ts'), preview.after, { flag: 'wx' })
      await writeFile(path.join(root, 'candidate-review-preview' + suffix + '.json'), JSON.stringify(preview, null, 2) + '\n', { flag: 'wx' })
      console.log(JSON.stringify(preview, null, 2))
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const response = await terminal.question(`No Coding V2 signature issued. Type APPROVE ${preview.candidateSha256}, REJECT${tokenMode ? ' or REVISE' : ''}: `, { signal })
        if (tokenMode && response === 'REVISE') return { decision: 'REVISE', feedback: await terminal.question('Revision requirements: ', { signal }),
          reviewDigest: preview.reviewDigest, candidateSha256: preview.candidateSha256, confirmedBy: 'trusted-interactive-terminal' }
        if (response !== 'REJECT' && response !== `APPROVE ${preview.candidateSha256}`) throw new Error('TRIAL_HUMAN_CANDIDATE_CONFIRMATION_REQUIRED')
        return { decision: response === 'REJECT' ? 'REJECT' : 'APPROVE', reviewDigest: preview.reviewDigest,
          candidateSha256: preview.candidateSha256, confirmedBy: 'trusted-interactive-terminal' }
      } finally { terminal.close() }
    },
  })
}
