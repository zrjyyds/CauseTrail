import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isEnoentError } from './utils/errors.js'

export type SkillSummary = {
  name: string
  description: string
  path: string
  source: 'project' | 'user' | 'compat_project' | 'compat_user'
}

export type LoadedSkill = SkillSummary & {
  content: string
}

type SkillSourceRoot = {
  root: string
  source: SkillSummary['source']
}

type SkillDiscoveryOptions = {
  homeDir?: string
}

type SkillScope = 'user' | 'project'

function parseFrontmatter(markdown: string): {
  metadata: Record<string, string>
  body: string
} {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== '---') {
    return { metadata: {}, body: normalized }
  }

  const closingIndex = lines.findIndex((line, index) =>
    index > 0 && line.trim() === '---',
  )
  if (closingIndex === -1) {
    return { metadata: {}, body: normalized }
  }

  const metadata: Record<string, string> = {}
  for (const line of lines.slice(1, closingIndex)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed)
    if (!match) {
      continue
    }
    metadata[match[1]] = match[2].replace(/^['"]|['"]$/g, '').trim()
  }

  return {
    metadata,
    body: lines.slice(closingIndex + 1).join('\n'),
  }
}

function extractMarkdownDescription(markdown: string): string | null {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const paragraphs = normalized
    .split('\n\n')
    .map(block => block.trim())
    .filter(Boolean)

  for (const block of paragraphs) {
    if (block.startsWith('#')) {
      continue
    }

    const line = block
      .split('\n')
      .map(part => part.trim())
      .find(part => part.length > 0 && !part.startsWith('#'))

    if (line) {
      return line.replace(/`/g, '')
    }
  }

  return null
}

function extractDescription(markdown: string): string {
  const parsed = parseFrontmatter(markdown)
  return parsed.metadata.description ||
    extractMarkdownDescription(parsed.body) ||
    'No description provided.'
}

function getSkillRoots(
  cwd: string,
  options: SkillDiscoveryOptions = {},
): SkillSourceRoot[] {
  const homeDir = options.homeDir ?? os.homedir()
  return [
    {
      root: path.join(cwd, '.mini-code', 'skills'),
      source: 'project',
    },
    {
      root: path.join(cwd, '.claude', 'skills'),
      source: 'compat_project',
    },
    {
      root: path.join(homeDir, '.mini-code', 'skills'),
      source: 'user',
    },
    {
      root: path.join(homeDir, '.claude', 'skills'),
      source: 'compat_user',
    },
  ]
}

function getManagedSkillRoot(scope: SkillScope, cwd: string): string {
  return scope === 'project'
    ? path.join(cwd, '.mini-code', 'skills')
    : path.join(os.homedir(), '.mini-code', 'skills')
}

function normalizeForPathCompare(input: string): string {
  const resolved = path.resolve(input)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = normalizeForPathCompare(parent)
  const normalizedChild = normalizeForPathCompare(child)
  if (normalizedChild === normalizedParent) return true
  const parentWithSeparator = normalizedParent.endsWith(path.sep)
    ? normalizedParent
    : `${normalizedParent}${path.sep}`
  return normalizedChild.startsWith(parentWithSeparator)
}

function normalizeSkillName(name: string): string | null {
  const normalized = name.trim()
  if (!normalized || normalized === '.' || normalized === '..') return null
  if (normalized.includes('\0')) return null
  if (path.isAbsolute(normalized)) return null
  if (normalized.includes('/') || normalized.includes('\\')) return null
  return normalized
}

async function tryReadSkillFile(root: string, skillName: string): Promise<{
  path: string
  content: string
} | null> {
  const realRoot = await realpath(root)
  const skillPath = path.join(realRoot, skillName, 'SKILL.md')
  const realSkillPath = await realpath(skillPath)
  if (!isPathInside(realRoot, realSkillPath)) {
    return null
  }
  return {
    path: path.normalize(skillPath),
    content: await readFile(realSkillPath, 'utf8'),
  }
}

async function listSkillDirs(root: SkillSourceRoot): Promise<LoadedSkill[]> {
  try {
    const realRoot = await realpath(root.root)
    const entries = await readdir(realRoot, { withFileTypes: true })
    const results: LoadedSkill[] = []

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) {
        continue
      }

      try {
        const loaded = await tryReadSkillFile(realRoot, entry.name)
        if (!loaded) continue
        results.push({
          name: entry.name,
          description: extractDescription(loaded.content),
          path: loaded.path,
          source: root.source,
          content: loaded.content,
        })
      } catch {
        // Ignore malformed or missing skills.
      }
    }

    return results
  } catch {
    return []
  }
}

export async function discoverSkills(
  cwd: string,
  options: SkillDiscoveryOptions = {},
): Promise<SkillSummary[]> {
  const byName = new Map<string, LoadedSkill>()

  for (const root of getSkillRoots(cwd, options)) {
    const skills = await listSkillDirs(root)
    for (const skill of skills) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, skill)
      }
    }
  }

  return [...byName.values()].map(skill => ({
    name: skill.name,
    description: skill.description,
    path: skill.path,
    source: skill.source,
  }))
}

export async function loadSkill(
  cwd: string,
  name: string,
  options: SkillDiscoveryOptions = {},
): Promise<LoadedSkill | null> {
  const normalizedName = normalizeSkillName(name)
  if (!normalizedName) {
    return null
  }

  for (const root of getSkillRoots(cwd, options)) {
    try {
      const loaded = await tryReadSkillFile(root.root, normalizedName)
      if (!loaded) continue
      return {
        name: normalizedName,
        description: extractDescription(loaded.content),
        path: loaded.path,
        source: root.source,
        content: loaded.content,
      }
    } catch {
      // Keep searching lower-priority roots.
    }
  }

  return null
}

export async function installSkill(args: {
  cwd: string
  sourcePath: string
  name?: string
  scope?: SkillScope
}): Promise<{ name: string; targetPath: string }> {
  const scope = args.scope ?? 'user'
  const statPath = path.resolve(args.cwd, args.sourcePath)
  let content: string
  let inferredName: string

  try {
    const entries = await readdir(statPath, { withFileTypes: true })
    const skillFile = entries.find(entry => entry.isFile() && entry.name === 'SKILL.md')
    if (!skillFile) {
      throw new Error(`No SKILL.md found in ${statPath}`)
    }
    content = await readFile(path.join(statPath, 'SKILL.md'), 'utf8')
    inferredName = path.basename(statPath)
  } catch (error) {
    const filePath = statPath.endsWith('SKILL.md') ? statPath : path.join(statPath, 'SKILL.md')
    try {
      content = await readFile(filePath, 'utf8')
      inferredName = path.basename(path.dirname(filePath))
    } catch {
      throw error
    }
  }

  const skillName = (args.name ?? inferredName).trim()
  if (!skillName) {
    throw new Error('Skill name cannot be empty.')
  }

  const targetRoot = getManagedSkillRoot(scope, args.cwd)
  const targetDir = path.join(targetRoot, skillName)
  const targetPath = path.join(targetDir, 'SKILL.md')
  await mkdir(targetDir, { recursive: true })
  await writeFile(targetPath, content, 'utf8')

  return {
    name: skillName,
    targetPath,
  }
}

export async function removeManagedSkill(args: {
  cwd: string
  name: string
  scope?: SkillScope
}): Promise<{ removed: boolean; targetPath: string }> {
  const scope = args.scope ?? 'user'
  const targetPath = path.join(getManagedSkillRoot(scope, args.cwd), args.name)
  try {
    await rm(targetPath, { recursive: true, force: false })
    return { removed: true, targetPath }
  } catch (error) {
    if (isEnoentError(error)) {
      return { removed: false, targetPath }
    }
    throw error
  }
}
