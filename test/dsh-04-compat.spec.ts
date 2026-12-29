/**
 * Real DSH 0.4.0-rc.1 offline integration compatibility suite.
 *
 * Runs only when a local unpacked 0.4 runtime is present (the retained
 * `dsh-plugin-dev/.tmp/second-look-019-audit/dsh` or
 * `dsh-plugin-dev/.tmp/second-look-040-audit/dsh` copy, or
 * `SECOND_LOOK_DSH_04_ROOT`). CI without that local directory skips this file
 * gracefully. Every model call is a local in-process mock adapter; no network
 * requests and no modification of the user's DSH profile.
 */
import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isUnmarkedHostVersion } from '../src/audit.ts'
import {
  isReviewFailure,
  MemorySettingsPersistence,
  registerSettingsRoutes,
  resolveConfig,
  ReviewerChildren,
  runReview,
  runtimeSettingsFromConfig,
  SettingsStore,
  type SettingsViewSources,
  type WebServerFace,
} from '../src/index.ts'
import { nativeExemption } from '../src/gate/native.ts'
import { applyPatchHunks, parsePatchDocument } from '../src/action/patch-engine.ts'
import type { ExecLike, ToolsSeam } from '../src/gate/index.ts'
import type { ToolDeclaration } from '../src/review-types.ts'
import type { Session } from '@deepseek-ai/dsh-session'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE = path.resolve('work-04')
const envRoot = process.env.SECOND_LOOK_DSH_04_ROOT
const defaultAuditRoots = [
  path.resolve(ROOT, '..', '..', '.tmp', 'second-look-019-audit', 'dsh'),
  path.resolve(ROOT, '..', '..', '.tmp', 'second-look-040-audit', 'dsh'),
]

function findHostRoot(): string | undefined {
  const candidates = envRoot === undefined
    ? defaultAuditRoots
    : [path.resolve(envRoot), path.resolve(envRoot, 'dsh')]
  for (const candidate of candidates) {
    const pkg = path.join(candidate, 'package.json')
    if (!existsSync(pkg)) continue
    try {
      const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { version?: unknown; name?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.startsWith('0.4.')
        && (parsed.name === '@deepseek-ai/dsh-desktop-runtime' || parsed.name === '@deepseek-ai/dsh-desktop')) {
        return candidate
      }
    } catch { /* not a host package */ }
  }
  return undefined
}

const hostRoot = findHostRoot()
if (hostRoot === undefined) console.info('DSH 0.4 runtime not found locally; skipping dsh-04-compat.spec.ts')
const suite = hostRoot === undefined ? describe.skip : describe

interface HostSessionEvent {
  type: string
  seq: number
  data: Record<string, unknown>
  [key: string]: unknown
}
interface HostSession {
  id: string
  header: { cwd?: string; delegationDepth?: number; origin?: string; [key: string]: unknown }
  snapshotEvents(): readonly HostSessionEvent[]
  append(type: string, data: unknown, opts?: unknown): Record<string, unknown>
}
interface HostToolDefinition {
  name: string
  description: string
  parameters: { type?: string; properties?: Record<string, unknown>; required?: string[] }
  output?: { schema?: { type?: string; properties?: Record<string, unknown> } }
  host?: string
  origin?: unknown
  execute: (...args: never[]) => unknown
}
interface HostToolsService {
  get(name: string, scope?: unknown): HostToolDefinition | undefined
  getRegistration(name: string, scope?: unknown): HostToolDefinition | undefined
  getAll(scope?: unknown): readonly HostToolDefinition[]
  register(tool: unknown): () => void
  guard(fn: (exec: never) => unknown): () => void
  setRoot(registry: unknown): () => void
}
interface HostFiber extends PromiseLike<unknown> {
  dispose(): Promise<void>
}
interface HostContext {
  provide(name: string, value: unknown): void
  get(name: string): unknown
  on(name: string, fn: (...args: unknown[]) => unknown, opts?: unknown): () => void
  plugin(plugin: unknown, config?: unknown): HostFiber
  fiber: { dispose(): Promise<void> }
  tools: HostToolsService
  webServer: {
    getOrigin(): string
    register(route: unknown): () => void
  }
  permissionPresets: {
    names: readonly string[]
    catalog(): { options: { value: string; name: string }[]; defaultOptions: { value: string; name: string }[]; defaultPreset: string }
    set(session: HostSession, name: string): void
    current(session: HostSession): string
  }
}
interface HostScope {
  ctx: HostContext & { get(name: string): unknown }
  dispose(): Promise<void>
}
interface HostLlmService {
  registerAdapter(providers: string[], adapter: unknown): () => void
}
interface HostWebServerModule {
  WebServer: new (ctx: unknown, config: { host: string; port: number }) => unknown
}

function hostRequire(): NodeRequire {
  if (hostRoot === undefined) throw new Error('DSH 0.4 host root is unavailable')
  return createRequire(path.join(hostRoot, 'package.json'))
}

const moduleCache = new Map<string, Promise<Record<string, unknown>>>()
function loadHost(name: string): Promise<Record<string, unknown>> {
  const existing = moduleCache.get(name)
  if (existing !== undefined) return existing
  const loaded = import(pathToFileURL(hostRequire().resolve(name)).href) as Promise<Record<string, unknown>>
  moduleCache.set(name, loaded)
  return loaded
}

async function makeHostSession(id = 'dsh-04-session', meta: Record<string, unknown> = {}): Promise<HostSession> {
  const sessionStore = await loadHost('@deepseek-ai/dsh-session-store')
  const sessionData = await loadHost('@deepseek-ai/dsh-session-data')
  const sessionPkg = await loadHost('@deepseek-ai/dsh-session')
  const SessionClass = sessionStore['Session'] as {
    fromData(data: unknown, options: { mode: 'create' }): HostSession
  }
  const ArraySessionData = sessionData['ArraySessionData'] as new (log: unknown, service: unknown) => unknown
  const buildSessionHeader = sessionPkg['buildSessionHeader'] as (id: string, meta: Record<string, unknown>) => unknown
  const checkSessionLog = sessionPkg['checkSessionLog'] as (
    id: string, header: unknown, seed: unknown[], inherited: unknown, mode: 'snapshot',
  ) => unknown
  const header = buildSessionHeader(id, { cwd: WORKSPACE, ...meta })
  const log = checkSessionLog(id, header, [], undefined, 'snapshot')
  const data = new ArraySessionData(log, { getState: () => undefined, getStates: () => undefined })
  return SessionClass.fromData(data, { mode: 'create' })
}

async function mountHostPlugin(ctx: HostContext, mod: Record<string, unknown>, config: unknown, name: string): Promise<HostFiber> {
  const plugin = { name, inject: mod['inject'], apply: mod['apply'] }
  const fiber = ctx.plugin(plugin, config)
  await fiber
  return fiber
}

async function createHostToolsContext() {
  const { Context } = await loadHost('@deepseek-ai/cordis') as { Context: new () => HostContext }
  const { ToolsService } = await loadHost('@deepseek-ai/dsh-tools')
  const nativeRegistry = await loadHost('@deepseek-ai/dsh-tool-registry-native')
  const ctx = new Context()
  ctx.provide('systemPrompt', {
    tools: () => () => undefined,
    section: () => () => undefined,
    context: () => () => undefined,
    getSectionOrder: () => 0,
    getContextOrder: () => 0,
  })
  await ctx.plugin(ToolsService, {})
  await ctx.plugin(nativeRegistry, {})
  return ctx
}

const REAL_NATIVE_TOOLS = [
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'grep', 'glob', 'str_replace_editor',
  'todo_write', 'get_goal', 'create_goal', 'update_goal', 'skill', 'list_agents', 'job_list', 'job_output',
] as const

const CONTRACT_ARGS: Record<typeof REAL_NATIVE_TOOLS[number], Record<string, unknown>> = {
  read: { file_path: 'src/a.ts' },
  read_image: { file_path: 'assets/logo.png' },
  write: { file_path: 'src/a.ts', content: 'x' },
  edit: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
  apply_patch: { input: '*** Begin Patch\n*** End Patch' },
  grep: { pattern: 'x' },
  glob: { pattern: '*.ts' },
  str_replace_editor: { command: 'view', path: 'src/a.ts' },
  todo_write: { todos: [] },
  get_goal: {},
  create_goal: { objective: 'finish' },
  update_goal: { goal_id: 'g', revision: 1, action: 'edit' },
  skill: { name: 'x' },
  list_agents: {},
  job_list: {},
  job_output: { job_id: 'job-1' },
}

type RealToolName = typeof REAL_NATIVE_TOOLS[number]
let realToolsCache: Promise<Record<RealToolName, HostToolDefinition>> | undefined
function collectRealNativeTools(): Promise<Record<RealToolName, HostToolDefinition>> {
  if (realToolsCache !== undefined) return realToolsCache
  realToolsCache = (async () => {
    const ctx = await createHostToolsContext()
    ctx.provide('fs', { sandboxMode: undefined })
    ctx.provide('workingDirectory', { host: () => undefined, ensure: async () => WORKSPACE })
    ctx.provide('subprocess', {})
    ctx.provide('attachments', {})
    ctx.provide('agents', { list: () => [], get: () => undefined })
    ctx.provide('goals', {})
    ctx.provide('skills', { list: async () => [], get: async () => undefined, snapshot: async () => ({ skills: [], complete: true }) })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    ctx.provide('jobs', { attachController: () => undefined, events: { subscribe: () => () => undefined } })
    ctx.provide('subagents', { resolveName: async () => '', sendMessage: async () => '', interrupt: () => undefined, namesOf: () => ({ self: 'lead' }) })
    const toolFs = await loadHost('@deepseek-ai/dsh-tool-fs')
    await mountHostPlugin(ctx, toolFs, {
      read: true, readImage: true, write: true, edit: true, applyPatch: true,
      readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 51200, readStreamMinSize: 1_048_576,
    }, 'tool-fs')
    const fsSearch = await loadHost('@deepseek-ai/dsh-tool-fs-search')
    await mountHostPlugin(ctx, fsSearch, {
      sampleOverCapGlobResults: false, globMaxResults: 200, grepMaxMatches: 200, grepMaxLineBytes: 2000,
      searchMetaMaxBytes: 4096, rawOutputMaxBytes: 1_048_576, graceMs: 200, stderrMaxBytes: 1024, timeoutMs: 10_000,
    }, 'tool-fs-search')
    const todo = await loadHost('@deepseek-ai/dsh-tool-todo')
    await mountHostPlugin(ctx, todo, {
      allowParallelInProgress: false,
      reminder: { enabled: false, intervalSteps: 64, maxReminderChars: 16384 },
    }, 'tool-todo')
    const goal = await loadHost('@deepseek-ai/dsh-tool-goal')
    await mountHostPlugin(ctx, goal, { blockedAfterConsecutiveRounds: 3 }, 'tool-goal')
    const skill = await loadHost('@deepseek-ai/dsh-tool-skill')
    await mountHostPlugin(ctx, skill, { catalogDescriptionMaxLength: 500, excludedSkills: [] }, 'tool-skill')
    const control = await loadHost('@deepseek-ai/dsh-tool-subagent-control')
    await mountHostPlugin(ctx, control, { interrupt: true }, 'tool-subagent-control')
    const jobs = await loadHost('@deepseek-ai/dsh-tool-jobs')
    await mountHostPlugin(ctx, jobs, {
      waitTimeoutMs: 30_000, maxWaitTimeoutMs: 600_000, completionDelivery: 'wakeup', inlineOutputBytes: 2048,
    }, 'tool-jobs')
    const sre = await loadHost('@deepseek-ai/dsh-tool-str-replace-editor')
    await mountHostPlugin(ctx, sre, { maxOutputChars: 16_000, description: 'editor' }, 'tool-sre')
    await new Promise(resolve => setTimeout(resolve, 20))
    const tools = ctx.tools
    const definitions = {} as Record<RealToolName, HostToolDefinition>
    for (const name of REAL_NATIVE_TOOLS) {
      const definition = tools.get(name)
      if (definition === undefined) throw new Error(`real 0.4 tool definition missing: ${name}`)
      definitions[name] = definition
    }
    await ctx.fiber.dispose()
    return definitions
  })()
  return realToolsCache
}

function readExec(definition: ToolDeclaration, agent: unknown): ExecLike {
  return {
    token: Symbol('exec-04'),
    name: 'read',
    arguments: { file_path: 'src/a.ts' },
    definition,
    agent: agent as never,
  }
}

const NATIVE_TOOL_MODULES = [
  '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-subagent-control',
  '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-str-replace-editor',
]

function createFakePresets(key: object) {
  let acquired = 0
  const presets = {
    composedPreset: () => 'native',
    inspectCompositions: () => [{
      id: 'native',
      modules: NATIVE_TOOL_MODULES.map(moduleName => ({ moduleName, useHostBase: true })),
    }],
    acquireScope: async (_id?: string) => {
      acquired += 1
      return { key, [Symbol.asyncDispose]: async () => undefined }
    },
  }
  return { presets, acquired: () => acquired }
}

interface ClientLoaderDef {
  readonly id: string
  readonly chunk?: string
  readonly provides?: Readonly<Record<string, (req: (name: string) => unknown) => unknown>>
  readonly factory: (req: (name: string) => unknown) => unknown
}
interface ClientWindow {
  __ModuleLoader__: { load(def: ClientLoaderDef): void }
  eval(source: string): unknown
  document: Document
}
interface ClientSlotEntry {
  readonly component: unknown
  readonly options: { readonly priority?: number; readonly id?: string }
}
interface ClientSlotRegistry {
  installLocale(face: unknown): void
  provideRoot(contribution: unknown): () => void
  installScope(scope: string, adapter: unknown): void
  register(options: unknown, component: unknown): () => void
  entries(key: string): readonly ClientSlotEntry[]
  renderSlot(key: string, owner: object): unknown
}
type ClientHarnessContext = HostContext & { slots: ClientSlotRegistry }
interface ClientGenerationStore {
  getSnapshot(): { id: number } | undefined
  subscribe(listener: () => void): () => void
  set(next: { id: number } | undefined): void
}
interface ClientHarness {
  readonly ctx: ClientHarnessContext
  readonly fiber: HostFiber
  readonly generation: ClientGenerationStore
  readonly disposeRoot: () => void
}
interface ClientLocale {
  register(ns: string, dictionaries: { zh: Record<string, string>; en: Record<string, string> }): () => void
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  getSnapshot(): { revision: number }
  subscribe(listener: () => void): () => void
}
interface ClientJsxRuntime {
  jsx(type: unknown, props: unknown): unknown
}
interface ClientReactDomClient {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
}
interface ClientReactDom {
  flushSync(fn: () => void): void
}
interface RealClientRuntime {
  readonly document: Document
  readonly ReactDOMClient: ClientReactDomClient
  readonly ReactDOM: ClientReactDom
  makeHarness(options: { late: boolean }): Promise<ClientHarness>
  mountPresets(ctx: ClientHarnessContext): Promise<void>
  close(): void
}

async function createReal04ClientRuntime(): Promise<RealClientRuntime> {
  if (hostRoot === undefined) throw new Error('DSH 0.4 host root is unavailable')
  const cordis = await loadHost('@deepseek-ai/cordis') as {
    Context: new () => ClientHarnessContext
    Service: new (ctx: unknown, name: string) => { readonly ctx: unknown }
  }
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only',
  })
  const win = dom.window as unknown as ClientWindow
  const defs = new Map<string, ClientLoaderDef>()
  const chunkDefs = new Map<string, ClientLoaderDef>()
  const provided = new Map<string, { pkg: string; provider: (req: (name: string) => unknown) => unknown }>()
  win.__ModuleLoader__ = {
    load(def: ClientLoaderDef): void {
      if (def.provides !== undefined) {
        for (const [name, provider] of Object.entries(def.provides)) provided.set(name, { pkg: def.id, provider })
      }
      if (def.chunk !== undefined) chunkDefs.set(`${def.id}#${def.chunk}`, def)
      else defs.set(def.id, def)
    },
  }
  const moduleCache = new Map<string, { exports: unknown }>()
  const storeStub = {
    createSnapshotStore(initial: unknown) {
      let value = initial
      const listeners = new Set<() => void>()
      return {
        getSnapshot: () => value,
        subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        set: (next: unknown) => { value = next; for (const fn of Array.from(listeners)) fn() },
      }
    },
  }
  function loadDef(def: ClientLoaderDef, key: string): unknown {
    const cached = moduleCache.get(key)
    if (cached !== undefined) return cached.exports
    const module: { exports: unknown } = { exports: {} }
    moduleCache.set(key, module)
    const result = def.factory(makeRequire(def.id))
    if (result !== undefined) module.exports = result
    return module.exports
  }
  function loadPackage<T>(id: string): T {
    const def = defs.get(id)
    if (def === undefined) throw new Error(`0.4 client module missing: ${id}`)
    return loadDef(def, `pkg:${id}`) as T
  }
  function providedModule<T>(name: string): T {
    const entry = provided.get(name)
    if (entry === undefined) throw new Error(`0.4 client provided module missing: ${name}`)
    return entry.provider(makeRequire(entry.pkg)) as T
  }
  function makeRequire(pkgId: string): (target: string) => unknown {
    return (target: string): unknown => {
      if (target.startsWith('./')) {
        const chunk = target.slice(2)
        const def = chunkDefs.get(`${pkgId}#${chunk}`)
        if (def !== undefined) return loadDef(def, `chunk:${pkgId}#${chunk}`)
        throw new Error(`0.4 client chunk missing: ${target} from ${pkgId}`)
      }
      const providedEntry = provided.get(target)
      if (providedEntry !== undefined) return providedEntry.provider(makeRequire(providedEntry.pkg))
      if (target === '@deepseek-ai/cordis') return cordis
      if (target === '@deepseek-ai/dsh-client-store') return storeStub
      if (target === '@deepseek-ai/dsh-client-ui-slots/client') return loadPackage('@deepseek-ai/dsh-client-ui-slots')
      if (target === '@deepseek-ai/dsh-client-ui-primitives/client') return loadPackage('@deepseek-ai/dsh-client-ui-primitives')
      if (defs.has(target)) return loadPackage(target)
      throw new Error(`0.4 client module unresolvable: ${target} from ${pkgId}`)
    }
  }
  const hostFile = (rel: string): string => path.join(hostRoot, 'node_modules', '@deepseek-ai', rel)
  const evalClientFile = (file: string): void => {
    const source = readFileSync(file, 'utf8')
    win.eval(`${source}\n//# sourceURL=${file.replaceAll('\\', '/')}`)
  }
  evalClientFile(hostFile('dsh-client-ui-slots/lib/client.js'))
  evalClientFile(hostFile('dsh-client-ui-react/lib/client.js'))
  for (const chunk of ['client.rolldown-runtime.js', 'client.react.js', 'client.react-jsx-runtime.js', 'client.react-dom.js', 'client.react-dom-client.js']) {
    evalClientFile(hostFile(`dsh-client-ui-react/lib/${chunk}`))
  }
  evalClientFile(hostFile('dsh-client-ui-renderer/lib/client.js'))
  evalClientFile(hostFile('dsh-client-ui-primitives/lib/client.js'))
  evalClientFile(path.join(ROOT, 'lib', 'client.js'))

  const ReactDOMClient = providedModule<ClientReactDomClient>('react-dom/client')
  const ReactDOM = providedModule<ClientReactDom>('react-dom')
  const jsxRuntime = providedModule<ClientJsxRuntime>('react/jsx-runtime')
  const rendererModule = loadPackage<{ inject: unknown; apply: unknown }>('@deepseek-ai/dsh-client-ui-renderer')
  const pluginModule = loadPackage<{ inject: unknown; apply: unknown }>('dsh-second-look')

  class RemoteClientService extends cordis.Service {
    constructor(ctx: unknown) { super(ctx, 'remote') }
    $on(): () => void { return () => undefined }
  }
  class PresetsService extends cordis.Service {
    constructor(ctx: unknown) { super(ctx, 'remote:permissionPresets') }
    async catalog(): Promise<{ ok: true; value: { options: { value: string; name: string }[]; defaultOptions: { value: string; name: string }[]; defaultPreset: string } }> {
      const values = ['read-only', 'workspace-write', 'danger-full-access', 'second-look-daily', 'second-look-strict']
      return {
        ok: true,
        value: {
          options: values.map(value => ({ value, name: value })),
          defaultOptions: values.slice(0, 3).map(value => ({ value, name: value })),
          defaultPreset: 'read-only',
        },
      }
    }
  }

  const makeLocale = (): ClientLocale => {
    const dicts = new Map<string, { zh: Record<string, string>; en: Record<string, string> }>()
    let revision = 0
    let snapshot = { revision }
    const listeners = new Set<() => void>()
    const notify = (): void => {
      revision += 1
      snapshot = { revision }
      for (const listener of Array.from(listeners)) listener()
    }
    return {
      register: (ns, dictionaries) => {
        dicts.set(ns, dictionaries)
        notify()
        return () => { dicts.delete(ns); notify() }
      },
      bind: ns => (key, params) => {
        const dictionaries = dicts.get(ns)
        const template = dictionaries?.zh[key] ?? dictionaries?.en[key] ?? key
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))
      },
      getSnapshot: () => snapshot,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
  }
  const makeGenerationStore = (initial: { id: number } | undefined): ClientGenerationStore => {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => value,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: next => { value = next; for (const listener of Array.from(listeners)) listener() },
    }
  }

  const makeHarness = async (options: { late: boolean }): Promise<ClientHarness> => {
    const ctx = new cordis.Context()
    ctx.provide('modules', {})
    await ctx.plugin({ name: 'dsh-client-ui-renderer', inject: rendererModule.inject, apply: rendererModule.apply })
    const locale = makeLocale()
    ctx.provide('locale', locale)
    ctx.slots.installLocale(locale)
    const generation = makeGenerationStore(options.late ? undefined : { id: 1 })
    ctx.provide('connection', { generation })
    ctx.provide('sessions', { binding: (_id: string) => undefined, scope: (_id: string) => undefined })
    ctx.provide('conversation', {})
    const projectionSnapshot = { currentValue: 'second-look-daily' }
    const projection = { getSnapshot: () => projectionSnapshot, subscribe: () => () => undefined }
    ctx.slots.provideRoot({ keyedHooks: { projection: () => projection } })
    const binding = { key: 'session-a', hooks: {}, keyedHooks: {}, props: {}, ctx }
    const bindingSource = { getSnapshot: () => binding, subscribe: () => () => undefined }
    ctx.slots.installScope('session', {
      current: bindingSource,
      bindingSource: () => bindingSource,
      renderArea: (_binding: unknown, props: { children?: unknown }) => props.children,
    })
    const RootShell = (props: {
      SessionProvider: (props: { children?: unknown }) => unknown
      renderSlot: (key: string, owner: object) => unknown
    }): unknown => jsxRuntime.jsx(props.SessionProvider, {
      children: props.renderSlot('conversation.input.permission', { locked: false }),
    })
    const disposeRoot = ctx.slots.register({
      name: 'root',
      children: {
        'conversation.input.permission': { kind: 'single', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
        'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
      },
    }, RootShell)
    await ctx.plugin(RemoteClientService)
    if (!options.late) await ctx.plugin(PresetsService)
    const fiber = ctx.plugin({ name: 'dsh-second-look', inject: pluginModule.inject, apply: pluginModule.apply })
    await fiber
    return { ctx, fiber, generation, disposeRoot }
  }

  const mountPresets = async (ctx: ClientHarnessContext): Promise<void> => {
    await ctx.plugin(PresetsService)
  }

  return {
    document: win.document,
    ReactDOMClient,
    ReactDOM,
    makeHarness,
    mountPresets,
    close: () => { dom.window.close() },
  }
}

suite('DSH 0.4.0-rc.1 offline isolated compatibility', () => {
  it('manifest keeps 0.1.9 bounds, omits engines.dsh, and all 7 client inject packages exist in 0.4', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string
      engines: Record<string, string>
      peerDependencies: Record<string, string>
      dsh: { client: { inject: string[] } }
    }
    expect(pkg.version).toBe('0.1.9')
    expect(pkg.engines.dsh).toBeUndefined()
    expect(pkg.peerDependencies['@deepseek-ai/cordis']).toBe('^4.0.5-alpha.1')
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) expect(range, name).toBe('*')
    }
    expect(pkg.dsh.client.inject).toHaveLength(7)
    for (const name of pkg.dsh.client.inject) {
      const resolved = hostRequire().resolve(`${name}/package.json`)
      const version = (JSON.parse(readFileSync(resolved, 'utf8')) as { version: string }).version
      expect(version, name).toMatch(/^0\.4\./u)
    }
  })

  it('loads real SubagentRuntime + Fork/Spawn providers and runs the 0.4 inline review chain over a local mock LLM adapter', async () => {
    const { Context } = await loadHost('@deepseek-ai/cordis') as { Context: new () => HostContext }
    const { SubagentRuntime } = await loadHost('@deepseek-ai/dsh-subagent')
    const llmModule = await loadHost('@deepseek-ai/dsh-llm')
    const fork = await loadHost('@deepseek-ai/dsh-subagent-fork-in-process')
    const spawn = await loadHost('@deepseek-ai/dsh-subagent-spawn-in-process')
    const ctx = new Context()
    ctx.provide('workingDirectory', { host: () => undefined, ensure: async () => WORKSPACE })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    await ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    await ctx.plugin(llmModule['default'] as never, {})
    await mountHostPlugin(ctx, fork, { providerName: 'fork' }, 'subagent-fork-in-process')
    await mountHostPlugin(ctx, spawn, { providerName: 'spawn' }, 'subagent-spawn-in-process')
    const subagents = ctx.get('subagents') as {
      start?: unknown
      startActivation?: unknown
      getProvider(name: string): { capabilities: Record<string, unknown>; inheritsParentContext: boolean } | undefined
    }
    expect(typeof subagents.start).toBe('undefined')
    expect(typeof subagents.startActivation).toBe('function')
    const forkProvider = subagents.getProvider('fork')
    const spawnProvider = subagents.getProvider('spawn')
    expect(forkProvider?.capabilities).toMatchObject({ agentOptions: true, agentPreset: false, depthLimit: true })
    expect(forkProvider?.inheritsParentContext).toBe(true)
    expect(spawnProvider?.capabilities).toMatchObject({ agentOptions: true, agentPreset: true, depthLimit: true })
    expect(spawnProvider?.inheritsParentContext).toBe(false)
    expect(Object.hasOwn(forkProvider?.capabilities ?? {}, 'outputSchema')).toBe(false)
    expect(Object.hasOwn(forkProvider?.capabilities ?? {}, 'toolFilter')).toBe(false)

    // Real 0.4 LlmRuntime with an exclusively local mock adapter.
    const llm = ctx.get('llm') as HostLlmService
    const calls: Record<string, unknown>[] = []
    let replyText = '{"decision":"allow","reason":"local mock reply"}'
    const adapter = {
      providerInfo: (provider: string) => ({ id: provider, name: provider }),
      providerRetryPolicy: () => undefined,
      imageRequestPricing: () => undefined,
      imageRequestTarget: () => ({ width: 1, height: 1, maxImageBytes: 1, imageTargetBytes: 1 }),
      listModels: async () => [],
      resolveModel: async (provider: string, model: string) => ({ provider, id: model, name: model }),
      prepareCall: async (provider: string, model: string) => {
        const resolved = await adapter.resolveModel(provider, model)
        return { model: resolved, stream: (options: unknown) => adapter.stream(options) }
      },
      async *stream(options: unknown) {
        calls.push(options as Record<string, unknown>)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: replyText }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    llm.registerAdapter(['review-provider'], adapter)

    const session = await makeHostSession('review-04-host-session')
    const cfg = resolveConfig({
      reviewerProvider: 'fork',
      reviewerModel: 'mock-reviewer',
      reviewerModelProvider: 'review-provider',
      reviewerTimeoutMs: 2_000,
    })
    const request = {
      toolName: 'bash',
      reason: 'local mock review only',
      agent: { session: session as unknown as Session },
    }
    const resolution = await runReview(ctx as never, cfg, request, new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected local verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe('allow')
    expect(resolution.reason).toBe('local mock reply')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.['temperature']).toBe(0)
    expect(calls[0]?.['provider']).toBe('review-provider')
    expect(calls[0]?.['model']).toBe('mock-reviewer')

    // Invalid local reply fails closed to schema.
    replyText = '{"decision":"allow","reason":"a"} {"decision":"deny","reason":"b"}'
    const invalid = await runReview(ctx as never, cfg, request, new ReviewerChildren())
    if (!isReviewFailure(invalid)) throw new Error(`expected schema failure, got ${invalid.decision}`)
    expect(invalid.fallback).toBe('schema')

    // Real provider capabilities drive the startActivation branch: fork is
    // refused before start; spawn uses the 0.4 text channel without outputSchema.
    const activationSpecs: Record<string, unknown>[] = []
    const fakeSubagents = {
      start: async () => { throw new Error('legacy start is unavailable on 0.4') },
      getProvider: (name: string) => subagents.getProvider(name),
      startActivation: async (spec: Record<string, unknown>) => {
        activationSpecs.push(spec)
        return {
          childId: 'reviewer-child-04',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '{ "decision": "allow", "reason": "spawn reply" }' }],
          }),
          dispose: async () => undefined,
        }
      },
    }
    const activationCtx = {
      get: (name: string) => name === 'subagents' ? fakeSubagents : ctx.get(name),
    }
    const forkConfig = resolveConfig({
      reviewerProvider: 'fork',
      reviewerModel: 'mock-reviewer',
      reviewerModelProvider: 'review-provider',
      reviewerPreset: 'second-look-reviewer',
    })
    const forkResolution = await runReview(activationCtx as never, forkConfig, request, new ReviewerChildren())
    if (!isReviewFailure(forkResolution)) throw new Error(`expected fork refusal, got ${forkResolution.decision}`)
    expect(forkResolution.fallback).toBe('unavailable')
    expect(forkResolution.error).toContain('fork')
    expect(activationSpecs).toHaveLength(0)

    const spawnConfig = resolveConfig({
      reviewerProvider: 'spawn',
      reviewerModel: 'mock-reviewer',
      reviewerModelProvider: 'review-provider',
      reviewerPreset: 'second-look-reviewer',
    })
    const spawnResolution = await runReview(activationCtx as never, spawnConfig, request, new ReviewerChildren())
    if (isReviewFailure(spawnResolution)) throw new Error(`expected spawn verdict, got ${spawnResolution.error}`)
    expect(spawnResolution.decision).toBe('allow')
    expect(activationSpecs).toHaveLength(1)
    expect(activationSpecs[0]?.provider).toBe('spawn')
    expect(activationSpecs[0]?.agentPreset).toBe('second-look-reviewer')
    expect(activationSpecs[0]?.maxDepth).toBe(1)
    expect(activationSpecs[0]?.parent).toBe(request.agent)
    expect(activationSpecs[0]?.delivery).toBe('caller')
    expect(Object.hasOwn(activationSpecs[0] ?? {}, 'outputSchema')).toBe(false)
    expect(Object.hasOwn(activationSpecs[0] ?? {}, 'request')).toBe(false)
    expect(JSON.stringify(activationSpecs[0]?.['prompt'])).toContain('EXACTLY ONE JSON object')
    await ctx.fiber.dispose()
  })

  it('validates top-level 0.4 SubagentActivationSpec fields in real SubagentRuntime.startActivation without any model call', async () => {
    const { Context } = await loadHost('@deepseek-ai/cordis') as { Context: new () => HostContext }
    const { SubagentRuntime } = await loadHost('@deepseek-ai/dsh-subagent')
    const fork = await loadHost('@deepseek-ai/dsh-subagent-fork-in-process')
    const spawn = await loadHost('@deepseek-ai/dsh-subagent-spawn-in-process')
    const ctx = new Context()
    ctx.provide('workingDirectory', { host: () => undefined, ensure: async () => WORKSPACE })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    await ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    await mountHostPlugin(ctx, fork, { providerName: 'fork' }, 'subagent-fork-in-process')
    await mountHostPlugin(ctx, spawn, { providerName: 'spawn' }, 'subagent-spawn-in-process')
    const runtime = ctx.get('subagents') as { startActivation(spec: Record<string, unknown>): Promise<unknown> }
    const parent = { id: 'parent-agent', options: {}, session: { header: {} } }
    const baseSpec = {
      provider: 'fork',
      label: 'second-look: bash',
      prompt: [{ type: 'text', text: 'return JSON verdict' }],
      parent,
      maxDepth: 0,
      agentPreset: 'second-look-reviewer',
      agentOptions: { provider: 'review-provider', model: 'review-model' },
      signal: new AbortController().signal,
      delivery: 'caller',
    }
    // Real 0.4 capability validation reads agentPreset from the spec top level
    // and rejects fork before any child, agent loop, or model call starts.
    await expect(runtime.startActivation(baseSpec)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('does not support independent agent preset selection'),
    })
    // maxDepth is also read from the top level before any parent/manager work.
    await expect(runtime.startActivation({ ...baseSpec, provider: 'spawn', maxDepth: -1 }))
      .rejects.toThrow(/maxDepth must be a non-negative safe integer/u)
    // The pre-0.1.8 nested request wrapper is not a valid 0.4 activation spec.
    await expect(runtime.startActivation({
      provider: 'spawn',
      label: 'nested-request',
      signal: new AbortController().signal,
      delivery: 'caller',
      request: {
        prompt: baseSpec.prompt,
        parent,
        maxDepth: 1,
        agentPreset: 'second-look-reviewer',
      },
    })).rejects.toThrow()
    await ctx.fiber.dispose()
    // Verification boundary: real SubagentRuntime capability/depth/top-level
    // spec validation only. No full agent loop, no independent read-only
    // Agent Preset child, and no external model request was issued.
  })

  it('runs nativeExemption against real 0.4 ToolsService and all 16 real native tool definitions', async () => {
    const definitions = await collectRealNativeTools()
    expect(Object.keys(definitions).sort()).toEqual([...REAL_NATIVE_TOOLS].sort())
    const { createScope } = await loadHost('@deepseek-ai/dsh-scope') as {
      createScope(ctx: unknown, key: object): HostScope
    }
    // Global get() and getRegistration() return the exact same registration object.
    {
      const ctx = await createHostToolsContext()
      const sample = definitions['read']
      ctx.provide('fs', { sandboxMode: undefined })
      // Register a scoped copy of every real definition and check daily allow.
      const agent = { id: 'agent-04', ctx: null as unknown } as { id: string; ctx: unknown }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      const scopedTools = scope.ctx.get('tools') as HostToolsService
      for (const name of REAL_NATIVE_TOOLS) scopedTools.register(definitions[name])
      expect(ctx.tools.get('read')).toBeUndefined()
      expect(ctx.tools.get('read', agent)).toBe(sample)
      expect(ctx.tools.getRegistration('read', agent)).toBe(sample)
      expect(ctx.tools.get('read', agent)).toBe(ctx.tools.getRegistration('read', agent))
      const presets = createFakePresets(agent)
      ctx.provide('agentPresets', presets.presets)
      const seam: ToolsSeam = {
        guard: () => () => undefined,
        get: (name, scopeArg) => ctx.tools.get(name, scopeArg),
        getRegistration: (name, scopeArg) => ctx.tools.getRegistration(name, scopeArg),
      }
      for (const name of REAL_NATIVE_TOOLS) {
        const definition = definitions[name]
        const exec: ExecLike = {
          token: Symbol(name),
          name,
          arguments: CONTRACT_ARGS[name],
          definition,
          agent: agent as never,
        }
        expect(await nativeExemption(ctx as never, seam, exec, definition, 'daily'), name).toBe(true)
      }
      // Strict fails closed without per-registration provenance.
      expect(await nativeExemption(ctx as never, seam, readExec(sample, agent), sample, 'strict')).toBe(false)
      await scope.dispose()
      await ctx.fiber.dispose()
    }

    // Preset-scoped tool shadows a same-named global registration: daily allows.
    {
      const ctx = await createHostToolsContext()
      const globalRead: HostToolDefinition = { ...definitions['read'], description: 'Global shadow reader' }
      ctx.tools.register(globalRead)
      const agent = { id: 'agent-shadow', ctx: null as unknown } as { id: string; ctx: unknown }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ;(scope.ctx.get('tools') as HostToolsService).register(definitions['read'])
      ctx.provide('agentPresets', createFakePresets(agent).presets)
      const seam: ToolsSeam = {
        guard: () => () => undefined,
        get: (name, scopeArg) => ctx.tools.get(name, scopeArg),
        getRegistration: (name, scopeArg) => ctx.tools.getRegistration(name, scopeArg),
      }
      const definition = definitions['read']
      expect(await nativeExemption(ctx as never, seam, readExec(definition, agent), definition, 'daily')).toBe(true)
      await scope.dispose()
      await ctx.fiber.dispose()
    }

    // Preset fallback to a global registration is rejected in daily.
    {
      const ctx = await createHostToolsContext()
      const definition = definitions['read']
      ctx.tools.register(definition)
      const agent = { id: 'agent-fallback', ctx: {} as unknown } as { id: string; ctx: unknown }
      const presets = createFakePresets(agent)
      ctx.provide('agentPresets', presets.presets)
      const seam: ToolsSeam = {
        guard: () => () => undefined,
        get: (name, scopeArg) => ctx.tools.get(name, scopeArg),
        getRegistration: (name, scopeArg) => ctx.tools.getRegistration(name, scopeArg),
      }
      expect(await nativeExemption(ctx as never, seam, readExec(definition, agent), definition, 'daily')).toBe(false)
      expect(presets.acquired()).toBe(0)
      await ctx.fiber.dispose()
    }

    // Proxy stand-in (getRegistration disagrees) is rejected.
    {
      const ctx = await createHostToolsContext()
      const definition = definitions['read']
      const agent = { id: 'agent-proxy', ctx: {} as unknown } as { id: string; ctx: unknown }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ;(scope.ctx.get('tools') as HostToolsService).register(definition)
      ctx.provide('agentPresets', createFakePresets(agent).presets)
      const standIn = { ...definition, description: 'proxy stand-in' }
      const seam: ToolsSeam = {
        guard: () => () => undefined,
        get: () => definition,
        getRegistration: (_name, scopeArg) => scopeArg === undefined ? definition : standIn,
      }
      expect(await nativeExemption(ctx as never, seam, readExec(definition, agent), definition, 'daily')).toBe(false)
      await scope.dispose()
      await ctx.fiber.dispose()
    }

    // Future 0.4 host exposing registrationOf with 0.4 fiberless composition inventory.
    {
      const ctx = await createHostToolsContext()
      const definition = definitions['read']
      const agent = { id: 'agent-provenance', ctx: null as unknown } as { id: string; ctx: unknown }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      ;(scope.ctx.get('tools') as HostToolsService).register(definition)
      ctx.provide('agentPresets', createFakePresets(agent).presets)
      const activeFiber = { state: 2 }
      const seam = (fiber: object | undefined, moduleName = '@deepseek-ai/dsh-tool-fs'): ToolsSeam => ({
        guard: () => () => undefined,
        get: (name, scopeArg) => ctx.tools.get(name, scopeArg),
        getRegistration: (name, scopeArg) => ctx.tools.getRegistration(name, scopeArg),
        registrationOf: (name, scopeArg) => scopeArg === agent && name === 'read'
          ? { definition, moduleName, ...fiber === undefined ? {} : { fiber }, scopeKey: agent }
          : undefined,
      })
      expect(await nativeExemption(ctx as never, seam(activeFiber), readExec(definition, agent), definition, 'strict')).toBe(true)
      expect(await nativeExemption(ctx as never, seam(activeFiber), readExec(definition, agent), definition, 'daily')).toBe(true)
      expect(await nativeExemption(ctx as never, seam({ state: 3 }), readExec(definition, agent), definition, 'strict')).toBe(false)
      expect(await nativeExemption(ctx as never, seam(undefined), readExec(definition, agent), definition, 'strict')).toBe(false)
      expect(await nativeExemption(ctx as never, seam(activeFiber, 'other-plugin'), readExec(definition, agent), definition, 'strict')).toBe(false)
      await scope.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('cross-checks the local patch engine against real 0.4 @deepseek-ai/dsh-fs-patch', async () => {
    const fsPatch = await loadHost('@deepseek-ai/dsh-fs-patch') as {
      parsePatch(patch: string): { hunks?: readonly unknown[] }[]
      applyHunks(before: string, hunks: unknown): { ok: boolean; after?: string }
    }
    const five = 'alpha\nbravo\ncarol\ndelta\neagle\n'
    const cases: { patch: string; before: string; after: string }[] = [
      {
        patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-carol', '*** End Patch'].join('\n'),
        before: five,
        after: 'alpha\nbravo\ndelta\neagle\n',
      },
      {
        patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', ' bravo', '-carol', ' delta', '*** End Patch'].join('\n'),
        before: five,
        after: 'alpha\nbravo\ndelta\neagle\n',
      },
      {
        patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-bravo', '@@', '-delta', '*** End Patch'].join('\n'),
        before: five,
        after: 'alpha\ncarol\neagle\n',
      },
      {
        patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-carol', '*** End Patch'].join('\n'),
        before: '                  carol\n',
        after: '',
      },
      {
        patch: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-const s = "hello";', '*** End Patch'].join('\n'),
        before: '    const s = \u201Chello\u201D;\nkeep\nkeep22\n',
        after: 'keep\nkeep22\n',
      },
    ]
    for (const item of cases) {
      const hostParsed = fsPatch.parsePatch(item.patch)
      const hostResult = fsPatch.applyHunks(item.before, hostParsed[0]?.hunks)
      expect(hostResult).toEqual({ ok: true, after: item.after })
      const parsed = parsePatchDocument(item.patch)
      expect(parsed.valid).toBe(true)
      if (!parsed.valid) continue
      const op = parsed.ops.find(entry => entry.kind === 'update')
      expect(op?.kind).toBe('update')
      if (op?.kind !== 'update') continue
      expect(applyPatchHunks(item.before, op.hunks)).toEqual({ ok: true, after: item.after })
    }
    const missingPatch = ['*** Begin Patch', '*** Update File: a.txt', '@@', '-missing', '*** End Patch'].join('\n')
    const hostFail = fsPatch.applyHunks(five, fsPatch.parsePatch(missingPatch)[0]?.hunks)
    expect(hostFail.ok).toBe(false)
    const parsedFail = parsePatchDocument(missingPatch)
    expect(parsedFail.valid).toBe(true)
    if (parsedFail.valid) {
      const op = parsedFail.ops.find(entry => entry.kind === 'update')
      if (op?.kind === 'update') expect(applyPatchHunks(five, op.hunks).ok).toBe(false)
    }
  })

  it('serves /second-look/* on real 0.4 WebServer: owner 200, share-viewer 403, anonymous denied', async () => {
    const { Context } = await loadHost('@deepseek-ai/cordis') as { Context: new () => HostContext }
    const { WebServer } = await loadHost('@deepseek-ai/dsh-host-webserver') as unknown as HostWebServerModule
    const ctx = new Context()
    const ownerPeer = { id: 'peer-owner', principal: { kind: 'owner' }, signal: new AbortController().signal }
    const sharePeer = {
      id: 'peer-share',
      principal: { kind: 'share-viewer', shareId: 'share-1', actor: { providerId: 'p', tenantId: 't', subjectId: 's' } },
      signal: new AbortController().signal,
    }
    ctx.on('webserver/authorize', (request: unknown) => {
      const headers = (request as { headers?: Record<string, unknown> }).headers
      const mode = headers?.['x-test-principal']
      if (mode === 'owner') return { kind: 'allow', peer: ownerPeer }
      if (mode === 'share-viewer') return { kind: 'allow', peer: sharePeer }
      return { kind: 'deny', status: 401 }
    })
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const store = new SettingsStore(
      runtimeSettingsFromConfig(resolveConfig({ reviewerModel: 'rv', reviewerModelProvider: 'rp' })),
      new MemorySettingsPersistence(),
    )
    const views: SettingsViewSources = {
      config: () => ({ reviewerModel: store.get().reviewerModel ?? '' }),
      status: () => ({ healthy: true, tier: 'daily' }),
      audit: () => [{ at: 1, decision: 'allow' }],
      clearAudit: () => undefined,
      setTier: () => undefined,
    }
    const disposeRoutes = registerSettingsRoutes(ctx.webServer as unknown as WebServerFace, store, views, () => undefined)
    const origin = ctx.webServer.getOrigin()
    const owner = await fetch(`${origin}/second-look/status`, { headers: { 'x-test-principal': 'owner' } })
    expect(owner.status).toBe(200)
    expect(await owner.text()).toContain('"healthy":true')
    const nodefetchOwner = await fetch(`${origin}/second-look/config`, { headers: { 'x-test-principal': 'owner' } })
    expect(nodefetchOwner.status).toBe(200)
    expect(await nodefetchOwner.text()).toContain('rv')
    const share = await fetch(`${origin}/second-look/status`, { headers: { 'x-test-principal': 'share-viewer' } })
    expect(share.status).toBe(403)
    expect(await share.text()).toContain('forbidden')
    const anonymous = await fetch(`${origin}/second-look/status`)
    expect(anonymous.status).toBe(401)
    disposeRoutes()
    await ctx.fiber.dispose()
  })

  it('appends an unmarked autoReview event on real 0.4 Session and classifies 0.4 versions as unmarked', async () => {
    expect(isUnmarkedHostVersion('0.4.0-rc.1')).toBe(true)
    expect(isUnmarkedHostVersion('0.4.0')).toBe(true)
    const session = await makeHostSession('audit-04-session')
    const returned = session.append('autoReview/verdict', {
      reviewId: 'review-04', decision: 'allow', reason: 'spec', riskLevel: 'low',
    }, { ignorable: true })
    expect(Object.keys(returned).sort()).toEqual(['data', 'seq', 'time', 'type'])
    expect(returned['ignorable']).toBeUndefined()
    expect(session.snapshotEvents().at(-1)?.type).toBe('autoReview/verdict')
  })

  it('starts the built lib/index.js inside real 0.4 Cordis 4.3.0 + permissionPresets and switches review presets', async () => {
    const { Context } = await loadHost('@deepseek-ai/cordis') as { Context: new () => HostContext }
    const { ToolsService } = await loadHost('@deepseek-ai/dsh-tools')
    const nativeRegistry = await loadHost('@deepseek-ai/dsh-tool-registry-native')
    const presetsModule = await loadHost('@deepseek-ai/dsh-permission-presets')
    const presetClass = presetsModule['default'] as new (ctx: unknown, config: unknown) => unknown
    const temp = await mkdtemp(path.join(tmpdir(), 'second-look-04-lib-'))
    try {
      await cp(path.join(ROOT, 'lib', 'index.js'), path.join(temp, 'index.js'))
      if (hostRoot === undefined) throw new Error('host root unavailable')
      const nodeModules = path.join(hostRoot, 'node_modules')
      if (process.platform === 'win32') await symlink(nodeModules, path.join(temp, 'node_modules'), 'junction')
      else await symlink(nodeModules, path.join(temp, 'node_modules'), 'dir')
      const lib = await import(pathToFileURL(path.join(temp, 'index.js')).href) as {
        name: string
        inject: string[]
        apply: (...args: never[]) => unknown
        Config: unknown
      }
      expect(lib.name).toBe('dsh-second-look')
      expect(lib.inject).toEqual(['tools'])

      const session = await makeHostSession('lib-04-session')
      const ctx = new Context()
      ctx.provide('systemPrompt', {
        tools: () => () => undefined,
        section: () => () => undefined,
        context: () => () => undefined,
        getSectionOrder: () => 0,
        getContextOrder: () => 0,
      })
      await ctx.plugin(ToolsService, {})
      await ctx.plugin(nativeRegistry, {})
      ctx.provide('shell', { sandboxMode: 'danger-full-access' })
      ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => undefined })
      ctx.provide('sessions', { get: (id: unknown) => id === session.id ? session : undefined, list: () => [session] })
      ctx.provide('agents', { list: () => [], get: () => undefined })
      ctx.provide('sessionProjections', {
        register: async () => ({
          stateOf: (target: HostSession) => {
            const state = { preset: null as string | null, sandbox: null as string | null, approval: null as string | null, seeded: false }
            for (const event of target.snapshotEvents()) {
              if (event.type === 'permission/preset') state.preset = String(event.data['preset'])
              else if (event.type === 'sandbox/mode') state.sandbox = String(event.data['mode'])
              else if (event.type === 'approval/policy') state.approval = String(event.data['policy'])
              else if (event.type === 'session/end-seed') state.seeded = true
            }
            return state
          },
        }),
      })
      await ctx.plugin(presetClass, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask', name: 'read-only' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'ask', name: 'danger-full-access' },
        },
        defaultPreset: 'read-only',
      })
      const presetService = ctx.permissionPresets
      const before = [...presetService.names]
      expect(before).toEqual(['read-only', 'danger-full-access'])
      const pluginFiber = ctx.plugin(lib, { settingsDir: path.join(temp, 'settings') })
      await pluginFiber
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(presetService.names).toContain('second-look-daily')
      expect(presetService.names).toContain('second-look-strict')
      expect(presetService.catalog().options.map(option => option.value)).toEqual(expect.arrayContaining(['second-look-daily', 'second-look-strict']))
      presetService.set(session, 'second-look-daily')
      expect(presetService.current(session)).toBe('second-look-daily')
      presetService.set(session, 'second-look-strict')
      expect(presetService.current(session)).toBe('second-look-strict')
      expect(session.snapshotEvents().some(event => event.type === 'permission/preset' && event.data['preset'] === 'second-look-strict')).toBe(true)
      await pluginFiber.dispose()
      expect(presetService.names).toEqual(before)
      await ctx.fiber.dispose()
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('renders Chinese permission labels and icons through the real 0.4 Cordis 4.3 client slot/renderer pipeline', async () => {
    const runtime = await createReal04ClientRuntime()
    const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    try {
      // Scenario 1: connection generation and remote:permissionPresets exist before apply.
      const ready = await runtime.makeHarness({ late: false })
      try {
        expect((ready.fiber as unknown as { state: number }).state).toBe(2)
        const permissionEntries = ready.ctx.slots.entries('conversation.input.permission')
        expect(permissionEntries.map(entry => entry.options.priority ?? 0)).toEqual([-10])
        expect(ready.ctx.slots.entries('settings.section').some(entry => entry.options.id === 'second-look')).toBe(true)
        expect(ready.ctx.slots.entries('settings.section.icon').some(entry => entry.options.id === 'second-look')).toBe(true)
        const container = runtime.document.createElement('div')
        runtime.document.body.appendChild(container)
        const root = runtime.ReactDOMClient.createRoot(container)
        runtime.ReactDOM.flushSync(() => { root.render(ready.ctx.slots.renderSlot('root', {})) })
        await wait(60)
        const trigger = container.querySelector<HTMLButtonElement>('.sl-permission')
        expect(trigger).not.toBeNull()
        expect(trigger?.disabled).toBe(false)
        expect(trigger?.textContent).toContain('日常审查')
        expect(trigger?.textContent).not.toContain('加载权限')
        expect(trigger?.querySelector('svg')).not.toBeNull()
        trigger?.click()
        await wait(60)
        const menu = runtime.document.body.querySelector('[role="menu"]')
        expect(menu).not.toBeNull()
        expect(menu?.textContent).toContain('日常审查')
        expect(menu?.textContent).toContain('加强审查')
        expect(menu?.textContent).not.toContain('Routine review')
        expect(menu?.textContent).not.toContain('Enhanced review')
        const items = menu?.querySelectorAll('[role="menuitem"]') ?? []
        expect(items).toHaveLength(5)
        for (const item of items) expect(item.querySelector('svg')).not.toBeNull()
        expect(menu?.innerHTML).toContain('M8 1.75 13 3.6')
        root.unmount()
        ready.disposeRoot()
        container.remove()
      } finally {
        await ready.ctx.fiber.dispose()
      }

      // Scenario 2: connection generation and remote:permissionPresets arrive after apply.
      const late = await runtime.makeHarness({ late: true })
      try {
        expect((late.fiber as unknown as { state: number }).state).toBe(2)
        const container = runtime.document.createElement('div')
        runtime.document.body.appendChild(container)
        const root = runtime.ReactDOMClient.createRoot(container)
        runtime.ReactDOM.flushSync(() => { root.render(late.ctx.slots.renderSlot('root', {})) })
        await wait(40)
        const offline = container.querySelector<HTMLButtonElement>('.sl-permission')
        expect(offline?.disabled).toBe(true)
        expect(offline?.textContent).toContain('权限连接已断开')
        late.generation.set({ id: 1 })
        await wait(50)
        const recovered = container.querySelector<HTMLButtonElement>('.sl-permission')
        expect(recovered).not.toBeNull()
        expect(recovered?.disabled).toBe(false)
        expect(recovered?.textContent).not.toContain('加载权限')
        await runtime.mountPresets(late.ctx)
        await wait(60)
        const trigger = container.querySelector<HTMLButtonElement>('.sl-permission')
        expect(trigger?.textContent).toContain('日常审查')
        trigger?.click()
        await wait(60)
        const menu = runtime.document.body.querySelector('[role="menu"]')
        expect(menu).not.toBeNull()
        expect(menu?.textContent).toContain('日常审查')
        expect(menu?.textContent).toContain('加强审查')
        const items = menu?.querySelectorAll('[role="menuitem"]') ?? []
        expect(items).toHaveLength(5)
        for (const item of items) expect(item.querySelector('svg')).not.toBeNull()
        expect(menu?.innerHTML).toContain('M8 1.75 13 3.6')
        root.unmount()
        late.disposeRoot()
        container.remove()
      } finally {
        await late.ctx.fiber.dispose()
      }
    } finally {
      runtime.close()
    }
  })
})
