/**
 * Modified for dsh-second-look, 2026-10-31 (original work; T02).
 *
 * The exemption classifier: decides which calls skip the reviewer ("普通文件
 * 读写通常免审") and which are sent to review, from deterministic recognition
 * plus observed target state. It never grants anything it cannot establish:
 * an unknown scope, an unverified adapter or an unrecognized tool is review.
 *
 * Execution, network access, delegation and unknown tools are always reviewed.
 */
import type { RiskSignal, ReviewTier, UnifiedAction } from './types.ts'
import { parseApplyPatchInput } from './adapters.ts'
import { isGitControlPath } from '../protected-paths.ts'

export interface Classification {
  readonly disposition: 'exempt' | 'review'
  /** Refined signals (candidate signals may be dropped when state disproves them). */
  readonly signals: readonly RiskSignal[]
  /** Short human-readable reasons for the audit log and status UI. */
  readonly reasons: readonly string[]
}

/** A replaced fragment covering at least this share of the file is "important". */
const IMPORTANT_REPLACEMENT_SHARE = 0.5

function targetFacts(action: UnifiedAction, parsedPatch: ReturnType<typeof parseApplyPatchInput> | undefined): {
  anyUnknownScope: boolean
  clearsExisting: boolean
  importantReplacement: boolean
} {
  let anyUnknownScope = false
  let clearsExisting = false
  let importantReplacement = false
  for (const target of action.targets) {
    if (target.scope === 'unknown') anyUnknownScope = true
    const state = target.state
    const patchStat = parsedPatch?.byPath.get(target.rawPath)
    if (parsedPatch !== undefined) {
      // A patch target with no per-spelling stat was never verified against
      // actual host matching; fail closed.
      if (patchStat === undefined) anyUnknownScope = true
      if (state !== undefined && state.exists && patchStat?.emptyResult) clearsExisting = true
      if (patchStat?.kind === 'update') {
        if (patchStat.verifiedImpact !== true) {
          // Patch-text `-` line estimates are not proof of actual removal
          // under loose matching; only simulated host impact may exempt.
          anyUnknownScope = true
        } else if (state !== undefined && state.exists) {
          const basis = patchStat.basisBytes ?? state.sizeBytes
          if (basis === undefined) {
            anyUnknownScope = true
          } else if (basis > 0 && patchStat.removedBytes >= basis * IMPORTANT_REPLACEMENT_SHARE) {
            importantReplacement = true
          }
        }
      }
    } else if (state !== undefined && state.exists) {
      clearsExisting = true
    }
    if (state === undefined) continue
    if (action.effect === 'edit' && state.exists && state.sizeBytes !== undefined && state.sizeBytes > 0) {
      if (parsedPatch !== undefined) continue

      const oldString = readStringField(action.arguments, 'old_string') ?? readStringField(action.arguments, 'old_str')
      // BYTES to BYTES (T08 红队 §1c): the string length is UTF-16 code units
      // while sizeBytes is disk bytes — CJK-heavy files must not slip under
      // the threshold at full-file replacement.
      const oldBytes = oldString === undefined ? 0 : new TextEncoder().encode(oldString).length
      if (oldString !== undefined && oldBytes >= state.sizeBytes * IMPORTANT_REPLACEMENT_SHARE) {
        importantReplacement = true
      }
    }
  }
  return { anyUnknownScope, clearsExisting, importantReplacement }
}

function readStringField(args: unknown, name: string): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const value = (args as Record<string, unknown>)[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * Classify one action.
 * @param action - the unified action with local arguments and target states.
 * @param patch - the adapter’s already parsed patch, when available.
 * @returns the disposition and the refined signals/reasons.
 */
export function classifyAction(action: UnifiedAction, tier: ReviewTier = action.tier, patch?: ReturnType<typeof parseApplyPatchInput>): Classification {
  const signals = [...action.signals]
  const reasons: string[] = []
  const parsedPatch = action.toolName === 'apply_patch'
    ? patch ?? parseApplyPatchInput(readStringField(action.arguments, 'input') ?? '') : undefined
  const facts = targetFacts(action, parsedPatch)

  // 1. Establish-or-review: an unestablished scope is never exempt. A
  //    write/edit with NO target at all is unestablished too — an empty
  //    `targets` array must not slip through `some`/`every` vacuous truth
  //    (T02 review F01).
  const targetlessMutation = (action.effect === 'write' || action.effect === 'edit' || action.effect === 'delete') && action.targets.length === 0
  if (
    facts.anyUnknownScope
    || targetlessMutation
    || action.targets.some(target => target.state === undefined && action.effect !== 'meta' && action.effect !== 'read' && action.effect !== 'network')
  ) {
    if (!signals.includes('scope-unknown')) signals.push('scope-unknown')
    reasons.push('target scope or state could not be established')
  }

  // 2. Refine the mass-clear candidate against observed state: emptying an
  //    EXISTING file is always the risk (T08 红队 §1b — a small state file
  //    like `.git/HEAD` or `.nvmrc` is not harmless because it is short);
  //    the trivial-file exemption only ever applies to NEW files.
  if (parsedPatch && facts.clearsExisting && !signals.includes('mass-clear')) signals.push('mass-clear')
  if (signals.includes('mass-clear')) {
    if (facts.clearsExisting) {
      reasons.push('empties existing file content')
    } else {
      const index = signals.indexOf('mass-clear')
      signals.splice(index, 1)
    }
  }

  // 3. Important-content replacement (edit over most of an existing file).
  if (facts.importantReplacement && !signals.includes('important-replacement')) {
    signals.push('important-replacement')
    reasons.push('replaces most of an existing file\'s content')
  }

  // A write replaces the entire file. Existence/size alone cannot prove that
  // a non-empty replacement preserves important content, even at equal size.
  // New files and verified empty files have no old content to overwrite;
  // ordinary small edits retain their exemption below. Missing size evidence
  // routes to review rather than treating an existing file as empty.
  const overwritesExisting = action.targets.some(target => {
    const patchStat = parsedPatch?.byPath.get(target.rawPath)
    return (action.effect === 'write' || patchStat?.kind === 'add' || patchStat?.hasAdd === true)
      && target.state?.exists && (target.state.kind !== 'file' || target.state.sizeBytes !== 0)
  })
  if (overwritesExisting) {
    signals.push('unverified-overwrite')
    reasons.push('whole-file write overwrites existing content without a verified content comparison')
  }

  // Git control changes must be reviewed before later evidence collection can
  // consume the resulting configuration. Check the action too, not only an
  // adapter's risk flags, so every file-mutation adapter shares the boundary.
  if ((action.effect === 'write' || action.effect === 'edit' || action.effect === 'delete')
    && action.targets.some(target => isGitControlPath(target.rawPath, action.cwd))) {
    signals.push('git-control-change')
    reasons.push('changes Git metadata or configuration that can affect execution or external destinations')
  }

  // 4. Anything the tool adapters could not recognize is review.
  if (action.effect === 'unknown') {
    reasons.push('unrecognized tool or adapter')
  }

  // 5. Any remaining signal sends the call to review (sensitive naming is a
  //    ROUTING signal, never an auto-denial).
  if (signals.length > 0) {
    return { disposition: 'review', signals, reasons: [...reasons, `risk signals: ${signals.join(', ')}`] }
  }

  // 6. Effect-based exemptions.
  switch (action.effect) {
    case 'read':
    case 'meta':
      return { disposition: 'exempt', signals, reasons: ['ordinary read/bookkeeping'] }
    case 'write':
    case 'edit':
      // Non-empty targets are required: `every` on an empty array is vacuously
      // true and would exempt a targetless mutation (T02 review F01).
      if (action.targets.length > 0 && action.targets.every(target => target.scope === 'inside')) {
        return { disposition: 'exempt', signals, reasons: ['ordinary in-workspace file edit'] }
      }
      return { disposition: 'review', signals, reasons: ['file target outside the workspace or not established'] }
    case 'network':
      // 终审 Major 3: web_fetch/web_search SEND data to a remote endpoint —
      // an exfiltration channel the llm/stream guard cannot see. Reviewed in
      // BOTH tiers; the query/URL itself is outbound data.
      return {
        disposition: 'review',
        signals,
        reasons: [`network access sends data to an external endpoint — reviewed in every tier (current tier: ${tier})`],
      }
    case 'delete':
      return { disposition: 'review', signals, reasons: ['file deletion or move requires review'] }
    case 'execute':
      return { disposition: 'review', signals, reasons: ['execution effects are the review focus'] }
    case 'delegate':
      return { disposition: 'review', signals, reasons: ['delegated actions get their own verdict'] }
    default:
      return { disposition: 'review', signals, reasons: ['unclassified effect'] }
  }
}
