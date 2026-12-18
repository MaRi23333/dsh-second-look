/** Client-safe subset of the host model catalog. Never credentials. */
export interface ReviewerModel {
  id: string
  name: string
  reasoning?: { efforts: readonly { id: string; name: string }[]; defaultEffort?: string }
}
export interface ReviewerCatalog {
  groups: readonly { id: string; name: string; models: readonly ReviewerModel[] }[]
  failures: readonly { id: string; name: string; message: string }[]
}
export type ReviewerCatalogResult = { ok: true; value: ReviewerCatalog } | { ok: false }

/** A failed catalog must never clear or replace a saved custom model route. */
export async function loadReviewerCatalog(ctx: { get(name: string): unknown }): Promise<ReviewerCatalogResult> {
  // Each Remote namespace is a separate Cordis service. Neither generation's
  // catalog should be a required injection for the entire settings page.
  type Query = () => Promise<{ ok: boolean; value?: ReviewerCatalog }>
  try {
    const models = ctx.get('remote.models') as { catalog?: Query } | undefined
    const response = typeof models?.catalog === 'function'
      ? await models.catalog()
      : await (ctx.get('remote.session') as { modelCatalog?: Query } | undefined)?.modelCatalog?.()
    return response?.ok && response.value ? { ok: true, value: response.value } : { ok: false }
  } catch { return { ok: false } }
}
