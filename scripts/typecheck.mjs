import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const candidates = [
  ...(process.env.DSH_ROOT ? [join(resolve(process.env.DSH_ROOT), 'node_modules/.bin/tsc')] : []),
  join(root, 'node_modules/.bin/tsc'),
  resolve(root, '../app/node_modules/.bin/tsc'),
  resolve(root, '../upstream/node_modules/.bin/tsc'),
  resolve(root, '../deepseek-harness/node_modules/.bin/tsc'),
]
const tsc = candidates.find(p => existsSync(p))
if (!tsc) {
  console.error(`tsc not found; checked:\n  ${candidates.join('\n  ')}`)
  process.exit(1)
}
const res = spawnSync(tsc, ['--noEmit', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' })
process.exit(res.status ?? 1)
