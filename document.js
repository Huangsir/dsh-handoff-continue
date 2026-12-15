import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export function defaultBaseDir() {
  return join(tmpdir(), 'dsh-handoff-continue')
}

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
  const markdown = await readFile(path, 'utf8')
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
