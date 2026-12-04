// lib/keep.mjs — `dsha-keep` 脚本产物登记文件（§3.6）。
//
// 登记文件：<workspace>/<keepMarker>/<session-id>.txt，一行一个绝对路径。
// 插件在 turn/end 读取并并入本轮；提交成功后只删掉已消费的行，避免误删
// 下一轮刚登记的内容。

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * 会话 ID → 安全文件名（保留字母数字与 ._-，其余替换为 _）。
 * @param {unknown} sessionId 会话 ID。
 * @returns {string} 文件名片段。
 */
export function safeSessionFile(sessionId) {
  return String(sessionId ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown'
}

/**
 * 登记文件绝对路径。
 * @param {string} workspace 工作区。
 * @param {string} marker 登记目录名（默认 `.dsha-keep`）。
 * @param {string} sessionId 会话 ID。
 * @returns {string} 路径。
 */
export function keepFileOf(workspace, marker, sessionId) {
  const dir = String(marker ?? '.dsha-keep').replace(/^\/+|\/+$/g, '') || '.dsha-keep'
  return join(workspace, dir, `${safeSessionFile(sessionId)}.txt`)
}

/**
 * 解析登记文本为绝对路径（相对路径按 workspace 解析），去重保序。
 * @param {unknown} text 文本。
 * @param {string} workspace 工作区。
 * @returns {string[]} 绝对路径。
 */
export function parseKeepText(text, workspace) {
  const seen = new Set()
  const paths = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const abs = isAbsolute(line) ? line : resolve(workspace, line)
    if (seen.has(abs)) continue
    seen.add(abs)
    paths.push(abs)
  }
  return paths
}

/**
 * 读取登记文件（不存在返回空数组）。
 * @param {string} file 登记文件。
 * @param {string} workspace 工作区。
 * @returns {string[]} 绝对路径。
 */
export function readKeepFile(file, workspace) {
  if (!existsSync(file)) return []
  try {
    return parseKeepText(readFileSync(file, 'utf8'), workspace)
  } catch {
    return []
  }
}

/**
 * 追加登记路径；已存在或重复的不重复写。
 * @param {{workspace: string, marker: string, sessionId: string, paths: readonly string[]}} input 输入。
 * @returns {{added: number, total: number, file: string}} 登记结果。
 */
export function registerKeepPaths({ workspace, marker, sessionId, paths }) {
  const file = keepFileOf(workspace, marker, sessionId)
  const existing = new Set(readKeepFile(file, workspace))
  const added = []
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const abs = isAbsolute(raw) ? raw : resolve(workspace, raw)
    if (existing.has(abs)) continue
    existing.add(abs)
    added.push(abs)
  }
  if (added.length > 0) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${[...existing].join('\n')}\n`, 'utf8')
  }
  return { added: added.length, total: existing.size, file }
}

/**
 * 只消费指定路径：从登记文件中移除这些行；文件空了就删除。
 * @param {string} file 登记文件。
 * @param {readonly string[]} consumed 已归档的绝对路径。
 * @param {string} workspace 工作区。
 * @returns {number} 剩余行数。
 */
export function consumeKeepFile(file, consumed, workspace) {
  if (!existsSync(file)) return 0
  const done = new Set(consumed)
  let lines = []
  try {
    lines = parseKeepText(readFileSync(file, 'utf8'), workspace).filter((path) => !done.has(path))
  } catch {
    return 0
  }
  try {
    if (lines.length === 0) unlinkSync(file)
    else writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  } catch {
    return lines.length
  }
  return lines.length
}
