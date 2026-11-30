import path from 'node:path'

export const CANDIDATE_CODE_FILES = Object.freeze(['src/multi-agent/controller.mjs', 'node.exe', 'scripts/t2-trusted-execution-supervisor.ps1',
  'scripts/t2-owned-process-native.cs', 'scripts/t2-candidate-bootstrap.mjs', 'scripts/t2-broker-probe.ps1', 'coding-v2-network-guard.mjs',
  'scripts/windows-coding-v2-pipe-native.ps1', 'scripts/windows-coding-v2-pipe-native.cs'])
export const JOINT_CODE_FILES = Object.freeze([...CANDIDATE_CODE_FILES, 'src/multi-agent/validator.mjs',
  'scripts/trial-windows-validator-host.ps1', 'runtime/ttl-compiler.mjs', 'runtime/ttl-runner.mjs'])
export function jointCodePaths(root: string) {
  if (!/^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}$/.test(root)) throw new Error('JOINT_CODE_ROOT_REJECTED')
  return Object.freeze({ node: path.join(root, 'code/node.exe'), controller: path.join(root, 'code/src/multi-agent/controller.mjs'),
    worker: path.join(root, 'code/src/multi-agent/validator.mjs'), runner: path.join(root, 'code/runtime/ttl-runner.mjs'),
    compiler: path.join(root, 'code/runtime/ttl-compiler.mjs'), preload: path.join(root, 'code/coding-v2-network-guard.mjs') })
}
