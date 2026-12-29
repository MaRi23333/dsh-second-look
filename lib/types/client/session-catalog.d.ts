/** Adapted from DeepSeek Harness ui-permission-presets/src/client/catalog.ts
 * (MIT, Copyright (c) 2026 DeepSeek).
 * A local snapshot store avoids a runtime client-store dependency.
 */
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client';
export interface SnapshotSource<T> {
    getSnapshot: () => T;
    subscribe: (listener: () => void) => () => void;
}
export declare function snapshotStore<T>(initial: T): SnapshotSource<T> & {
    set: (value: T) => void;
};
export interface CatalogState {
    value: PermissionCatalog | null;
    connected: boolean;
    error: boolean;
    revision: number;
}
/** The permission preset catalog RPC namespace. */
export interface PermissionPresetsCatalog {
    catalog: () => Promise<{
        ok: true;
        value: PermissionCatalog;
    } | {
        ok: false;
        error: {
            code: string;
            message: string;
        };
    }>;
}
/** Only the public Remote + Connection contracts used by the native catalog. */
export interface CatalogHost {
    connection: {
        generation: SnapshotSource<{
            id: number;
        } | undefined>;
    };
    remote: {
        $on: (name: 'permission-presets/catalog-changed', listener: () => void) => () => void;
        /** May be a lazy getter / initially absent while the host mounts the namespace. */
        readonly permissionPresets?: PermissionPresetsCatalog | undefined;
    };
}
/** Optional request budget so tests can use shorter timers or fake timers. */
export interface SessionCatalogOptions {
    /** Timeout for the permission catalog RPC; defaults to 10_000 ms. */
    catalogTimeoutMs?: number;
    /** Backward-compatible alias for `catalogTimeoutMs`. */
    requestTimeoutMs?: number;
}
export declare class SessionCatalog {
    private readonly host;
    /** The catalog RPC should not leave the picker in a permanent loading state. */
    static readonly DEFAULT_CATALOG_TIMEOUT_MS = 10000;
    static readonly DEFAULT_REQUEST_TIMEOUT_MS = 10000;
    readonly store: SnapshotSource<CatalogState> & {
        set: (value: CatalogState) => void;
    };
    private stopCatalog;
    private stopGeneration;
    private generationId;
    private epoch;
    private disposed;
    private readonly catalogTimeoutMs;
    private readonly timers;
    constructor(host: CatalogHost, options?: SessionCatalogOptions | number);
    private syncGeneration;
    private publish;
    /** Degraded background failures keep the error snapshot stable so open native menus/dialogs stay mounted. */
    private failRead;
    /** Withdraw stale rows immediately; only the newest same-generation read may settle. */
    refresh: () => void;
    /** Degraded-state retry: keep the current error snapshot until a valid catalog actually arrives. */
    retry: () => void;
    private runRead;
    private accepts;
    dispose(): void;
}
//# sourceMappingURL=session-catalog.d.ts.map