// lib/registry.mjs — 会话 ↔ 对话编号登记表（§3.5）。
//
// 登记表格式：`<session-id>\t<数字>\t<YYYY-MM-DD HH:MM>`，与 dsha-sync 共用。
// 纯解析/分配逻辑与文件读写分开，便于单测。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 解析登记表文本。跳过空行、注释行与不合法行，重复行保留（调用方检测冲突）。
 * @param {unknown} text 登记表内容。
 * @returns {Array<{sessionId: string, number: number, time: string, line: number, raw: string}>} 条目。
 */
export function parseRegistry(text) {
  const entries = []
  const lines = String(text ?? '').split(/\r?\n/)
  lines.forEach((raw, index) => {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    const columns = raw.split('\t')
    const sessionId = (columns[0] ?? '').trim()
    const second = (columns[1] ?? '').trim()
    if (!sessionId || second === '') return
    // 新格式：第二列是目录名（含 `_session-`）；旧格式：第二列是纯数字编号。
    if (/^\d+$/.test(second)) {
      const number = Number(second)
      if (!Number.isSafeInteger(number) || number <= 0) return
      entries.push({ sessionId, number, dir: String(number), legacy: true, time: (columns[2] ?? '').trim(), line: index + 1, raw })
      return
    }
    if (!/^[A-Za-z0-9._-]+$/.test(second)) return
    entries.push({ sessionId, number: undefined, dir: second, legacy: false, time: (columns[2] ?? '').trim(), line: index + 1, raw })
  })
  return entries
}

/**
 * 查找某会话的登记条目（同会话多行时取最后一条，兼容人工修正）。
 * @param {ReturnType<typeof parseRegistry>} entries 登记条目。
 * @param {string} sessionId 会话 ID。
 * @returns {{sessionId: string, number: number, time: string, line: number, raw: string}|undefined} 命中条目。
 */
export function findEntry(entries, sessionId) {
  let hit
  for (const entry of entries) {
    if (entry.sessionId === sessionId) hit = entry
  }
  return hit
}

/**
 * 把目录名列表里的纯数字目录转成数值（按数值排序，不按字符串）。
 * @param {readonly string[]} names 目录名。
 * @returns {number[]} 升序数字。
 */
export function numericDirNumbers(names) {
  const numbers = new Set()
  for (const name of Array.isArray(names) ? names : []) {
    const value = String(name ?? '')
    if (!/^\d+$/.test(value)) continue
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number <= 0) continue
    numbers.add(number)
  }
  return [...numbers].sort((left, right) => left - right)
}

/**
 * 已占用编号 = 登记表编号 ∪ 目录编号。
 * @param {ReturnType<typeof parseRegistry>} entries 登记条目。
 * @param {readonly number[]} [dirNumbers] 目录编号。
 * @returns {number[]} 升序去重编号。
 */
export function usedNumbers(entries, dirNumbers = []) {
  const numbers = new Set()
  for (const entry of entries) numbers.add(entry.number)
  for (const number of dirNumbers) numbers.add(number)
  return [...numbers].sort((left, right) => left - right)
}

/**
 * 下一个可用编号 = 最大已占用编号 + 1（空表从 1 开始）。
 * @param {readonly number[]} numbers 已占用编号。
 * @returns {number} 新编号。
 */
export function allocateNumber(numbers) {
  let max = 0
  for (const number of numbers) {
    if (Number.isSafeInteger(number) && number > max) max = number
  }
  return max + 1
}

/**
 * 纯决策：已登记则复用，否则按 max+1 新建。不写文件。
 * @param {{sessionId: string, text: unknown, dirNumbers?: readonly number[]}} input 输入。
 * @returns {{action: 'reuse'|'create', number: number, entry?: object, used: number[]}} 决策。
 */
export function planRegistration({ sessionId, text, dirNumbers = [] }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new TypeError('sessionId 不能为空')
  }
  const entries = parseRegistry(text)
  const hit = findEntry(entries, sessionId)
  const used = usedNumbers(entries, dirNumbers)
  if (hit !== undefined) return { action: 'reuse', number: hit.number, entry: hit, used }
  return { action: 'create', number: allocateNumber(used), used }
}

/**
 * 设备时区（+08:00）的 `YYYY-MM-DD HH:MM`，与既有登记表一致。
 * @param {Date} [date] 时间。
 * @returns {string} 格式化时间。
 */
export function formatProjectTime(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 扫描归档根下已有的数字目录名。
 * @param {string} targetRoot 归档根。
 * @returns {string[]} 目录名（读取失败返回空数组）。
 */
export function scanProjectDirNames(targetRoot) {
  try {
    if (!existsSync(targetRoot)) return []
    return readdirSync(targetRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/**
 * 确保当前会话有编号：已登记复用，否则分配 max+1 并追加一行。
 * 同一会话绝不写第二行；分配时把目录编号也计入，避免与手工目录撞号。
 * @param {{sessionId: string, registryPath: string, targetRoot: string, now?: Date}} input 输入。
 * @returns {{number: number, created: boolean, action: 'reuse'|'create', time: string, entries: object[]}} 登记结果。
 */
export function ensureRegistration({ sessionId, registryPath, targetRoot, createdAt, now = new Date() }) {
  if (typeof registryPath !== 'string' || registryPath.trim() === '') {
    throw new TypeError('registryPath 不能为空')
  }
  mkdirSync(dirname(registryPath), { recursive: true })
  const text = existsSync(registryPath) ? readFileSync(registryPath, 'utf8') : ''
  const entries = parseRegistry(text)
  const hit = findEntry(entries, sessionId)
  const dirs = new Set(scanProjectDirNames(targetRoot))
  // 1) 已登记：沿用登记名（目录可能还没建，交给提交层创建）；数字别名不改名。
  if (hit !== undefined) {
    return { dir: hit.dir, created: !dirs.has(hit.dir), action: 'reuse', time: hit.time, entries }
  }
  // 3) 没登记但磁盘上已有匹配目录（例如迁移/手工放置）：直接认领。
  // 0.1.3：会话 ID 本身已带 `session-`，目录名只再拼一次时间，避免 `_session-session-` 双前缀。
  const suffix = `_${sessionId}`
  const legacySuffix = `_session-${sessionId}`
  const found = [...dirs].find((name) => name.endsWith(suffix))
    ?? [...dirs].find((name) => name.endsWith(legacySuffix))
  if (found !== undefined) {
    appendFileSync(registryPath, `${sessionId}\t${found}\t${formatProjectTime(now)}\n`, 'utf8')
    return { dir: found, created: false, action: 'reuse', time: formatProjectTime(now), entries: parseRegistry(readFileSync(registryPath, 'utf8')) }
  }
  // 4) 新会话：时间 + 会话 ID（时间取会话创建时间，稳定可复现）。
  const stamp = projectStamp(createdAt)
  let dir = `${stamp}_${sessionId}`
  let index = 2
  while (dirs.has(dir)) {
    dir = `${stamp}-${index}_${sessionId}`
    index += 1
  }
  const time = formatProjectTime(now)
  appendFileSync(registryPath, `${sessionId}\t${dir}\t${time}\n`, 'utf8')
  return { dir, created: true, action: 'create', time, entries: parseRegistry(readFileSync(registryPath, 'utf8')) }
}

/**
 * 目录名里的时间戳（设备时区 +08:00，`YYYYMMDD-HHMMSS`）。
 * @param {number|Date|undefined} createdAt 会话创建时间（毫秒或 Date）；缺省用当前时间。
 * @returns {string} 时间戳。
 */
export function projectStamp(createdAt) {
  const base = createdAt instanceof Date
    ? createdAt
    : (Number.isFinite(createdAt) ? new Date(createdAt) : new Date())
  const shifted = new Date(base.getTime() + 8 * 60 * 60 * 1000)
  const iso = shifted.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`
}
