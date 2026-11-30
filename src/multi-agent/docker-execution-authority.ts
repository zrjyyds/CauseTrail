import { assertProtectedDockerJointControllerAuthority, readProtectedDockerJointControllerAuthority,
  assertProtectedDockerJointInstallationAuthority, readProtectedDockerJointInstallationAuthority,
  type ProtectedDockerJointControllerAuthority, type ProtectedDockerJointControllerAuthorityBinding,
  type ProtectedDockerJointInstallationAuthority } from './controller-installation.js'
import { readCurrentUserExecution, readCurrentUserInstallation, need,
  type CurrentUserExecutionAuthority, type CurrentUserInstallationAuthority } from './current-user-authority.js'

// Separate capability registries and explicit kinds. User capabilities never
// enter the protected registry or acquire a protected installation's authority.
export type DockerExecutionAuthority = ProtectedDockerJointControllerAuthority | CurrentUserExecutionAuthority
export type DockerInstallationAuthority = ProtectedDockerJointInstallationAuthority | CurrentUserInstallationAuthority
export function readDockerExecutionAuthority(value: DockerExecutionAuthority) {
  if (value?.kind === 'CURRENT_USER_EXECUTION_AUTHORITY') return readCurrentUserExecution(value)
  return readProtectedDockerJointControllerAuthority(value as ProtectedDockerJointControllerAuthority)
}
export function assertDockerExecutionAuthority(value: DockerExecutionAuthority,
  binding: Partial<ProtectedDockerJointControllerAuthorityBinding>) {
  if (value?.kind !== 'CURRENT_USER_EXECUTION_AUTHORITY') {
    assertProtectedDockerJointControllerAuthority(value as ProtectedDockerJointControllerAuthority, binding); return
  }
  const state = readCurrentUserExecution(value)
  for (const [key, expected] of Object.entries(binding)) {
    need(Object.hasOwn(state, key) && state[key as keyof typeof state] === expected, 'USER_EXECUTION_BINDING_REJECTED')
  }
}
export function readDockerInstallationAuthority(value: DockerInstallationAuthority) {
  if (value?.kind === 'CURRENT_USER_INSTALLATION_AUTHORITY') return readCurrentUserInstallation(value)
  return readProtectedDockerJointInstallationAuthority(value as ProtectedDockerJointInstallationAuthority)
}
export function assertDockerInstallationAuthority(value: DockerInstallationAuthority) {
  if (value?.kind === 'CURRENT_USER_INSTALLATION_AUTHORITY') { readCurrentUserInstallation(value); return }
  assertProtectedDockerJointInstallationAuthority(value as ProtectedDockerJointInstallationAuthority)
}
