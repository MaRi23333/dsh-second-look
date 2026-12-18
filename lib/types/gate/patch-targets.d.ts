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
import type { ParsedApplyPatch } from '../action/adapters.js';
import type { ActionTarget } from '../action/types.js';
import { type FileTargetProbe, type TargetFileSystem } from '../evidence/path-inspect.js';
import type { ProbeFileSystem } from '../evidence/probe.js';
export type PatchTargetFileSystem = TargetFileSystem<string> & Partial<Pick<ProbeFileSystem, 'readText'>>;
export interface ResolvedPatchPaths {
    /** Every resolved raw spelling mapped to its host `targetKey`. */
    readonly keys: ReadonlyMap<string, string>;
    /** Observed paths for change tracking (first spelling per key plus paths beyond the probe limit). */
    readonly observed: readonly string[];
    readonly unresolved: ReadonlySet<string>;
    readonly incomplete: boolean;
}
export interface InspectedPatchFile {
    readonly probe: FileTargetProbe;
    readonly target: ActionTarget;
}
export interface PatchTargetOptions {
    readonly targetFs?: PatchTargetFileSystem | undefined;
    readonly maxFileBytes?: number | undefined;
    /** Pre-inspected per-spelling targets, so classifyExec inspects each spelling only once. */
    readonly inspected?: ReadonlyMap<string, InspectedPatchFile> | undefined;
}
export interface PatchTargetContext {
    readonly files: unknown;
    readonly patch: ParsedApplyPatch;
    readonly cwd: string;
    readonly limit: number;
    readonly targetFs?: PatchTargetFileSystem | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly inspected?: ReadonlyMap<string, InspectedPatchFile> | undefined;
    readonly signal?: AbortSignal | undefined;
}
export interface PatchTargetsResult {
    readonly patch: ParsedApplyPatch;
    readonly unresolved: ReadonlySet<string>;
    readonly observed: readonly string[];
    readonly incomplete: boolean;
}
/**
 * Resolve up to `limit` raw patch paths with the host filesystem.
 * A resolved path must match the lexical path; otherwise it stays unresolved
 * (fail closed). Paths beyond the probe limit are reported as incomplete but
 * still retained in `observed` for delivery checks.
 */
export declare function resolvePatchPaths(files: unknown, patch: ParsedApplyPatch, cwd: string, limit: number, signal?: AbortSignal): Promise<ResolvedPatchPaths>;
/**
 * Simulate a parsed patch's operations sequentially per host targetKey using
 * the already-inspected per-spelling state, and compute actual line impact.
 * Delete/move patches and incomplete resolutions return the syntax-pass patch
 * (never exempted by the caller).
 */
export declare function evaluatePatchTargets(patch: ParsedApplyPatch, resolved: ResolvedPatchPaths, inspectedByPath: ReadonlyMap<string, InspectedPatchFile>, targetFs: PatchTargetFileSystem | undefined, cwd: string, maxFileBytes: number, signal?: AbortSignal): Promise<{
    readonly patch: ParsedApplyPatch;
    readonly incomplete: boolean;
}>;
/**
 * Backwards-compatible one-call pipeline: resolve raw paths, use supplied
 * inspected targets or inspect each resolved spelling once, then simulate.
 */
export declare function patchTargets(files: unknown, patch: ParsedApplyPatch, cwd: string, limit: number, signal?: AbortSignal, options?: PatchTargetOptions): Promise<PatchTargetsResult>;
/** Convenience wrapper accepting a single context object. */
export declare function patchTargetsWithContext(context: PatchTargetContext): Promise<PatchTargetsResult>;
//# sourceMappingURL=patch-targets.d.ts.map