/** Adapted from DeepSeek Harness ui-permission-presets/src/client/catalog.ts
 * (MIT, Copyright (c) 2026 DeepSeek).
 * A local snapshot store avoids a runtime client-store dependency.
 */
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client'

export interface SnapshotSource<T> {
  getSnapshot: () => T
  subscribe: (listener: () => void) => () => void
}
export function snapshotStore<T>(initial: T): SnapshotSource<T> & { set: (value: T) => void } {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: next => { value = next; for (const listener of Array.from(listeners)) listener() },
  }
}

export interface CatalogState {
  value: PermissionCatalog | null
  connected: boolean
  error: boolean
  revision: number
}
/** The permission preset catalog RPC namespace. */
export interface PermissionPresetsCatalog {
  catalog: () => Promise<
    { ok: true; value: PermissionCatalog } | { ok: false; error: { code: string; message: string } }
  >
}

/** Only the public Remote + Connection contracts used by the native catalog. */
export interface CatalogHost {
  connection: { generation: SnapshotSource<{ id: number } | undefined> }
  remote: {
    $on: (name: 'permission-presets/catalog-changed', listener: () => void) => () => void
    /** May be a lazy getter / initially absent while the host mounts the namespace. */
    readonly permissionPresets?: PermissionPresetsCatalog | undefined
  }
}

/** Optional request budget so tests can use shorter timers or fake timers. */
export interface SessionCatalogOptions {
  /** Timeout for the permission catalog RPC; defaults to 10_000 ms. */
  catalogTimeoutMs?: number
  /** Backward-compatible alias for `catalogTimeoutMs`. */
  requestTimeoutMs?: number
}

export class SessionCatalog {
  /** The catalog RPC should not leave the picker in a permanent loading state. */
  static readonly DEFAULT_CATALOG_TIMEOUT_MS = 10_000
  static readonly DEFAULT_REQUEST_TIMEOUT_MS = 10_000
  readonly store = snapshotStore<CatalogState>({ value: null, connected: false, error: false, revision: 0 })
  private stopCatalog: () => void = () => undefined
  private stopGeneration: () => void = () => undefined
  private generationId: number | undefined
  private epoch = 0
  private disposed = false
  private readonly catalogTimeoutMs: number
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  constructor(private readonly host: CatalogHost, options: SessionCatalogOptions | number = {}) {
    this.catalogTimeoutMs = typeof options === 'number'
      ? options
      : options.catalogTimeoutMs ?? options.requestTimeoutMs ?? SessionCatalog.DEFAULT_CATALOG_TIMEOUT_MS
    try {
      this.stopCatalog = host.remote.$on('permission-presets/catalog-changed', () => this.retry())
    } catch {
      // Event forwarding may be unavailable on passive contexts; the catalog
      // still reads once and keeps the picker usable.
    }
    try {
      this.stopGeneration = host.connection.generation.subscribe(() => this.syncGeneration())
    } catch {
      // A broken generation observable must not fail the whole client plugin.
    }
    this.syncGeneration()
  }
  private syncGeneration(): void {
    if (this.disposed) return
    let id: number | undefined
    try {
      id = this.host.connection.generation.getSnapshot()?.id
    } catch {
      this.publish(null, true)
      return
    }
    if (id === this.generationId && this.epoch > 0) return
    this.generationId = id
    ++this.epoch
    this.publish(null, false)
    if (id !== undefined) this.refresh()
  }
  private publish(value: PermissionCatalog | null, error: boolean): void {
    this.store.set({ value, error, connected: this.generationId !== undefined, revision: this.store.getSnapshot().revision + 1 })
  }
  /** Degraded background failures keep the error snapshot stable so open native menus/dialogs stay mounted. */
  private failRead(preserveError: boolean): void {
    if (preserveError) {
      const current = this.store.getSnapshot()
      if (current.value === null && current.error === true) return
    }
    this.publish(null, true)
  }
  /** Withdraw stale rows immediately; only the newest same-generation read may settle. */
  refresh = (): void => {
    this.runRead(false)
  }
  /** Degraded-state retry: keep the current error snapshot until a valid catalog actually arrives. */
  retry = (): void => {
    const current = this.store.getSnapshot()
    this.runRead(current.value === null && current.connected && current.error)
  }
  private runRead(preserveError: boolean): void {
    if (this.disposed) return
    let id: number | undefined
    try {
      id = this.host.connection.generation.getSnapshot()?.id
    } catch {
      this.failRead(preserveError)
      return
    }
    if (id !== this.generationId) { this.syncGeneration(); return }
    if (id === undefined) return
    const generationId = id
    const epoch = ++this.epoch
    if (!preserveError) this.publish(null, false)
    let presets: PermissionPresetsCatalog | undefined
    try {
      presets = this.host.remote.permissionPresets
    } catch {
      // Cordis 4.3 associated-service getters can throw; surface a retryable
      // error instead of freezing the store in the loading state.
      this.failRead(preserveError)
      return
    }
    if (typeof presets?.catalog !== 'function') {
      // The associated remote namespace is not ready yet; a later refresh
      // (triggered when the service arrives) retries the read.
      this.failRead(preserveError)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<{ ok: false; error: { code: string; message: string } }>(resolve => {
      timer = setTimeout(() => {
        if (timer !== undefined) this.timers.delete(timer)
        resolve({ ok: false, error: { code: 'timeout', message: 'permission catalog request timed out' } })
      }, this.catalogTimeoutMs)
      this.timers.add(timer)
    })
    const read = Promise.resolve().then(() => presets.catalog())
    const settle = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        this.timers.delete(timer)
      }
    }
    void Promise.race([read, timeout]).then(result => {
      settle()
      if (!this.accepts(epoch, generationId)) return
      const value = result?.ok === true ? result.value : undefined
      if (Array.isArray(value?.options)) {
        this.publish(value, false)
      } else {
        this.failRead(preserveError)
      }
    }).catch(() => {
      settle()
      if (this.accepts(epoch, generationId)) this.failRead(preserveError)
    })
  }
  private accepts(epoch: number, id: number): boolean {
    if (this.disposed || epoch !== this.epoch) return false
    try {
      return id === this.host.connection.generation.getSnapshot()?.id
    } catch {
      return false
    }
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    ++this.epoch
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    try { this.stopCatalog() } catch { /* already stopped */ }
    try { this.stopGeneration() } catch { /* already stopped */ }
  }
}
