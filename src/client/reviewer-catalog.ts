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
  // DSH 0.4 uses colon-associated keys; dot is the legacy 0.2/0.3 fallback.
  type Query = () => Promise<{ ok: boolean; value?: ReviewerCatalog }>
  const lookup = (name: string): unknown => {
    try { return ctx.get(name) } catch { return undefined }
  }
  try {
    const models = (lookup('remote:models') ?? lookup('remote.models')) as { catalog?: Query } | undefined
    const response = typeof models?.catalog === 'function'
      ? await models.catalog()
      : await ((lookup('remote:session') ?? lookup('remote.session')) as { modelCatalog?: Query } | undefined)?.modelCatalog?.()
    return response?.ok && response.value ? { ok: true, value: response.value } : { ok: false }
  } catch { return { ok: false } }
}
