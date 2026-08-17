import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAcceptanceWorkspace } from '../src/evaluation/acceptance-workspace.js'
import { discoverSkills, loadSkill } from '../src/skills.js'

function makeTempDir(prefix = 'minicode-skills-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeSkill(root: string, name: string, content: string): string {
  const skillDir = path.join(root, name)
  fs.mkdirSync(skillDir, { recursive: true })
  const skillPath = path.join(skillDir, 'SKILL.md')
  fs.writeFileSync(skillPath, content, 'utf8')
  return skillPath
}

function projectRoot(cwd: string): string {
  return path.join(cwd, '.mini-code', 'skills')
}

function compatProjectRoot(cwd: string): string {
  return path.join(cwd, '.claude', 'skills')
}

function userRoot(homeDir: string): string {
  return path.join(homeDir, '.mini-code', 'skills')
}

function compatUserRoot(homeDir: string): string {
  return path.join(homeDir, '.claude', 'skills')
}

describe('skill discovery', () => {
  test('discovers a project skill and reads frontmatter description', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'verify', [
        '---',
        'name: verify',
        'description: Verify the project.',
        '---',
        '',
        '# Verify',
        '',
        'Full skill body.',
        '',
      ].join('\n'))

      const skills = await discoverSkills(cwd, { homeDir })
      assert.equal(skills.length, 1)
      assert.equal(skills[0]?.name, 'verify')
      assert.equal(skills[0]?.description, 'Verify the project.')
      assert.equal(skills[0]?.source, 'project')
      assert.ok(!('content' in skills[0]!))

      const loaded = await loadSkill(cwd, 'verify', { homeDir })
      assert.equal(loaded?.content.includes('Full skill body.'), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('sorts skills by name within one root', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'zeta', '# Zeta\n\nZ skill')
      writeSkill(projectRoot(cwd), 'alpha', '# Alpha\n\nA skill')

      const skills = await discoverSkills(cwd, { homeDir })
      assert.deepEqual(skills.map(skill => skill.name), ['alpha', 'zeta'])
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('uses deterministic project-over-global priority for duplicate names', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(userRoot(homeDir), 'dupe', '# User\n\nUser copy')
      writeSkill(projectRoot(cwd), 'dupe', '# Project\n\nProject copy')

      const skills = await discoverSkills(cwd, { homeDir })
      assert.equal(skills.length, 1)
      assert.equal(skills[0]?.source, 'project')
      assert.equal((await loadSkill(cwd, 'dupe', { homeDir }))?.content.includes('Project copy'), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('uses project compatibility skills before global skills', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(userRoot(homeDir), 'dupe', '# User\n\nUser copy')
      writeSkill(compatProjectRoot(cwd), 'dupe', '# Compat Project\n\nCompat project copy')

      const skill = await loadSkill(cwd, 'dupe', { homeDir })
      assert.equal(skill?.source, 'compat_project')
      assert.equal(skill?.content.includes('Compat project copy'), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('does not recursively discover nested skills', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(path.join(projectRoot(cwd), 'group'), 'nested', '# Nested\n\nHidden nested skill')

      const skills = await discoverSkills(cwd, { homeDir })
      assert.equal(skills.length, 0)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('keeps empty skills explainable', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'empty', '')

      const skills = await discoverSkills(cwd, { homeDir })
      assert.equal(skills[0]?.name, 'empty')
      assert.equal(skills[0]?.description, 'No description provided.')
      assert.equal((await loadSkill(cwd, 'empty', { homeDir }))?.content, '')
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('ignores invalid frontmatter lines and falls back to markdown body', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'invalid-meta', [
        '---',
        'not valid metadata',
        '---',
        '',
        '# Invalid',
        '',
        'Body description wins.',
        '',
      ].join('\n'))

      const skills = await discoverSkills(cwd, { homeDir })
      assert.equal(skills[0]?.description, 'Body description wins.')
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('ignores a non-file SKILL.md without failing discovery', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      fs.mkdirSync(path.join(projectRoot(cwd), 'bad', 'SKILL.md'), { recursive: true })

      const skills = await discoverSkills(cwd, { homeDir })
      assert.deepEqual(skills, [])
      assert.equal(await loadSkill(cwd, 'bad', { homeDir }), null)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('uses the current cwd as the project skill root', async () => {
    const root = makeTempDir()
    const child = path.join(root, 'packages', 'app')
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(root), 'root-only', '# Root\n\nRoot skill')
      writeSkill(projectRoot(child), 'child-only', '# Child\n\nChild skill')

      const skills = await discoverSkills(child, { homeDir })
      assert.deepEqual(skills.map(skill => skill.name), ['child-only'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('rejects traversal, nested, and Windows absolute skill names', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'safe', '# Safe\n\nSafe skill')

      assert.equal(await loadSkill(cwd, '../safe', { homeDir }), null)
      assert.equal(await loadSkill(cwd, '..\\safe', { homeDir }), null)
      assert.equal(await loadSkill(cwd, path.win32.join('C:\\', 'tmp', 'safe'), { homeDir }), null)
      assert.equal((await loadSkill(cwd, 'safe', { homeDir }))?.name, 'safe')
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('discovers all configured roots without reading unrelated directories', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      writeSkill(projectRoot(cwd), 'project', '# Project\n\nProject skill')
      writeSkill(compatProjectRoot(cwd), 'compat-project', '# Compat Project\n\nCompat project skill')
      writeSkill(userRoot(homeDir), 'user', '# User\n\nUser skill')
      writeSkill(compatUserRoot(homeDir), 'compat-user', '# Compat User\n\nCompat user skill')

      const skills = await discoverSkills(cwd, { homeDir })
      assert.deepEqual(skills.map(skill => `${skill.name}:${skill.source}`), [
        'project:project',
        'compat-project:compat_project',
        'user:user',
        'compat-user:compat_user',
      ])
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('acceptance workspace exposes project-verification as a managed project skill', async () => {
    const cwd = makeTempDir()
    const homeDir = makeTempDir('minicode-skills-home-')
    try {
      const workspace = await createAcceptanceWorkspace(path.join(cwd, 'acceptance-workspace'))

      const skills = await discoverSkills(workspace, { homeDir })
      assert.equal(skills.some(skill => skill.name === 'project-verification'), true)

      const loaded = await loadSkill(workspace, 'project-verification', { homeDir })
      assert.equal(loaded?.source, 'project')
      assert.equal(loaded?.content.includes('Write the verification report under the outputs directory.'), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })
})
