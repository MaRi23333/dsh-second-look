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

const WHITE_SPACE = /\p{White_Space}/u
const NON_WHITE_SPACE = /\P{White_Space}/u
const utf8Encoder = new TextEncoder()

/** UTF-8 byte length using the same encoding basis as the gate's size checks. */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

/** Rust `str::trim` equivalent (Unicode White_Space, excluding BOM U+FEFF). */
function trimPatch(value: string): string {
  let start = 0
  while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start += 1
  return trimPatchEnd(value.slice(start))
}

function trimPatchEnd(value: string): string {
  let end = value.length
  while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1
  return value.slice(0, end)
}

export interface PatchHunk {
  readonly context?: string | undefined
  readonly oldLines: readonly string[]
  readonly newLines: readonly string[]
  readonly isEndOfFile: boolean
}

export type PatchOp =
  | { readonly kind: 'add'; readonly path: string; readonly content: string }
  | { readonly kind: 'delete'; readonly path: string }
  | { readonly kind: 'update'; readonly path: string; readonly moveTo?: string | undefined; readonly hunks: readonly PatchHunk[] }

export type ParsedPatchDocument =
  | { readonly valid: true; readonly ops: readonly PatchOp[]; readonly rawPaths: readonly string[] }
  | { readonly valid: false; readonly rawPaths: readonly string[] }

interface MutableHunk {
  context?: string | undefined
  oldLines: string[]
  newLines: string[]
  isEndOfFile: boolean
}

interface MutableOp {
  kind: 'add' | 'update' | 'delete'
  path: string
  content: string
  moveTo?: string | undefined
  hunks: MutableHunk[]
}

function emptyHunk(hunk: MutableHunk | undefined): boolean {
  return hunk === undefined || (hunk.oldLines.length === 0 && hunk.newLines.length === 0)
}

/**
 * Parse a DSH 0.3 `apply_patch` payload without touching the filesystem.
 * Malformed or empty patches fail closed (`valid: false`) while still
 * extracting best-effort header paths so sensitive/protected-path signals fire.
 */
export function parsePatchDocument(patch: string): ParsedPatchDocument {
  const fallbackPaths = (): string[] => {
    const paths = new Set<string>()
    for (const line of patch.split(/\r?\n/u)) {
      const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(trimPatch(line))
      if (match?.[1]) paths.add(match[1])
    }
    return [...paths]
  }
  const invalid = (): ParsedPatchDocument => ({ valid: false, rawPaths: fallbackPaths() })

  if (trimPatch(patch) === '') return invalid()
  let lines = trimPatch(patch).split(/\r?\n/u)
  const firstWrapper = lines[0]
  const lastWrapper = lines.at(-1)
  if (
    firstWrapper !== undefined
    && lastWrapper !== undefined
    && ['<<EOF', "<<'EOF'", '<<"EOF"'].includes(firstWrapper)
    && lastWrapper.endsWith('EOF')
    && lines.length >= 4
  ) {
    lines = lines.slice(1, -1)
  }
  lines = lines.map((line, index) => (index < lines.length - 1 ? line.replace(/\r$/u, '') : line))
  if (lines.length < 2 || trimPatch(lines[0] ?? '') !== '*** Begin Patch' || trimPatch(lines.at(-1) ?? '') !== '*** End Patch') {
    return invalid()
  }

  const ensureUpdate = (current: MutableOp | undefined): boolean =>
    current?.kind !== 'update' || (current.hunks.length > 0 && !emptyHunk(current.hunks.at(-1)))

  const ops: MutableOp[] = []
  let ended = false
  for (let index = 1; index < lines.length; index += 1) {
    const raw = lines[index] ?? ''
    const current = ops.at(-1)
    const isLast = index === lines.length - 1
    const header = current?.kind === 'update' && !isLast ? trimPatchEnd(raw) : trimPatch(raw)
    if (ended && !isLast) {
      if (trimPatch(raw) !== '') return invalid()
      continue
    }
    if (header === '*** End Patch') {
      if (!ensureUpdate(current)) return invalid()
      ended = true
      continue
    }
    const file = /^\*\*\* (Add|Delete|Update) File: ([\s\S]+)$/u.exec(header)
    if (file?.[2] !== undefined) {
      if (!ensureUpdate(current)) return invalid()
      const target = file[2]
      // Extra surrounding whitespace is part of the host's filename. Never
      // exempt a different, trimmed path based on its local file state.
      if (trimPatch(target) !== target) return invalid()
      const kind = file[1] === 'Add' ? 'add' : file[1] === 'Delete' ? 'delete' : 'update'
      ops.push({ kind, path: target, content: '', hunks: [] })
      continue
    }
    if (header.startsWith('*** Environment ID:')) return invalid()
    if (current?.kind === 'add' && raw.startsWith('+')) {
      current.content += `${raw.slice(1)}\n`
      continue
    }
    if (current?.kind === 'update') {
      const text = trimPatchEnd(raw)
      const isMarker = text === '@@' || text.startsWith('@@ ')
      const previous = current.hunks.at(-1)
      if (previous?.isEndOfFile === true) {
        if (text === '') continue
        if (!isMarker) return invalid()
      }
      if (current.hunks.length === 0 && current.moveTo === undefined && text.startsWith('*** Move to: ')) {
        const dest = text.slice('*** Move to: '.length)
        if (trimPatch(dest) !== dest) return invalid()
        current.moveTo = dest
        continue
      }
      if (isMarker) {
        if (previous !== undefined && emptyHunk(previous)) return invalid()
        const hunk: MutableHunk = { oldLines: [], newLines: [], isEndOfFile: false }
        if (text.startsWith('@@ ')) hunk.context = text.slice(3)
        current.hunks.push(hunk)
        continue
      }
      if (text === '*** End of File') {
        if (previous === undefined || emptyHunk(previous)) return invalid()
        previous.isEndOfFile = true
        continue
      }
      const prefix = raw[0]
      if (raw !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') return invalid()
      if (current.hunks.length === 0) current.hunks.push({ oldLines: [], newLines: [], isEndOfFile: false })
      const hunk = current.hunks.at(-1)
      if (hunk === undefined) return invalid()
      const body = raw.slice(1)
      if (prefix === '-') hunk.oldLines.push(body)
      else if (prefix === '+') hunk.newLines.push(body)
      else {
        hunk.oldLines.push(body)
        hunk.newLines.push(body)
      }
      continue
    }
    return invalid()
  }
  if (!ended || ops.length === 0) return invalid()

  const rawPaths = new Set<string>()
  const finalOps: PatchOp[] = []
  for (const op of ops) {
    rawPaths.add(op.path)
    if (op.kind === 'add') {
      finalOps.push({ kind: 'add', path: op.path, content: op.content })
      continue
    }
    if (op.kind === 'delete') {
      finalOps.push({ kind: 'delete', path: op.path })
      continue
    }
    if (op.hunks.length === 0) return invalid()
    if (op.moveTo !== undefined) rawPaths.add(op.moveTo)
    const hunks: PatchHunk[] = op.hunks.map(hunk => ({
      ...(hunk.context === undefined ? {} : { context: hunk.context }),
      oldLines: hunk.oldLines,
      newLines: hunk.newLines,
      isEndOfFile: hunk.isEndOfFile,
    }))
    finalOps.push({
      kind: 'update',
      path: op.path,
      ...(op.moveTo === undefined ? {} : { moveTo: op.moveTo }),
      hunks,
    })
  }
  return { valid: true, ops: finalOps, rawPaths: [...rawPaths] }
}

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0
  let end = value.length
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start += 1
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1
  return value.slice(start, end)
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ')
}

const MATCH_PASSES = [
  (value: string) => value,
  (value: string) => trimWhitespace(value, false),
  (value: string) => trimWhitespace(value, true),
  normalizePunctuation,
]

/** NormalizeToLf checks only the tail candidate for EOF, even before the cursor. */
function seekSequence(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number | undefined {
  if (pattern.length === 0) return start
  if (pattern.length > lines.length) return undefined
  const last = lines.length - pattern.length
  const first = eof ? last : start
  for (const normalize of MATCH_PASSES) {
    const expected = pattern.map(normalize)
    for (let index = first; index <= last; index += 1) {
      if (expected.every((line, offset) => normalize(lines[index + offset] as string) === line)) return index
    }
  }
  return undefined
}

interface Replacement {
  start: number
  oldLength: number
  newLines: readonly string[]
}

export type ApplyPatchHunksResult =
  | { readonly ok: true; readonly after: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Apply parsed hunks to LF-normalized text without I/O or input mutation.
 * All searches use the original text; a failed search returns no partial text.
 * Overlapping replacements fail closed.
 */
export function applyPatchHunks(beforeLf: string, hunks: readonly PatchHunk[]): ApplyPatchHunksResult {
  const original = beforeLf.split('\n')
  if (original.at(-1) === '') original.pop()
  const replacements: Replacement[] = []
  let lineIndex = 0

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const found = seekSequence(original, [hunk.context], lineIndex, false)
      if (found === undefined) return { ok: false, reason: 'context not found' }
      lineIndex = found + 1
    }
    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines })
      continue
    }

    let pattern = hunk.oldLines
    let newLines = hunk.newLines
    let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    if (found === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1)
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1)
      found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    }
    if (found === undefined) return { ok: false, reason: 'hunk not found' }
    replacements.push({ start: found, oldLength: pattern.length, newLines })
    lineIndex = found + pattern.length
  }

  // Stable ordering preserves patch order for zero-length insertions at the same index.
  const sorted = [...replacements].sort((left, right) => left.start - right.start)
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]
    const current = sorted[index]
    if (previous !== undefined && current !== undefined && current.start < previous.start + previous.oldLength) {
      return { ok: false, reason: 'overlapping hunk replacements' }
    }
  }

  let lines = original
  for (const replacement of sorted.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength),
    ]
  }
  if (lines.at(-1) !== '') lines.push('')
  return { ok: true, after: lines.join('\n') }
}

function splitLfLines(value: string): string[] {
  if (value === '') return []
  const lines = value.split('\n')
  if (value.endsWith('\n')) lines.pop()
  return lines
}

interface OriginalLine {
  readonly text: string
  readonly bytes: number
}

export type ActualLineImpact =
  | { readonly reliable: true; readonly originalBytes: number; readonly removedBytes: number; readonly clearsExisting: boolean }
  | { readonly reliable: false }

/**
 * Compute exact original/removed byte counts from the LF-normalized original
 * and final file texts. Removed bytes are original line bytes (including each
 * terminated line's `\n`, and the final unterminated line's own bytes) that are
 * not preserved by a maximum-kept-bytes common subsequence of exact lines.
 */
export function computeActualLineImpact(originalLf: string, finalLf: string): ActualLineImpact {
  const originalTexts = splitLfLines(originalLf)
  const originalTerminated = originalLf.endsWith('\n')
  const originalLines: OriginalLine[] = originalTexts.map((text, index) => ({
    text,
    bytes: utf8ByteLength(text) + (index < originalTexts.length - 1 || originalTerminated ? 1 : 0),
  }))
  const finalLines = splitLfLines(finalLf)
  const originalBytes = originalLines.reduce((sum, line) => sum + line.bytes, 0)
  const clearsExisting = !NON_WHITE_SPACE.test(finalLf)

  let prefix = 0
  while (prefix < originalLines.length && prefix < finalLines.length
    && originalLines[prefix]?.text === finalLines[prefix]) {
    prefix += 1
  }
  let originalEnd = originalLines.length
  let finalEnd = finalLines.length
  while (originalEnd > prefix && finalEnd > prefix
    && originalLines[originalEnd - 1]?.text === finalLines[finalEnd - 1]) {
    originalEnd -= 1
    finalEnd -= 1
  }
  const origMid = originalLines.slice(prefix, originalEnd)
  const finalMid = finalLines.slice(prefix, finalEnd)
  const origMidBytes = origMid.reduce((sum, line) => sum + line.bytes, 0)

  let removedBytes: number
  if (origMid.length === 0) {
    removedBytes = 0
  } else if (finalMid.length === 0) {
    removedBytes = origMidBytes
  } else if (origMid.length * finalMid.length > 200_000) {
    return { reliable: false }
  } else {
    const width = finalMid.length
    let previous = new Uint32Array(width + 1)
    let current = new Uint32Array(width + 1)
    for (let i = 1; i <= origMid.length; i += 1) {
      const line = origMid[i - 1]
      if (line === undefined) continue
      current[0] = 0
      for (let j = 1; j <= width; j += 1) {
        const above = previous[j] ?? 0
        const left = current[j - 1] ?? 0
        if (line.text === finalMid[j - 1]) {
          const diagonal = (previous[j - 1] ?? 0) + line.bytes
          current[j] = Math.max(diagonal, above, left)
        } else {
          current[j] = above >= left ? above : left
        }
      }
      const swap = previous
      previous = current
      current = swap
    }
    const maxKeptBytes = previous[width] ?? 0
    removedBytes = origMidBytes - maxKeptBytes
  }
  return { reliable: true, originalBytes, removedBytes, clearsExisting }
}
