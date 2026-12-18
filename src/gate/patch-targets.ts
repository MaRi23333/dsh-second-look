/**
 * Patch target resolution and actual-impact simulation for `apply_patch`.
 *
 * DSH plans patch operations against the host's `targetKey`, so several path
 * spellings may hit the same file sequentially. This module simulates those
 * operations on the real target text (CRLF normalized here to LF) using the
 * exact DSH matching rules, then tracks peak removed bytes and any clear from
 * the original text after each operation. Anything that cannot be established
 * safely fails closed (`verifiedImpact: false`, `incomplete: true`).
 */
import type { ParsedApplyPatch, ParsedPatchTargetStat } from '../action/adapters.ts'
import { applyPatchHunks, computeActualLineImpact, utf8ByteLength } from '../action/patch-engine.ts'
import type { ActionTarget, TargetState } from '../action/types.ts'
import { BATCH_MAX_FILE_BYTES } from '../change/collect.ts'
import {
  comparablePath,
  inspectFileTarget,
  lexicalResolve,
  targetFromEvidence,
  type FileTargetProbe,
  type TargetFileSystem,
} from '../evidence/path-inspect.ts'
import type { ProbeFileSystem } from '../evidence/probe.ts'
import { isSensitivePathText } from '../evidence/sensitive.ts'
import { isGateControlPath, isGitControlPath } from '../protected-paths.ts'

interface HostFiles {
  resolve(path: string, options: { cwd: string; signal?: AbortSignal | undefined }): Promise<{ targetKey: string }>
  processPath(target: unknown): string
}

export type PatchTargetFileSystem = TargetFileSystem<string> & Partial<Pick<ProbeFileSystem, 'readText'>>

export interface ResolvedPatchPaths {
  /** Every resolved raw spelling mapped to its host `targetKey`. */
  readonly keys: ReadonlyMap<string, string>
  /** Observed paths for change tracking (first spelling per key plus paths beyond the probe limit). */
  readonly observed: readonly string[]
  readonly unresolved: ReadonlySet<string>
  readonly incomplete: boolean
}

export interface InspectedPatchFile {
  readonly probe: FileTargetProbe
  readonly target: ActionTarget
}

export interface PatchTargetOptions {
  readonly targetFs?: PatchTargetFileSystem | undefined
  readonly maxFileBytes?: number | undefined
  /** Pre-inspected per-spelling targets, so classifyExec inspects each spelling only once. */
  readonly inspected?: ReadonlyMap<string, InspectedPatchFile> | undefined
}

export interface PatchTargetContext {
  readonly files: unknown
  readonly patch: ParsedApplyPatch
  readonly cwd: string
  readonly limit: number
  readonly targetFs?: PatchTargetFileSystem | undefined
  readonly maxFileBytes?: number | undefined
  readonly inspected?: ReadonlyMap<string, InspectedPatchFile> | undefined
  readonly signal?: AbortSignal | undefined
}

export interface PatchTargetsResult {
  readonly patch: ParsedApplyPatch
  readonly unresolved: ReadonlySet<string>
  readonly observed: readonly string[]
  readonly incomplete: boolean
}

/**
 * Resolve up to `limit` raw patch paths with the host filesystem.
 * A resolved path must match the lexical path; otherwise it stays unresolved
 * (fail closed). Paths beyond the probe limit are reported as incomplete but
 * still retained in `observed` for delivery checks.
 */
export async function resolvePatchPaths(
  files: unknown,
  patch: ParsedApplyPatch,
  cwd: string,
  limit: number,
  signal?: AbortSignal,
): Promise<ResolvedPatchPaths> {
  const host = files as HostFiles | undefined
  const keys = new Map<string, string>()
  const observed = new Map<string, string>()
  const unresolved = new Set<string>()
  for (const path of patch.rawPaths.slice(0, limit)) {
    try {
      const target = await host?.resolve(path, { cwd, signal })
      if (!host || !target || typeof target.targetKey !== 'string' || !target.targetKey
        || comparablePath(host.processPath(target)) !== comparablePath(lexicalResolve(cwd, path))) {
        unresolved.add(path)
        continue
      }
      const key = target.targetKey
      keys.set(path, key)
      if (!observed.has(key)) observed.set(key, path)
    } catch { unresolved.add(path) }
  }
  // Keep each spelling for path-sensitive checks, but count its file only once in the batch.
  return {
    keys,
    observed: [...observed.values(), ...patch.rawPaths.slice(limit)],
    unresolved,
    incomplete: unresolved.size > 0 || patch.rawPaths.length > limit || !patch.valid,
  }
}

interface PatchKeyMeta {
  readonly savable: boolean
  readonly readable: boolean
  readonly exists: boolean
  readonly resolvedPath: string | undefined
}

function isSafeReadPath(cwd: string, spelling: string, resolvedPath: string): boolean {
  return !isSensitivePathText(spelling)
    && !isSensitivePathText(resolvedPath)
    && !isGateControlPath(spelling, cwd)
    && !isGateControlPath(resolvedPath, cwd)
    && !isGitControlPath(spelling, cwd)
    && !isGitControlPath(resolvedPath, cwd)
}

/**
 * Establish one targetKey's state from every spelling that resolved to it.
 * Any missing inspection, non-ready probe, outside/unknown scope, non-regular
 * target, or inconsistent spelling makes the key unestablished (fail closed).
 * `readable` additionally requires safe path predicates and the size budget;
 * it only gates reading existing file content for update simulation.
 */
function inspectKeyMeta(
  key: string,
  resolved: ResolvedPatchPaths,
  inspectedByPath: ReadonlyMap<string, InspectedPatchFile>,
  cwd: string,
  maxFileBytes: number,
): PatchKeyMeta {
  const spellings: string[] = []
  for (const [path, pathKey] of resolved.keys) {
    if (pathKey === key) spellings.push(path)
  }
  let savable = spellings.length > 0
  let readable = true
  let exists: boolean | undefined
  let kind: TargetState['kind'] | undefined
  let sizeBytes: number | undefined
  let resolvedPath: string | undefined
  for (const spelling of spellings) {
    const entry = inspectedByPath.get(spelling)
    if (entry === undefined) {
      savable = false
      readable = false
      continue
    }
    const { probe, target } = entry
    const state = target.state
    if (probe.kind !== 'ready' || target.scope !== 'inside' || state === undefined) {
      savable = false
      readable = false
      continue
    }
    if (state.exists && state.kind !== 'file') {
      savable = false
      readable = false
      continue
    }
    const entryResolved = probe.evidence.resolvedPath
    if (exists === undefined) {
      exists = state.exists
      kind = state.kind
      sizeBytes = state.sizeBytes
      resolvedPath = entryResolved
    } else if (
      exists !== state.exists
      || kind !== state.kind
      || sizeBytes !== state.sizeBytes
      || resolvedPath !== entryResolved
    ) {
      savable = false
      readable = false
      continue
    }
    if (!isSafeReadPath(cwd, spelling, entryResolved)) readable = false
    if (!state.exists || state.sizeBytes === undefined || state.sizeBytes > maxFileBytes) readable = false
  }
  const established = savable && exists !== undefined && resolvedPath !== undefined
  return {
    savable: established,
    readable: established && readable,
    exists: exists === true,
    resolvedPath,
  }
}

interface SimState {
  readonly originalExists: boolean
  originalLf?: string | undefined
  current?: string | undefined
  existsNow: boolean
  hadAdd: boolean
  basisBytes?: number | undefined
  peakRemovedBytes: number
  clearedExisting: boolean
  unverified: boolean
}

const NON_WHITE_SPACE = /\P{White_Space}/u
// The line-impact calculation has its own per-step bound. Bound repeated
// calculations across a batch as well, so long multi-op patches go to review.
const MAX_IMPACT_CHECKS = 128

/**
 * Simulate a parsed patch's operations sequentially per host targetKey using
 * the already-inspected per-spelling state, and compute actual line impact.
 * Delete/move patches and incomplete resolutions return the syntax-pass patch
 * (never exempted by the caller).
 */
export async function evaluatePatchTargets(
  patch: ParsedApplyPatch,
  resolved: ResolvedPatchPaths,
  inspectedByPath: ReadonlyMap<string, InspectedPatchFile>,
  targetFs: PatchTargetFileSystem | undefined,
  cwd: string,
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly patch: ParsedApplyPatch; readonly incomplete: boolean }> {
  if (!patch.valid || resolved.incomplete || patch.hasDeleteOrMove) {
    return { patch, incomplete: !patch.valid || resolved.incomplete }
  }

  let incomplete = false
  let impactChecks = 0
  const sims = new Map<string, SimState>()
  const metaCache = new Map<string, PatchKeyMeta>()
  const markUnverified = (sim: SimState): void => {
    sim.unverified = true
    incomplete = true
  }
  const recordImpact = (sim: SimState): void => {
    if (sim.originalLf === undefined || sim.current === undefined) return
    if (impactChecks >= MAX_IMPACT_CHECKS) {
      markUnverified(sim)
      return
    }
    impactChecks += 1
    const impact = computeActualLineImpact(sim.originalLf, sim.current)
    if (!impact.reliable) {
      markUnverified(sim)
      return
    }
    sim.basisBytes = impact.originalBytes
    sim.peakRemovedBytes = Math.max(sim.peakRemovedBytes, impact.removedBytes)
    sim.clearedExisting ||= impact.clearsExisting
  }

  for (const op of patch.ops) {
    const key = resolved.keys.get(op.path)
    if (key === undefined) {
      incomplete = true
      continue
    }
    let meta = metaCache.get(key)
    if (meta === undefined) {
      meta = inspectKeyMeta(key, resolved, inspectedByPath, cwd, maxFileBytes)
      metaCache.set(key, meta)
    }
    let sim = sims.get(key)
    if (sim === undefined) {
      sim = {
        originalExists: meta.savable && meta.exists,
        existsNow: meta.savable && meta.exists,
        hadAdd: false,
        peakRemovedBytes: 0,
        clearedExisting: false,
        unverified: !meta.savable,
      }
      if (!meta.savable) incomplete = true
      sims.set(key, sim)
    }
    if (op.kind === 'add') {
      sim.hadAdd = true
      if (sim.unverified) continue
      sim.current = op.content
      sim.existsNow = true
      recordImpact(sim)
      continue
    }
    if (op.kind === 'delete') {
      markUnverified(sim)
      continue
    }
    if (sim.unverified) continue
    if (!sim.existsNow) {
      markUnverified(sim)
      continue
    }
    if (sim.current === undefined) {
      const readText = targetFs?.readText
      if (!meta.exists || !meta.readable || meta.resolvedPath === undefined || targetFs === undefined || readText === undefined) {
        markUnverified(sim)
        continue
      }
      let rawText: string
      try {
        rawText = await readText.call(targetFs, meta.resolvedPath, { cwd, signal })
      } catch {
        markUnverified(sim)
        continue
      }
      if (rawText.includes('\0') || utf8ByteLength(rawText) > maxFileBytes) {
        markUnverified(sim)
        continue
      }
      const originalLf = rawText.replace(/\r\n/gu, '\n')
      sim.originalLf = originalLf
      sim.current = originalLf
    }
    const applied = applyPatchHunks(sim.current, op.hunks)
    if (!applied.ok) {
      markUnverified(sim)
      continue
    }
    sim.current = applied.after
    // Host commit is sequential and can stop before later updates. Preserve the
    // greatest outstanding change and any clear at each committed stage.
    recordImpact(sim)
  }

  const totals = new Map<string, ParsedPatchTargetStat>()
  for (const [key, sim] of sims) {
    if (sim.unverified) {
      totals.set(key, {
        kind: sim.hadAdd ? 'add' : 'update',
        removedBytes: 0,
        emptyResult: false,
        verifiedImpact: false,
        hasAdd: sim.hadAdd,
      })
      continue
    }
    if (sim.originalExists && sim.basisBytes !== undefined) {
      totals.set(key, {
        kind: sim.hadAdd ? 'add' : 'update',
        removedBytes: sim.peakRemovedBytes,
        basisBytes: sim.basisBytes,
        emptyResult: sim.clearedExisting,
        verifiedImpact: true,
        hasAdd: sim.hadAdd,
      })
      continue
    }
    if (sim.hadAdd && sim.current !== undefined && (!sim.originalExists || sim.originalLf === undefined)) {
      // New file or Add over an existing file without an Update read; the
      // latter is classified via `hasAdd` / `emptyResult`.
      totals.set(key, {
        kind: 'add',
        removedBytes: 0,
        emptyResult: !NON_WHITE_SPACE.test(sim.current),
        verifiedImpact: true,
        hasAdd: true,
      })
      continue
    }
    incomplete = true
    totals.set(key, {
      kind: sim.hadAdd ? 'add' : 'update',
      removedBytes: 0,
      emptyResult: false,
      verifiedImpact: false,
      hasAdd: sim.hadAdd,
    })
  }

  const byPath = new Map<string, ParsedPatchTargetStat>()
  for (const [path, key] of resolved.keys) {
    const total = totals.get(key)
    if (total !== undefined) byPath.set(path, total)
  }
  return { patch: { ...patch, byPath }, incomplete }
}

/**
 * Backwards-compatible one-call pipeline: resolve raw paths, use supplied
 * inspected targets or inspect each resolved spelling once, then simulate.
 */
export async function patchTargets(
  files: unknown,
  patch: ParsedApplyPatch,
  cwd: string,
  limit: number,
  signal?: AbortSignal,
  options: PatchTargetOptions = {},
): Promise<PatchTargetsResult> {
  const resolved = await resolvePatchPaths(files, patch, cwd, limit, signal)
  let inspected = options.inspected
  if (inspected === undefined && options.targetFs !== undefined) {
    const targetFs = options.targetFs
    const derived = new Map<string, InspectedPatchFile>()
    for (const path of patch.rawPaths.slice(0, limit)) {
      if (!resolved.keys.has(path)) continue
      try {
        const probe = await inspectFileTarget(targetFs, path, cwd, signal)
        derived.set(path, { probe, target: targetFromEvidence(path, probe) })
      } catch {
        // Missing inspection leaves the spelling unestablished; evaluation fails closed.
      }
    }
    inspected = derived
  }
  const evaluated = await evaluatePatchTargets(
    patch,
    resolved,
    inspected ?? new Map<string, InspectedPatchFile>(),
    options.targetFs,
    cwd,
    options.maxFileBytes ?? BATCH_MAX_FILE_BYTES,
    signal,
  )
  return {
    patch: evaluated.patch,
    unresolved: resolved.unresolved,
    observed: resolved.observed,
    incomplete: resolved.incomplete || evaluated.incomplete,
  }
}

/** Convenience wrapper accepting a single context object. */
export async function patchTargetsWithContext(context: PatchTargetContext): Promise<PatchTargetsResult> {
  return patchTargets(context.files, context.patch, context.cwd, context.limit, context.signal, {
    targetFs: context.targetFs,
    maxFileBytes: context.maxFileBytes,
    inspected: context.inspected,
  })
}
