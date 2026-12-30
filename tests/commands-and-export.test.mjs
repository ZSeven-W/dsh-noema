import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  createNoemaTools,
  NOEMA_MEMORY_SETTINGS_DEFAULTS,
  registerNoemaCommands,
  workspaceTagFromCwd,
} from '../lib/index.js'

test('workspaceTagFromCwd normalizes directory basename and default recall budget is 2400', () => {
  assert.equal(workspaceTagFromCwd('/Users/fini/workspace/DSH Plugins'), 'workspace:dsh-plugins')
  assert.equal(workspaceTagFromCwd(''), undefined)
  assert.equal(NOEMA_MEMORY_SETTINGS_DEFAULTS.recallBudgetTokens, 2400)
})

test('noema_remember auto-tags workspace and noema_export writes shareable Markdown', async () => {
  const calls = []
  const fakeManager = {
    async call(tool, args) {
      calls.push({ tool, args })
      if (tool === 'noema_catalog') return { text: '## Decisions\n- Always use pnpm' }
      return { text: JSON.stringify({ stored: true }) }
    },
    async status() {
      return { running: true, command: 'bundled' }
    },
  }

  const tools = createNoemaTools(fakeManager, () => NOEMA_MEMORY_SETTINGS_DEFAULTS)
  const remember = tools.find((t) => t.name === 'noema_remember')
  const exportTool = tools.find((t) => t.name === 'noema_export')
  assert.ok(remember)
  assert.ok(exportTool)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-noema-export-'))
  try {
    await remember.execute(
      { text: 'Use pnpm for builds' },
      { agent: { session: { header: { cwd: '/tmp/My Repo' } } } },
    )
    assert.deepEqual(calls[0].args.tags, ['workspace:my-repo'])

    const outPath = join(dir, 'MEMORY.md')
    const exported = await exportTool.execute(
      { output_path: outPath },
      { agent: { session: { header: { cwd: dir } } } },
    )
    assert.match(exported.text, /"exported": true/)
    const content = readFileSync(outPath, 'utf8')
    assert.match(content, /^# Noema Durable Memory Export/)
    assert.match(content, /Always use pnpm/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerNoemaCommands registers /remember, /recall, and /memory on DSH 0.4 commands service', async () => {
  const registered = new Map()
  const calls = []
  const fakeManager = {
    async call(tool, args) {
      calls.push({ tool, args })
      if (tool === 'noema_recall') return { text: 'Recalled: pnpm builds' }
      if (tool === 'noema_catalog') return { text: 'Catalog entries' }
      return { text: 'ok' }
    },
    async status() {
      return { running: true, command: 'bundled' }
    },
  }
  const fakeCtx = {
    inject(names, cb) {
      if (names.includes('commands')) {
        cb({
          commands: {
            register(def) {
              registered.set(def.name, def)
              return () => { registered.delete(def.name) }
            },
          },
          effect(fn) { return fn() },
        })
      }
      return { dispose() { registered.clear() } }
    },
  }

  const dispose = registerNoemaCommands(fakeCtx, fakeManager, () => NOEMA_MEMORY_SETTINGS_DEFAULTS)
  assert.deepEqual([...registered.keys()].sort(), ['memory', 'recall', 'remember'])

  const r1 = await registered.get('remember').handler({
    rawInput: 'Prefer strict TypeScript',
    agent: { session: { header: { cwd: '/work/demo-app' } } },
  })
  assert.match(r1.text, /workspace:demo-app/)
  assert.equal(calls[0].tool, 'noema_remember')

  const r2 = await registered.get('recall').handler({ rawInput: 'TypeScript' })
  assert.match(r2.text, /Recalled: pnpm builds/)

  const r3 = await registered.get('memory').handler({ rawInput: 'export' })
  assert.match(r3.text, /# Noema Durable Memory Export/)

  dispose()
  assert.equal(registered.size, 0)
})
