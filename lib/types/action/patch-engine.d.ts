/**
 * Pure TypeScript patch engine matching DSH 0.3 semantics:
 * - Codex-style `apply_patch` document parsing (with fail-closed validation
 *   for malformed, empty, whitespace-padded path and Environment ID inputs).
 * - Four-pass line seeking (exact, trailing whitespace, leading+trailing
 *   whitespace, Unicode punctuation/space normalization).
 * - Exact UTF-8 line impact accounting derived from the applied result, not
 *   from the patch text's `-` lines.
 *
 * No runtime dependencies and no filesystem access.
 *
 * Follows the Codex-style patch parsing and four-pass LF matching semantics of
 * `@deepseek-ai/dsh-fs-patch` (Copyright (c) 2026 DeepSeek, MIT) and OpenAI
 * Codex `apply-patch` (Copyright 2025 OpenAI, Apache-2.0); see LICENSE and
 * THIRD-PARTY-SOURCES.md.
 */
/** UTF-8 byte length using the same encoding basis as the gate's size checks. */
export declare function utf8ByteLength(value: string): number;
export interface PatchHunk {
    readonly context?: string | undefined;
    readonly oldLines: readonly string[];
    readonly newLines: readonly string[];
    readonly isEndOfFile: boolean;
}
export type PatchOp = {
    readonly kind: 'add';
    readonly path: string;
    readonly content: string;
} | {
    readonly kind: 'delete';
    readonly path: string;
} | {
    readonly kind: 'update';
    readonly path: string;
    readonly moveTo?: string | undefined;
    readonly hunks: readonly PatchHunk[];
};
export type ParsedPatchDocument = {
    readonly valid: true;
    readonly ops: readonly PatchOp[];
    readonly rawPaths: readonly string[];
} | {
    readonly valid: false;
    readonly rawPaths: readonly string[];
};
/**
 * Parse a DSH 0.3 `apply_patch` payload without touching the filesystem.
 * Malformed or empty patches fail closed (`valid: false`) while still
 * extracting best-effort header paths so sensitive/protected-path signals fire.
 */
export declare function parsePatchDocument(patch: string): ParsedPatchDocument;
export type ApplyPatchHunksResult = {
    readonly ok: true;
    readonly after: string;
} | {
    readonly ok: false;
    readonly reason: string;
};
/**
 * Apply parsed hunks to LF-normalized text without I/O or input mutation.
 * All searches use the original text; a failed search returns no partial text.
 * Overlapping replacements fail closed.
 */
export declare function applyPatchHunks(beforeLf: string, hunks: readonly PatchHunk[]): ApplyPatchHunksResult;
export type ActualLineImpact = {
    readonly reliable: true;
    readonly originalBytes: number;
    readonly removedBytes: number;
    readonly clearsExisting: boolean;
} | {
    readonly reliable: false;
};
/**
 * Compute exact original/removed byte counts from the LF-normalized original
 * and final file texts. Removed bytes are original line bytes (including each
 * terminated line's `\n`, and the final unterminated line's own bytes) that are
 * not preserved by a maximum-kept-bytes common subsequence of exact lines.
 */
export declare function computeActualLineImpact(originalLf: string, finalLf: string): ActualLineImpact;
//# sourceMappingURL=patch-engine.d.ts.map