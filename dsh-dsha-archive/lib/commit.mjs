// lib/commit.mjs — 一轮提交：turn-XX + latest + _versions + 清单/日志（§3.3、§3.4）。
//
// 所有写入都发生在项目目录内；源文件只读不写、不删。重复提交同一轮会被
// turn 标记文件挡住，保证幂等。
//
// 2026-12-04 P0 补全：
//   - maxFileMB：0=不限大小，负数=不允许任何文件（见 paths.mjs 的 maxBytesOf）；
//   - turn-XX 只放“新增/变更”的文件：内容与 latest 相同则不复制，
//     marker 里 files=该轮碰过的全部文件，written=实际复制进 turn-XX 的子集；
//   - 删除/重命名：调用方传入 absPath 不存在的条目即记为 missing（见 lib/scan-state.mjs）。

import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { hashFile, formatBytes, formatDeviceTime, formatSyncInfo, writeManifest, ARCHIVE_LOG_NAME } from './manifest.mjs'
import { maxBytesOf, sanitizeRelPath, toPosix } from './paths.mjs'

export const TURN_MARKER = '.dsha-turn.json'
export const LATEST_DIR = 'latest'
export const VERSIONS_DIR = '_versions'

/**
 * 轮次目录名：turn-01、turn-02……（§3.2）。
 * @param {number} turn 轮次。
 * @returns {string} 目录名。
 */
export function turnDirName(turn) {
  return `turn-${String(turn).padStart(2, '0')}`
}

/**
 * 版本文件名时间戳（设备时区）：YYYYMMDD-HHMMSS。
 * @param {Date} [date] 时间。
 * @returns {string} 时间戳。
 */
export function versionStamp(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  const iso = shifted.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`
}

/**
 * 读 turn 标记（不存在或损坏返回 undefined）。
 * @param {string} markerPath 标记路径。
 * @returns {{sessionId?: string, turn?: number}|undefined} 标记内容。
 */
export function readTurnMarker(markerPath) {
  try {
    if (!existsSync(markerPath)) return undefined
    return JSON.parse(readFileSync(markerPath, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 把 latest 里的旧内容留档到 _versions/<相对目录>/<时间戳>-<文件名>。
 * @param {string} projectDir 项目目录。
 * @param {string} rel 相对路径。
 * @param {Date} now 时间。
 * @returns {string|null} 版本文件相对路径，未生成返回 null。
 */
function preserveVersion(projectDir, rel, now) {
  const latestPath = join(projectDir, LATEST_DIR, rel)
  if (!existsSync(latestPath)) return null
  const targetDir = join(projectDir, VERSIONS_DIR, rel)
  mkdirSync(targetDir, { recursive: true })
  const base = basename(rel)
  const stamp = versionStamp(now)
  let target = join(targetDir, `${stamp}-${base}`)
  let index = 2
  while (existsSync(target)) {
    target = join(targetDir, `${stamp}-${index}-${base}`)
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
    // 权限位复制失败不影响内容归档。
  }
}

/**
 * 一条归档日志（时间、会话、轮次、文件数、失败项）。
 * @param {{now: Date, sessionId: string, turn: number, files: number, versions: number, missing: object[], skipped: object[]}} input 摘要。
 * @returns {string} 日志行。
 */
export function formatLogLine({ now, sessionId, turn, files, versions, missing, skipped }) {
  const compact = (items) => {
    const labels = items.slice(0, 10).map((item) => item.rel ?? item.path ?? '?')
    if (items.length > labels.length) labels.push(`+${items.length - labels.length}`)
    return labels.length > 0 ? labels.join(',') : '-'
  }
  return [
    formatDeviceTime(now),
    `session=${sessionId}`,
    `turn=${String(turn).padStart(2, '0')}`,
    `files=${files}`,
    `versions=${versions}`,
    `missing=${compact(missing)}`,
    `skipped=${compact(skipped)}`,
  ].join(' | ')
}

/**
 * 提交一轮。
 * 为什么 files 与 written 分开：files 保持“该轮涉及的文件”这一既有含义（日志/统计依赖），
 * 而 turn-XX 里未变文件不再落盘，需要另一个字段说明“实际复制了谁”。
 * @param {{
 *   projectDir: string,
 *   sessionId: string,
 *   turn: number,
 *   files: Array<{absPath: string, relPath: string, source?: string}>,
 *   turnDirs?: boolean,
 *   maxFileMB?: number,    单文件上限（MB）；0=不限，负数=全部拒收，默认 128
 *   now?: Date,
 * }} options 输入。absPath 不存在的条目会记入 missing（用于删除/重命名记录）。
 * @returns {Promise<object>} 提交摘要：files（碰过的数量）、written（实际复制进 turn-XX 的相对路径数组）、
 *   versions、missing、skippedFiles、copies（每项含 changed/written）。
 * 副作用：写 turn-XX/、latest/、_versions/、_archive-log.txt、MANIFEST、SYNC-INFO.txt；
 *   源文件只读。同一轮重复提交直接返回 skipped:true。
 */
export async function commitTurn(options) {
  const {
    projectDir,
    sessionId,
    turn,
    files = [],
    turnDirs = true,
    maxFileMB = 128,
    now = new Date(),
  } = options ?? {}

  if (typeof projectDir !== 'string' || !isAbsolute(projectDir) || projectDir === '/') {
    throw new TypeError('projectDir 必须是绝对路径且不能是根目录')
  }
  if (!Number.isInteger(turn) || turn <= 0) throw new TypeError('turn 必须是正整数')
  if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('sessionId 不能为空')
  if (!Array.isArray(files)) throw new TypeError('files 必须是数组')

  // maxFileMB：0=不限大小，负数=不允许任何文件（见 paths.mjs 的 maxBytesOf）。
  const maxBytes = maxBytesOf(maxFileMB)
  const name = turnDirName(turn)
  const turnDir = join(projectDir, name)
  const markerPath = join(turnDir, TURN_MARKER)
  const marker = readTurnMarker(markerPath)
  if (marker !== undefined && marker.sessionId === sessionId && marker.turn === turn) {
    return {
      skipped: true,
      reason: 'already-committed',
      projectDir,
      turnDir: turnDirs ? turnDir : null,
      files: 0,
      bytes: 0,
      versions: [],
      written: [],
      missing: [],
      skippedFiles: [],
    }
  }

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(projectDir, LATEST_DIR), { recursive: true })
  if (turnDirs) mkdirSync(turnDir, { recursive: true })

  const copies = []
  const versions = []
  const missing = []
  const skipped = []
  const seen = new Set()

  for (const entry of files) {
    const rel = sanitizeRelPath(entry?.relPath)
    if (rel === null) {
      skipped.push({ rel: typeof entry?.relPath === 'string' ? entry.relPath : '?', reason: 'invalid-path' })
      continue
    }
    if (seen.has(rel)) continue
    seen.add(rel)
    const absPath = typeof entry?.absPath === 'string' ? entry.absPath : ''
    if (absPath === '') {
      skipped.push({ rel, reason: 'empty-path' })
      continue
    }
    let info
    try {
      info = lstatSync(absPath)
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        missing.push({ rel, reason: 'missing' })
        continue
      }
      skipped.push({ rel, reason: 'stat-error' })
      continue
    }
    if (info.isSymbolicLink()) {
      skipped.push({ rel, reason: 'symlink' })
      continue
    }
    if (!info.isFile()) {
      skipped.push({ rel, reason: 'not-file' })
      continue
    }
    if (info.size > maxBytes) {
      skipped.push({ rel, reason: 'oversize', size: info.size })
      continue
    }

    let digest
    try {
      digest = await hashFile(absPath)
    } catch {
      skipped.push({ rel, reason: 'read-error' })
      continue
    }

    // 2026-12-04 P0：先算 digest，再与 latest 对比，未变且 latest 已有就不往 turn-XX 复制。
    // 为什么：以前每轮都把扫到的文件原样复制进 turn-XX，内容没变也占一份空间（手机存储宝贵）；
    // “该轮碰过哪些文件”仍由 marker 的 files 表达，“实际写了哪些”由 written 表达。
    const latestPath = join(projectDir, LATEST_DIR, rel)
    let changed = true
    if (existsSync(latestPath)) {
      let latestHash
      try {
        latestHash = await hashFile(latestPath)
      } catch {
        latestHash = undefined
      }
      if (latestHash === digest) changed = false
    }

    let wroteTurn = false
    if (changed) {
      // 顺序保持：先 turn 复制（失败则整项跳过、不动 latest）→ 旧版留档 → 覆盖 latest。
      if (turnDirs) {
        try {
          copyWithMode(absPath, join(turnDir, rel))
          wroteTurn = true
        } catch {
          skipped.push({ rel, reason: 'copy-error' })
          continue
        }
      }
      if (existsSync(latestPath)) {
        const saved = preserveVersion(projectDir, rel, now)
        if (saved !== null) versions.push(saved)
      }
      try {
        copyWithMode(absPath, latestPath)
      } catch {
        skipped.push({ rel, reason: 'copy-error' })
        continue
      }
    }
    copies.push({ rel, bytes: info.size, hash: digest, changed, written: wroteTurn, source: entry?.source ?? 'write' })
  }

  appendFileSync(
    join(projectDir, ARCHIVE_LOG_NAME),
    `${formatLogLine({ now, sessionId, turn, files: copies.length, versions: versions.length, missing, skipped })}\n`,
    'utf8',
  )

  const manifest = await writeManifest(projectDir)
  writeFileSync(
    join(projectDir, 'SYNC-INFO.txt'),
    formatSyncInfo({
      sessionId,
      project: basename(projectDir),
      targetDir: projectDir,
      count: manifest.count,
      bytes: manifest.bytes,
      now,
      turn,
    }),
    'utf8',
  )

  const written = copies.filter((copy) => copy.written).map((copy) => copy.rel)

  if (turnDirs) {
    const markerBody = {
      sessionId,
      turn,
      committedAt: formatDeviceTime(now),
      files: copies.map((copy) => copy.rel), // 该轮碰过的文件（含未变），含义不变
      written: written, // 该轮实际复制进 turn-XX 的文件（新增/变更）
      versions,
      missing,
      skipped,
    }
    writeFileSync(markerPath, `${JSON.stringify(markerBody, null, 2)}\n`, 'utf8')
  }

  return {
    skipped: false,
    projectDir,
    turnDir: turnDirs ? turnDir : null,
    files: copies.length,
    bytes: copies.reduce((total, copy) => total + copy.bytes, 0),
    size: formatBytes(copies.reduce((total, copy) => total + copy.bytes, 0)),
    copies,
    versions,
    written,
    missing,
    skippedFiles: skipped,
    manifest,
  }
}
