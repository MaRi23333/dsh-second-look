import { loadReviewerCatalog } from './reviewer-catalog.ts'
import { registerSettingsNavIcon } from './nav-icon.ts'
/**
 * Modified for dsh-second-look, 2026-10-31 (部署后补: 客户端内置设置面板).
 *
 * Browser entry: contributes the Second Look section to the client's
 * built-in Settings panel (slot `settings.section`). Adapted from the local
 * fork `dsh-heavy-approval/src/client/index.ts` (workspace-local source,
 * reused with attribution; see THIRD-PARTY-SOURCES.md). Data flows through
 * the plugin's own loopback `/second-look/config` interface — the same
 * persistence and validation the web page uses; no credentials ever ride it.
 */

import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { GateSettings, type GateSettingsInjected } from './SettingsCard.tsx'
import { SessionPicker, type SessionPickerInjected } from './SessionPicker.tsx'
import { syncHostLanguage } from './locale-sync.ts'
import { SessionCatalog, type CatalogHost, type PermissionPresetsCatalog } from './session-catalog.ts'
import { accessEn, accessZh, type PermissionAccessKey } from './session-locales.ts'
import { en, zh, type SettingsKey } from './settings-locales.ts'
import { fetchConfig, fetchStatus, saveConfig, fetchAudit, clearAudit } from './settings-api.ts'

export { GateSettings } from './SettingsCard.tsx'
export type { GateSettingsInjected, GateSettingsProps } from './SettingsCard.tsx'
export type { SettingsKey } from './settings-locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Second Look settings section. */
    'second-look': SettingsKey
    'second-look.permission': PermissionAccessKey
  }
}

/** Browser services used by settings and the current-session permission picker. */
export const inject = ['slots', 'locale', 'connection', 'sessions', 'remote', 'conversation']

/** Register the locale dictionaries through the structural locale surface. */
function registerLocale(
  ctx: ClientContext,
  namespace: string,
  dictionaries: { zh: Record<string, string>; en: Record<string, string> },
  label: string,
): void {
  const locale = ctx.locale as unknown as {
    register: (ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }) => () => void
  }
  const effectCtx = ctx as unknown as {
    effect: (fn: () => void | (() => void), label: string) => void
  }
  effectCtx.effect(() => {
    try {
      return locale.register(namespace, dictionaries)
    } catch {
      return () => undefined
    }
  }, label)
}

export function apply(ctx: ClientContext): void {
  registerSettingsNavIcon(ctx)
  registerLocale(ctx, 'second-look', { zh, en }, 'second-look: settings dictionaries')
  registerLocale(ctx, 'second-look.permission', { zh: accessZh, en: accessEn }, 'second-look: session dictionaries')
  const effectCtx = ctx as unknown as {
    effect: (fn: () => void | (() => void), label: string) => void
  }
  const host = ctx as unknown as CatalogHost & {
    sessions: {
      binding: (id: string) => { session: { command: (line: string) => Promise<{ ok: boolean; value?: { matched: boolean } }> } } | undefined
      scope?: (id: string) => ClientContext | undefined
    }
  }
  const lookupService = (name: string): unknown => {
    try { return ctx.get(name) } catch { return undefined }
  }
  const isPermissionCatalog = (value: unknown): value is PermissionPresetsCatalog => {
    try {
      return typeof value === 'object' && value !== null && typeof (value as { catalog?: unknown }).catalog === 'function'
    } catch {
      return false
    }
  }
  const remoteBase = (host.remote ?? lookupService('remote')) as CatalogHost['remote'] | undefined
  const legacyPermissionPresets = (): unknown => {
    try {
      return (remoteBase as { permissionPresets?: unknown } | undefined)?.permissionPresets
    } catch {
      // DSH 0.4 Cordis 4.3 exposes `remote` as an associated Service proxy:
      // reading `.permissionPresets` without the matching inject throws.
      return undefined
    }
  }
  const resolvePermissionPresets = (): PermissionPresetsCatalog | undefined => {
    // Evaluate every candidate lazily: the legacy direct-property fallback
    // must never run (or throw) before the injectable ctx.get lookups miss.
    const readers: (() => unknown)[] = [
      () => lookupService('remote:permissionPresets'),
      () => lookupService('remote.permissionPresets'),
      legacyPermissionPresets,
    ]
    for (const read of readers) {
      const candidate = read()
      if (isPermissionCatalog(candidate)) return candidate
    }
    return undefined
  }
  if (typeof ctx.locale.getLocale === 'function') effectCtx.effect(() => syncHostLanguage(
    () => ctx.locale.getLocale().active,
    changed => ctx.on('locale/change', changed),
    (ctx.get('connection') as unknown as CatalogHost['connection']).generation,
    async (language, signal) => (await fetch('/second-look/locale', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ language }), signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })).ok,
  ), 'second-look: host language')
  const catalogRemote = {
    $on: (name: 'permission-presets/catalog-changed', listener: () => void) => {
      try {
        const stop = remoteBase?.$on(name, listener)
        return typeof stop === 'function' ? stop : () => undefined
      } catch {
        return () => undefined
      }
    },
    get permissionPresets() {
      try {
        return resolvePermissionPresets()
      } catch {
        return undefined
      }
    },
  } satisfies CatalogHost['remote']
  const catalog = new SessionCatalog({ connection: ctx.get('connection') as unknown as CatalogHost['connection'], remote: catalogRemote })
  effectCtx.effect(() => () => catalog.dispose(), 'second-look: session catalog')
  const eventCtx = ctx as unknown as { on?: (name: string, listener: (...args: unknown[]) => void) => () => void }
  if (typeof eventCtx.on === 'function') {
    try {
      const stopService = eventCtx.on('internal/service', (name) => {
        if (name === 'remote:permissionPresets' || name === 'remote.permissionPresets') catalog.retry()
      })
      effectCtx.effect(() => stopService, 'second-look: permission presets late binding')
    } catch { /* older client contexts may not expose internal service events */ }
  }
  ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({
    name: 'conversation.input.permission',
    priority: -10,
    locale: 'second-look.permission',
    inject: (sessionId): SessionPickerInjected => ({
      sessionKey: String(sessionId),
      catalogStore: catalog.store,
      retryCatalog: catalog.retry,
      notify: message => {
        try {
          const scope = host.sessions.scope?.(String(sessionId))
          if (scope !== undefined) scope.get('conversation')?.input.for(scope).notify('info', message)
        } catch { /* The session input may have been disposed during navigation. */ }
      },
      select: async preset => {
        const session = host.sessions.binding(String(sessionId))?.session
        if (session === undefined) return false
        const result = await session.command(`/permission ${preset}`)
        return result.ok && result.value?.matched === true
      },
    }),
  }, SessionPicker))

  let disposeSection: (() => void) | null = null
  const mountSection = (): void => {
    if (disposeSection !== null) {
      disposeSection()
      disposeSection = null
    }
    try {
      const locale = ctx.locale as unknown as {
        bind: (ns: string) => (key: SettingsKey) => string
      }
      const t = locale.bind('second-look')
      disposeSection = ctx.slots.register({
        name: 'settings.section',
        id: 'second-look',
        order: 56,
        label: () => t('settings.label'),
        inject: (): GateSettingsInjected => ({
          t,
          config: () => fetchConfig(),
          saveConfig: patch => saveConfig(patch),
          status: () => fetchStatus(),
          modelCatalog: () => loadReviewerCatalog(ctx),
          audit: fetchAudit,
          clearAudit,
        }),
      }, GateSettings)
    } catch {
      disposeSection = null
    }
  }
  ctx.slots.inject('settings.section', () => {
    mountSection()
    const onLocale = ctx.on('locale/change', () => { mountSection() })
    return () => {
      onLocale()
      if (disposeSection !== null) {
        disposeSection()
        disposeSection = null
      }
    }
  })
}
