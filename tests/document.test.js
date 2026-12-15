import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  readDocument,
  removeDocument,
  saveDocument,
  validateHandoff,
} from '../document.js'

const VALID = `# Session Handoff
- Task goal: write the document
`

async function testDirectory(t) {
  const parent = await mkdtemp(join(tmpdir(), 'handoff-document-test-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  return parent
}

test('writes and reads back a private handoff file', async t => {
  const baseDir = await testDirectory(t)
  const saved = await saveDocument(VALID, { baseDir })
  assert.match(saved.id, /^[a-f0-9]+$/)
  assert.equal(saved.path, join(baseDir, saved.id, 'HANDOFF.md'))
  assert.equal((await readFile(saved.path, 'utf8')), saved.markdown)
  assert.equal(await readDocument(saved.path), saved.markdown)
  assert.equal((await stat(saved.directory)).mode & 0o777, 0o700)
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600)
})

test('rejects empty content', () => {
  assert.throws(() => validateHandoff(''), /不能为空/)
  assert.throws(() => validateHandoff(' \n'), /不能为空/)
})

test('rejects traversal ids and symlinked directories', async t => {
  const parent = await testDirectory(t)
  await assert.rejects(
    () => saveDocument(VALID, { baseDir: join(parent, 'handoffs'), id: '../escape' }),
    /标识/,
  )
  const real = join(parent, 'real')
  const linked = join(parent, 'linked')
  await mkdir(real)
  await symlink(real, linked)
  await assert.rejects(() => saveDocument(VALID, { baseDir: linked }), /软链接/)
  await assert.rejects(() => stat(join(real, 'HANDOFF.md')), { code: 'ENOENT' })
})

test('readDocument rejects symlinked files', async t => {
  const baseDir = await testDirectory(t)
  const saved = await saveDocument(VALID, { baseDir })
  const target = join(baseDir, 'elsewhere.md')
  await writeFile(target, '# not the handoff\n', { mode: 0o600 })
  await rm(saved.path)
  await symlink(target, saved.path)
  await assert.rejects(() => readDocument(saved.path), /软链接|普通文件/)
})

test('removeDocument removes only the generated document and its directory', async t => {
  const baseDir = await testDirectory(t)
  const saved = await saveDocument(VALID, { baseDir })
  await removeDocument(saved)
  await assert.rejects(() => stat(saved.directory), { code: 'ENOENT' })
  assert.equal((await stat(baseDir)).isDirectory(), true)
})
