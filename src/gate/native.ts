import type { Context } from '@deepseek-ai/cordis'
import type { ToolDeclaration } from '../review-types.ts'
import type { ReviewTier } from '../tier.ts'
import type { ExecLike, ToolsSeam } from './index.ts'

// These contracts authorize only the classifier's fast path. All other calls
// retain normal behavioral review, including configured MCP effect mappings.
interface Contract {
  provider: string
  required: string[]
  optional?: string[]
  output?: string
}

const escalation = ['sandbox_permissions', 'justification']
const contracts = new Map<string, Contract>(Object.entries({
  read: { provider: 'fs', required: ['file_path'], optional: ['offset', 'limit'], output: 'lines' },
  read_image: { provider: 'fs', required: ['file_path'], output: 'image' },
  write: { provider: 'fs', required: ['file_path', 'content'], optional: escalation, output: 'after' },
  edit: { provider: 'fs', required: ['file_path', 'old_string', 'new_string'], optional: ['replace_all', ...escalation], output: 'after' },
  apply_patch: { provider: 'fs', required: ['input'], optional: escalation, output: 'affectedPaths' },
  grep: { provider: 'fs-search', required: ['pattern'], optional: ['path', 'include'], output: 'matches' },
  glob: { provider: 'fs-search', required: ['pattern'], optional: ['path'], output: 'paths' },
  str_replace_editor: { provider: 'str-replace-editor', required: ['command', 'path'], optional: ['file_text', 'insert_line', 'old_str', 'new_str', 'view_range', ...escalation] },
  todo_write: { provider: 'todo', required: ['todos'], output: 'todos' },
  get_goal: { provider: 'goal', required: [] },
  create_goal: { provider: 'goal', required: ['objective'], optional: ['max_goal_rounds'] },
  update_goal: { provider: 'goal', required: ['goal_id', 'revision', 'action'], optional: ['objective', 'max_goal_rounds', 'blocked_reason'] },
  skill: { provider: 'skill', required: ['name'], output: 'content' },
  list_agents: { provider: 'subagent-control', required: [], output: 'agents' },
  job_list: { provider: 'jobs', required: [] },
  job_output: { provider: 'jobs', required: ['job_id'], optional: ['wait', 'timeout_ms'], output: 'job' },
}))

export interface ToolRegistrationRecord {
  readonly definition: ToolDeclaration
  readonly moduleName?: string | undefined
  readonly fiber?: object | undefined
  readonly scopeKey?: object | undefined
}

interface PresetModuleInfo {
  readonly moduleName: string
  /** Legacy (0.2/0.3) composition inventory exposes the module fiber; 0.4 omits both fiber and disabled. */
  readonly fiber?: object | undefined
  readonly disabled?: boolean | undefined
  readonly baseUrl?: string | undefined
  readonly useHostBase?: boolean | undefined
}

interface Presets {
  composedPreset(ctx: unknown): string | undefined
  inspectCompositions(ctx: unknown): { id: string; modules: readonly PresetModuleInfo[] }[]
  acquireScope(id: string): Promise<{ key: object } & AsyncDisposable>
}

interface LoaderEntry {
  readonly options: { readonly name: string }
  readonly disabled?: boolean | undefined
  readonly fiber?: object | undefined
}

interface Loader {
  entries(): Iterable<LoaderEntry>
}

function isActiveFiber(fiber: unknown): boolean {
  if (fiber === null || typeof fiber !== 'object') return false
  const candidate = fiber as { state?: unknown; ctx?: unknown }
  let proven = false
  if ('state' in candidate && candidate.state !== undefined) {
    if (candidate.state !== 2 && candidate.state !== 'active') return false
    proven = true
  }
  const ctx = candidate.ctx
  const nested = ctx !== null && typeof ctx === 'object' ? (ctx as { fiber?: unknown }).fiber : undefined
  if (nested !== null && typeof nested === 'object') {
    const nestedRecord = nested as { state?: unknown; assertActive?: unknown }
    if ('state' in nestedRecord && nestedRecord.state !== undefined) {
      if (nestedRecord.state !== 2 && nestedRecord.state !== 'active') return false
      proven = true
    }
    if (typeof nestedRecord.assertActive === 'function') {
      try {
        nestedRecord.assertActive.call(nested)
        proven = true
      } catch {
        return false
      }
    }
  }
  return proven
}

function matchesContract(exec: ExecLike, declaration: ToolDeclaration, contract: Contract): boolean {
  const tool = declaration as ToolDeclaration & {
    name?: string; execute?: unknown; host?: string; origin?: unknown
    output?: { schema?: { properties?: Record<string, unknown> } }
  }
  if (tool.name !== exec.name || typeof tool.execute !== 'function' || tool.origin !== undefined
    || !tool.description.trim() || !tool.output?.schema) return false
  const fileTool = contract.provider === 'fs' || contract.provider === 'fs-search'
  if (tool.host !== undefined && tool.host !== (fileTool ? 'bound' : 'independent')) return false
  if (contract.output && !tool.output.schema.properties?.[contract.output]) return false
  const schema = tool.parameters as { type?: string; properties?: Record<string, { type?: string }>; required?: string[] }
  const fields = schema.properties
  if (schema.type !== 'object' || !fields || !exec.arguments || typeof exec.arguments !== 'object') return false
  const args = exec.arguments as Record<string, unknown>
  const allowed = [...contract.required, ...contract.optional ?? []]
  return Object.keys(fields).every(key => allowed.includes(key))
    && Object.keys(args).every(key => Object.hasOwn(fields, key))
    && contract.required.every(key => {
      const type = key === 'todos' ? 'array' : key === 'revision' ? 'number' : 'string'
      return schema.required?.includes(key) && fields[key]?.type === type
        && (type === 'array' ? Array.isArray(args[key]) : typeof args[key] === type)
    })
}

/**
 * Compare the dispatched object to its inherited registration, independently of the agent overlay.
 * When the host exposes per-registration provenance, both tiers verify it strictly. Without it,
 * the strict tier fails closed while the daily tier allows a documented fallback limited to
 * an active preset scope (or an active global loader provider on older hosts).
 */
export async function nativeExemption(
  ctx: Context,
  tools: ToolsSeam,
  exec: ExecLike,
  definition: ToolDeclaration | undefined,
  tier: ReviewTier = 'strict',
): Promise<boolean> {
  const contract = contracts.get(exec.name)
  if (!definition || !contract || !tools.get || exec.schema && !exec.definition) return false
  try {
    if (!matchesContract(exec, definition, contract) || tools.get(exec.name, exec.agent) !== definition) return false
    const getRegistration = tools.getRegistration
    const hasGetRegistration = typeof getRegistration === 'function'
    // 0.4 exposes getRegistration(name, scope?) alongside get(name, scope?).
    // Verify the agent-scope resolution directly too, so a root replacement or
    // proxy override cannot make get() report a different registration.
    if (hasGetRegistration && getRegistration.call(tools, exec.name, exec.agent) !== definition) return false
    const registrationOf = tools.registrationOf
    const hasRegistrationProvenance = typeof registrationOf === 'function'
    // Hosts without per-registration provenance cannot prove which module
    // registered the tool; the strict tier fails closed to normal review.
    if (!hasRegistrationProvenance && tier !== 'daily') return false
    const global = tools.get(exec.name)
    const globalReg = hasGetRegistration ? getRegistration.call(tools, exec.name) : undefined
    if (hasRegistrationProvenance && global && global !== definition) return false
    const moduleName = '@deepseek-ai/dsh-tool-' + contract.provider
    const presets = ctx.get('agentPresets') as Presets | undefined
    const agentCtx = (exec.agent as { ctx?: unknown } | undefined)?.ctx
    if (agentCtx && presets?.inspectCompositions) {
      if (!hasRegistrationProvenance) {
        // Daily tier without per-registration provenance: only a tool that
        // resolves from the active preset scope (never a global fallback)
        // backed by an enabled, active native module is exempt.
        // Legacy hosts without getRegistration keep the strict 0.1.7 baseline:
        // any same-named global registration forces normal review. On 0.4+
        // hosts exposing getRegistration(name, scope?), a preset may shadow a
        // same-named global registration only when both get() and
        // getRegistration() prove the dispatched definition comes from the
        // preset scope rather than falling back to the global layer.
        if (!hasGetRegistration) {
          if (global !== undefined) return false
        } else {
          if (global === definition || globalReg === definition) return false
        }
        const id = presets.composedPreset(agentCtx)
        if (!id) return false
        const modulePresent = presets.inspectCompositions(agentCtx).some(row =>
          row.id === id && row.modules.some(module => module.moduleName === moduleName
            && module.disabled !== true
            && (module.fiber === undefined || isActiveFiber(module.fiber))))
        if (!modulePresent) return false
        const lease = await presets.acquireScope(id)
        try {
          if (tools.get(exec.name, lease.key) !== definition) return false
          if (hasGetRegistration && getRegistration.call(tools, exec.name, lease.key) !== definition) return false
          return true
        } finally { await lease[Symbol.asyncDispose]() }
      }
      const id = presets.composedPreset(agentCtx)
      if (!id) return false
      const activeFibers: object[] = []
      let fiberlessActiveModule = false
      for (const row of presets.inspectCompositions(agentCtx)) {
        if (row.id !== id) continue
        for (const module of row.modules) {
          if (module.moduleName !== moduleName || module.disabled === true) continue
          if (module.fiber === undefined) {
            // DSH 0.4 inspectCompositions only lists active modules, so an
            // entry without fiber/disabled is an active-module proof; the
            // registration record's own fiber is still checked strictly below.
            fiberlessActiveModule = true
            continue
          }
          if (isActiveFiber(module.fiber)) activeFibers.push(module.fiber)
        }
      }
      if (activeFibers.length === 0 && !fiberlessActiveModule) return false
      const lease = await presets.acquireScope(id)
      try {
        if (tools.get(exec.name, lease.key) !== definition) return false
        if (hasGetRegistration && getRegistration.call(tools, exec.name, lease.key) !== definition) return false
        const record = registrationOf(exec.name, lease.key)
        if (record === undefined
          || record.definition !== definition
          || record.moduleName !== moduleName
          || record.scopeKey !== lease.key) return false
        const registeredFiber = record.fiber
        if (registeredFiber === undefined) return false
        return activeFibers.some(fiber => fiber === registeredFiber)
          || (fiberlessActiveModule && isActiveFiber(registeredFiber))
      } finally { await lease[Symbol.asyncDispose]() }
    }
    // Older hosts install the tools globally. A name alone, or a scoped
    // registration without a matching active provider, is insufficient.
    const loader = ctx.get('loader') as Loader | undefined
    if (global !== definition || !loader) return false
    if (!hasRegistrationProvenance) {
      // Daily tier on older hosts: a globally registered tool is exempt when
      // its native provider module is loaded, enabled and active.
      for (const entry of loader.entries()) {
        if (entry.options.name !== moduleName || entry.disabled === true || entry.fiber === undefined) continue
        if (isActiveFiber(entry.fiber)) return true
      }
      return false
    }
    const record = registrationOf(exec.name)
    if (record === undefined
      || record.definition !== definition
      || record.moduleName !== moduleName
      || record.scopeKey !== undefined
      || record.fiber === undefined) return false
    const registeredFiber = record.fiber
    for (const entry of loader.entries()) {
      if (entry.options.name !== moduleName || entry.disabled === true || entry.fiber === undefined) continue
      if (entry.fiber !== registeredFiber || !isActiveFiber(entry.fiber)) continue
      return true
    }
  } catch { /* an unavailable registry or provider is not proof */ }
  return false
}
