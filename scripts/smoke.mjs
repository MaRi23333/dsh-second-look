import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Host face: the bundled ESM entry must import cleanly offline (host peers are
// resolved from the workspace devDependencies) and expose the Loader contract.
const indexPath = resolve(root, 'lib', 'index.js')
const indexSource = await readFile(indexPath, 'utf8')
assert(indexSource.length > 0, 'lib/index.js is empty')
assert(!/from\s+["'](?:\.\.?\/)?src\//.test(indexSource), 'lib/index.js still imports src/')
assert(!/from\s+["'][^"']+\.tsx?["']/.test(indexSource), 'lib/index.js imports a .ts source specifier')
const host = await import(pathToFileURL(indexPath).href)
assert.equal(host.name, 'dsh-second-look')
assert.equal(typeof host.apply, 'function')
assert(host.Config !== undefined && host.Config !== null)
assert(Array.isArray(host.inject) && host.inject.includes('tools'), 'host inject must include tools')
assert(!('default' in host), 'host entry must not export a default')

// Client face: the CJS module-loader wrapper must parse, evaluate in an offline
// vm sandbox with stub platform modules, and export the complete client API.
const clientPath = resolve(root, 'lib', 'client.js')
const clientSource = await readFile(clientPath, 'utf8')
assert(clientSource.length > 0, 'lib/client.js is empty')
assert(clientSource.includes('window.__ModuleLoader__.load('), 'client banner missing')
assert(/return module\.exports;[\s\S]*\}\);\s*(?:\/\/# sourceMappingURL=client\.js\.map\s*)?$/u.test(clientSource), 'client footer missing')
assert(!/\brequire\(["'][^"']+\.tsx?["']\)/.test(clientSource), 'client requires a .ts source module')
let definition
const sandbox = {
  window: { __ModuleLoader__: { load(loaderDefinition) { definition = loaderDefinition } } },
  console,
}
vm.createContext(sandbox)
new vm.Script(clientSource, { filename: 'lib/client.js' }).runInContext(sandbox)
assert(definition !== undefined, 'client did not register with __ModuleLoader__')
assert.equal(definition.id, 'dsh-second-look')
assert.equal(typeof definition.factory, 'function')
const stub = new Proxy(function stub() {}, {
  get(_target, property) {
    if (property === '__esModule') return true
    if (property === 'then') return undefined
    if (property === Symbol.toPrimitive) return () => ''
    return stub
  },
  apply() { return stub },
  construct() { return stub },
})
const client = definition.factory(_name => stub)
assert(definition.factory.length === 1, 'client factory must take require')
assert.equal(typeof client.apply, 'function')
assert.equal(typeof client.GateSettings, 'function')
assert(Array.isArray(client.inject), 'client inject must be an array')
for (const service of ['slots', 'locale', 'connection', 'sessions', 'remote', 'conversation']) {
  assert(client.inject.includes(service), `client inject missing ${service}`)
}
assert(!client.inject.includes('remote.permissionPresets'), 'client inject must not hard-bind the legacy dotted key')

console.log('smoke: lib/index.js and lib/client.js verified offline')
