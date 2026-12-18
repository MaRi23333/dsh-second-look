import type { Context } from '@deepseek-ai/cordis'
import { lexicalResolve } from '../src/evidence/path-inspect.ts'
import type { ToolRegistrationRecord } from '../src/gate/native.ts'

function fileDefinition(name: string, required: string[], output: string) {
  return {
    name, description: 'Native file ' + name, host: 'bound',
    parameters: { type: 'object', properties: Object.fromEntries(required.map(k => [k, { type: 'string' }])), required },
    output: { schema: { properties: { [output]: {} } } },
    execute: () => undefined,
  }
}

export const nativeRead = fileDefinition('read', ['file_path'], 'lines')
const tools = [nativeRead, fileDefinition('write', ['file_path', 'content'], 'after'), fileDefinition('apply_patch', ['input'], 'affectedPaths')]
export const nativeGet = (name: string) => tools.find(t => t.name === name)

export const nativeFsFiber = { state: 2, ctx: { fiber: { assertActive() {} } } }

export function nativeRegistrationOf(name: string, scope?: unknown): ToolRegistrationRecord | undefined {
  if (scope !== undefined) return undefined
  const definition = nativeGet(name)
  if (!definition) return undefined
  return { definition, moduleName: '@deepseek-ai/dsh-tool-fs', fiber: nativeFsFiber, scopeKey: undefined }
}

export function fileProvider(ctx: Context): void {
  ctx.provide('loader', { entries: () => [{
    options: { name: '@deepseek-ai/dsh-tool-fs' },
    disabled: false,
    fiber: nativeFsFiber,
  }] } as never)
}

export const hostFiles = {
  async resolve(path: string, options: { cwd: string }) { return { targetKey: lexicalResolve(options.cwd, path) } },
  processPath(target: { targetKey: string }) { return target.targetKey },
}
