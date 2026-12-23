import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const files = [
  'orca-plugin.json', 'package.json', 'src/bootstrap.ts', 'src/mcp-http.ts',
  'src/orca-ops.ts', 'src/util.ts', 'src/webhook.ts', 'src/worker.ts',
]
if (!lstatSync(join(root, 'src')).isDirectory()) throw new Error('Expected a regular src directory')
for (const file of files) {
  if (!lstatSync(join(root, file)).isFile()) throw new Error('Expected a regular file: ' + file)
}

const target = process.argv[2] && resolve(process.argv[2])
const parent = realpathSync(target ? dirname(target) : tmpdir())
if ((parent + sep).startsWith(root)) throw new Error('Stage outside the source tree')
const out = target || mkdtempSync(join(tmpdir(), 'grok-bridge-'))
if (target) mkdirSync(target)
mkdirSync(join(out, 'src'))
for (const file of files) {
  const source = join(root, file)
  const dest = join(out, file)
  if (file === 'package.json') {
    const { name, private: isPrivate } = JSON.parse(readFileSync(source, 'utf8'))
    writeFileSync(dest, JSON.stringify({ name, private: isPrivate }) + '\n')
  } else copyFileSync(source, dest)
}
console.log(out)
