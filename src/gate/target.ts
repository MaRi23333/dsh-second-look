import { lexicalResolve, pathContains } from '../evidence/path-inspect.ts'
import type { ExecLike } from './index.ts'

export interface ExecutionTarget {
  readonly key: string
  readonly cwd: string | undefined
  readonly gap?: string
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function field(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** Never use the invoking session's local files as evidence for another machine or a terminal of unknown location. */
export function executionTarget(exec: ExecLike, root: string | undefined, selectedHost: unknown, terminals: unknown,
  definition = exec.definition ?? exec.schema): ExecutionTarget {
  const args = record(exec.arguments)
  const parent = record(exec.parent)
  const explicit = record(definition).host === 'explicit' || exec.name === 'change_host' || args.host !== undefined
  const host = exec.host ?? parent.host ?? selectedHost
  const terminal = exec.name === 'terminal_send'
  const shell = exec.name === 'pwsh' || exec.name === 'bash'
  const id = field(record(host).id)
  const requested = explicit ? field(args.host) : undefined
  const directory = explicit ? field(args.directory) ?? field(args.cwd) ?? field(args.workdir) : field(record(host).cwd)
  const result = (cwd: string | undefined, gap?: string): ExecutionTarget => ({
    key: JSON.stringify([root, id, field(record(host).cwd), field(record(parent.host).id),
      field(record(parent.host).cwd), requested, terminal && args.sessionId, cwd, gap]),
    cwd, ...(gap ? { gap } : {}),
  })
  if (explicit || host !== undefined) {
    return result(directory, explicit
      ? 'explicit execution host ' + JSON.stringify(requested ?? '(unverified)') + ' — local files cannot verify this target'
      : 'non-local host ' + JSON.stringify(id ?? '(unverified)') + ' — local files cannot verify this target')
  }
  if (!root) return result(undefined, 'execution directory unavailable')
  // The persistent pwsh/bash providers take only command. Their live shell
  // may have changed directory and does not expose its cwd in rc.3.
  // Legacy global declarations can omit workdir for one-shot tools too.
  const output = (definition as { output?: { schema?: { type?: string } } } | undefined)?.output
  if (shell && definition && (exec.definition || exec.schema || output?.schema?.type === 'string')
    && !Object.hasOwn(record(definition.parameters?.properties), 'workdir')) {
    return result(undefined, 'persistent terminal current directory unavailable')
  }
  let dir = shell ? field(args.workdir) : exec.name === 'terminal_open' ? field(args.cwd) : undefined
  if (terminal) {
    const service = terminals as { list?(agent: unknown): readonly unknown[] } | undefined
    try {
      const session = field(args.sessionId) && service?.list?.(exec.agent)?.find(item => record(item).sessionId === args.sessionId)
      dir = field(record(session).currentCwd) ?? field(record(session).cwd)
    } catch { dir = undefined }
    if (!dir || !/^(?:[a-z]:[\\/]|\/)/iu.test(dir)) return result(undefined, 'persistent terminal current directory unavailable')
  }
  if (!dir) return result(root)
  const cwd = lexicalResolve(root, dir)
  if (/^(?:\\|~|[a-z]:(?![\\/]))/iu.test(dir) || !pathContains(root, cwd)) {
    return result(dir, 'execution directory outside verified workspace')
  }
  return result(cwd)
}
