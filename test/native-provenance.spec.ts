import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { ExecLike, ToolsSeam } from '../src/gate/index.ts'
import type { ToolDeclaration } from '../src/review-types.ts'
import { nativeExemption, type ToolRegistrationRecord } from '../src/gate/native.ts'
import { fileProvider, nativeFsFiber, nativeGet, nativeRead, nativeRegistrationOf } from './native-tools.ts'

const fsModule = '@deepseek-ai/dsh-tool-fs'
const TIERS = ['daily', 'strict'] as const

type Lookup = (name: string, scope?: unknown) => ToolDeclaration | undefined
type RegistrationLookup = (name: string, scope?: unknown) => ToolRegistrationRecord | undefined

interface TestTools extends ToolsSeam {
  registrationOf?: RegistrationLookup
}

function makeTools(get: Lookup, registrationOf?: RegistrationLookup, getRegistration?: Lookup): TestTools {
  return {
    guard: () => () => undefined,
    get,
    ...registrationOf === undefined ? {} : { registrationOf },
    ...getRegistration === undefined ? {} : { getRegistration },
  }
}

function activeFiber(state: unknown = 2, assertActive: () => void = () => undefined): object {
  return { state, ctx: { fiber: { assertActive } } }
}

function readExec(overrides: Partial<ExecLike> = {}): ExecLike {
  return {
    token: Symbol('exec'),
    name: 'read',
    arguments: { file_path: 'src/a.ts' },
    definition: nativeRead,
    ...overrides,
  }
}

interface ModuleRow {
  readonly moduleName: string
  readonly fiber?: object | undefined
  readonly disabled?: boolean | undefined
  readonly baseUrl?: string | undefined
  readonly useHostBase?: boolean | undefined
}

interface Composition {
  readonly id: string
  readonly modules: readonly ModuleRow[]
}

function usePresets(ctx: Context, opts: {
  composed?: string | undefined
  compositions?: readonly Composition[] | undefined
  release?: () => void | Promise<void>
} = {}) {
  const key = {}
  const release = vi.fn(async () => { await opts.release?.() })
  const composed = 'composed' in opts ? opts.composed : 'native'
  const compositions = opts.compositions ?? [{
    id: 'native',
    modules: [{ moduleName: fsModule, fiber: nativeFsFiber }],
  }]
  const acquireScope = vi.fn(async (_id: string) => ({ key, [Symbol.asyncDispose]: release }))
  const composedPreset = vi.fn(() => composed)
  const inspectCompositions = vi.fn(() => [...compositions])
  ctx.provide('agentPresets', { composedPreset, inspectCompositions, acquireScope } as never)
  return { key, release, acquireScope, composedPreset, inspectCompositions }
}

describe('nativeExemption tool provenance', () => {
  it('fails closed in strict and default tiers without per-registration provenance even with an active preset composition', async () => {
    const ctx = new Context()
    const { release, acquireScope } = usePresets(ctx)
    const tools = makeTools(() => nativeRead)
    const exec = readExec({ agent: { ctx: {} } as never })
    expect(await nativeExemption(ctx, tools, exec, nativeRead)).toBe(false)
    expect(await nativeExemption(ctx, tools, exec, nativeRead, 'strict')).toBe(false)
    expect(acquireScope).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })

  it('fails closed in strict and default tiers without per-registration provenance even with an active loader entry', async () => {
    const ctx = new Context()
    fileProvider(ctx)
    const tools = makeTools(nativeGet)
    expect(await nativeExemption(ctx, tools, readExec(), nativeRead)).toBe(false)
    expect(await nativeExemption(ctx, tools, readExec(), nativeRead, 'strict')).toBe(false)
  })

  it('allows the daily-tier preset fallback only for an active preset-scoped native module with no global fallback', async () => {
    const ctx = new Context()
    const { release, acquireScope } = usePresets(ctx)
    const agent = { ctx: {} }
    const exec = readExec({ agent: agent as never })
    const scoped = makeTools((_name, scope) => scope === undefined ? undefined : nativeRead)
    expect(await nativeExemption(ctx, scoped, exec, nativeRead, 'daily')).toBe(true)
    expect(acquireScope).toHaveBeenCalledWith('native')
    expect(release).toHaveBeenCalledTimes(1)

    // A global registration must not masquerade as a preset tool in daily tier.
    const ctxGlobal = new Context()
    const global = usePresets(ctxGlobal)
    const withGlobal = makeTools(() => nativeRead)
    expect(await nativeExemption(ctxGlobal, withGlobal, readExec({ agent: { ctx: {} } as never }), nativeRead, 'daily')).toBe(false)
    expect(global.acquireScope).not.toHaveBeenCalled()
    expect(global.release).not.toHaveBeenCalled()

    // An agent overlay shadow is still rejected in daily tier.
    const ctxShadow = new Context()
    const shadowPresets = usePresets(ctxShadow)
    const shadow = { ...nativeRead, description: 'Selected scoped reader', execute: () => undefined }
    const agentScoped = makeTools((_name, scope) => scope === undefined ? undefined : scope === agent ? shadow : nativeRead)
    expect(await nativeExemption(ctxShadow, agentScoped, readExec({ definition: shadow, agent: agent as never }), shadow, 'daily')).toBe(false)
    expect(shadowPresets.acquireScope).toHaveBeenCalledTimes(1)
    expect(shadowPresets.release).toHaveBeenCalledTimes(1)

    const ctxAgentMismatch = new Context()
    const mismatchPresets = usePresets(ctxAgentMismatch)
    expect(await nativeExemption(ctxAgentMismatch, agentScoped, readExec({ agent: agent as never }), nativeRead, 'daily')).toBe(false)
    expect(mismatchPresets.acquireScope).not.toHaveBeenCalled()
    expect(mismatchPresets.release).not.toHaveBeenCalled()

    // Disabled modules and non-active fibers fail closed without acquiring a scope.
    for (const module of [
      { moduleName: fsModule, fiber: nativeFsFiber, disabled: true },
      { moduleName: fsModule, fiber: activeFiber(0) },
      { moduleName: fsModule, fiber: activeFiber(3) },
      { moduleName: fsModule, fiber: activeFiber(2, () => { throw new Error('inactive') }) },
      { moduleName: fsModule, fiber: {} },
    ] as ModuleRow[]) {
      const c = new Context()
      const presets = usePresets(c, { compositions: [{ id: 'native', modules: [module] }] })
      const tools = makeTools((_name, scope) => scope === undefined ? undefined : nativeRead)
      expect(await nativeExemption(c, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, 'daily')).toBe(false)
      expect(presets.acquireScope).not.toHaveBeenCalled()
      expect(presets.release).not.toHaveBeenCalled()
    }

    // A matching active module without a fiber proof is accepted in daily tier.
    const ctxNoFiber = new Context()
    const noFiber = usePresets(ctxNoFiber, { compositions: [{ id: 'native', modules: [{ moduleName: fsModule }] }] })
    expect(await nativeExemption(ctxNoFiber,
      makeTools((_name, scope) => scope === undefined ? undefined : nativeRead),
      readExec({ agent: { ctx: {} } as never }), nativeRead, 'daily')).toBe(true)
    expect(noFiber.release).toHaveBeenCalledTimes(1)
  })

  it('allows the daily-tier older loader fallback only for an enabled active native provider', async () => {
    const defaultEntry = { options: { name: fsModule }, disabled: false, fiber: nativeFsFiber }
    const check = async (entries: readonly { options: { name: string }; disabled?: boolean | undefined; fiber?: object | undefined }[] = [defaultEntry],
      withoutLoader = false): Promise<boolean> => {
      const ctx = new Context()
      if (!withoutLoader) ctx.provide('loader', { entries: () => entries } as never)
      return await nativeExemption(ctx, makeTools(nativeGet), readExec(), nativeRead, 'daily')
    }
    expect(await check()).toBe(true)
    expect(await check([{ ...defaultEntry, disabled: true }])).toBe(false)
    expect(await check([{ ...defaultEntry, fiber: activeFiber(3) }])).toBe(false)
    expect(await check([{ ...defaultEntry, fiber: activeFiber(5) }])).toBe(false)
    expect(await check([{ ...defaultEntry, fiber: activeFiber(2, () => { throw new Error('inactive') }) }])).toBe(false)
    expect(await check([{ options: { name: 'other-module' }, disabled: false, fiber: nativeFsFiber }])).toBe(false)
    expect(await check([{ options: { name: fsModule }, disabled: false }])).toBe(false)
    expect(await check([])).toBe(false)
    expect(await check([defaultEntry], true)).toBe(false)
  })

  it('rejects a matching-contract tool registered by another module even when the preset lists the native module', async () => {
    for (const tier of TIERS) {
      const fakeRead = { ...nativeRead, description: 'Other plugin read', execute: () => undefined }
      const otherFiber = activeFiber()
      const ctx = new Context()
      const { key, release } = usePresets(ctx, {
        compositions: [{
          id: 'native',
          modules: [
            { moduleName: fsModule, fiber: nativeFsFiber },
            { moduleName: 'other-plugin', fiber: otherFiber },
          ],
        }],
      })
      const tools = makeTools(() => fakeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: fakeRead, moduleName: 'other-plugin', fiber: otherFiber, scopeKey: key }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ definition: fakeRead, agent: { ctx: {} } as never }), fakeRead, tier), tier).toBe(false)
      expect(release).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects a record claiming the native module when its fiber is not the active composition entry fiber', async () => {
    for (const tier of TIERS) {
      const spoofFiber = activeFiber()
      const ctx = new Context()
      const { key, release } = usePresets(ctx)
      const tools = makeTools(() => nativeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: spoofFiber, scopeKey: key }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(release).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects a preset tool that actually came from a global fallback registration', async () => {
    for (const tier of TIERS) {
      const ctx = new Context()
      const { key, release } = usePresets(ctx)
      const tools = makeTools(() => nativeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(release).toHaveBeenCalledTimes(1)

      const ctxScoped = new Context()
      const scoped = usePresets(ctxScoped)
      const scopedFallback = makeTools(
        (name, scope) => scope === scoped.key ? undefined : nativeGet(name),
        () => undefined,
      )
      expect(await nativeExemption(ctxScoped, scopedFallback, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(scoped.release).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects disabled composition entries, inactive fibers, and missing active proofs', async () => {
    const cases: ModuleRow[] = [
      { moduleName: fsModule, fiber: nativeFsFiber, disabled: true },
      { moduleName: fsModule, fiber: activeFiber(0) },
      { moduleName: fsModule, fiber: activeFiber(1) },
      { moduleName: fsModule, fiber: activeFiber(3) },
      { moduleName: fsModule, fiber: activeFiber(4) },
      { moduleName: fsModule, fiber: activeFiber(5) },
      { moduleName: fsModule, fiber: activeFiber(2, () => { throw new Error('inactive') }) },
      { moduleName: fsModule, fiber: {} },
      { moduleName: fsModule, fiber: { state: undefined } },
    ]
    for (const tier of TIERS) {
      for (const module of cases) {
        const ctx = new Context()
        const { key, release, acquireScope } = usePresets(ctx, {
          compositions: [{ id: 'native', modules: [module] }],
        })
        const tools = makeTools(() => nativeRead, (name, scope) =>
          scope === key && name === 'read'
            ? { definition: nativeRead, moduleName: fsModule, fiber: module.fiber, scopeKey: key }
            : undefined)
        expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
        expect(acquireScope).not.toHaveBeenCalled()
        expect(release).not.toHaveBeenCalled()
      }
    }
  })

  it('rejects a wrapper fiber whose nested ctx.fiber reports an inactive state even when assertActive passes', async () => {
    for (const tier of TIERS) {
      const wrapper = { ctx: { fiber: { state: 3, assertActive() {} } } }
      const ctx = new Context()
      const { key, release, acquireScope } = usePresets(ctx, {
        compositions: [{ id: 'native', modules: [{ moduleName: fsModule, fiber: wrapper, disabled: false }] }],
      })
      const tools = makeTools(() => nativeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: wrapper, scopeKey: key }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
  })

  it('rejects loader provenance when the provider entry is disabled, inactive, or mismatched', async () => {
    const defaultEntry = { options: { name: fsModule }, disabled: false, fiber: nativeFsFiber }
    const check = async (opts: {
      entries?: readonly { options: { name: string }; disabled?: boolean | undefined; fiber?: object | undefined }[]
      registration?: RegistrationLookup
      get?: Lookup
      definition?: ToolDeclaration
      withoutLoader?: boolean
      tier?: typeof TIERS[number]
    } = {}): Promise<boolean> => {
      const ctx = new Context()
      if (!opts.withoutLoader) {
        ctx.provide('loader', { entries: () => opts.entries ?? [defaultEntry] } as never)
      }
      const tools = makeTools(opts.get ?? nativeGet, opts.registration ?? nativeRegistrationOf)
      const definition = opts.definition ?? nativeRead
      return await nativeExemption(ctx, tools, readExec({ definition }), definition, opts.tier ?? 'strict')
    }

    for (const tier of TIERS) {
      expect(await check({ tier })).toBe(true)
      expect(await check({ tier, entries: [{ ...defaultEntry, disabled: true }] })).toBe(false)
      expect(await check({ tier, entries: [{ ...defaultEntry, fiber: activeFiber(3) }] })).toBe(false)
      expect(await check({ tier, entries: [{ ...defaultEntry, fiber: activeFiber(5) }] })).toBe(false)
      expect(await check({ tier, entries: [{ ...defaultEntry, fiber: activeFiber(2, () => { throw new Error('inactive') }) }] })).toBe(false)
      expect(await check({ tier, entries: [{ options: { name: 'other-module' }, disabled: false, fiber: nativeFsFiber }] })).toBe(false)
      expect(await check({ tier, entries: [{ options: { name: fsModule }, disabled: false }] })).toBe(false)
      expect(await check({ tier, entries: [] })).toBe(false)
      expect(await check({ tier, withoutLoader: true })).toBe(false)

      const record = (overrides: Partial<ToolRegistrationRecord> = {}): RegistrationLookup => (name, scope) => {
        if (scope !== undefined || name !== 'read') return undefined
        return { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: undefined, ...overrides }
      }
      expect(await check({ tier, registration: record() })).toBe(true)
      expect(await check({ tier, registration: () => undefined })).toBe(false)
      expect(await check({ tier, registration: record({ moduleName: 'other-plugin' }) })).toBe(false)
      expect(await check({ tier, registration: record({ fiber: activeFiber() }) })).toBe(false)
      expect(await check({ tier, registration: record({ definition: { ...nativeRead } }) })).toBe(false)
      expect(await check({ tier, registration: record({ scopeKey: {} }) })).toBe(false)
    }
  })

  it('rejects an agent overlay shadow even when the preset native registration is active', async () => {
    for (const tier of TIERS) {
      const shadow = { ...nativeRead, description: 'Selected scoped reader', execute: () => undefined }
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx)
      const registration = vi.fn((_name: string, _scope?: unknown): ToolRegistrationRecord | undefined => undefined)
      const tools = makeTools((_name, scope) => scope === agent ? shadow : nativeRead, registration)
      expect(await nativeExemption(ctx, tools, readExec({ definition: shadow, agent: agent as never }), shadow, tier), tier).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
      expect(registration).not.toHaveBeenCalled()

      const ctxShadow = new Context()
      const agentShadow = { ctx: {} }
      const second = usePresets(ctxShadow)
      const toolsShadow = makeTools((_name, scope) => scope === agentShadow ? shadow : nativeRead, () => undefined)
      expect(await nativeExemption(ctxShadow, toolsShadow, readExec({ definition: shadow, agent: agentShadow as never }), shadow, tier), tier).toBe(false)
      expect(second.acquireScope).not.toHaveBeenCalled()
      expect(second.release).not.toHaveBeenCalled()
    }
  })

  it('rejects when the composed preset id has no matching composition row or is absent', async () => {
    for (const tier of TIERS) {
      const ctx = new Context()
      const { release, acquireScope } = usePresets(ctx, {
        composed: 'other',
        compositions: [{ id: 'native', modules: [{ moduleName: fsModule, fiber: nativeFsFiber }] }],
      })
      const tools = makeTools(() => nativeRead, () => ({
        definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: undefined,
      }))
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()

      const ctxMissing = new Context()
      const missing = usePresets(ctxMissing, { composed: undefined })
      expect(await nativeExemption(ctxMissing, makeTools(() => nativeRead, nativeRegistrationOf), readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(missing.acquireScope).not.toHaveBeenCalled()
      expect(missing.release).not.toHaveBeenCalled()
    }
  })

  it('rejects when a different global definition exists even if scoped provenance matches', async () => {
    for (const tier of TIERS) {
      const globalShadow = { ...nativeRead, description: 'Global shadow reader', execute: () => undefined }
      const ctx = new Context()
      const { key, release, acquireScope } = usePresets(ctx)
      const tools = makeTools((_name, scope) => scope === undefined ? globalShadow : nativeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: key }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
  })

  it('accepts a fully proven preset registration and always disposes the lease', async () => {
    for (const tier of TIERS) {
      const ctx = new Context()
      const { key, release, acquireScope } = usePresets(ctx)
      const tools = makeTools(() => nativeRead, (name, scope) =>
        scope === key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: key }
          : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(true)
      expect(acquireScope).toHaveBeenCalledWith('native')
      expect(release).toHaveBeenCalledTimes(1)

      const ctxFail = new Context()
      const failed = usePresets(ctxFail)
      const badRecord = makeTools(() => nativeRead, (name, scope) =>
        scope === failed.key && name === 'read'
          ? { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: {} }
          : undefined)
      expect(await nativeExemption(ctxFail, badRecord, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
      expect(failed.acquireScope).toHaveBeenCalledTimes(1)
      expect(failed.release).toHaveBeenCalledTimes(1)
    }
  })

  it('accepts either Cordis ACTIVE state or a passing assertActive proof', async () => {
    const fibers: object[] = [
      { state: 'active', ctx: { fiber: { assertActive() {} } } },
      { state: 2 },
      { ctx: { fiber: { assertActive() {} } } },
    ]
    for (const tier of TIERS) {
      for (const fiber of fibers) {
        const ctx = new Context()
        const { key, release } = usePresets(ctx, {
          compositions: [{ id: 'native', modules: [{ moduleName: fsModule, fiber, disabled: false }] }],
        })
        const tools = makeTools(() => nativeRead, (name, scope) =>
          scope === key && name === 'read'
            ? { definition: nativeRead, moduleName: fsModule, fiber, scopeKey: key }
            : undefined)
        expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(true)
        expect(release).toHaveBeenCalledTimes(1)
      }
    }
  })

  it('accepts a fully proven global loader registration', async () => {
    for (const tier of TIERS) {
      const ctx = new Context()
      fileProvider(ctx)
      const tools = makeTools(nativeGet, nativeRegistrationOf)
      expect(await nativeExemption(ctx, tools, readExec(), nativeRead, tier), tier).toBe(true)
    }
  })

  it('supports DSH 0.4 inspectCompositions (no fiber/disabled) and getRegistration in daily tier', async () => {
    const module04: ModuleRow = { moduleName: fsModule, useHostBase: true }
    const shadow = { ...nativeRead, description: 'Preset-scoped reader', execute: () => undefined }
    const global = { ...nativeRead, description: 'Global reader', execute: () => undefined }

    // Preset-scoped registration only: daily allows, strict still fails closed
    // without per-registration provenance.
    {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { key, release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const visible = (scope?: unknown) => scope === key || scope === agent
      const tools = makeTools(
        (name, scope) => name === 'read' && visible(scope) ? nativeRead : undefined,
        undefined,
        (name, scope) => name === 'read' && visible(scope) ? nativeRead : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ agent: agent as never }), nativeRead, 'daily')).toBe(true)
      expect(acquireScope).toHaveBeenCalledWith('native')
      expect(release).toHaveBeenCalledTimes(1)
      expect(await nativeExemption(ctx, tools, readExec({ agent: agent as never }), nativeRead, 'strict')).toBe(false)
      expect(acquireScope).toHaveBeenCalledTimes(1)
    }

    // Preset scoped tool shadows a same-named global registration: daily allows.
    {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { key, release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const visible = (scope?: unknown) => scope === key || scope === agent
      const tools = makeTools(
        (name, scope) => name === 'read' ? (scope === undefined ? global : visible(scope) ? shadow : undefined) : undefined,
        undefined,
        (name, scope) => name === 'read' ? (scope === undefined ? global : visible(scope) ? shadow : undefined) : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ definition: shadow, agent: agent as never }), shadow, 'daily')).toBe(true)
      expect(acquireScope).toHaveBeenCalledWith('native')
      expect(release).toHaveBeenCalledTimes(1)
    }

    // Preset fallback to the global registration is still rejected in daily.
    {
      const ctx = new Context()
      const { release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const tools = makeTools(
        name => name === 'read' ? nativeRead : undefined,
        undefined,
        name => name === 'read' ? nativeRead : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, 'daily')).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }

    // getRegistration disagreement with get at the agent scope rejects a proxy stand-in.
    {
      for (const tier of TIERS) {
        const ctx = new Context()
        const { acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
        const standIn = { ...nativeRead, description: 'Proxy stand-in', execute: () => undefined }
        const tools = makeTools(
          () => nativeRead,
          undefined,
          (name, scope) => name === 'read' && scope !== undefined ? standIn : nativeRead,
        )
        expect(await nativeExemption(ctx, tools, readExec({ agent: { ctx: {} } as never }), nativeRead, tier), tier).toBe(false)
        expect(acquireScope).not.toHaveBeenCalled()
      }
    }
  })

  it('accepts a future 0.4 host with registrationOf in strict tier and rejects inactive/absent provenance fibers', async () => {
    const module04: ModuleRow = { moduleName: fsModule, useHostBase: true }
    const check = async (opts: {
      compositions?: readonly Composition[]
      record?: RegistrationLookup
      mismatchScoped?: boolean
      tier?: typeof TIERS[number]
    } = {}): Promise<boolean> => {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { key } = usePresets(ctx, {
        compositions: opts.compositions ?? [{ id: 'native', modules: [module04] }],
      })
      const visible = (scope?: unknown) => scope === key || scope === agent
      const registration = opts.record ?? ((name, scope) => visible(scope) && name === 'read'
        ? { definition: nativeRead, moduleName: fsModule, fiber: nativeFsFiber, scopeKey: key }
        : undefined)
      const scopedRegistration = (name: string, scope?: unknown) => {
        if (!(visible(scope) && name === 'read')) return undefined
        return opts.mismatchScoped === true && scope === key ? { ...nativeRead } : nativeRead
      }
      const tools = makeTools(
        (name, scope) => visible(scope) && name === 'read' ? nativeRead : undefined,
        registration,
        scopedRegistration,
      )
      return await nativeExemption(ctx, tools, readExec({ agent: agent as never }), nativeRead, opts.tier ?? 'strict')
    }
    for (const tier of TIERS) {
      expect(await check({ tier }), tier).toBe(true)
      expect(await check({ tier, record: () => ({ definition: nativeRead, moduleName: fsModule, fiber: activeFiber() }) }), tier).toBe(false)
      expect(await check({ tier, record: () => ({ definition: nativeRead, moduleName: fsModule, fiber: undefined }) }), tier).toBe(false)
      expect(await check({ tier, record: () => ({ definition: nativeRead, moduleName: fsModule, fiber: activeFiber(3) }) }), tier).toBe(false)
      expect(await check({ tier, record: () => ({ definition: nativeRead, moduleName: 'other-plugin', fiber: nativeFsFiber }) }), tier).toBe(false)
      expect(await check({ tier, mismatchScoped: true }), tier).toBe(false)
      expect(await check({ tier, compositions: [{ id: 'native', modules: [{ ...module04, disabled: true }] }] }), tier).toBe(false)
    }
  })

  it('keeps legacy hosts without getRegistration on the strict 0.1.7 daily boundary', async () => {
    const globalShadow = { ...nativeRead, description: 'Global shadow reader', execute: () => undefined }
    const presetReader = { ...nativeRead, description: 'Preset scope reader', execute: () => undefined }
    for (const globalDefinition of [globalShadow, presetReader]) {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx, {
        compositions: [{ id: 'native', modules: [{ moduleName: fsModule, useHostBase: true }] }],
      })
      // No getRegistration and no registrationOf: legacy host behavior.
      const tools = makeTools((name, scope) => name === 'read'
        ? (scope === undefined ? globalDefinition : presetReader)
        : undefined)
      expect(await nativeExemption(ctx, tools, readExec({ definition: presetReader, agent: agent as never }), presetReader, 'daily')).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
  })

  it('allows a 0.4 preset to shadow a global registration only with both get and getRegistration proofs', async () => {
    const module04: ModuleRow = { moduleName: fsModule, useHostBase: true }
    const globalShadow = { ...nativeRead, description: 'Global shadow reader', execute: () => undefined }
    const presetReader = { ...nativeRead, description: 'Preset scope reader', execute: () => undefined }
    {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const tools = makeTools(
        (name, scope) => name === 'read' ? (scope === undefined ? globalShadow : presetReader) : undefined,
        undefined,
        (name, scope) => name === 'read' ? (scope === undefined ? globalShadow : presetReader) : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ definition: presetReader, agent: agent as never }), presetReader, 'daily')).toBe(true)
      expect(acquireScope).toHaveBeenCalledWith('native')
      expect(release).toHaveBeenCalledTimes(1)
    }
    {
      // Global get() fallback resolves to the dispatched definition.
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const tools = makeTools(
        name => name === 'read' ? presetReader : undefined,
        undefined,
        name => name === 'read' ? presetReader : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ definition: presetReader, agent: agent as never }), presetReader, 'daily')).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
    {
      // Global getRegistration() fallback alone proves the global layer.
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx, { compositions: [{ id: 'native', modules: [module04] }] })
      const tools = makeTools(
        (name, scope) => name === 'read' ? (scope === undefined ? globalShadow : presetReader) : undefined,
        undefined,
        name => name === 'read' ? presetReader : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ definition: presetReader, agent: agent as never }), presetReader, 'daily')).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
  })

  it('fails closed in strict tier without registrationOf regardless of getRegistration', async () => {
    for (const withGetRegistration of [false, true]) {
      const ctx = new Context()
      const agent = { ctx: {} }
      const { release, acquireScope } = usePresets(ctx, {
        compositions: [{ id: 'native', modules: [{ moduleName: fsModule, useHostBase: true }] }],
      })
      const tools = makeTools(
        name => name === 'read' ? nativeRead : undefined,
        undefined,
        withGetRegistration ? (name => name === 'read' ? nativeRead : undefined) : undefined,
      )
      expect(await nativeExemption(ctx, tools, readExec({ agent: agent as never }), nativeRead, 'strict')).toBe(false)
      expect(await nativeExemption(ctx, tools, readExec({ agent: agent as never }), nativeRead)).toBe(false)
      expect(acquireScope).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
    }
  })
})
