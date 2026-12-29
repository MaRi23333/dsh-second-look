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

export const REVIEWER_CATALOG_TIMEOUT_MS = 10_000

async function withReviewerCatalogTimeout<T>(start: () => Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => { resolve(undefined) }, timeoutMs)
  })
  try {
    return await Promise.race([Promise.resolve().then(start), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A failed catalog must never clear or replace a saved custom model route. */
export async function loadReviewerCatalog(
  ctx: { get(name: string): unknown },
  timeoutMs = REVIEWER_CATALOG_TIMEOUT_MS,
): Promise<ReviewerCatalogResult> {
  // Each Remote namespace is a separate Cordis service. Neither generation's
  // catalog should be a required injection for the entire settings page.
  // DSH 0.4 uses colon-associated keys; dot is the legacy 0.2/0.3 fallback.
  type Query = () => Promise<{ ok: boolean; value?: ReviewerCatalog }>
  const lookup = (name: string): unknown => {
    try { return ctx.get(name) } catch { return undefined }
  }
  try {
    const models = (lookup('remote:models') ?? lookup('remote.models')) as { catalog?: Query } | undefined
    const session = (lookup('remote:session') ?? lookup('remote.session')) as { modelCatalog?: Query } | undefined
    const start = (): Promise<{ ok: boolean; value?: ReviewerCatalog }> => {
      if (typeof models?.catalog === 'function') return models.catalog()
      if (typeof session?.modelCatalog === 'function') return session.modelCatalog()
      return Promise.resolve({ ok: false })
    }
    const response = await withReviewerCatalogTimeout(start, timeoutMs)
    return response?.ok === true && response.value ? { ok: true, value: response.value } : { ok: false }
  } catch { return { ok: false } }
}
