/** Client-safe subset of the host model catalog. Never credentials. */
export interface ReviewerModel {
    id: string;
    name: string;
    reasoning?: {
        efforts: readonly {
            id: string;
            name: string;
        }[];
        defaultEffort?: string;
    };
}
export interface ReviewerCatalog {
    groups: readonly {
        id: string;
        name: string;
        models: readonly ReviewerModel[];
    }[];
    failures: readonly {
        id: string;
        name: string;
        message: string;
    }[];
}
export type ReviewerCatalogResult = {
    ok: true;
    value: ReviewerCatalog;
} | {
    ok: false;
};
export declare const REVIEWER_CATALOG_TIMEOUT_MS = 10000;
/** A failed catalog must never clear or replace a saved custom model route. */
export declare function loadReviewerCatalog(ctx: {
    get(name: string): unknown;
}, timeoutMs?: number): Promise<ReviewerCatalogResult>;
//# sourceMappingURL=reviewer-catalog.d.ts.map