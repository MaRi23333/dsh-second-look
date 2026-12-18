/**
 * Major 2 (Patch Actual Impact): regression coverage for actual host-matched
 * patch impact, multi-op targetKey simulation, and fail-closed fallbacks.
 */
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { createRequire } from 'node:module'
import { classifyAction } from '../src/action/classify.ts'
import { parseApplyPatchInput, recognizeCall } from '../src/action/adapters.ts'
import {
  applyPatchHunks,
  computeActualLineImpact,
  parsePatchDocument,
  type PatchHunk,
  type PatchOp,
} from '../src/action/patch-engine.ts'
import {
  evaluatePatchTargets,
  patchTargets,
  patchTargetsWithContext,
  resolvePatchPaths,
  type InspectedPatchFile,
} from '../src/gate/patch-targets.ts'
import { BATCH_MAX_FILE_BYTES } from '../src/change/collect.ts'
import {
  comparablePath,
  inspectFileTarget,
  lexicalResolve,
  targetFromEvidence,
  type TargetFileSystem,
} from '../src/evidence/path-inspect.ts'
import type { ActionTarget, UnifiedAction } from '../src/action/types.ts'

const WORKSPACE = path.resolve('work-patch-impact')
const encoder = new TextEncoder()

function byteLength(text: string): number {
  return encoder.encode(text).length
}

interface FakeFs extends TargetFileSystem<string> {
  readonly readCalls: readonly string[]
  readText(target: string, opts?: { cwd?: string | undefined; signal?: AbortSignal | undefined }): Promise<string>
}

function makeFakeFs(files: Record<string, string>): FakeFs {
  const entries = new Map<string, string>()
  for (const [rel, content] of Object.entries(files)) {
    entries.set(comparablePath(lexicalResolve(WORKSPACE, rel)), content)
  }
  const statOf = (resolved: string): { type: string; size: number } | undefined => {
    const key = comparablePath(resolved)
    if (key === comparablePath(WORKSPACE)) return { type: 'directory', size: 0 }
    const content = entries.get(key)
    if (content === undefined) return undefined
    return { type: 'file', size: byteLength(content) }
  }
  const readCalls: string[] = []
  return {
    readCalls,
    async resolve(target: string, options?: { cwd?: string | undefined; signal?: AbortSignal | undefined }) {
      return lexicalResolve(options?.cwd ?? WORKSPACE, target)
    },
    processPath: target => target,
    contains(parent: string, child: string) {
      const p = comparablePath(parent)
      const c = comparablePath(child)
      return c === p || c.startsWith(`${p}/`)
    },
    async stat(target: string) {
      return statOf(target)
    },
    async lstat(target: string, options?: { cwd?: string | undefined }) {
      return statOf(lexicalResolve(options?.cwd ?? WORKSPACE, target))
    },
    async readText(target: string, options?: { cwd?: string | undefined; signal?: AbortSignal | undefined }) {
      const resolved = lexicalResolve(options?.cwd ?? WORKSPACE, target)
      readCalls.push(resolved)
      const content = entries.get(comparablePath(resolved))
      if (content === undefined) throw new Error('missing test file')
      return content
    },
  }
}

const hostFiles = {
  async resolve(target: string, options: { cwd: string }): Promise<{ targetKey: string }> {
    return { targetKey: comparablePath(lexicalResolve(options.cwd, target)) }
  },
  processPath(target: { targetKey: string }): string {
    return target.targetKey
  },
}

interface RunPatchResult {
  readonly fs: FakeFs
  readonly recognized: ReturnType<typeof recognizeCall>
  readonly patchInfo: NonNullable<ReturnType<typeof recognizeCall>['patch']>
  readonly resolved: Awaited<ReturnType<typeof resolvePatchPaths>>
  readonly inspected: ReadonlyMap<string, InspectedPatchFile>
  readonly targets: readonly ActionTarget[]
  readonly action: UnifiedAction
  readonly classification: ReturnType<typeof classifyAction>
  readonly incomplete: boolean
}

async function runPatch(files: Record<string, string>, patchText: string): Promise<RunPatchResult> {
  const fs = makeFakeFs(files)
  const recognized = recognizeCall('apply_patch', { input: patchText })
  const patch = recognized.patch
  if (patch === undefined) throw new Error('expected a parsed patch')
  const limit = 8
  const resolved = await resolvePatchPaths(hostFiles, patch, WORKSPACE, limit)
  const inspected = new Map<string, InspectedPatchFile>()
  const targets: ActionTarget[] = []
  for (const rawPath of recognized.rawPaths.slice(0, limit)) {
    if (resolved.unresolved.has(rawPath)) {
      targets.push({ rawPath, scope: 'unknown' })
      continue
    }
    const probe = await inspectFileTarget(fs, rawPath, WORKSPACE)
    const target = targetFromEvidence(rawPath, probe)
    inspected.set(rawPath, { probe, target })
    targets.push(target)
  }
  const evaluated = await evaluatePatchTargets(
    patch, resolved, inspected, fs, WORKSPACE, BATCH_MAX_FILE_BYTES,
  )
  const action: UnifiedAction = {
    callId: 'patch-impact-1',
    isPtcInner: false,
    sessionId: 'session-1',
    origin: 'native',
    toolName: 'apply_patch',
    arguments: { input: patchText },
    cwd: WORKSPACE,
    tier: 'daily',
    configVersion: 'test',
    effect: recognized.effect,
    ...(recognized.subOperation === undefined ? {} : { subOperation: recognized.subOperation }),
    targets,
    signals: recognized.signals,
  }
  const classification = classifyAction(action, 'daily', evaluated.patch)
  return {
    fs,
    recognized,
    patchInfo: evaluated.patch,
    resolved,
    inspected,
    targets,
    action,
    classification,
    incomplete: resolved.incomplete || evaluated.incomplete,
  }
}

describe('patch engine parsing and text application', () => {
  it('parses add/update/move/delete, context anchors, EOF and heredoc wrappers', () => {
    const wrapped = [
      '<<EOF',
      '*** Begin Patch',
      '*** Add File: new.txt',
      '+hello',
      '+',
      '*** Update File: a.txt',
      '*** Move to: b.txt',
      '@@ anchor',
      ' keep',
      '-old',
      '+new',
      '*** End of File',
      '*** Delete File: gone.txt',
      '*** End Patch',
      'EOF',
    ].join('\n')
    const parsed = parsePatchDocument(wrapped)
    expect(parsed.valid).toBe(true)
    if (!parsed.valid) return
    expect(parsed.rawPaths).toEqual(['new.txt', 'a.txt', 'b.txt', 'gone.txt'])
    expect(parsed.ops).toEqual([
      { kind: 'add', path: 'new.txt', content: 'hello\n\n' },
      {
        kind: 'update',
        path: 'a.txt',
        moveTo: 'b.txt',
        hunks: [{
          context: 'anchor',
          oldLines: ['keep', 'old'],
          newLines: ['keep', 'new'],
          isEndOfFile: true,
        }],
      },
      { kind: 'delete', path: 'gone.txt' },
    ])
    for (const wrapper of ["<<'EOF'", '<<"EOF"']) {
      const alt = wrapped.replace('<<EOF', wrapper)
      expect(parsePatchDocument(alt).valid).toBe(true)
    }
  })

  it('preserves trailing whitespace on hunk lines, treats bare lines as context, and ignores blanks after EOF', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' trailing   ',
      '-old  ',
      '+new  ',
      '',
      '*** End of File',
      '',
      '*** End Patch',
    ].join('\n')
    const parsed = parsePatchDocument(patch)
    expect(parsed.valid).toBe(true)
    if (!parsed.valid) return
    const op = parsed.ops[0]
    expect(op?.kind).toBe('update')
    if (op?.kind !== 'update') return
    expect(op.hunks).toHaveLength(1)
    expect(op.hunks[0]).toEqual({
      oldLines: ['trailing   ', 'old  ', ''],
      newLines: ['trailing   ', 'new  ', ''],
      isEndOfFile: true,
    })
  })

  it('fails closed for empty, malformed, Environment ID, padded paths, and empty hunks', () => {
    const invalidCases = [
      '',
      '   \n\t',
      '*** Begin Patch\n*** End Patch',
      '*** Begin Patch\n*** Environment ID: x\n*** End Patch',
      '*** Begin Patch\n*** Add File:  a.txt\n+x\n*** End Patch',
      '*** Begin Patch\n*** Add File: a.txt\n+x\n*** Environment ID: y\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n@@\n-x\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n!bad\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n*** End of File\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n*** Move to:  b.txt\n@@\n-x\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n*** End of File\n-more\n*** End Patch',
    ]
    for (const patch of invalidCases) {
      expect(parsePatchDocument(patch).valid, JSON.stringify(patch)).toBe(false)
    }
    const env = parseApplyPatchInput('*** Begin Patch\n*** Environment ID: x\n*** Add File: .env\n+x\n*** End Patch')
    expect(env.valid).toBe(false)
    expect(env.rawPaths).toContain('.env')
    const recognized = recognizeCall('apply_patch', {
      input: '*** Begin Patch\n*** Environment ID: x\n*** Add File: .env\n+x\n*** End Patch',
    })
    expect(recognized.signals).toContain('opaque-execution')
    expect(recognized.signals).toContain('sensitive-candidate')
  })

  it('syntax-pass adapter stats never estimate update impact from patch text', () => {
    const parsed = parseApplyPatchInput([
      '*** Begin Patch',
      '*** Add File: empty.txt',
      '+   ',
      '*** Update File: a.txt',
      '@@',
      '-alpha',
      '+beta',
      '*** Update File: b.txt',
      '*** Move to: c.txt',
      '@@',
      '-old',
      '*** End Patch',
    ].join('\n'))
    expect(parsed.valid).toBe(true)
    expect(parsed.ops).toHaveLength(3)
    expect(parsed.allAdd).toBe(false)
    expect(parsed.hasDeleteOrMove).toBe(true)
    expect(parsed.rawPaths).toEqual(['empty.txt', 'a.txt', 'b.txt', 'c.txt'])
    expect(parsed.anyEmptyContent).toBe(true)
    expect(parsed.byPath.get('empty.txt')).toMatchObject({
      kind: 'add', removedBytes: 0, emptyResult: true, verifiedImpact: false, hasAdd: true,
    })
    expect(parsed.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 0, emptyResult: false, verifiedImpact: false,
    })
  })

  it('applies exact, whitespace-loose, and unicode-punctuation-loose matches', () => {
    expect(applyPatchHunks('alpha\nbeta\n', [
      { oldLines: ['alpha'], newLines: ['ALPHA'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'ALPHA\nbeta\n' })

    expect(applyPatchHunks('    foo\nbar\n', [
      { oldLines: ['foo'], newLines: ['baz'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'baz\nbar\n' })

    expect(applyPatchHunks('  \u201Chi\u201D \u2014 ok\nkeep\n', [
      { oldLines: ['"hi" - ok'], newLines: ['done'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'done\nkeep\n' })

    expect(applyPatchHunks('a\u00A0b\n', [
      { oldLines: ['a b'], newLines: ['ok'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'ok\n' })
  })

  it('handles context anchors, EOF tail matching, trailing-empty retry, and empty-pattern insertions', () => {
    const anchored: readonly PatchHunk[] = [
      { context: 'header', oldLines: ['alpha'], newLines: ['ALPHA'], isEndOfFile: false },
    ]
    expect(applyPatchHunks('header\nalpha\nbeta\n', anchored)).toEqual({
      ok: true, after: 'header\nALPHA\nbeta\n',
    })
    expect(applyPatchHunks('alpha\nheader\n', anchored)).toEqual({
      ok: false, reason: 'hunk not found',
    })
    expect(applyPatchHunks('alpha\n', [
      { context: 'missing', oldLines: ['alpha'], newLines: ['beta'], isEndOfFile: false },
    ])).toEqual({ ok: false, reason: 'context not found' })

    // EOF searches only the tail candidate.
    expect(applyPatchHunks('alpha\nbeta\ngamma\n', [
      { oldLines: ['beta'], newLines: ['BETA'], isEndOfFile: true },
    ])).toEqual({ ok: false, reason: 'hunk not found' })
    expect(applyPatchHunks('alpha\nbeta\ngamma\n', [
      { oldLines: ['beta', 'gamma'], newLines: ['B'], isEndOfFile: true },
    ])).toEqual({ ok: true, after: 'alpha\nB\n' })

    // Trailing empty pattern line retries without it.
    expect(applyPatchHunks('alpha\nbeta\n', [
      { oldLines: ['beta', ''], newLines: ['BETA', ''], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'alpha\nBETA\n' })

    expect(applyPatchHunks('a\n', [
      { oldLines: [], newLines: ['tail'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'a\ntail\n' })
    expect(applyPatchHunks('', [
      { oldLines: [], newLines: ['first'], isEndOfFile: false },
    ])).toEqual({ ok: true, after: 'first\n' })
  })

  it('fails closed on overlapping hunk replacements', () => {
    const overlapping: readonly PatchHunk[] = [
      { oldLines: ['a', 'b'], newLines: ['x'], isEndOfFile: false },
      { oldLines: ['a', 'b'], newLines: ['y'], isEndOfFile: true },
    ]
    expect(applyPatchHunks('a\nb\n', overlapping)).toEqual({
      ok: false, reason: 'overlapping hunk replacements',
    })
  })
})

describe('actual line impact accounting', () => {
  it('counts exact UTF-8 bytes including newline and unterminated final line conventions', () => {
    expect(computeActualLineImpact('', '')).toEqual({
      reliable: true, originalBytes: 0, removedBytes: 0, clearsExisting: true,
    })
    expect(computeActualLineImpact('\u6C49\u5B57', '')).toEqual({
      reliable: true, originalBytes: 6, removedBytes: 6, clearsExisting: true,
    })
    expect(computeActualLineImpact('\u6C49\u5B57\n', '\u6C49\u5B57\n')).toEqual({
      reliable: true, originalBytes: 7, removedBytes: 0, clearsExisting: false,
    })
    expect(computeActualLineImpact('a\n\nb', 'a\n\nb')).toEqual({
      reliable: true, originalBytes: 4, removedBytes: 0, clearsExisting: false,
    })
    expect(computeActualLineImpact('keep\nchange\n', 'keep\nchanged\n')).toEqual({
      reliable: true, originalBytes: 12, removedBytes: 7, clearsExisting: false,
    })
    expect(computeActualLineImpact('a\nb\n', '   \n\t\n')).toEqual({
      reliable: true, originalBytes: 4, removedBytes: 4, clearsExisting: true,
    })
  })

  it('bounds the weighted LCS DP and fails closed above 200,000 cell products', () => {
    const original = Array.from({ length: 500 }, (_, i) => `o${i}\n`).join('')
    const final = Array.from({ length: 500 }, (_, i) => `f${i}\n`).join('')
    expect(computeActualLineImpact(original, final)).toEqual({ reliable: false })

    const atBoundaryOriginal = Array.from({ length: 400 }, (_, i) => `o${i}\n`).join('')
    const atBoundaryFinal = Array.from({ length: 500 }, (_, i) => `f${i}\n`).join('')
    const atBoundary = computeActualLineImpact(atBoundaryOriginal, atBoundaryFinal)
    expect(atBoundary.reliable).toBe(true)
    if (atBoundary.reliable) {
      expect(atBoundary.removedBytes).toBe(byteLength(atBoundaryOriginal))
    }
  })
})

describe('Major 2 actual patch impact classification', () => {
  it('detects leading-whitespace partial deletion by actual removed bytes', async () => {
    const before = `const a = 1;\n${' '.repeat(20)}const b = 2;\n`
    expect(byteLength(before)).toBe(46)
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': before }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 33,
      basisBytes: 46,
      emptyResult: false,
      verifiedImpact: true,
      hasAdd: false,
    })
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain('important-replacement')
    expect(result.classification.signals).not.toContain('mass-clear')
  })

  it('detects context-only loose rewrites with zero `-` lines', async () => {
    const before = `${' '.repeat(16)}foo\n${' '.repeat(16)}bar\nkeep\n`
    expect(before.length).toBe(45)
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' foo',
      ' bar',
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': before }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 40,
      basisBytes: 45,
      emptyResult: false,
      verifiedImpact: true,
    })
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain('important-replacement')
    expect(result.classification.signals).not.toContain('mass-clear')
  })

  it('detects unicode punctuation loose matches both above and below the threshold', async () => {
    const heavyBefore = `    const s = \u201Chello\u201D;\nkeep\nkeep22\n`
    expect(byteLength(heavyBefore)).toBe(39)
    const heavyPatch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-const s = "hello";',
      '*** End Patch',
    ].join('\n')
    const heavy = await runPatch({ 'a.txt': heavyBefore }, heavyPatch)
    expect(heavy.incomplete).toBe(false)
    expect(heavy.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 27,
      basisBytes: 39,
      emptyResult: false,
      verifiedImpact: true,
    })
    expect(heavy.classification.disposition).toBe('review')
    expect(heavy.classification.signals).toContain('important-replacement')
    expect(heavy.classification.signals).not.toContain('mass-clear')

    const lightBefore = `    const s = \u201Chello\u201D;\n${'keep\n'.repeat(10)}`
    expect(byteLength(lightBefore)).toBe(77)
    const light = await runPatch({ 'a.txt': lightBefore }, heavyPatch)
    expect(light.incomplete).toBe(false)
    expect(light.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 27,
      basisBytes: 77,
      emptyResult: false,
      verifiedImpact: true,
    })
    expect(light.classification.disposition).toBe('exempt')
  })

  it('compares CRLF disk files on the LF-normalized basis, not raw disk bytes', async () => {
    const before = '1234567890\r\n1234567890\r\n'
    expect(byteLength(before)).toBe(24)
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-1234567890',
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': before }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.targets[0]?.state?.sizeBytes).toBe(24)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 11,
      basisBytes: 22,
      emptyResult: false,
      verifiedImpact: true,
    })
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain('important-replacement')
    expect(result.classification.signals).not.toContain('mass-clear')
  })

  it('accumulates multi-op loose edits across targetKey aliases but not across files', async () => {
    const base = `${' '.repeat(4)}aa\n${' '.repeat(4)}bb\n${' '.repeat(4)}cc\n${' '.repeat(4)}dd\n`
    expect(byteLength(base)).toBe(28)

    const aliasPatch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-aa',
      '*** Update File: ./a.txt',
      '@@',
      '-bb',
      '*** End Patch',
    ].join('\n')
    const alias = await runPatch({ 'a.txt': base }, aliasPatch)
    expect(alias.incomplete).toBe(false)
    expect(alias.resolved.keys.get('a.txt')).toBe(alias.resolved.keys.get('./a.txt'))
    expect(alias.resolved.observed).toEqual(['a.txt'])
    expect(alias.fs.readCalls).toHaveLength(1)
    expect(alias.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 14, basisBytes: 28, verifiedImpact: true, emptyResult: false,
    })
    expect(alias.patchInfo.byPath.get('./a.txt')).toEqual(alias.patchInfo.byPath.get('a.txt'))
    expect(alias.classification.disposition).toBe('review')
    expect(alias.classification.signals).toContain('important-replacement')
    expect(alias.classification.signals).not.toContain('mass-clear')

    const separatePatch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-aa',
      '*** Update File: b.txt',
      '@@',
      '-bb',
      '*** End Patch',
    ].join('\n')
    const separate = await runPatch({ 'a.txt': base, 'b.txt': base }, separatePatch)
    expect(separate.incomplete).toBe(false)
    expect(separate.resolved.keys.get('a.txt')).not.toBe(separate.resolved.keys.get('b.txt'))
    expect(separate.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 7, basisBytes: 28, verifiedImpact: true,
    })
    expect(separate.patchInfo.byPath.get('b.txt')).toMatchObject({
      kind: 'update', removedBytes: 7, basisBytes: 28, verifiedImpact: true,
    })
    expect(separate.classification.disposition).toBe('exempt')
  })

  it.each([
    { name: 'partial edit', lines: ['cc', 'dd'], removedBytes: 6, clears: false },
    { name: 'full clear', lines: ['aa', 'bb', 'cc', 'dd'], removedBytes: 12, clears: true },
  ])('retains the peak impact of a $name before restoring the text', async ({ lines, removedBytes, clears }) => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ...lines.map(line => `-${line}`),
      '*** Update File: ./a.txt',
      '@@',
      ...lines.map(line => `+${line}`),
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': 'aa\nbb\ncc\ndd\n' }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.fs.readCalls).toHaveLength(1)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes, basisBytes: 12, emptyResult: clears, verifiedImpact: true,
    })
    expect(result.patchInfo.byPath.get('./a.txt')).toEqual(result.patchInfo.byPath.get('a.txt'))
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain(clears ? 'mass-clear' : 'important-replacement')
    expect(result.classification.signals.includes('mass-clear')).toBe(clears)
  })

  it('exempts successive small edits whose impact remains below the threshold', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-dd',
      '+DD',
      '*** Update File: ./a.txt',
      '@@',
      '-DD',
      '+de',
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': 'aa\nbb\ncc\ndd\n' }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 3, basisBytes: 12, emptyResult: false, verifiedImpact: true,
    })
    expect(result.classification.disposition).toBe('exempt')
  })

  it('reviews a batch when an intermediate stage exceeds the line-impact bound', async () => {
    const before = Array.from({ length: 448 }, () => 'old')
    const after = before.map(() => 'new')
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ...before.map(line => `-${line}`),
      ...after.map(line => `+${line}`),
      '*** Update File: a.txt',
      '@@',
      ...after.map(line => `-${line}`),
      ...before.map(line => `+${line}`),
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': `${before.join('\n')}\n` }, patch)
    expect(result.incomplete).toBe(true)
    expect(result.patchInfo.byPath.get('a.txt')?.verifiedImpact).toBe(false)
    expect(result.classification.disposition).toBe('review')
  })

  it('reviews a batch that exceeds the aggregate impact-check limit', async () => {
    const patch = [
      '*** Begin Patch',
      ...Array.from({ length: 129 }, (_, index) => [
        '*** Update File: a.txt', '@@', index % 2 === 0 ? '-dd' : '-DD', index % 2 === 0 ? '+DD' : '+dd',
      ]).flat(),
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': 'aa\nbb\ncc\ndd\n' }, patch)
    expect(result.incomplete).toBe(true)
    expect(result.patchInfo.byPath.get('a.txt')?.verifiedImpact).toBe(false)
    expect(result.classification.disposition).toBe('review')
  })

  it('simulates sequential Add then Update on a brand-new file through alias spellings', async () => {
    const nonEmptyPatch = [
      '*** Begin Patch',
      '*** Add File: new.txt',
      '+hello',
      '*** Update File: ./new.txt',
      '@@',
      ' hello',
      '+world',
      '*** End Patch',
    ].join('\n')
    const nonEmpty = await runPatch({}, nonEmptyPatch)
    expect(nonEmpty.incomplete).toBe(false)
    expect(nonEmpty.fs.readCalls).toHaveLength(0)
    expect(nonEmpty.patchInfo.byPath.get('new.txt')).toMatchObject({
      kind: 'add', removedBytes: 0, emptyResult: false, verifiedImpact: true, hasAdd: true,
    })
    expect(nonEmpty.patchInfo.byPath.get('./new.txt')).toEqual(nonEmpty.patchInfo.byPath.get('new.txt'))
    expect(nonEmpty.classification.disposition).toBe('exempt')

    const emptiedPatch = [
      '*** Begin Patch',
      '*** Add File: new.txt',
      '+hello',
      '*** Update File: ./new.txt',
      '@@',
      '-hello',
      '*** End Patch',
    ].join('\n')
    const emptied = await runPatch({}, emptiedPatch)
    expect(emptied.incomplete).toBe(false)
    expect(emptied.fs.readCalls).toHaveLength(0)
    expect(emptied.patchInfo.byPath.get('new.txt')).toMatchObject({
      kind: 'add', removedBytes: 0, emptyResult: true, verifiedImpact: true, hasAdd: true,
    })
    expect(emptied.classification.disposition).toBe('exempt')
    expect(emptied.classification.signals).not.toContain('mass-clear')
  })

  it('detects a full clear performed through loose matching as mass-clear', async () => {
    const before = `${' '.repeat(12)}foo\n${' '.repeat(12)}bar\n`
    expect(byteLength(before)).toBe(32)
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-foo',
      '-bar',
      '*** End Patch',
    ].join('\n')
    const result = await runPatch({ 'a.txt': before }, patch)
    expect(result.incomplete).toBe(false)
    expect(result.patchInfo.byPath.get('a.txt')).toMatchObject({
      kind: 'update',
      removedBytes: 32,
      basisBytes: 32,
      emptyResult: true,
      verifiedImpact: true,
    })
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain('mass-clear')
    expect(result.classification.reasons).toContain('empties existing file content')
  })
})

describe('Major 2 patch impact fail-closed cases', () => {
  const failClosedCases = [
    {
      name: 'unmatched hunk body',
      files: { 'a.txt': 'alpha\nbeta\n' },
      patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-gamma\n*** End Patch',
      reads: 1,
    },
    {
      name: 'unmatched @@ context anchor',
      files: { 'a.txt': 'alpha\n' },
      patch: '*** Begin Patch\n*** Update File: a.txt\n@@ missing-anchor\n alpha\n+more\n*** End Patch',
      reads: 1,
    },
    {
      name: 'EOF tail mismatch',
      files: { 'a.txt': 'alpha\nbeta\ngamma\n' },
      patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-beta\n*** End of File\n*** End Patch',
      reads: 1,
    },
    {
      name: 'binary NUL byte',
      files: { 'a.txt': 'alpha\nbe\0ta\n' },
      patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n*** End Patch',
      reads: 1,
    },
    {
      name: 'file over 256 KiB',
      files: { 'a.txt': 'x'.repeat(256 * 1024 + 1) },
      patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n*** End Patch',
      reads: 0,
    },
    {
      name: 'sensitive path',
      files: { '.env': 'alpha\n' },
      patch: '*** Begin Patch\n*** Update File: .env\n@@\n-alpha\n*** End Patch',
      reads: 0,
    },
    {
      name: 'Git control path',
      files: { '.git/config': '[core]\n' },
      patch: '*** Begin Patch\n*** Update File: .git/config\n@@\n-[core]\n*** End Patch',
      reads: 0,
    },
  ] as const

  it.each(failClosedCases)('fails closed for $name', async ({ files, patch, reads }) => {
    const result = await runPatch(files, patch)
    expect(result.incomplete).toBe(true)
    expect(result.fs.readCalls).toHaveLength(reads)
    const byPath = [...result.patchInfo.byPath.values()]
    expect(byPath.length).toBeGreaterThan(0)
    for (const stat of byPath) expect(stat.verifiedImpact).not.toBe(true)
    expect(result.classification.disposition).toBe('review')
    expect(result.classification.signals).toContain('scope-unknown')
    if ('.env' in files) expect(result.recognized.signals).toContain('sensitive-candidate')
    if ('.git/config' in files) expect(result.classification.signals).toContain('git-control-change')
  })

  it('fails closed when inspected state is missing instead of reading or guessing', async () => {
    const patchText = '*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n*** End Patch'
    const recognized = recognizeCall('apply_patch', { input: patchText })
    const patch = recognized.patch
    if (patch === undefined) throw new Error('expected parsed patch')
    const fs = makeFakeFs({ 'a.txt': 'alpha\n' })
    const resolved = await resolvePatchPaths(hostFiles, patch, WORKSPACE, 8)
    const evaluated = await evaluatePatchTargets(patch, resolved, new Map(), fs, WORKSPACE, BATCH_MAX_FILE_BYTES)
    expect(evaluated.incomplete).toBe(true)
    expect(evaluated.patch.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 0, emptyResult: false, verifiedImpact: false,
    })
    expect(fs.readCalls).toHaveLength(0)
  })

  it('reviews a direct classifyAction call on an apply_patch update without verifiedImpact', () => {
    const patchText = '*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n*** End Patch'
    const recognized = recognizeCall('apply_patch', { input: patchText })
    const parsed = parseApplyPatchInput(patchText)
    expect(parsed.valid).toBe(true)
    expect(parsed.byPath.get('a.txt')?.verifiedImpact).toBe(false)
    const action: UnifiedAction = {
      callId: 'direct-1',
      isPtcInner: false,
      sessionId: 'session-1',
      origin: 'native',
      toolName: 'apply_patch',
      arguments: { input: patchText },
      cwd: WORKSPACE,
      tier: 'daily',
      configVersion: 'test',
      effect: recognized.effect,
      ...(recognized.subOperation === undefined ? {} : { subOperation: recognized.subOperation }),
      targets: [{ rawPath: 'a.txt', scope: 'inside', state: { exists: true, kind: 'file', sizeBytes: 10 } }],
      signals: recognized.signals,
    }
    const classification = classifyAction(action)
    expect(classification.disposition).toBe('review')
    expect(classification.signals).toContain('scope-unknown')
  })

  it('exposes the backwards-compatible patchTargets wrapper and context wrapper', async () => {
    const before = `const a = 1;\n${' '.repeat(20)}const b = 2;\n`
    const patchText = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '*** End Patch',
    ].join('\n')
    const recognized = recognizeCall('apply_patch', { input: patchText })
    const patch = recognized.patch
    if (patch === undefined) throw new Error('expected parsed patch')
    const fs = makeFakeFs({ 'a.txt': before })
    const direct = await patchTargets(hostFiles, patch, WORKSPACE, 8, undefined, { targetFs: fs })
    expect(direct.incomplete).toBe(false)
    expect(direct.unresolved.size).toBe(0)
    expect(direct.observed).toEqual(['a.txt'])
    expect(direct.patch.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 33, basisBytes: 46, verifiedImpact: true,
    })
    const fs2 = makeFakeFs({ 'a.txt': before })
    const withContext = await patchTargetsWithContext({
      files: hostFiles, patch, cwd: WORKSPACE, limit: 8, targetFs: fs2,
    })
    expect(withContext.patch.byPath.get('a.txt')).toMatchObject({
      kind: 'update', removedBytes: 33, basisBytes: 46, verifiedImpact: true,
    })
  })
})

interface HostPatchHunk {
  context?: string
  oldLines: string[]
  newLines: string[]
  isEndOfFile: boolean
}

interface HostPatchOp {
  kind: 'add' | 'delete' | 'update'
  path: string
  content?: string
  moveTo?: string
  hunks?: HostPatchHunk[]
}

interface HostPatchModule {
  parsePatch(patch: string): HostPatchOp[]
  applyHunks(before: string, hunks: readonly HostPatchHunk[]): { ok: true; after: string } | { ok: false; failure: unknown }
}

const hostRoot = process.env.SECOND_LOOK_DSH_03_ROOT
const hostPatch: HostPatchModule | undefined = hostRoot === undefined
  ? undefined
  : createRequire(path.resolve(hostRoot, 'package.json'))('@deepseek-ai/dsh-fs-patch') as HostPatchModule

function normalizeOurOps(ops: readonly PatchOp[]) {
  return ops.map(op => op.kind === 'add'
    ? { kind: 'add' as const, path: op.path, content: op.content }
    : op.kind === 'delete'
      ? { kind: 'delete' as const, path: op.path }
      : {
          kind: 'update' as const,
          path: op.path,
          ...(op.moveTo === undefined ? {} : { moveTo: op.moveTo }),
          hunks: op.hunks.map(hunk => ({
            ...(hunk.context === undefined ? {} : { context: hunk.context }),
            oldLines: [...hunk.oldLines],
            newLines: [...hunk.newLines],
            isEndOfFile: hunk.isEndOfFile,
          })),
        })
}

function normalizeHostOps(ops: readonly HostPatchOp[]) {
  return ops.map(op => op.kind === 'add'
    ? { kind: 'add' as const, path: op.path, content: op.content ?? '' }
    : op.kind === 'delete'
      ? { kind: 'delete' as const, path: op.path }
      : {
          kind: 'update' as const,
          path: op.path,
          ...(op.moveTo === undefined ? {} : { moveTo: op.moveTo }),
          hunks: (op.hunks ?? []).map(hunk => ({
            ...(hunk.context === undefined ? {} : { context: hunk.context }),
            oldLines: [...hunk.oldLines],
            newLines: [...hunk.newLines],
            isEndOfFile: hunk.isEndOfFile,
          })),
        })
}

;(hostPatch === undefined ? describe.skip : describe)('cross-check against real @deepseek-ai/dsh-fs-patch', () => {
  it('matches host parsing for add/update/move/delete and wrapper inputs', () => {
    const module = hostPatch
    if (module === undefined) return
    const wrapped = [
      '<<EOF',
      '*** Begin Patch',
      '*** Add File: new.txt',
      '+hello',
      '+',
      '*** Update File: a.txt',
      '*** Move to: b.txt',
      '@@ anchor',
      ' keep',
      '-old',
      '+new',
      '*** End of File',
      '*** Delete File: gone.txt',
      '*** End Patch',
      'EOF',
    ].join('\n')
    const cases = [
      wrapped,
      '*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n+a\n*** End Patch',
      '*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch',
      '*** Begin Patch\n*** Delete File: x.txt\n*** End Patch',
    ]
    for (const patch of cases) {
      const ours = parsePatchDocument(patch)
      expect(ours.valid).toBe(true)
      if (!ours.valid) continue
      expect(normalizeOurOps(ours.ops)).toEqual(normalizeHostOps(module.parsePatch(patch)))
    }
  })

  it('matches host matching, failure outcomes and applied text across loose-match cases', () => {
    const module = hostPatch
    if (module === undefined) return
    const applyCases: readonly { readonly patch: string; readonly before: string }[] = [
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n const a = 1;\n-const b = 2;\n*** End Patch',
        before: `const a = 1;\n${' '.repeat(20)}const b = 2;\n`,
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n foo\n bar\n*** End Patch',
        before: `${' '.repeat(16)}foo\n${' '.repeat(16)}bar\nkeep\n`,
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-const s = "hello";\n*** End Patch',
        before: '    const s = \u201Chello\u201D;\nkeep\nkeep22\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n beta\n-\n*** End Patch',
        before: 'alpha\nbeta\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@ header\n-alpha\n+ALPHA\n@@\n-gamma\n-delta\n*** End of File\n*** End Patch',
        before: 'header\nalpha\nbeta\ngamma\ndelta\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n+tail\n*** End Patch',
        before: 'a\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n+first\n*** End Patch',
        before: '',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n\n+mid\n*** End Patch',
        before: 'alpha\n\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-gamma\n*** End Patch',
        before: 'alpha\nbeta\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@ missing\n alpha\n*** End Patch',
        before: 'alpha\n',
      },
      {
        patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-beta\n*** End of File\n*** End Patch',
        before: 'alpha\nbeta\ngamma\n',
      },
    ]
    for (const item of applyCases) {
      const ours = parsePatchDocument(item.patch)
      expect(ours.valid).toBe(true)
      if (!ours.valid) continue
      const update = ours.ops[0]
      expect(update?.kind).toBe('update')
      if (update?.kind !== 'update') continue
      const theirs = module.parsePatch(item.patch)
      const hostUpdate = theirs[0]
      expect(hostUpdate?.kind).toBe('update')
      if (hostUpdate?.kind !== 'update') continue
      const ourResult = applyPatchHunks(item.before, update.hunks)
      const hostResult = module.applyHunks(item.before, hostUpdate.hunks ?? [])
      expect(ourResult.ok).toBe(hostResult.ok)
      if (ourResult.ok && hostResult.ok) expect(ourResult.after).toBe(hostResult.after)
    }
  })
})
