import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  MAX_BYTES,
  readDocument,
  removeDocument,
  saveDocument,
  validateHandoff,
} from '../document.js'

const VALID = `# Session Handoff
- 生成时间 / 时区：2026-12-15 15:00 Asia/Shanghai
- 任务目标：完成插件
- 当前状态（已完成、未完成）：已写文档，未测试
- 下一步工作重点：实现测试
- Workspace / cwd / 仓库根目录：/repo
- Monorepo 涉及模块、允许修改范围：仅 handoff-continue
- 已确认的架构决策与约束：不复制旧会话历史
- 关键文件、Spec、Plan、ADR、Issue、Commit 引用：docs/adr/0002
- 验证结果（测试命令、通过/失败及证据）：尚未运行
- 风险、阻塞点、尚待确认事项：无
- Suggested skills：dsh-doc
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

test('requires every handoff section and the Session Handoff heading', () => {
  assert.throws(() => validateHandoff(''), /不能为空/)
  assert.throws(() => validateHandoff('# 普通文档\n'), /Session Handoff/)
  assert.throws(() => validateHandoff(VALID.replace(/^- Suggested skills.*\n/m, '')), /Suggested skills/)
})

test('enforces the 128 KiB limit before creating a file', async t => {
  const baseDir = join(await testDirectory(t), 'handoffs')
  const tooLarge = VALID + `- 填充：${'x'.repeat(MAX_BYTES)}\n`
  await assert.rejects(() => saveDocument(tooLarge, { baseDir }), /128 KiB/)
  await assert.rejects(() => stat(baseDir), { code: 'ENOENT' })
})

test('rejects credential-shaped content instead of writing it', async t => {
  const baseDir = join(await testDirectory(t), 'handoffs')
  for (const line of [
    '- 环境：Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    '- 配置：api_key="abcd1234efgh5678"',
    '- 证书：-----BEGIN PRIVATE KEY-----',
  ]) {
    await assert.rejects(() => saveDocument(`${VALID}${line}\n`, { baseDir }), /凭据|敏感/)
  }
  await assert.rejects(() => stat(baseDir), { code: 'ENOENT' })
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
