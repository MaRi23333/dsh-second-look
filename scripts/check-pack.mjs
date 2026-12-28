import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packArgs = ['pack', '--dry-run', '--json', '--ignore-scripts']
const packed = process.platform === 'win32'
  ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `npm ${packArgs.join(' ')}`], {
    cwd: root,
    encoding: 'utf8',
  })
  : spawnSync('npm', packArgs, { cwd: root, encoding: 'utf8' })
if (packed.status !== 0) {
  process.stderr.write(packed.stderr ?? '')
  process.stderr.write(packed.stdout ?? '')
  throw new Error(`npm pack --dry-run failed with exit code ${String(packed.status)}`)
}
const stdout = packed.stdout ?? ''
const start = stdout.indexOf('[')
const end = stdout.lastIndexOf(']')
if (start === -1 || end < start) throw new Error('npm pack --dry-run did not emit a JSON array')
const json = stdout.slice(start, end + 1)
const dir = await mkdtemp(join(tmpdir(), 'second-look-pack-'))
const packPath = join(dir, 'pack.json')
try {
  await writeFile(packPath, json, 'utf8')
  const checked = spawnSync(process.execPath, [resolve(root, '.github', 'check-package.mjs'), packPath], {
    cwd: root,
    stdio: 'inherit',
  })
  if (checked.status !== 0) process.exit(checked.status ?? 1)
} finally {
  await rm(dir, { recursive: true, force: true })
}
