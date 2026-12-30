/**
 * DSH 0.4 slash commands (`/remember`, `/recall`, `/memory`) backed by Noema.
 * Registered optionally through `ctx.inject(['commands'], ...)` with pure
 * structural typing so older DSH hosts without `ctx.commands` remain unaffected.
 * @module @zseven-w/dsh-noema/commands
 */
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { NoemaServerManager } from './server-manager.js'
import type { NoemaMemorySettings } from './settings.js'

interface StructuralCommandInvocation {
  rawInput?: string
  signal?: AbortSignal
  agent?: {
    session?: {
      header?: {
        cwd?: string
      }
    }
  }
}

interface StructuralCommandDefinition {
  name: string
  description: string
  input?: { hint?: string }
  handler: (invocation: StructuralCommandInvocation) => Promise<{ text: string }>
}

interface StructuralCommandsContext {
  commands?: {
    register?(definition: StructuralCommandDefinition): () => void
  }
  effect?(factory: () => void | (() => void), label?: string): () => void
}

/** Derive a stable `workspace:<name>` tag from a session workspace path. */
export function workspaceTagFromCwd(cwd: string | undefined): string | undefined {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  const name = basename(cwd.trim()).toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return name === '' ? undefined : 'workspace:' + name
}

/** Render a Noema catalog or recall response as clean shareable Markdown. */
export function formatNoemaExportMarkdown(
  body: string,
  meta: { query?: string; workspace?: string; exportedAt?: string } = {},
): string {
  const header = [
    '# Noema Durable Memory Export',
    '',
    `- Exported: ${meta.exportedAt ?? new Date().toISOString()}`,
    ...(meta.workspace ? [`- Workspace: \`${meta.workspace}\``] : []),
    ...(meta.query ? [`- Query filter: \`${meta.query}\``] : []),
    '',
    '---',
    '',
  ].join('\n')
  return header + body.trim() + '\n'
}

/** Register `/remember`, `/recall`, and `/memory` when `ctx.commands` exists. */
export function registerNoemaCommands(
  ctx: Context,
  manager: NoemaServerManager,
  resolveConfig: () => NoemaMemorySettings,
): () => void {
  const injectFn = (ctx as unknown as {
    inject?: (names: readonly string[], cb: (child: StructuralCommandsContext) => void) => { dispose?(): void } | (() => void)
  }).inject
  if (typeof injectFn !== 'function') return () => {}

  const fiberOrDisposer = injectFn.call(ctx, ['commands'], (cmdCtx) => {
    const commands = cmdCtx?.commands
    if (!commands || typeof commands.register !== 'function') return

    const ensureEnabled = (): NoemaMemorySettings => {
      const cfg = resolveConfig()
      if (!cfg.enabled) {
        throw new Error('Noema memory is disabled. Enable it under Settings → Noema Memory.')
      }
      return cfg
    }

    const defs: StructuralCommandDefinition[] = [
      {
        name: 'remember',
        description: 'Save a durable fact, decision, or preference straight into Noema long-term memory.',
        input: { hint: '<fact to remember>' },
        async handler(invocation) {
          const cfg = ensureEnabled()
          const text = (invocation.rawInput ?? '').trim()
          if (text === '') {
            return { text: 'Usage: `/remember <fact, decision, constraint, or preference>`' }
          }
          const cwd = invocation.agent?.session?.header?.cwd
          const wsTag = workspaceTagFromCwd(cwd)
          const res = await manager.call('noema_remember', {
            text,
            accept: cfg.acceptByDefault,
            ...(wsTag === undefined ? {} : { tags: [wsTag] }),
          }, { signal: invocation.signal })
          return {
            text: `Saved to Noema${wsTag ? ` (${wsTag})` : ''}:\n\n${res.text}`,
          }
        },
      },
      {
        name: 'recall',
        description: 'Query Noema long-term memory directly without spending a model turn.',
        input: { hint: '<query>' },
        async handler(invocation) {
          const cfg = ensureEnabled()
          const query = (invocation.rawInput ?? '').trim()
          if (query === '') {
            return { text: 'Usage: `/recall <query>`' }
          }
          const res = await manager.call('noema_recall', {
            query,
            budget_tokens: cfg.recallBudgetTokens,
          }, { signal: invocation.signal })
          return { text: res.text || 'No matching memories found.' }
        },
      },
      {
        name: 'memory',
        description: 'Inspect Noema status, view the memory catalog, or export memories to Markdown (`status | catalog | export [path]`).',
        input: { hint: 'status | catalog | export [path]' },
        async handler(invocation) {
          ensureEnabled()
          const raw = (invocation.rawInput ?? '').trim()
          const [sub = 'status', ...rest] = raw === '' ? ['status'] : raw.split(/\s+/u)
          if (sub === 'catalog') {
            const res = await manager.call('noema_catalog', {}, { signal: invocation.signal })
            return { text: res.text || 'Noema catalog is empty.' }
          }
          if (sub === 'export') {
            const res = await manager.call('noema_catalog', {}, { signal: invocation.signal })
            const cwd = invocation.agent?.session?.header?.cwd
            const markdown = formatNoemaExportMarkdown(res.text, {
              ...(cwd ? { workspace: cwd } : {}),
            })
            const targetArg = rest.join(' ').trim()
            if (targetArg !== '') {
              const outPath = isAbsolute(targetArg) ? targetArg : resolve(cwd ?? process.cwd(), targetArg)
              await writeFile(outPath, markdown, 'utf8')
              return { text: `Exported Noema memory catalog to \`${outPath}\` (${Buffer.byteLength(markdown)} bytes).` }
            }
            return { text: markdown }
          }
          const status = await manager.status()
          const serverStatus = await manager.call('noema_status', {}, { signal: invocation.signal }).catch(() => undefined)
          return {
            text: JSON.stringify({
              ...status,
              ...(serverStatus ? { server: serverStatus.text } : {}),
            }, null, 2),
          }
        },
      },
    ]

    for (const def of defs) {
      const reg = () => commands.register!(def)
      if (typeof cmdCtx.effect === 'function') {
        cmdCtx.effect(reg, 'dsh-noema:/' + def.name)
      } else {
        reg()
      }
    }
  })

  return () => {
    if (typeof fiberOrDisposer === 'function') fiberOrDisposer()
    else fiberOrDisposer?.dispose?.()
  }
}
