import { expect, it, vi } from 'vitest'
import { SessionCatalog, snapshotStore, type CatalogHost } from '../src/client/session-catalog.ts'
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client'

const catalog = (id: string): PermissionCatalog => ({ options: [{ value: id, name: id }], defaultOptions: [], defaultPreset: id })
const flush = async () => { for (let n = 0; n < 6; n++) await Promise.resolve() }
it('withdraws on disconnect, ignores late generations, and refreshes catalog changes', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const reads: ((result: { ok: true; value: PermissionCatalog }) => void)[] = []
  const read = vi.fn(() => new Promise<{ ok: true; value: PermissionCatalog }>(resolve => { reads.push(resolve) }))
  let changed!: () => void
  const stopEvent = vi.fn()
  const host: CatalogHost = { connection: { generation }, remote: { $on: (_name, fn) => { changed = fn; return stopEvent }, permissionPresets: { catalog: read } } }
  const directory = new SessionCatalog(host)
  await flush(); expect(read).toHaveBeenCalledTimes(1)
  generation.set(undefined); expect(directory.store.getSnapshot().value).toBeNull(); expect(directory.store.getSnapshot().connected).toBe(false)
  generation.set({ id: 2 }); await flush()
  reads[0]!({ ok: true, value: catalog('stale') }); await flush(); expect(directory.store.getSnapshot().value).toBeNull()
  reads[1]!({ ok: true, value: catalog('current') }); await flush(); expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('current')
  changed(); expect(directory.store.getSnapshot().value).toBeNull(); await flush()
  reads[2]!({ ok: true, value: catalog('changed') }); await flush(); expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('changed')
  changed(); await flush(); directory.dispose(); reads[3]!({ ok: true, value: catalog('disposed') }); await flush()
  expect(directory.store.getSnapshot().value).toBeNull(); expect(stopEvent).toHaveBeenCalledOnce()
  generation.set({ id: 3 }); await flush(); expect(read).toHaveBeenCalledTimes(4)
})
it('keeps degraded catalog-changed snapshots stable until a valid catalog arrives, then withdraws live catalogs immediately', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  let changed!: () => void
  let mode: 'reject' | 'hang' | 'success' = 'reject'
  const read = vi.fn(async () => {
    if (mode === 'reject') throw new Error('offline')
    if (mode === 'hang') return await new Promise<never>(() => undefined)
    return { ok: true as const, value: catalog('upgraded') }
  })
  const directory = new SessionCatalog({
    connection: { generation },
    remote: { $on: (_name, fn) => { changed = fn; return () => undefined }, permissionPresets: { catalog: read } },
  })
  await flush()
  expect(directory.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true })
  const degradedRevision = directory.store.getSnapshot().revision
  changed()
  await flush()
  expect(directory.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true, revision: degradedRevision })
  mode = 'hang'
  changed()
  changed()
  await flush()
  expect(directory.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: true, revision: degradedRevision })
  expect(read).toHaveBeenCalledTimes(4)
  mode = 'success'
  changed()
  await flush()
  expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('upgraded')
  expect(directory.store.getSnapshot().error).toBe(false)
  expect(directory.store.getSnapshot().revision).toBeGreaterThan(degradedRevision)
  const liveRevision = directory.store.getSnapshot().revision
  mode = 'hang'
  changed()
  expect(directory.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: false })
  expect(directory.store.getSnapshot().revision).toBeGreaterThan(liveRevision)
  await flush()
  expect(read).toHaveBeenCalledTimes(6)
  expect(directory.store.getSnapshot()).toMatchObject({ value: null, connected: true, error: false })
  directory.dispose()
})

it('allows retry after rejected reads and fences older refreshes in the same generation', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const read = vi.fn<NonNullable<CatalogHost['remote']['permissionPresets']>['catalog']>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true, value: catalog('ready') })
  const directory = new SessionCatalog({ connection: { generation }, remote: { $on: () => () => undefined, permissionPresets: { catalog: read } } })
  await flush(); expect(directory.store.getSnapshot().error).toBe(true)
  directory.refresh(); await flush(); expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('ready')
  directory.dispose()
})

it('reports a retryable error instead of hanging in loading when the presets getter throws', () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const remote: CatalogHost['remote'] = {
    $on: () => () => undefined,
    get permissionPresets(): never {
      throw new Error('cannot get property "remote:permissionPresets" without inject')
    },
  }
  const directory = new SessionCatalog({ connection: { generation }, remote })
  const snapshot = directory.store.getSnapshot()
  expect(snapshot.connected).toBe(true)
  expect(snapshot.value).toBeNull()
  expect(snapshot.error).toBe(true)
  directory.dispose()
})

it('turns a hung catalog request into an error when the request timeout elapses', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const read = vi.fn<NonNullable<CatalogHost['remote']['permissionPresets']>['catalog']>(() => new Promise(() => undefined))
  const directory = new SessionCatalog({
    connection: { generation },
    remote: { $on: () => () => undefined, permissionPresets: { catalog: read } },
  }, { catalogTimeoutMs: 25 })
  await flush()
  expect(directory.store.getSnapshot().value).toBeNull()
  expect(directory.store.getSnapshot().connected).toBe(true)
  expect(directory.store.getSnapshot().error).toBe(false)
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(directory.store.getSnapshot().value).toBeNull()
  expect(directory.store.getSnapshot().error).toBe(true)
  directory.dispose()
})

it('keeps constructing and reading the catalog when remote.$on throws', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const read = vi.fn(async () => ({ ok: true as const, value: catalog('still-works') }))
  const directory = new SessionCatalog({
    connection: { generation },
    remote: {
      $on: () => { throw new Error('forwarded events require interactions=answer') },
      permissionPresets: { catalog: read },
    },
  })
  await flush()
  expect(read).toHaveBeenCalledOnce()
  expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('still-works')
  expect(directory.store.getSnapshot().error).toBe(false)
  directory.dispose()
})

it('refreshes when the permissionPresets namespace becomes available late', async () => {
  const generation = snapshotStore<{ id: number } | undefined>({ id: 1 })
  const read = vi.fn(async () => ({ ok: true as const, value: catalog('late-ready') }))
  let presets: NonNullable<CatalogHost['remote']['permissionPresets']> | undefined
  const remote: CatalogHost['remote'] = {
    $on: () => () => undefined,
    get permissionPresets() { return presets },
  }
  const directory = new SessionCatalog({ connection: { generation }, remote })
  await flush()
  expect(directory.store.getSnapshot().value).toBeNull()
  expect(directory.store.getSnapshot().error).toBe(true)
  expect(read).not.toHaveBeenCalled()
  presets = { catalog: read }
  directory.refresh()
  await flush()
  expect(directory.store.getSnapshot().value?.options[0]?.value).toBe('late-ready')
  expect(directory.store.getSnapshot().error).toBe(false)
  directory.dispose()
})
