/**
 * DSH 0.4 review-route and strict verdict-parsing regressions:
 * - default 0.4 route (no subagents.start) uses the tool-less inline llm stream
 * - all inline failures (invalid/multiple JSON, empty text, timeout, cancel,
 *   stream error/finish failures) stay fail-closed
 * - startActivation path rejects fork/inheritsParentContext/agentPreset:false,
 *   uses the text JSON channel without outputSchema when 0.4 omits it, and
 *   strictly parses result.output's last text block
 */
import { describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Session, SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import {
  extractReviewerJson,
  isReviewFailure,
  parseReviewerTextVerdict,
  resolveConfig,
  ReviewerChildren,
  runReview,
  VERDICT_SCHEMA,
} from '../src/index.ts'
import type { ReviewRequest } from '../src/review-types.ts'
import { makeLlm, makeSubagents, appendRequestHeader, type ScriptedReview } from './harness.ts'

const WORKSPACE = path.resolve('work')

function makeSession(id = 'review-04-session'): Session {
  return Session.create(SessionId(id), undefined, {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 0,
    cwd: WORKSPACE,
    isSeeded: false,
  })
}

function makeRequest(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  const session = makeSession()
  appendRequestHeader(session, { provider: 'mock', model: 'mock-model' })
  return {
    toolName: 'bash',
    callId: 'call-04' as never,
    reason: 'run a command',
    agent: { session },
    ...overrides,
  }
}

function config(overrides: Record<string, unknown> = {}): ReturnType<typeof resolveConfig> {
  return resolveConfig({
    reviewerProvider: 'mock',
    reviewerModel: 'review-model',
    reviewerModelProvider: 'review-provider',
    ...overrides,
  })
}

function inlineHarness(script: () => ScriptedReview, timeoutMs?: number) {
  const ctx = new Context()
  const llm = makeLlm(script)
  ctx.provide('subagents', makeSubagents(script, undefined, { withStart: false }) as never)
  ctx.provide('llm', llm as never)
  ctx.provide('tools', {})
  const cfg = config(timeoutMs === undefined ? {} : { reviewerTimeoutMs: timeoutMs })
  return { ctx, llm, cfg }
}

function activationHarness(providerInfo: unknown, result: unknown | (() => Promise<unknown>)) {
  const ctx = new Context()
  const specs: Record<string, unknown>[] = []
  const dispose = vi.fn(async () => undefined)
  const startActivation = vi.fn(async (spec: Record<string, unknown>) => {
    specs.push(spec)
    return {
      childId: SessionId('reviewer-child'),
      result: typeof result === 'function' ? (result as () => Promise<unknown>)() : Promise.resolve(result),
      dispose,
    }
  })
  const start = vi.fn(async () => {
    throw new Error('legacy subagents.start must not be called when startActivation exists')
  })
  const service = {
    getProvider: (name: string) => name === 'mock' ? providerInfo : undefined,
    start,
    startActivation,
  }
  ctx.provide('subagents', service as never)
  ctx.provide('tools', {})
  return { ctx, specs, startActivation, start, dispose }
}

const SPAWN_PROVIDER = {
  capabilities: { agentPreset: true, agentOptions: true, depthLimit: true },
  inheritsParentContext: false,
}

describe('strict reviewer JSON extraction', () => {
  it('accepts a bare object, one fenced block, and prose around one unique object', () => {
    const verdict = '{"decision":"allow","reason":"looks safe"}'
    expect(extractReviewerJson(verdict)).toBe(verdict)
    expect(extractReviewerJson('```json\n' + verdict + '\n```')).toBe(verdict)
    expect(extractReviewerJson('```\n' + verdict + '\n```')).toBe(verdict)
    expect(extractReviewerJson(`Here is my answer:\n${verdict}\nThanks.`)).toBe(verdict)
    const withBraces = '{"decision":"deny","reason":"contains } and \\" quote { ok"}'
    expect(extractReviewerJson(`prose ${withBraces} tail`)).toBe(withBraces)
  })

  it('rejects multiple top-level objects, fragments, empty text and non-object JSON', () => {
    expect(() => extractReviewerJson('{"decision":"allow","reason":"a"} {"decision":"deny","reason":"b"}')).toThrow(/multiple/u)
    expect(() => extractReviewerJson('{"decision":"allow","reason":"a"')).toThrow(/unterminated/u)
    expect(() => extractReviewerJson('{"decision":"allow","reason":"a"} {broken')).toThrow()
    expect(() => extractReviewerJson('')).toThrow()
    expect(() => extractReviewerJson('no json here')).toThrow()
    expect(() => extractReviewerJson('{not: json}')).toThrow()
    expect(() => extractReviewerJson('prefix } suffix')).toThrow(/unbalanced/u)
  })

  it('validates the parsed object through the closed verdict whitelist', () => {
    expect(parseReviewerTextVerdict('{"decision":"allow","reason":"ok"}', 100)).toMatchObject({ decision: 'allow', reason: 'ok' })
    expect(parseReviewerTextVerdict('{"decision":"allow","reason":"ok","extra":"x"}', 100)).toBeUndefined()
    expect(parseReviewerTextVerdict('{"decision":"maybe","reason":"x"}', 100)).toBeUndefined()
    expect(parseReviewerTextVerdict('{"decision":"allow","reason":"a"} {"decision":"deny","reason":"b"}', 100)).toBeUndefined()
    expect(parseReviewerTextVerdict('', 100)).toBeUndefined()
  })
})

describe('0.4 inline review path (no subagents.start)', () => {
  it('resolves a valid verdict through mock llm.stream and accepts fenced/prose JSON', async () => {
    const { ctx, llm, cfg } = inlineHarness(() => ({
      llmText: 'Here is my verdict:\n```json\n{"decision":"allow","reason":"within scope"}\n```',
    }))
    const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe('allow')
    expect(resolution.reason).toBe('within scope')
    expect(llm.calls).toHaveLength(1)
    expect(llm.calls[0]?.temperature).toBe(0)
  })

  it.each([
    ['two objects', '{"decision":"allow","reason":"a"} {"decision":"deny","reason":"b"}'],
    ['empty text', '   '],
    ['unparseable text', 'no json object here'],
    ['unterminated object', '{"decision":"allow","reason":"a"'],
    ['invalid enum', '{"decision":"maybe","reason":"x"}'],
    ['extra field', '{"decision":"allow","reason":"ok","extra":true}'],
  ])('fails closed to schema on %s', async (_label, llmText) => {
    const { ctx, cfg } = inlineHarness(() => ({ llmText }))
    const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
    if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
    expect(resolution.fallback).toBe('schema')
  })

  it('fails closed on stream errors, missing finish and error finish', async () => {
    for (const script of [
      () => ({ llmThrow: new Error('connection refused') }),
      () => ({ llmNoFinish: true }),
      () => ({ llmFinish: 'error' as const, llmFailure: { code: 'TRANSPORT', message: 'reset' } }),
      () => ({ llmFinish: 'aborted' as const }),
    ]) {
      const { ctx, cfg } = inlineHarness(script)
      const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('unavailable')
    }
  })

  it('fails closed on timeout and cancellation including late results', async () => {
    {
      const { ctx, cfg } = inlineHarness(() => ({
        llmText: '{"decision":"allow","reason":"late"}',
        llmDelayMs: 120,
      }), 20)
      const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('timeout')
    }
    {
      const controller = new AbortController()
      const { ctx, cfg } = inlineHarness(() => ({
        llmText: '{"decision":"allow","reason":"late"}',
        llmDelayMs: 120,
      }))
      const pending = runReview(ctx, cfg, makeRequest({ signal: controller.signal }), new ReviewerChildren())
      setTimeout(() => controller.abort(), 20)
      const resolution = await pending
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('cancelled')
    }
  })
})

describe('0.4 startActivation review path', () => {
  const activationConfig = (overrides: Record<string, unknown> = {}) => config({
    reviewerProvider: 'mock',
    reviewerPreset: 'second-look-reviewer',
    ...overrides,
  })

  it('rejects fork (agentPreset:false / inheritsParentContext:true) before starting a child', async () => {
    const cases = [
      { capabilities: { agentPreset: false, agentOptions: true, depthLimit: true }, inheritsParentContext: true },
      { capabilities: { agentPreset: false, agentOptions: true, depthLimit: true }, inheritsParentContext: false },
      { capabilities: { agentPreset: true, agentOptions: true, depthLimit: true }, inheritsParentContext: true },
    ]
    for (const providerInfo of cases) {
      const { ctx, startActivation, specs } = activationHarness(providerInfo, { stopReason: 'completed', output: [] })
      const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('unavailable')
      expect(resolution.error).toContain('mock')
      expect(startActivation).not.toHaveBeenCalled()
      expect(specs).toHaveLength(0)
    }
  })

  it('supports spawn + reviewerPreset on the 0.4 text channel without outputSchema', async () => {
    const verdictJson = '```json\n{"decision":"allow","reason":"authorized"}\n```'
    const { ctx, specs, dispose } = activationHarness(SPAWN_PROVIDER, {
      stopReason: 'completed',
      output: [
        { type: 'text', text: 'intermediate notes' },
        { type: 'text', text: verdictJson },
      ],
    })
    const request = makeRequest()
    const resolution = await runReview(ctx, activationConfig(), request, new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe('allow')
    expect(resolution.reviewerSessionId).toBe('reviewer-child')
    const spec = specs[0] as Record<string, unknown> | undefined
    expect(spec?.provider).toBe('mock')
    expect(spec?.label).toContain('bash')
    expect(spec?.agentPreset).toBe('second-look-reviewer')
    expect(spec?.parent).toBe(request.agent)
    expect(spec?.maxDepth).toBe(1)
    expect(spec?.agentOptions).toEqual({ model: 'review-model', provider: 'review-provider' })
    expect(spec?.delivery).toBe('caller')
    expect(spec?.signal).toBeInstanceOf(AbortSignal)
    expect(Object.hasOwn(spec as object, 'outputSchema')).toBe(false)
    expect(Object.hasOwn(spec as object, 'request')).toBe(false)
    const prompt = JSON.stringify(spec?.prompt)
    expect(prompt).toContain('EXACTLY ONE JSON object')
    expect(prompt).not.toContain('structured_output tool')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('parses result.structured when present even without outputSchema', async () => {
    const { ctx } = activationHarness(SPAWN_PROVIDER, {
      stopReason: 'completed',
      structured: { decision: 'deny', reason: 'unsafe command' },
      output: [],
    })
    const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe('deny')
  })

  it.each([
    ['missing output', { stopReason: 'completed', output: [] }],
    ['empty text', { stopReason: 'completed', output: [{ type: 'text', text: '   ' }] }],
    ['no text block', { stopReason: 'completed', output: [{ type: 'reasoning', text: '{"decision":"allow","reason":"ok"}' }] }],
    ['invalid json', { stopReason: 'completed', output: [{ type: 'text', text: 'not json' }] }],
    ['multiple objects', { stopReason: 'completed', output: [{ type: 'text', text: '{"decision":"allow","reason":"a"} {"decision":"deny","reason":"b"}' }] }],
    ['invalid schema', { stopReason: 'completed', output: [{ type: 'text', text: '{"decision":"allow","reason":"ok","extra":1}' }] }],
  ])('fails closed to schema on %s in 0.4 result.output', async (_label, result) => {
    const { ctx } = activationHarness(SPAWN_PROVIDER, result)
    const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
    if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
    expect(resolution.fallback).toBe('schema')
  })

  it('keeps the structured_output channel when the provider advertises outputSchema:true', async () => {
    const provider = {
      capabilities: { outputSchema: true, agentPreset: true, agentOptions: true, depthLimit: true },
      inheritsParentContext: false,
    }
    {
      const { ctx, specs } = activationHarness(provider, {
        stopReason: 'completed',
        structured: { decision: 'allow', reason: 'structured ok' },
      })
      const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
      if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
      expect(resolution.decision).toBe('allow')
      const spec = specs[0] as Record<string, unknown>
      expect(spec.outputSchema).toEqual(VERDICT_SCHEMA)
      expect(JSON.stringify(spec.prompt)).toContain('structured_output tool')
      expect(Object.hasOwn(spec, 'request')).toBe(false)
    }
    {
      // When outputSchema is advertised, a text-only reply is schema failure.
      const { ctx } = activationHarness(provider, {
        stopReason: 'completed',
        output: [{ type: 'text', text: '{"decision":"allow","reason":"text only"}' }],
      })
      const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('schema')
    }
  })

  it('requires reviewerPreset and fails closed on activation timeout, cancellation and stop errors', async () => {
    {
      const { ctx, startActivation } = activationHarness(SPAWN_PROVIDER, { stopReason: 'completed', output: [] })
      const resolution = await runReview(ctx, config({ reviewerProvider: 'mock' }), makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('unavailable')
      expect(startActivation).not.toHaveBeenCalled()
    }
    {
      const { ctx } = activationHarness(SPAWN_PROVIDER, { stopReason: 'error', output: [] })
      const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('unavailable')
    }
    {
      const { ctx } = activationHarness(SPAWN_PROVIDER, () => new Promise(resolve => {
        setTimeout(() => resolve({ stopReason: 'completed', output: [{ type: 'text', text: '{"decision":"allow","reason":"late"}' }] }), 120)
      }))
      const resolution = await runReview(ctx, activationConfig({ reviewerTimeoutMs: 20 }), makeRequest(), new ReviewerChildren())
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('timeout')
    }
    {
      const controller = new AbortController()
      const { ctx } = activationHarness(SPAWN_PROVIDER, () => new Promise(resolve => {
        setTimeout(() => resolve({ stopReason: 'completed', output: [{ type: 'text', text: '{"decision":"allow","reason":"late"}' }] }), 120)
      }))
      const pending = runReview(ctx, activationConfig(), makeRequest({ signal: controller.signal }), new ReviewerChildren())
      setTimeout(() => controller.abort(), 20)
      const resolution = await pending
      if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
      expect(resolution.fallback).toBe('cancelled')
    }
  })
})

describe('SL-018-01 strict verdict parsing boundaries on both text channels', () => {
  const activationConfig = () => config({
    reviewerProvider: 'mock',
    reviewerPreset: 'second-look-reviewer',
  })

  const INVALID: readonly [string, string][] = [
    ['outer array root', '[{"decision":"allow","reason":"ok"}]'],
    ['prose-wrapped array root', 'Verdict: [{"decision":"allow","reason":"ok"}]'],
    ['empty array', '[]'],
    ['raw string primitive', '"allow"'],
    ['raw number primitive', '123'],
    ['raw boolean primitive', 'true'],
    ['null primitive', 'null'],
    ['duplicate top-level decision key', '{"decision":"ask","decision":"allow","reason":"ok"}'],
    ['Unicode-escaped duplicate decision key', '{"decision":"ask","\\u0064ecision":"allow","reason":"ok"}'],
    ['nested duplicate evidence key', '{"decision":"need_evidence","reason":"need","evidenceRequests":[{"kind":"read","path":"a.ts","path":"b.ts"}]}'],
    ['unclosed markdown fence', '```json\n{"decision":"allow","reason":"ok"}'],
    ['unclosed left array wrapper', '[{"decision":"allow","reason":"ok"}'],
    ['stray right array wrapper', '{"decision":"allow","reason":"ok"}]'],
    ['concatenated multiple objects', '{"decision":"allow","reason":"ok"}\n{"decision":"deny","reason":"no"}'],
    ['multiple markdown fence blocks', '```json\n{"decision":"allow","reason":"ok"}\n```\n```json\n{"decision":"deny","reason":"no"}\n```'],
    ['extra stray closing fence', '```json\n{"decision":"allow","reason":"ok"}\n```\n```'],
    ['trailing fence after bare object', '{"decision":"allow","reason":"ok"}\n```'],
    ['trailing unclosed json fence opener', '{"decision":"allow","reason":"ok"}\n```json\n'],
    ['trailing six-backtick fence', '{"decision":"allow","reason":"ok"}\n``````'],
    ['prose object then trailing fence', 'Note: {"decision":"allow","reason":"ok"}\n```'],
    ['four-backtick malformed closing fence', '```json\n{"decision":"allow","reason":"ok"}\n````'],
    ['four-backtick opener with three-backtick closer', '````json\n{"decision":"allow","reason":"ok"}\n```'],
    ['five-backtick opener with three-backtick closer', '`````json\n{"decision":"allow","reason":"ok"}\n```'],
    ['four-backtick bare opener with three-backtick closer', '````\n{"decision":"allow","reason":"ok"}\n```'],
    ['single residual backtick before triple fence', '`\n```json\n{"decision":"allow","reason":"ok"}\n```'],
    ['double residual backtick before triple fence', '``\n```json\n{"decision":"allow","reason":"ok"}\n```'],
    ['inline residual backtick in prefix line', 'note `x`\n```json\n{"decision":"allow","reason":"ok"}\n```'],
    ['single residual backtick in suffix', '```json\n{"decision":"allow","reason":"ok"}\n```\n`'],
    ['double residual backtick in suffix', '```json\n{"decision":"allow","reason":"ok"}\n```\n``'],
    ['closing fence on object line without newline', '```json\n{"decision":"allow","reason":"ok"}```'],
    ['single backtick wrapping object', '`{"decision":"allow","reason":"ok"}`'],
    ['double backtick wrapping object', '``{"decision":"allow","reason":"ok"}``'],
    ['trailing single backtick after object', '{"decision":"allow","reason":"ok"} `'],
    ['non-whitespace text before fenced object', '```json\nverdict: {"decision":"allow","reason":"ok"}\n```'],
    ['overly deep nested JSON', '{"decision":"allow","reason":"ok","extra":' + '['.repeat(80) + '0' + ']'.repeat(80) + '}'],
  ]

  const VALID: readonly [string, string, 'allow' | 'need_evidence'][] = [
    ['string value containing brackets, braces, quote and fence', '{"decision":"allow","reason":"safe [1, 2] {x} \\"quote\\" and ``` ok"}', 'allow'],
    ['allowed nested evidence request object', '{"decision":"need_evidence","reason":"need check","evidenceRequests":[{"kind":"read","path":"src/a.ts"}]}', 'need_evidence'],
    ['single json markdown fence', '```json\n{"decision":"allow","reason":"json fence"}\n```', 'allow'],
    ['single bare markdown fence', '```\n{"decision":"allow","reason":"bare fence"}\n```', 'allow'],
    ['fenced JSON string containing triple backticks', '```json\n{"decision":"allow","reason":"safe ``` ok"}\n```', 'allow'],
    ['fenced JSON string containing triple and quadruple backticks', '```json\n{"decision":"allow","reason":"safe ``` and ```` ok"}\n```', 'allow'],
    ['four-backtick fence with backticks in JSON string', '````json\n{"decision":"allow","reason":"safe ``` and ```` ok"}\n````', 'allow'],
    ['prose before and after one unique object', 'Here is my verdict:\n{"decision":"allow","reason":"prose"}\nThanks.', 'allow'],
    ['prose before and after one unique fence', 'Here is my verdict:\n```json\n{"decision":"allow","reason":"ok"}\n```\nThanks.', 'allow'],
  ]

  it.each(INVALID)('extraction and parser reject %s', (_label, llmText) => {
    expect(() => extractReviewerJson(llmText)).toThrow()
    expect(parseReviewerTextVerdict(llmText, 100)).toBeUndefined()
  })

  it('rejects overly deep nesting with an explicit depth error instead of RangeError', () => {
    const deep = '{"decision":"allow","reason":"ok","extra":' + '['.repeat(80) + '0' + ']'.repeat(80) + '}'
    let thrown: unknown
    try {
      extractReviewerJson(deep)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(RangeError)
    expect((thrown as Error).message).toMatch(/reviewer JSON nesting exceeds maximum depth/u)
  })

  it.each(VALID)('extraction and parser accept legal input: %s', (_label, llmText, decision) => {
    expect(() => extractReviewerJson(llmText)).not.toThrow()
    expect(parseReviewerTextVerdict(llmText, 100)?.decision).toBe(decision)
  })

  it.each(INVALID)('runReviewInline fails closed to schema on %s', async (_label, llmText) => {
    const { ctx, cfg } = inlineHarness(() => ({ llmText }))
    const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
    if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
    expect(resolution.fallback).toBe('schema')
  })

  it.each(INVALID)('startActivation text channel fails closed to schema on %s', async (_label, llmText) => {
    const { ctx } = activationHarness(SPAWN_PROVIDER, {
      stopReason: 'completed',
      output: [{ type: 'text', text: llmText }],
    })
    const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
    if (!isReviewFailure(resolution)) throw new Error(`expected failure, got ${resolution.decision}`)
    expect(resolution.fallback).toBe('schema')
  })

  it.each(VALID)('runReviewInline accepts legal input: %s', async (_label, llmText, decision) => {
    const { ctx, cfg } = inlineHarness(() => ({ llmText }))
    const resolution = await runReview(ctx, cfg, makeRequest(), new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe(decision)
  })

  it.each(VALID)('startActivation text channel accepts legal input: %s', async (_label, llmText, decision) => {
    const { ctx } = activationHarness(SPAWN_PROVIDER, {
      stopReason: 'completed',
      output: [{ type: 'text', text: llmText }],
    })
    const resolution = await runReview(ctx, activationConfig(), makeRequest(), new ReviewerChildren())
    if (isReviewFailure(resolution)) throw new Error(`expected verdict, got ${resolution.error}`)
    expect(resolution.decision).toBe(decision)
  })
})
