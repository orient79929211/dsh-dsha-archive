// lib/memory.mjs — 把 dsh-memoir 的记忆文件单独同步到 DSHA 的【记忆】项目。
//
// 设计要点：
// - 只读记忆源文件，只写 <targetRoot>/<memoryProject>；不扫描 targetRoot，天然不递归。
// - 不做 turn-XX（多个对话共用同一个记忆项目，turn 号会撞），只维护 latest/_versions/清单。
// - 记忆源是插件直接写盘的，不经过 fs/write-intent，所以由 turn/end 主动扫描同步。
// - 目录（如 snapshots）可选递归；默认关闭，避免把大量会话快照塞进手机目录。

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  ARCHIVE_LOG_NAME,
  formatBytes,
  formatDeviceTime,
  formatSyncInfo,
  hashFile,
  writeManifest,
} from './manifest.mjs'
import { isInsideOrEqual, maxBytesOf, sanitizeRelPath, toPosix } from './paths.mjs'

export const MEMORY_PROJECT = '【记忆】'
export const MEMORY_FILES = Object.freeze([
  'dsh-memoir.json',
  'dsh-memoir.settings.json',
])
export const MEMORY_SNAPSHOTS_DIR = 'dsh-memoir.json.snapshots'

/**
 * DSH_HOME（默认 ~/.dsh）。
 * @returns {string} 绝对路径。
 */
export function dshHome() {
  const value = String(process.env.DSH_HOME ?? '').trim()
  return value !== '' ? value : join(homedir(), '.dsh')
}

/**
 * 文件名/片段清洗：保留 Unicode 字母数字与 ._-。
 * @param {unknown} value 原值。
 * @returns {string} 安全片段。
 */
function safeName(value) {
  return String(value ?? '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '') || 'item'
}

/**
 * 短哈希，用来区分同名工作区/外部文件。
 * @param {string} value 输入。
 * @returns {string} 8 位十六进制。
 */
function shortHash(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 8)
}

/**
 * 工作区键：basename + 路径短哈希，避免两个同名工作区互相覆盖。
 * @param {string} workspace 工作区绝对路径。
 * @returns {string} 键。
 */
export function workspaceKey(workspace) {
  return `${safeName(basename(workspace))}-${shortHash(workspace)}`
}

/**
 * 默认记忆源：全局 JSON、设置覆盖、当前工作区的 PROJECT_MEMORY.md。
 * @param {string} workspace 工作区。
 * @param {{home?: string, includeSnapshots?: boolean}} [options] 选项。
 * @returns {string[]} 绝对路径。
 */
export function defaultMemorySources(workspace, options = {}) {
  const home = options.home ?? dshHome()
  const sources = [
    join(home, MEMORY_FILES[0]),
    join(home, MEMORY_FILES[1]),
    join(workspace, 'PROJECT_MEMORY.md'),
  ]
  if (options.includeSnapshots === true) sources.push(join(home, MEMORY_SNAPSHOTS_DIR))
  return sources
}

/**
 * 把一个记忆源映射成归档相对路径。
 * @param {string} absPath 绝对路径。
 * @param {{workspace: string, home: string}} context 上下文。
 * @returns {string} 相对路径（posix）。
 */
export function memoryRelativePath(absPath, context) {
  const abs = resolve(absPath)
  const home = resolve(context.home)
  const workspace = resolve(context.workspace)
  if (isInsideOrEqual(home, abs)) {
    return `global/${toPosix(relative(home, abs))}`
  }
  if (isInsideOrEqual(workspace, abs)) {
    return `workspaces/${workspaceKey(workspace)}/${toPosix(relative(workspace, abs))}`
  }
  return `external/${shortHash(abs)}-${safeName(basename(abs))}`
}

/**
 * 递归列出一个目录里的普通文件（跳过符号链接与 targetRoot）。
 * @param {string} root 目录。
 * @param {string} targetRoot 归档根（防止自我递归）。
 * @returns {string[]} 绝对路径。
 */
export function walkSourceFiles(root, targetRoot = '') {
  const files = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (targetRoot !== '' && isInsideOrEqual(targetRoot, abs)) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        visit(abs)
        continue
      }
      if (entry.isFile()) files.push(abs)
    }
  }
  visit(root)
  return files
}

/**
 * 展开记忆源：文件直接收，目录按 includeSnapshots 决定是否递归。
 * @param {readonly string[]} sources 源路径（可为相对/`~`）。
 * @param {{workspace: string, home?: string, targetRoot?: string, includeSnapshots?: boolean}} options 选项。
 * @returns {Array<{abs: string, rel: string}>} 去重后的文件。
 */
export function collectMemoryFiles(sources, options) {
  const home = options.home ?? dshHome()
  const workspace = options.workspace
  const targetRoot = options.targetRoot ?? ''
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(sources) ? sources : []) {
    let value = String(raw ?? '').trim()
    if (value === '') continue
    if (value === '~') value = home
    else if (value.startsWith('~/')) value = join(home, value.slice(2))
    const abs = isAbsolute(value) ? value : resolve(workspace, value)
    let info
    try {
      info = lstatSync(abs)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) continue
    if (targetRoot !== '' && isInsideOrEqual(targetRoot, abs)) continue
    const list = info.isDirectory()
      ? (options.includeSnapshots === true ? walkSourceFiles(abs, targetRoot) : [])
      : [abs]
    for (const file of list) {
      const rel = memoryRelativePath(file, { workspace, home })
      if (seen.has(rel)) continue
      seen.add(rel)
      out.push({ abs: file, rel })
    }
  }
  out.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0))
  return out
}

/**
 * 时间戳（设备时区）：YYYYMMDD-HHMMSS。
 * @param {Date} date 时间。
 * @returns {string} 时间戳。
 */
function stampOf(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  const iso = shifted.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`
}

/**
 * 把旧 latest 留档到 _versions/<rel>/<时间戳>-<文件名>。
 * @param {string} projectDir 项目目录。
 * @param {string} rel 相对路径。
 * @param {Date} now 时间。
 * @returns {string|null} 版本文件相对路径。
 */
function preserveVersion(projectDir, rel, now) {
  const latestPath = join(projectDir, 'latest', rel)
  if (!existsSync(latestPath)) return null
  const targetDir = join(projectDir, '_versions', rel)
  mkdirSync(targetDir, { recursive: true })
  const base = basename(rel)
  let target = join(targetDir, `${stampOf(now)}-${base}`)
  let index = 2
  while (existsSync(target)) {
    target = join(targetDir, `${stampOf(now)}-${index}-${base}`)
    index += 1
  }
  copyFileSync(latestPath, target)
  return toPosix(relative(projectDir, target))
}

/**
 * 复制并尽量保留权限位。
 * @param {string} source 源。
 * @param {string} target 目标。
 * @returns {void}
 */
function copyWithMode(source, target) {
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  try {
    chmodSync(target, lstatSync(source).mode & 0o777)
  } catch {
    // 权限位失败不影响内容。
  }
}

/**
 * 同步记忆到独立项目。
 * @param {{
 *   targetRoot: string,
 *   project?: string,
 *   workspace: string,
 *   sources?: readonly string[],
 *   includeSnapshots?: boolean,
 *   home?: string,
 *   maxFileMB?: number,
 *   now?: Date,
 * }} options 输入。
 * @returns {Promise<{unchanged: boolean, projectDir: string, files: number, versions: string[], missing: object[], skipped: object[], bytes: number}>} 结果。
 */
export async function syncMemoryProject(options) {
  const {
    targetRoot,
    project = MEMORY_PROJECT,
    workspace,
    sources,
    includeSnapshots = false,
    home = dshHome(),
    maxFileMB = 128,
    now = new Date(),
  } = options ?? {}
  if (typeof targetRoot !== 'string' || !isAbsolute(targetRoot)) throw new TypeError('targetRoot 必须是绝对路径')
  if (typeof workspace !== 'string' || workspace === '') throw new TypeError('workspace 不能为空')
  const projectName = sanitizeRelPath(project)
  if (projectName === null) throw new TypeError(`非法的记忆项目名：${String(project)}`)
  const projectDir = join(targetRoot, projectName)
  const list = collectMemoryFiles(
    sources ?? defaultMemorySources(workspace, { home, includeSnapshots }),
    { workspace, home, targetRoot, includeSnapshots },
  )
  if (list.length === 0) {
    return { unchanged: true, projectDir, files: 0, versions: [], missing: [], skipped: [], bytes: 0 }
  }
  mkdirSync(join(projectDir, 'latest'), { recursive: true })
  const maxBytes = maxBytesOf(maxFileMB) // 0=不限，负数=全拒，见 paths.mjs
  const copies = []
  const versions = []
  const missing = []
  const skipped = []
  for (const item of list) {
    let info
    try {
      info = lstatSync(item.abs)
    } catch {
      missing.push({ rel: item.rel })
      continue
    }
    if (info.isSymbolicLink()) {
      skipped.push({ rel: item.rel, reason: 'symlink' })
      continue
    }
    if (!info.isFile()) {
      skipped.push({ rel: item.rel, reason: 'not-file' })
      continue
    }
    if (info.size > maxBytes) {
      skipped.push({ rel: item.rel, reason: 'oversize' })
      continue
    }
    let digest
    try {
      digest = await hashFile(item.abs)
    } catch {
      skipped.push({ rel: item.rel, reason: 'read-error' })
      continue
    }
    const latestPath = join(projectDir, 'latest', item.rel)
    let changed = true
    if (existsSync(latestPath)) {
      try {
        if ((await hashFile(latestPath)) === digest) changed = false
      } catch {
        changed = true
      }
      if (changed) {
        const saved = preserveVersion(projectDir, item.rel, now)
        if (saved !== null) versions.push(saved)
      }
    }
    if (changed) {
      try {
        copyWithMode(item.abs, latestPath)
      } catch {
        skipped.push({ rel: item.rel, reason: 'copy-error' })
        continue
      }
      copies.push({ rel: item.rel, bytes: info.size })
    }
  }
  const changed = copies.length > 0 || versions.length > 0 || missing.length > 0 || skipped.length > 0
  if (!changed) {
    return { unchanged: true, projectDir, files: 0, versions: [], missing: [], skipped: [], bytes: 0 }
  }
  const bytes = copies.reduce((total, item) => total + item.bytes, 0)
  appendFileSync(
    join(projectDir, ARCHIVE_LOG_NAME),
    `${formatDeviceTime(now)} | memory=${projectName} | files=${copies.length} | versions=${versions.length}`
    + ` | missing=${missing.map((item) => item.rel).join(',') || '-'}`
    + ` | skipped=${skipped.map((item) => item.rel).join(',') || '-'}\n`,
    'utf8',
  )
  const manifest = await writeManifest(projectDir)
  writeFileSync(
    join(projectDir, 'SYNC-INFO.txt'),
    formatSyncInfo({
      sessionId: 'memory',
      project: projectName,
      targetDir: projectDir,
      count: manifest.count,
      bytes: manifest.bytes,
      now,
    }),
    'utf8',
  )
  return {
    unchanged: false,
    projectDir,
    files: copies.length,
    versions,
    missing,
    skipped,
    bytes,
    size: formatBytes(bytes),
  }
}
