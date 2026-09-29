import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import type { AgentContext } from '../agent-context.js'
import {
  assertRuntimeInvocationIdentityMatchesAgentContext,
  runtimeInvocationIdentityFromAgentContext,
  type RuntimeInvocationIdentity,
} from '../context/index.js'

export const FILE_RESOURCE_POLICY = 'read_existing_file' as const

export type FileResourcePolicy = typeof FILE_RESOURCE_POLICY

export type FileResourceScopeInput = Readonly<{
  context: AgentContext
  policy_version: string
  resolution_base: string
  allowed_roots?: readonly string[]
  allowed_files?: readonly string[]
  scope_id?: string
}>

export type FileResourceScopeOwner = RuntimeInvocationIdentity

export type FileResourceAuthorization = Readonly<{
  allowed: true
  scope_id: string
  resource_id: string
  canonical_target: string
  execution_cwd: string
  execution_path: string
  matched: 'ROOT' | 'FILE'
}>

export type FileResourceDenialReason =
  | 'RESOURCE_OUTSIDE_SCOPE'
  | 'RESOURCE_TYPE_NOT_ALLOWED'

export type FileResourceAuthorizationDenied = Readonly<{
  allowed: false
  reason: FileResourceDenialReason
  scope_id?: string
  resource_id?: string
}>

export type FileResourceAuthorizationResult =
  | FileResourceAuthorization
  | FileResourceAuthorizationDenied

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
const TRAVERSAL_SEPARATOR_PATTERN = /[\\/]/
const SAFE_FILESYSTEM_ERROR_CODES = new Set([
  'EACCES',
  'EBUSY',
  'ELOOP',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
])

function safeFilesystemCode(error: unknown): string {
  if (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof error.code === 'string'
    && SAFE_FILESYSTEM_ERROR_CODES.has(error.code)
  ) {
    return error.code
  }
  return 'FILESYSTEM_ERROR'
}

function opaqueId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

function assertSafePathString(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.trim().length === 0
    || CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw new TypeError(`${label} is not a valid path`)
  }
}

export function validateReadFilePath(value: unknown): string {
  assertSafePathString(value, 'read_file.path')
  return value
}

function hasTraversalComponent(value: string): boolean {
  return value
    .split(TRAVERSAL_SEPARATOR_PATTERN)
    .some(component => component === '..')
}

function hasUnsupportedWindowsSyntax(value: string): boolean {
  if (process.platform !== 'win32') return false

  // UNC, device and extended-length namespaces are intentionally outside this
  // small local-file contract. A leading single backslash is drive-rooted but
  // drive-unspecified, and a drive-relative path has no stable base.
  if (value.startsWith('\\\\') || value.startsWith('\\')) return true
  if (/^[A-Za-z]:[^\\/]/.test(value)) return true

  const withoutDrive = /^[A-Za-z]:/.test(value) ? value.slice(2) : value
  return withoutDrive.includes(':')
}

function pathParts(value: string): { root: string; parts: readonly string[] } {
  const normalized = path.normalize(value)
  const parsed = path.parse(normalized)
  return {
    root: parsed.root,
    parts: normalized
      .slice(parsed.root.length)
      .split(/[\\/]+/)
      .filter(Boolean),
  }
}

function sameRoot(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toUpperCase() === right.toUpperCase()
    : left === right
}

function exactComponentPrefix(
  parent: string,
  child: string,
): boolean {
  const parentParts = pathParts(parent)
  const childParts = pathParts(child)
  if (!sameRoot(parentParts.root, childParts.root)) return false
  if (childParts.parts.length < parentParts.parts.length) return false
  return parentParts.parts.every((part, index) => childParts.parts[index] === part)
}

/**
 * Canonical, separator-aware containment. path.relative is the primary
 * boundary check; exact component comparison prevents a case-folded Windows
 * relative result from broadening a case-sensitive directory boundary.
 */
export function isCanonicalPathWithin(root: string, target: string): boolean {
  const normalizedRoot = path.normalize(root)
  const normalizedTarget = path.normalize(target)
  const relative = path.relative(normalizedRoot, normalizedTarget)
  if (
    relative !== ''
    && (
      path.isAbsolute(relative)
      || relative === '..'
      || relative.startsWith(`..${path.sep}`)
    )
  ) {
    return false
  }
  return exactComponentPrefix(normalizedRoot, normalizedTarget)
}

function sameCanonicalPath(left: string, right: string): boolean {
  return isCanonicalPathWithin(left, right) && isCanonicalPathWithin(right, left)
}

function requireAbsoluteScopePath(value: unknown, label: string): string {
  assertSafePathString(value, label)
  if (hasUnsupportedWindowsSyntax(value) || !path.isAbsolute(value)) {
    throw new TypeError(`${label} must be an absolute local path`)
  }
  return path.resolve(value)
}

async function canonicalizeExistingPath(
  value: unknown,
  label: string,
  expected: 'directory' | 'file',
): Promise<string> {
  const lexical = requireAbsoluteScopePath(value, label)
  let canonical: string
  try {
    canonical = await realpath(lexical)
    const information = await stat(canonical)
    const valid = expected === 'directory'
      ? information.isDirectory()
      : information.isFile()
    if (!valid) throw new Error('unexpected filesystem type')
  } catch (error) {
    throw new FileResourceScopeConfigurationError(
      safeFilesystemCode(error),
    )
  }
  return path.normalize(canonical)
}

export class FileResourceScopeConfigurationError extends Error {
  readonly code = 'FILE_RESOURCE_SCOPE_INVALID' as const
  readonly filesystem_code: string

  constructor(filesystemCode: string) {
    super(`File resource scope configuration is invalid: ${filesystemCode}`)
    this.name = 'FileResourceScopeConfigurationError'
    this.filesystem_code = filesystemCode
  }
}

export class FileResourceAccessError extends Error {
  readonly code = 'FILE_RESOURCE_ACCESS_FAILED' as const
  readonly execution_state = 'FAILED' as const
  readonly retryable = false as const
  readonly filesystem_code: string

  constructor(filesystemCode: string) {
    super(`File resource access failed: ${filesystemCode}`)
    this.name = 'FileResourceAccessError'
    this.filesystem_code = filesystemCode
  }
}

export class FileResourceScope {
  readonly owner: FileResourceScopeOwner
  readonly policy_version: string
  readonly scope_id: string
  readonly resolution_base: string
  readonly allowed_roots: readonly string[]
  readonly allowed_files: readonly string[]

  private constructor(input: {
    owner: FileResourceScopeOwner
    policy_version: string
    scope_id: string
    resolution_base: string
    allowed_roots: readonly string[]
    allowed_files: readonly string[]
  }) {
    this.owner = Object.freeze({ ...input.owner })
    this.policy_version = input.policy_version
    this.scope_id = input.scope_id
    this.resolution_base = input.resolution_base
    this.allowed_roots = Object.freeze([...input.allowed_roots])
    this.allowed_files = Object.freeze([...input.allowed_files])
    Object.freeze(this)
  }

  static async create(input: FileResourceScopeInput): Promise<FileResourceScope> {
    const owner = runtimeInvocationIdentityFromAgentContext(input.context)
    assertSafePathString(input.policy_version, 'FileResourceScope.policy_version')
    if (input.policy_version.length > 128) {
      throw new TypeError('FileResourceScope.policy_version is too long')
    }

    const resolutionBase = await canonicalizeExistingPath(
      input.resolution_base,
      'FileResourceScope.resolution_base',
      'directory',
    )
    const roots = await Promise.all(
      (input.allowed_roots ?? []).map((value, index) => canonicalizeExistingPath(
        value,
        `FileResourceScope.allowed_roots[${index}]`,
        'directory',
      )),
    )
    const files = await Promise.all(
      (input.allowed_files ?? []).map((value, index) => canonicalizeExistingPath(
        value,
        `FileResourceScope.allowed_files[${index}]`,
        'file',
      )),
    )
    const scopeId = input.scope_id ?? opaqueId('file-scope')
    assertSafePathString(scopeId, 'FileResourceScope.scope_id')
    if (scopeId.length > 128) {
      throw new TypeError('FileResourceScope.scope_id is too long')
    }

    return new FileResourceScope({
      owner,
      policy_version: input.policy_version,
      scope_id: scopeId,
      resolution_base: resolutionBase,
      allowed_roots: [...new Set(roots)].sort(),
      allowed_files: [...new Set(files)].sort(),
    })
  }

  assertOwner(context: AgentContext): void {
    assertRuntimeInvocationIdentityMatchesAgentContext(this.owner, context)
  }

  async authorize(requestedPath: string): Promise<FileResourceAuthorizationResult> {
    assertSafePathString(requestedPath, 'read_file.path')
    if (hasUnsupportedWindowsSyntax(requestedPath)) {
      throw new TypeError('read_file.path uses an unsupported local path form')
    }

    const resourceId = opaqueId('resource')
    if (hasTraversalComponent(requestedPath)) {
      return Object.freeze({
        allowed: false,
        reason: 'RESOURCE_OUTSIDE_SCOPE',
        scope_id: this.scope_id,
        resource_id: resourceId,
      })
    }

    const lexicalTarget = path.resolve(
      this.resolution_base,
      requestedPath,
    )
    const lexicalFileMatch = this.allowed_files.some(file =>
      sameCanonicalPath(file, lexicalTarget),
    )
    const lexicalRootMatch = this.allowed_roots.find(root =>
      isCanonicalPathWithin(root, lexicalTarget),
    )
    if (!lexicalFileMatch && lexicalRootMatch === undefined) {
      return Object.freeze({
        allowed: false,
        reason: 'RESOURCE_OUTSIDE_SCOPE',
        scope_id: this.scope_id,
        resource_id: resourceId,
      })
    }

    let canonicalTarget: string
    try {
      canonicalTarget = path.normalize(await realpath(lexicalTarget))
    } catch (error) {
      throw new FileResourceAccessError(safeFilesystemCode(error))
    }

    let information: Awaited<ReturnType<typeof stat>>
    try {
      information = await stat(canonicalTarget)
    } catch (error) {
      throw new FileResourceAccessError(safeFilesystemCode(error))
    }
    if (!information.isFile()) {
      return Object.freeze({
        allowed: false,
        reason: 'RESOURCE_TYPE_NOT_ALLOWED',
        scope_id: this.scope_id,
        resource_id: resourceId,
      })
    }

    const exactFileMatch = this.allowed_files.some(file =>
      sameCanonicalPath(file, canonicalTarget),
    )
    const rootMatch = this.allowed_roots
      .filter(root => isCanonicalPathWithin(root, canonicalTarget))
      .sort((left, right) => pathParts(right).parts.length - pathParts(left).parts.length)[0]

    if (!exactFileMatch && rootMatch === undefined) {
      return Object.freeze({
        allowed: false,
        reason: 'RESOURCE_OUTSIDE_SCOPE',
        scope_id: this.scope_id,
        resource_id: resourceId,
      })
    }

    const matched = exactFileMatch ? 'FILE' : 'ROOT'
    const executionCwd = matched === 'FILE'
      ? path.dirname(canonicalTarget)
      : rootMatch as string
    const executionPath = matched === 'FILE'
      ? path.basename(canonicalTarget)
      : path.relative(executionCwd, canonicalTarget)

    return Object.freeze({
      allowed: true,
      scope_id: this.scope_id,
      resource_id: resourceId,
      canonical_target: canonicalTarget,
      execution_cwd: executionCwd,
      execution_path: executionPath,
      matched,
    })
  }
}

export function isReadExistingFileTool(
  definition: { resource_policy?: FileResourcePolicy },
): boolean {
  return definition.resource_policy === FILE_RESOURCE_POLICY
}

export function sanitizeFileToolResult<T extends { ok: boolean; output: string }>(
  result: T,
): T {
  if (result.ok) return result
  return {
    ...result,
    output: 'FILE_RESOURCE_EXECUTION_FAILED',
  }
}
