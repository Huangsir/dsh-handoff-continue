import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export const MAX_BYTES = 128 * 1024
export function defaultBaseDir() {
  return join(tmpdir(), 'dsh-handoff-continue')
}

const REQUIRED_SECTIONS = [
  '生成时间',
  '任务目标',
  '当前状态',
  '下一步工作重点',
  'Workspace',
  'Monorepo',
  '已确认的架构决策与约束',
  '关键文件',
  '验证结果',
  '风险',
  'Suggested skills',
]

const SECRET_PATTERNS = [
  { label: '私钥', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
  { label: 'API 密钥', pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub 令牌', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: 'AWS 访问密钥', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Google API 密钥', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: 'Slack 令牌', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'Bearer 令牌', pattern: /\b(?:Authorization\s*[:=]\s*)?Bearer\s+[A-Za-z0-9._~+/-]{20,}/i },
]

const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|secret(?:[_-]?key)?|passwd|token|access[_-]?token|refresh[_-]?token|auth[_-]?token)\b\s*[:=]\s*["']?([A-Za-z0-9_./+=-]{12,})/i

export class HandoffContentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HandoffContentError'
  }
}

/**
 * Validate a candidate handoff and return its exact Markdown.
 * @param {unknown} markdown
 * @returns {string}
 */
export function validateHandoff(markdown) {
  if (typeof markdown !== 'string' || markdown.trim().length === 0) {
    throw new HandoffContentError('交接内容不能为空')
  }
  if (Buffer.byteLength(markdown, 'utf8') > MAX_BYTES) {
    throw new HandoffContentError('交接内容超过 128 KiB 限制')
  }
  const lines = markdown.split(/\r?\n/)
  if (!lines.some(line => line.trim() === '# Session Handoff')) {
    throw new HandoffContentError('交接内容必须以 # Session Handoff 开头')
  }
  const sectionLines = lines.filter(line => /^(?:[-*+]|\d+\.|#{1,6})\s+/.test(line.trim()))
  for (const section of REQUIRED_SECTIONS) {
    if (!sectionLines.some(line => line.toLowerCase().includes(section.toLowerCase()))) {
      throw new HandoffContentError(`交接内容缺少章节：${section}`)
    }
  }
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(markdown)) {
      throw new HandoffContentError(`交接内容疑似包含凭据或敏感信息（${label}）`)
    }
  }
  for (const match of markdown.matchAll(new RegExp(SECRET_ASSIGNMENT.source, 'gi'))) {
    const value = match[1]
    if (/^(?:process\.env|os\.environ|getenv|env\.|secrets\.|{{)/i.test(value)) continue
    if (/^(?:x+|\.+|\*+)$/i.test(value)) continue
    if (/[A-Za-z]/.test(value) && /[0-9]/.test(value)) {
      throw new HandoffContentError('交接内容疑似包含凭据或敏感信息（密钥赋值）')
    }
  }
  return markdown
}

async function ensurePrivateDirectory(path) {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (createError) {
      if (!createError || createError.code !== 'EEXIST') throw createError
    }
    info = await lstat(path)
  }
  if (info.isSymbolicLink()) throw new HandoffContentError(`拒绝使用软链接目录：${path}`)
  if (!info.isDirectory()) throw new HandoffContentError(`交接目录不是普通目录：${path}`)
  if ((info.mode & 0o077) !== 0) {
    // The base is plugin-owned; the generated handoff directory is always created as 0700.
    const { chmod } = await import('node:fs/promises')
    await chmod(path, 0o700)
  }
}

/**
 * Atomically write a validated handoff under the Host temporary directory.
 * @param {string} markdown
 * @param {{ baseDir?: string, id?: string }} [options]
 * @returns {Promise<{ id: string, directory: string, path: string, markdown: string }>}
 */
export async function saveDocument(markdown, options = {}) {
  const content = validateHandoff(markdown)
  const id = options.id ?? randomBytes(24).toString('hex')
  if (!/^[a-f0-9]{16,64}$/.test(id)) throw new HandoffContentError('交接标识无效')
  const baseDir = resolve(options.baseDir ?? defaultBaseDir())
  const directory = join(baseDir, id)
  const path = join(directory, 'HANDOFF.md')
  await ensurePrivateDirectory(baseDir)
  try {
    await mkdir(directory, { mode: 0o700 })
  } catch (error) {
    if (error && error.code === 'EEXIST') throw new HandoffContentError('交接标识已存在')
    throw error
  }
  const directoryInfo = await lstat(directory)
  if (directoryInfo.isSymbolicLink()) {
    await rmdir(directory).catch(() => {})
    throw new HandoffContentError('拒绝使用软链接交接目录')
  }
  const temporary = join(directory, `.HANDOFF.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let handle
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.chmod(0o600)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, path)
    const actual = await readDocument(path)
    return { id, directory, path, markdown: actual }
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
    await unlink(path).catch(() => {})
    await rmdir(directory).catch(() => {})
    throw error
  }
}

/**
 * Read and validate the exact file on disk. Symlinks are never followed.
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function readDocument(path) {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new HandoffContentError('交接文件不能是软链接')
  if (!info.isFile()) throw new HandoffContentError('交接路径不是普通文件')
  if (info.size > MAX_BYTES) throw new HandoffContentError('交接内容超过 128 KiB 限制')
  const markdown = await readFile(path, 'utf8')
  if (Buffer.byteLength(markdown, 'utf8') > MAX_BYTES) {
    throw new HandoffContentError('交接内容超过 128 KiB 限制')
  }
  return validateHandoff(markdown)
}

/**
 * Remove only the generated file and its dedicated directory.
 * @param {{ directory: string, path: string }} document
 * @returns {Promise<void>}
 */
export async function removeDocument(document) {
  if (basename(document.path) !== 'HANDOFF.md' || dirname(document.path) !== document.directory) {
    throw new HandoffContentError('清理解除路径无效')
  }
  const info = await lstat(document.directory).catch(error => {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info === undefined) return
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new HandoffContentError('拒绝清理非普通交接目录')
  }
  await unlink(document.path).catch(error => {
    if (!error || error.code !== 'ENOENT') throw error
  })
  await rmdir(document.directory).catch(error => {
    if (!error || error.code !== 'ENOENT') throw error
  })
}
