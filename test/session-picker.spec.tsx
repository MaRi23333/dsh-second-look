// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionPicker, type SessionPickerProps } from '../src/client/SessionPicker.tsx'
import { accessEn, accessZh } from '../src/client/session-locales.ts'
import { SessionCatalog, snapshotStore, type CatalogHost, type CatalogState } from '../src/client/session-catalog.ts'
import { apply, inject as clientInject } from '../src/client/index.ts'
import type { Context } from '@deepseek-ai/cordis'

// Exercise our picker with the public native primitive contract; native modal
// internals are host-owned, so these stubs expose its acknowledgement boundary.
vi.mock('../src/client/native-primitives.ts', () => ({
  Menu: (props: { open: boolean; anchor: ReactNode; items: { id: string; label: ReactNode; icon?: ReactNode }[]; onSelect: (id: string) => void }) => <>{props.anchor}{props.open ? <div role="menu">{props.items.map(item => <button key={item.id} data-preset={item.id} onClick={() => props.onSelect(item.id)}>{item.icon}{item.label}</button>)}</div> : null}</>,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron" />,
  PermissionIconReadOnlyRegular: () => <svg data-icon="readonly" />,
  PermissionIconWorkspaceWriteRegular: () => <svg data-icon="workspace" />,
  PermissionIconFullAccessRegular: () => <svg data-icon="full" />,
  PermissionIconAutoReviewRegular: () => <svg data-icon="auto" />,
  RiskConfirmation: (props: { title: string; description: string; acknowledged: boolean; onAcknowledgedChange: (value: boolean) => void; onCancel: () => void; onConfirm: () => void; confirmLabel: string }) => <div role="dialog"><h1>{props.title}</h1><p>{props.description}</p><input type="checkbox" checked={props.acknowledged} onChange={event => props.onAcknowledgedChange(event.target.checked)} /><button onClick={props.onCancel}>cancel-dialog</button><button disabled={!props.acknowledged} onClick={props.onConfirm}>{props.confirmLabel}</button></div>,
}))

const ids = ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'second-look-daily', 'second-look-strict']
const catalog = { options: ids.map(value => ({ value, name: value })), defaultOptions: [], defaultPreset: 'read-only' }
let root: Root
let el: HTMLDivElement
let value: string
let store: ReturnType<typeof snapshotStore<CatalogState>>
let select: ReturnType<typeof vi.fn<SessionPickerProps['select']>>
let notify: ReturnType<typeof vi.fn<SessionPickerProps['notify']>>
let retry: ReturnType<typeof vi.fn>
const translator = (dict: typeof accessEn) => (key: string, params?: Record<string, unknown>) => (dict[key as keyof typeof dict] ?? key).replace('{name}', String(params?.name ?? ''))
function props(extra: Partial<SessionPickerProps> = {}): SessionPickerProps {
  return { sessionKey: 'session-a', locked: false, catalogStore: store, retryCatalog: retry, select, notify, useProjection: () => ({ currentValue: value }), t: translator(accessEn), ...extra } as SessionPickerProps
}
async function render(extra: Partial<SessionPickerProps> = {}) { await act(async () => root.render(<SessionPicker {...props(extra)} />)) }
async function click(selector: string) { const target = el.querySelector<HTMLButtonElement>(selector); expect(target).not.toBeNull(); await act(async () => target!.click()) }
async function choose(id: string) { await click('.sl-permission'); await click(`[data-preset="${id}"]`) }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el)
  value = 'read-only'; store = snapshotStore({ value: catalog, connected: true, error: false, revision: 1 } as CatalogState)
  select = vi.fn(async () => true); notify = vi.fn(); retry = vi.fn()
})
afterEach(async () => { await act(async () => root.unmount()); el.remove(); vi.restoreAllMocks() })

it('shows both tiers with localized copy', async () => {
  await render(); await click('.sl-permission')
  expect(el.textContent).toContain('Routine review'); expect(el.textContent).toContain('Enhanced review')
  expect(el.querySelector('[data-preset="second-look"]')).toBeNull()
  expect(el.querySelectorAll('[data-preset^="second-look-"] svg')).toHaveLength(2)
  await render({ t: translator(accessZh) }); expect(el.textContent).toContain('日常审查'); expect(el.textContent).toContain('加强审查')
})
it('submits either tier once, leaves projection confirmation to the host, and recovers from failure', async () => {
  select.mockRejectedValueOnce(new Error('offline'))
  await render(); await choose('second-look-daily')
  expect(select).toHaveBeenLastCalledWith('second-look-daily'); expect(el.textContent).toContain('Switch failed')
  await choose('second-look-strict'); expect(select).toHaveBeenLastCalledWith('second-look-strict'); expect(el.textContent).not.toContain('Switch failed')
  expect(el.querySelector('.sl-permission-label')?.textContent).toBe('Read Only')
  value = 'second-look-strict'; await render(); expect(el.querySelector('.sl-permission-label')?.textContent).toBe('Enhanced review')
})
it('notifies once per confirmed Enhanced-to-Routine switch in the same visible conversation', async () => {
  value = 'second-look-strict'; await render()
  await choose('second-look-daily')
  expect(select).toHaveBeenCalledOnce()
  expect(notify).not.toHaveBeenCalled()
  value = 'second-look-daily'; await render({ t: translator(accessZh) })
  expect(notify).toHaveBeenCalledExactlyOnceWith(accessZh['review.downgraded'])
  expect(el.querySelector('[role="dialog"]')).toBeNull()
  expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
  await render(); expect(notify).toHaveBeenCalledOnce()
  value = 'second-look-strict'; await render()
  value = 'second-look-daily'; await render()
  expect(notify).toHaveBeenCalledTimes(2)
  expect(notify).toHaveBeenLastCalledWith(accessEn['review.downgraded'])
  value = 'second-look-strict'; await render()
  value = 'second-look-daily'; await render({ sessionKey: 'session-b' })
  expect(notify).toHaveBeenCalledTimes(2)
})
it.each(['danger-full-access', 'auto'])('keeps native risk acknowledgement before %s', async id => {
  await render(); await choose(id); expect(select).not.toHaveBeenCalled()
  expect(el.querySelector('[role="dialog"]')?.textContent).toContain(id === 'auto' ? 'without a sandbox' : 'sensitive operations')
  await click('[role="dialog"] button:last-child'); expect(select).not.toHaveBeenCalled()
  await click('[role="dialog"] input'); await click('[role="dialog"] button:last-child'); expect(select).toHaveBeenCalledWith(id)
})
it('revokes confirmation and stale options on catalog invalidation, disconnect and session switch', async () => {
  await render(); await choose('auto')
  await act(async () => store.set({ value: null, connected: false, error: false, revision: 2 }))
  expect(el.querySelector('[role="dialog"]')).toBeNull(); expect(el.querySelector('[role="menu"]')).toBeNull()
  expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
  await act(async () => store.set({ value: null, connected: true, error: true, revision: 3 }))
  await click('.sl-permission'); expect(retry).toHaveBeenCalledOnce()
  await act(async () => store.set({ value: catalog, connected: true, error: false, revision: 4 }))
  await choose('auto'); await render({ sessionKey: 'session-b' }); expect(el.querySelector('[role="dialog"]')).toBeNull()
})
it('ignores a previous session pending result and ignores completion after unmount', async () => {
  let settle!: (ok: boolean) => void
  select.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
  await render(); await choose('second-look-strict'); expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
  await render({ sessionKey: 'session-b' }); await act(async () => settle(false))
  expect(el.textContent).not.toContain('Switch failed'); expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
  select.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
  await choose('second-look-daily'); await act(async () => root.render(null)); await act(async () => settle(false)); expect(el.textContent).toBe('')
})

it('falls back to the native three presets when the catalog fails and still retries', async () => {
  value = 'second-look-daily'
  store.set({ value: null, connected: true, error: true, revision: 3 } as CatalogState)
  await render({ t: translator(accessZh) })
  const trigger = el.querySelector<HTMLButtonElement>('.sl-permission')
  expect(trigger?.disabled).toBe(false)
  await click('.sl-permission')
  expect(retry).toHaveBeenCalledOnce()
  expect(el.querySelector('[role="menu"]')).not.toBeNull()
  const fallback = [...el.querySelectorAll('[data-preset]')].map(node => node.getAttribute('data-preset'))
  expect(fallback).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
  for (const id of fallback) expect(el.querySelector(`[data-preset="${id}"] svg`)).not.toBeNull()
  expect(el.textContent).toContain('仅可查看')
  expect(el.textContent).toContain('工作区内修改')
  expect(el.textContent).toContain('完全权限')
  await click('[data-preset="read-only"]')
  expect(select).toHaveBeenCalledExactlyOnceWith('read-only')
  await click('.sl-permission')
  await click('[data-preset="danger-full-access"]')
  expect(select).toHaveBeenCalledOnce()
  expect(el.querySelector('[role="dialog"]')?.textContent).toContain('完全权限')
  await click('[role="dialog"] input')
  await click('[role="dialog"] button:last-child')
  expect(select).toHaveBeenLastCalledWith('danger-full-access')
})

it('keeps the degraded native fallback menu and risk dialog stable with a real catalog retry', async () => {
  value = 'second-look-daily'
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const remotes: CatalogHost['remote'][] = [
    {
      $on: () => () => undefined,
      get permissionPresets(): never {
        throw new Error('cannot get property "remote:permissionPresets" without inject')
      },
    },
    { $on: () => () => undefined, permissionPresets: undefined },
  ]
  for (const remote of remotes) {
    const catalog = new SessionCatalog({ connection: { generation }, remote })
    try {
      expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
      const revision = catalog.store.getSnapshot().revision
      await render({ catalogStore: catalog.store, retryCatalog: catalog.retry, t: translator(accessZh) })
      const trigger = el.querySelector<HTMLButtonElement>('.sl-permission')
      expect(trigger?.disabled).toBe(false)
      await click('.sl-permission')
      expect(catalog.store.getSnapshot().revision).toBe(revision)
      expect(el.querySelector('[role="menu"]')).not.toBeNull()
      await click('[data-preset="read-only"]')
      expect(select).toHaveBeenLastCalledWith('read-only')
      await click('.sl-permission')
      expect(el.querySelector('[role="menu"]')).not.toBeNull()
      await click('[data-preset="danger-full-access"]')
      expect(select).toHaveBeenCalledTimes(1)
      expect(el.querySelector('[role="dialog"]')).not.toBeNull()
      await click('[role="dialog"] input')
      await click('[role="dialog"] button:last-child')
      expect(select).toHaveBeenLastCalledWith('danger-full-access')
      select.mockClear()
    } finally {
      catalog.dispose()
    }
  }
})

it('keeps the degraded native menu and risk dialog open while real catalog retries hang, time out or fail, then upgrades on success', async () => {
  value = 'second-look-daily'
  const fullCatalog = {
    options: ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'second-look-daily', 'second-look-strict'].map(value => ({ value, name: value })),
    defaultOptions: ['read-only', 'workspace-write', 'danger-full-access'].map(value => ({ value, name: value })),
    defaultPreset: 'read-only',
  }
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  let mode: 'reject' | 'hang' | 'success' = 'reject'
  const catalogRead = vi.fn(async () => {
    if (mode === 'reject') throw new Error('offline')
    if (mode === 'hang') return await new Promise<never>(() => undefined)
    return { ok: true as const, value: fullCatalog }
  })
  const catalog = new SessionCatalog({
    connection: { generation },
    remote: { $on: () => () => undefined, permissionPresets: { catalog: catalogRead } },
  }, { catalogTimeoutMs: 25 })
  try {
    for (let n = 0; n < 6; n += 1) await Promise.resolve()
    expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
    const revision = catalog.store.getSnapshot().revision
    await render({ catalogStore: catalog.store, retryCatalog: catalog.retry, t: translator(accessZh) })

    mode = 'hang'
    await click('.sl-permission')
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
    expect(el.textContent).not.toContain('加载权限')
    expect(el.querySelector('[role="menu"]')).not.toBeNull()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)) })
    expect(catalog.store.getSnapshot().revision).toBe(revision)
    expect(el.querySelector('[role="menu"]')).not.toBeNull()
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
    expect(el.textContent).not.toContain('加载权限')

    await click('.sl-permission')
    expect(el.querySelector('[role="menu"]')).toBeNull()
    await click('.sl-permission')
    expect(el.querySelector('[role="menu"]')).not.toBeNull()
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)) })
    expect(catalog.store.getSnapshot().revision).toBe(revision)
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
    await click('[role="dialog"] input')
    await click('[role="dialog"] button:last-child')
    expect(select).toHaveBeenLastCalledWith('danger-full-access')

    mode = 'success'
    await render({ catalogStore: catalog.store, retryCatalog: catalog.retry, t: translator(accessZh) })
    await click('.sl-permission')
    await act(async () => { for (let n = 0; n < 8; n += 1) await Promise.resolve() })
    expect(catalog.store.getSnapshot().error).toBe(false)
    expect(catalog.store.getSnapshot().value).not.toBeNull()
    expect(catalog.store.getSnapshot().revision).toBeGreaterThan(revision)
    if (el.querySelector('[role="menu"]') === null) await click('.sl-permission')
    expect(el.querySelector('[data-preset="second-look-daily"]')).not.toBeNull()
    expect(el.querySelector('[data-preset="second-look-strict"]')).not.toBeNull()
    expect(el.textContent).toContain('日常审查')
    expect(el.textContent).toContain('加强审查')
  } finally {
    catalog.dispose()
  }
})

it('keeps the degraded native menu and risk dialog open after a host catalog-changed event during an in-flight hung retry', async () => {
  value = 'second-look-daily'
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  let changed!: () => void
  let mode: 'reject' | 'hang' | 'success' = 'reject'
  const fullCatalog = () => ({
    options: ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'second-look-daily', 'second-look-strict'].map(value => ({ value, name: value })),
    defaultOptions: ['read-only', 'workspace-write', 'danger-full-access'].map(value => ({ value, name: value })),
    defaultPreset: 'read-only',
  })
  const read = vi.fn(async () => {
    if (mode === 'reject') throw new Error('offline')
    if (mode === 'hang') return await new Promise<never>(() => undefined)
    return { ok: true as const, value: fullCatalog() }
  })
  const catalog = new SessionCatalog({
    connection: { generation },
    remote: { $on: (_name, fn) => { changed = fn; return () => undefined }, permissionPresets: { catalog: read } },
  }, { catalogTimeoutMs: 25 })
  const flush = async (): Promise<void> => { for (let n = 0; n < 8; n += 1) await Promise.resolve() }
  try {
    await act(async () => { await flush() })
    expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
    const degradedRevision = catalog.store.getSnapshot().revision
    await render({ catalogStore: catalog.store, retryCatalog: catalog.retry, t: translator(accessZh) })

    mode = 'hang'
    await click('.sl-permission')
    expect(el.querySelector('[role="menu"]')).not.toBeNull()
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    const held = (): void => {
      expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true, revision: degradedRevision })
      expect(el.querySelector('[role="dialog"]')).not.toBeNull()
      expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
      expect(el.textContent).not.toContain('加载权限')
      expect(select).not.toHaveBeenCalled()
    }
    held()
    // Path 1a: host catalog-changed events while the in-flight retry is still hung.
    await act(async () => { changed(); changed(); await flush() })
    held()
    // Path 2: host catalog-changed event whose new catalog read rejects/fails.
    mode = 'reject'
    await act(async () => { changed(); await flush() })
    held()
    // Path 1b: host catalog-changed event whose new catalog read stays hung and times out.
    mode = 'hang'
    await act(async () => { changed(); await new Promise(resolve => setTimeout(resolve, 80)) })
    held()

    await click('[role="dialog"] input')
    await click('[role="dialog"] button:last-child')
    expect(select).toHaveBeenCalledExactlyOnceWith('danger-full-access')
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    select.mockClear()

    mode = 'hang'
    await click('.sl-permission')
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    expect(select).not.toHaveBeenCalled()
    mode = 'success'
    await act(async () => { changed(); await flush() })
    expect(catalog.store.getSnapshot().error).toBe(false)
    expect(catalog.store.getSnapshot().value).not.toBeNull()
    expect(catalog.store.getSnapshot().revision).toBeGreaterThan(degradedRevision)
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(select).not.toHaveBeenCalled()
    await click('.sl-permission')
    expect(el.querySelector('[data-preset="second-look-daily"]')).not.toBeNull()
    expect(el.querySelector('[data-preset="second-look-strict"]')).not.toBeNull()
    expect(el.textContent).toContain('日常审查')
    expect(el.textContent).toContain('加强审查')

    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    const liveRevision = catalog.store.getSnapshot().revision
    mode = 'hang'
    await act(async () => { changed(); await flush() })
    expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: false })
    expect(catalog.store.getSnapshot().revision).toBeGreaterThan(liveRevision)
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(el.querySelector('[role="menu"]')).toBeNull()
    expect(select).not.toHaveBeenCalled()

    await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)) })
    expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
    mode = 'hang'
    await click('.sl-permission')
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    await render({ sessionKey: 'session-b', catalogStore: catalog.store, retryCatalog: catalog.retry, t: translator(accessZh) })
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(el.querySelector('[role="menu"]')).toBeNull()

    await click('.sl-permission')
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { generation.set({ id: 2 }); await flush() })
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(el.querySelector('[role="menu"]')).toBeNull()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)) })
    expect(catalog.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
    await click('.sl-permission')
    await click('[data-preset="danger-full-access"]')
    expect(el.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { generation.set(undefined); await flush() })
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(el.querySelector('[role="menu"]')).toBeNull()
    const offline = el.querySelector<HTMLButtonElement>('.sl-permission')
    expect(offline?.disabled).toBe(true)
    expect(offline?.textContent).toContain('权限连接已断开')
  } finally {
    catalog.dispose()
  }
})

it('recovers from a hung preset switch after the select timeout', async () => {
  vi.useFakeTimers()
  try {
    select.mockImplementationOnce(() => new Promise<boolean>(() => undefined))
    await render()
    await choose('second-look-daily')
    expect(select).toHaveBeenCalledWith('second-look-daily')
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
    expect(el.textContent).toContain(accessEn['review.timeout'])
    expect(el.textContent).not.toContain(accessEn['review.failed'])
    await render({ t: translator(accessZh) })
    expect(el.textContent).toContain(accessZh['review.timeout'])
  } finally {
    vi.useRealTimers()
  }
})

it.each([true, false])('keeps the newer selection when a timed-out old switch later resolves %s', async lateResult => {
  vi.useFakeTimers()
  try {
    let settleDaily!: (ok: boolean) => void
    select.mockImplementationOnce(() => new Promise<boolean>(resolve => { settleDaily = resolve }))
    await render({ t: translator(accessZh) })
    await choose('second-look-daily')
    expect(select).toHaveBeenLastCalledWith('second-look-daily')
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
    expect(el.textContent).toContain(accessZh['review.timeout'])
    expect(el.textContent).not.toContain(accessZh['review.failed'])

    await choose('second-look-strict')
    expect(select).toHaveBeenLastCalledWith('second-look-strict')
    value = 'second-look-strict'
    await render({ t: translator(accessZh) })
    expect(el.textContent).not.toContain(accessZh['review.timeout'])
    expect(el.textContent).not.toContain(accessZh['review.failed'])
    expect(el.querySelector('.sl-permission-label')?.textContent).toBe('加强审查')
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)

    await act(async () => { settleDaily(lateResult) })
    await act(async () => { await Promise.resolve() })
    expect(el.querySelector('.sl-permission-label')?.textContent).toBe('加强审查')
    expect(el.textContent).not.toContain(accessZh['review.timeout'])
    expect(el.textContent).not.toContain(accessZh['review.failed'])
    expect(el.querySelector<HTMLButtonElement>('.sl-permission')?.disabled).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('registers the official shadow slot, commands only its bound session, and releases resources', async () => {
  const disposals: (() => void)[] = []
  const commandA = vi.fn(async () => ({ ok: true, value: { matched: true } }))
  const commandB = vi.fn(async () => ({ ok: true, value: { matched: true } }))
  const notifyA = vi.fn()
  const notifyB = vi.fn()
  const unregister = vi.fn()
  const stopEvent = vi.fn()
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  let injected!: (id: string) => SessionPickerInjectedForTest
  let registeredPriority: number | undefined
  const context = {
    locale: { register: () => () => undefined, bind: () => translator(accessEn) },
    effect: (fn: () => void | (() => void)) => { const stop = fn(); if (stop) disposals.push(stop) },
    get: () => ({ generation }),
    on: () => () => undefined,
    remote: { $on: () => stopEvent, permissionPresets: { catalog: async () => ({ ok: true, value: catalog }) } },
    sessions: {
      binding: (id: string) => id === 'session-a' ? { session: { command: commandA } } : id === 'session-b' ? { session: { command: commandB } } : undefined,
      scope: (id: string) => {
        const notify = id === 'session-a' ? notifyA : id === 'session-b' ? notifyB : undefined
        if (notify !== undefined) return { get: () => ({ input: { for: () => ({ notify }) } }) }
      },
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => { disposals.push(fn()) },
      register: (options: { name: string; priority?: number; inject: typeof injected }) => {
        if (options.name === 'conversation.input.permission') { injected = options.inject; registeredPriority = options.priority }
        return unregister
      },
    },
  }
  apply(context as unknown as Context)
  expect(registeredPriority).toBe(-10)
  expect(await injected('session-a').select('second-look-daily')).toBe(true)
  expect(commandA).toHaveBeenCalledWith('/permission second-look-daily'); expect(commandB).not.toHaveBeenCalled()
  expect(await injected('session-b').select('second-look-strict')).toBe(true)
  expect(commandB).toHaveBeenCalledWith('/permission second-look-strict')
  expect(await injected('missing').select('second-look-daily')).toBe(false)
  injected('session-a').notify('composer notice')
  expect(notifyA).toHaveBeenCalledExactlyOnceWith('info', 'composer notice')
  expect(notifyB).not.toHaveBeenCalled()
  expect(commandA).toHaveBeenCalledOnce()
  for (const stop of disposals.reverse()) stop()
  expect(stopEvent).toHaveBeenCalledOnce(); expect(unregister).toHaveBeenCalled()
})
type SessionPickerInjectedForTest = Pick<SessionPickerProps, 'select' | 'notify'>

it('declares colon-era client inject without hard-binding the legacy dotted permissionPresets key', () => {
  expect(clientInject).toEqual(['slots', 'locale', 'connection', 'sessions', 'remote', 'conversation'])
  expect(clientInject).not.toContain('remote.permissionPresets')
})

it('resolves remote:permissionPresets first and refreshes when the namespace arrives late', async () => {
  const disposals: (() => void)[] = []
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const colonCatalog = { options: [{ value: 'colon', name: 'colon' }], defaultOptions: [], defaultPreset: 'colon' }
  let colonService: { catalog: () => Promise<{ ok: true; value: typeof colonCatalog }> } | undefined
  let injected!: (id: string) => { catalogStore: { getSnapshot: () => { value: { options: { value: string }[] } | null; connected: boolean; error: boolean } } }
  let serviceListener: ((name: string) => void) | undefined
  const context = {
    locale: { register: () => () => undefined, bind: () => translator(accessEn) },
    effect: (fn: () => void | (() => void)) => { const stop = fn(); if (stop) disposals.push(stop) },
    get: (name: string) => {
      if (name === 'connection') return { generation }
      if (name === 'remote:permissionPresets') return colonService
      if (name === 'remote.permissionPresets') return undefined
      if (name === 'remote') return { $on: () => () => undefined }
      return undefined
    },
    on: (name: string, listener: (key: string) => void) => {
      if (name === 'internal/service') serviceListener = listener
      return () => undefined
    },
    remote: { $on: () => () => undefined, permissionPresets: undefined },
    sessions: {
      binding: () => undefined,
      scope: () => undefined,
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => { disposals.push(fn()) },
      register: (options: { name: string; inject: (id: string) => unknown }) => {
        if (options.name === 'conversation.input.permission') injected = options.inject as typeof injected
        return () => undefined
      },
    },
  }
  apply(context as unknown as Context)
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  expect(injected('session-a').catalogStore.getSnapshot().value).toBeNull()
  expect(injected('session-a').catalogStore.getSnapshot().error).toBe(true)
  colonService = { catalog: async () => ({ ok: true, value: colonCatalog }) }
  serviceListener?.('remote:permissionPresets')
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  expect(injected('session-a').catalogStore.getSnapshot().value?.options[0]?.value).toBe('colon')
  expect(injected('session-a').catalogStore.getSnapshot().error).toBe(false)
  for (const stop of disposals.reverse()) stop()
})

it('never touches a throwing Cordis 4.3 associated getter when remote:permissionPresets is ready', async () => {
  const disposals: (() => void)[] = []
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const colonCatalog = { options: [{ value: 'colon', name: 'colon' }], defaultOptions: [], defaultPreset: 'colon' }
  let injected!: (id: string) => { catalogStore: { getSnapshot: () => { value: { options: { value: string }[] } | null; connected: boolean; error: boolean } } }
  let associatedReads = 0
  const remoteBase = {
    $on: () => () => undefined,
    get permissionPresets() {
      associatedReads += 1
      throw new Error('cannot get property "remote:permissionPresets" without inject')
    },
  }
  const context = {
    locale: { register: () => () => undefined, bind: () => translator(accessEn) },
    effect: (fn: () => void | (() => void)) => { const stop = fn(); if (stop) disposals.push(stop) },
    get: (name: string) => {
      if (name === 'connection') return { generation }
      if (name === 'remote:permissionPresets') return { catalog: async () => ({ ok: true, value: colonCatalog }) }
      if (name === 'remote.permissionPresets') return undefined
      return undefined
    },
    on: () => () => undefined,
    remote: remoteBase,
    sessions: { binding: () => undefined, scope: () => undefined },
    slots: {
      inject: (_name: string, fn: () => () => void) => { disposals.push(fn()) },
      register: (options: { name: string; inject: (id: string) => unknown }) => {
        if (options.name === 'conversation.input.permission') injected = options.inject as typeof injected
        return () => undefined
      },
    },
  }
  expect(() => apply(context as unknown as Context)).not.toThrow()
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  expect(associatedReads).toBe(0)
  expect(injected('session-a').catalogStore.getSnapshot().value?.options[0]?.value).toBe('colon')
  expect(injected('session-a').catalogStore.getSnapshot().error).toBe(false)
  for (const stop of disposals.reverse()) stop()
})

it('survives a throwing Cordis 4.3 associated getter when connection and permissionPresets arrive late', async () => {
  const disposals: (() => void)[] = []
  const generation = snapshotStore<{ id: number } | undefined>(undefined)
  const colonCatalog = { options: [{ value: 'colon-late', name: 'colon-late' }], defaultOptions: [], defaultPreset: 'colon-late' }
  let colonService: { catalog: () => Promise<{ ok: true; value: typeof colonCatalog }> } | undefined
  let injected!: (id: string) => { catalogStore: { getSnapshot: () => { value: { options: { value: string }[] } | null; connected: boolean; error: boolean } } }
  let serviceListener: ((name: string) => void) | undefined
  const remoteBase = {
    $on: () => () => undefined,
    get permissionPresets() {
      throw new Error('cannot get property "remote:permissionPresets" without inject')
    },
  }
  const context = {
    locale: { register: () => () => undefined, bind: () => translator(accessEn) },
    effect: (fn: () => void | (() => void)) => { const stop = fn(); if (stop) disposals.push(stop) },
    get: (name: string) => {
      if (name === 'connection') return { generation }
      if (name === 'remote:permissionPresets') return colonService
      if (name === 'remote.permissionPresets') return undefined
      return undefined
    },
    on: (name: string, listener: (key: string) => void) => {
      if (name === 'internal/service') serviceListener = listener
      return () => undefined
    },
    remote: remoteBase,
    sessions: { binding: () => undefined, scope: () => undefined },
    slots: {
      inject: (_name: string, fn: () => () => void) => { disposals.push(fn()) },
      register: (options: { name: string; inject: (id: string) => unknown }) => {
        if (options.name === 'conversation.input.permission') injected = options.inject as typeof injected
        return () => undefined
      },
    },
  }
  expect(() => apply(context as unknown as Context)).not.toThrow()
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  expect(injected('session-a').catalogStore.getSnapshot().connected).toBe(false)
  generation.set({ id: 1 })
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  const degraded = injected('session-a').catalogStore.getSnapshot()
  expect(degraded.connected).toBe(true)
  expect(degraded.value).toBeNull()
  expect(degraded.error).toBe(true)
  colonService = { catalog: async () => ({ ok: true, value: colonCatalog }) }
  serviceListener?.('remote:permissionPresets')
  for (let n = 0; n < 6; n += 1) await Promise.resolve()
  const loaded = injected('session-a').catalogStore.getSnapshot()
  expect(loaded.error).toBe(false)
  expect(loaded.value?.options[0]?.value).toBe('colon-late')
  for (const stop of disposals.reverse()) stop()
})
