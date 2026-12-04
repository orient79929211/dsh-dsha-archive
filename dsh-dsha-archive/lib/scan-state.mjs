// lib/scan-state.mjs — 工作区扫描水位（lastScanAt）的持久化读写。
//
// 用途：每个会话记一个“上次成功扫描并提交的时间”，进程重启后还能接着补收
// 停机期间产生的文件。
// 边界：只读写 dir 下的 <会话ID>.json；不碰工作区、不碰归档目录；
// 所有失败都吞掉并返回“无水位”，水位丢失的代价只是下一轮多扫一段窗口，
// 不应该拖垮归档主流程。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 水位状态目录的默认值；与 index.mjs 的 scanStateDir 配置默认保持一致。 */
// 默认放在 $DSH_HOME 下：同一个插件在不同 DSH_HOME 的实例里互不共享水位，
// 避免隔离测试/第二个实例误读真实实例的扫描进度。未设置时回落 /root/.dsh。
export const DEFAULT_SCAN_STATE_DIR = join(process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : '/root/.dsh', 'dsha-archive-scan')

/**
 * 计算某会话水位文件的路径。
 * 会话 ID 来自外部（含环境变量兜底），先清洗成安全文件名，
 * 避免 `../` 或分隔符让文件逃出状态目录。
 * @param {string} sid 会话 ID。
 * @param {string} dir 状态目录。
 * @returns {string} 水位文件绝对路径。
 */
function scanStateFile(sid, dir) {
  return join(dir, `${String(sid).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

/**
 * 读取某会话持久化的扫描状态：水位 + 已知文件集合。
 *
 * known 用于“删除/重命名”检测：上一轮还存在的文件，这一轮不在了就记为 missing。
 * 兼容旧格式（只有 lastScanAt 的 JSON），此时 known 返回空对象。
 * @param {string} sid 会话 ID（内部会清洗为 [A-Za-z0-9._-]）。
 * @param {string} [dir] 状态目录，缺省为 DEFAULT_SCAN_STATE_DIR。
 * @returns {{lastScanAt: number|undefined, known: Record<string, number>}} 状态；
 *   文件缺失/损坏时 lastScanAt 为 undefined、known 为空。
 * 副作用：读磁盘；不抛错。
 */
export function readScanState(sid, dir = DEFAULT_SCAN_STATE_DIR) {
  try {
    const doc = JSON.parse(readFileSync(scanStateFile(sid, dir), 'utf8'))
    const known = doc && typeof doc.known === 'object' && doc.known !== null ? doc.known : {}
    return { lastScanAt: Number.isFinite(doc?.lastScanAt) ? doc.lastScanAt : undefined, known }
  } catch {
    return { lastScanAt: undefined, known: {} }
  }
}

/** 已知文件集合的条目上限：防止异常工作区把状态文件写成几十 MB。 */
export const MAX_KNOWN_FILES = 50000

/**
 * 持久化某会话的扫描水位与已知文件集合。
 * 先写临时文件再 rename：rename 在同一文件系统内是原子的，
 * 进程中途被杀也不会留下半截 JSON 让下次读取误判。
 * @param {string} sid 会话 ID（内部会清洗为 [A-Za-z0-9._-]）。
 * @param {{lastScanAt: number, known?: Record<string, number>}} state 本次扫描截止时间与已知文件。
 * @param {string} [dir] 状态目录，缺省为 DEFAULT_SCAN_STATE_DIR。
 * @returns {void}
 * 副作用：递归创建 dir；写 <文件>.tmp 并 rename 覆盖正式文件；失败静默忽略
 * （水位写失败不影响归档，下一轮会重新扫最近窗口）。
 */
export function writeScanState(sid, state, dir = DEFAULT_SCAN_STATE_DIR) {
  try {
    const lastScanAt = state?.lastScanAt
    if (!Number.isFinite(lastScanAt)) return
    const known = state?.known && typeof state.known === 'object' ? state.known : {}
    const entries = Object.entries(known).slice(0, MAX_KNOWN_FILES)
    const file = scanStateFile(sid, dir)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({
      lastScanAt,
      known: Object.fromEntries(entries),
      knownTruncated: Object.keys(known).length > entries.length,
      updatedAt: new Date().toISOString(),
    }), 'utf8')
    renameSync(tmp, file)
  } catch {
    // 见函数说明：水位是尽力而为的优化，不是正确性前提。
  }
}

/**
 * 计算下一轮的扫描水位（2026-12-04 修：防止异常/截断/延迟文件被水位“跳过去”）。
 *
 * 为什么需要它：旧实现无论扫描是否完整都把 lastScanAt 推到 cutoff，
 * 一旦本轮有文件被延迟（还在写）、或扫描被截断、或扫描抛异常，
 * 这些文件在下一轮不再满足 mtime > lastScanAt，于是永久漏档。
 *
 * @param {{sinceMs: number, cutoffMs: number, failed?: boolean, truncated?: boolean, deferredMtimes?: number[]}} input
 *   sinceMs 本轮起点；cutoffMs 本轮终点；failed 扫描异常；truncated 达到文件数上限；
 *   deferredMtimes 被稳定性判定推迟的文件的 mtime。
 * @returns {number} 下一轮起点；必定 >= sinceMs（不倒退）。
 */
export function nextWatermark({ sinceMs, cutoffMs, failed = false, truncated = false, deferredMtimes = [] }) {
  const since = Number.isFinite(sinceMs) ? sinceMs : 0
  const cutoff = Number.isFinite(cutoffMs) ? cutoffMs : since
  // 异常或截断：整段重扫，宁可重复也不漏；提交层按内容 hash 去重，重复成本可接受。
  if (failed || truncated) return since
  let next = cutoff
  for (const t of deferredMtimes) {
    if (!Number.isFinite(t)) continue
    // 回退到该文件 mtime 之前 1ms，保证下一轮 mtime > next 仍能命中它。
    next = Math.min(next, t - 1)
  }
  return Math.max(since, next)
}

/**
 * 是否允许把扫描水位推进到本轮 cutoff。
 * 为什么单独成函数：只有“扫描完整”且“提交成功”两个条件都满足才允许推进；
 * 任一失败都必须保留旧水位，让下一轮重扫（0.1.2 修复）。
 * @param {{scanIncomplete?: boolean, committed?: boolean}} input 扫描完整性 + 提交结果。
 * @returns {boolean} true=可推进。
 */
export function shouldAdvanceWatermark({ scanIncomplete = false, committed = false } = {}) {
  return committed === true && scanIncomplete !== true
}
