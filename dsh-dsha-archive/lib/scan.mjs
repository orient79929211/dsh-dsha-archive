// lib/scan.mjs — 轮次末的工作区变更扫描（2026-12-04 补）。
//
// 目的：write/edit 之外，bash / python / pandoc / 下载工具产生的文件也能被发现。
// 做法：以“上次扫描时间”为水位，遍历工作区取 mtime 在 (since, cutoff] 的普通文件；
// 只服务“救回漏档”，不做严格归因、不写工作区、不阻塞事件循环（mtime 扫描是同步的，
// 但调用方在 Promise 队列里执行，不占 turn/end 同步路径）。
//
// 【0.1.1 扫描完整性】目录读取（readdir）或文件 stat（lstat）失败不再静默跳过：
// 每次失败都记入返回值的 errors（路径+错误码+消息+操作），并令 complete=false。
// 为什么：旧实现 catch { continue } 会把“没读到”当成“没有变化”，上层据此推进水位，
// 那些没读到的文件在下一轮 mtime 不再落在窗口内，永久漏档。
// 上层（index.mjs）看到 complete=false 就不推进水位、也不做删除检测、并 warn。
//
// 导出：DEFAULT_MAX_FILES / DEFAULT_STABLE_WINDOW_MS / DEFAULT_STABLE_WAIT_MS /
//       DEFAULT_MAX_ERRORS（常量）、scanChangedFiles（扫描）、isStableFile（稳定性判定）。

import { lstatSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DEFAULT_EXCLUDES, excludeReason, isInsideOrEqual, maxBytesOf, toPosix } from './paths.mjs'

/** 单轮扫描的默认上限，防止异常工作区拖死一轮；index.mjs 的 scanMaxFiles 以此为默认。 */
export const DEFAULT_MAX_FILES = 20000
/** 稳定性检查窗口默认值（毫秒）：mtime 距今小于它才做二次 stat。 */
export const DEFAULT_STABLE_WINDOW_MS = 1500
/** 二次 stat 前的默认等待（毫秒）。 */
export const DEFAULT_STABLE_WAIT_MS = 400
/** errors 列表最多保留多少条明细（超出只计数，防止大面积权限错误撑爆内存/日志）；complete 判定不受影响。 */
export const DEFAULT_MAX_ERRORS = 200

/**
 * 扫描工作区里在 (sinceMs, cutoffMs] 之间修改过的普通文件。
 * 返回的每一项带 mtimeMs，供调用方在水位回退时判断“哪些文件还没收完”。
 * @param {{
 *   workspace: string,
 *   sinceMs: number,
 *   cutoffMs: number,
 *   excludes?: string[],
 *   maxFileMB?: number,
 *   maxFiles?: number,
 *   targetRoot?: string,
 *   collectPresent?: boolean, 为 true 时额外返回 present（遍历到的全部文件 rel→size，供删除/重命名检测）
 *   maxErrors?: number, errors 明细上限，默认 DEFAULT_MAX_ERRORS（可由 Config 传入）
 *   fs?: {readdirSync: Function, lstatSync: Function}, 仅测试注入
 * }} options 参数。
 * @returns {{files: Array<{absPath: string, relPath: string, source: string}>, seen: Map<string, number>, scanned: number, matched: number, truncated: boolean, errors: Array<{path: string, op: 'readdir'|'lstat'|'workspace', code: string, message: string}>, errorCount: number, complete: boolean, elapsedMs: number, present?: Map<string, number>}}
 * errors：读取失败明细（至多 maxErrors 条）；errorCount：失败总数（可大于 errors.length）。
 * complete：没有任何读取失败且没有被 maxFiles 截断时为 true。
 * complete=false 时 seen/present 不完整，调用方不得据此判定“已删除”，也不得推进水位。
 * 副作用：只读磁盘，不写任何文件。
 */
export function scanChangedFiles(options) {
  const {
    workspace,
    sinceMs,
    cutoffMs,
    excludes = DEFAULT_EXCLUDES,
    maxFileMB = 128,
    maxFiles = DEFAULT_MAX_FILES,
    targetRoot = '',
    collectPresent = false,
    maxErrors = DEFAULT_MAX_ERRORS,
    // 测试注入点：默认用真实 node:fs；测试可替换 readdirSync/lstatSync 来稳定制造读取失败
    // （root 身份下 chmod 000 不会失败，没法靠权限造错误）。生产调用不传。
    fs: fsImpl = { readdirSync, lstatSync },
  } = options ?? {}
  const started = Date.now()
  const present = collectPresent ? new Map() : null
  const result = {
    files: [], seen: new Map(), scanned: 0, matched: 0, truncated: false,
    errors: [], errorCount: 0, complete: true, elapsedMs: 0,
  }
  if (present !== null) result.present = present
  // 记录一次读取失败：永远置 complete=false；明细超过上限只计数不再追加。
  const errorCap = Number.isFinite(maxErrors) && maxErrors >= 0 ? Math.trunc(maxErrors) : DEFAULT_MAX_ERRORS
  const recordError = (path, op, error) => {
    result.complete = false
    result.errorCount += 1
    if (result.errors.length < errorCap) {
      result.errors.push({
        path,
        op,
        code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (typeof workspace !== 'string' || workspace === '') {
    // 没有可扫描的工作区：什么都没扫，不能当“完整”。
    recordError(String(workspace ?? ''), 'workspace', { code: 'EINVAL', message: '工作区路径无效' })
    return result
  }
  // 0=不限，负数=全拒（与 commit 一致；此前 scan 把负数当“不限”，属于不一致）。
  const maxBytes = maxBytesOf(maxFileMB)
  const since = Number.isFinite(sinceMs) ? sinceMs : 0
  const cutoff = Number.isFinite(cutoffMs) ? cutoffMs : Date.now()

  const stack = [workspace]
  while (stack.length > 0) {
    if (result.scanned >= maxFiles) {
      result.truncated = true
      result.complete = false
      break
    }
    const dir = stack.pop()
    let entries
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      // 目录读不了（权限/IO/竞态消失）：整棵子树都没扫到，必须记录，不得静默。
      recordError(dir, 'readdir', error)
      continue
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      let info
      try {
        info = fsImpl.lstatSync(abs)
      } catch (error) {
        recordError(abs, 'lstat', error)
        continue
      }
      // 不跟随符号链接：链接本身不归档，目录链接也不进入（防环）。
      if (info.isSymbolicLink()) continue
      const rel = toPosix(relative(workspace, abs))
      if (rel === '' || rel === '.') continue
      if (excludeReason(rel, excludes) !== null) continue
      if (targetRoot !== '' && isInsideOrEqual(abs, targetRoot)) continue
      if (info.isDirectory()) {
        stack.push(abs)
        continue
      }
      if (!info.isFile()) continue
      // seen 记录“当前工作区里仍存在的文件”（路径→大小），供删除检测对比；
      // 与 mtime 窗口无关，因此不受本轮是否有改动影响。
      result.seen.set(rel, info.size)
      result.scanned += 1
      // 先记“当前存在”，再做大小/时间过滤：删除检测只关心路径是否还在，
      // 不能因为文件超限或 mtime 不在窗口内就把它当成已删除。
      if (present !== null) present.set(rel, info.size)
      if (info.size > maxBytes) continue
      const mtime = info.mtimeMs
      if (!(mtime > since) || mtime > cutoff) continue
      result.matched += 1
      result.files.push({ absPath: abs, relPath: rel, mtimeMs: mtime, source: 'scan' })
      if (result.files.length >= maxFiles) {
        result.truncated = true
        result.complete = false
        break
      }
    }
  }
  result.elapsedMs = Date.now() - started
  return result
}

/**
 * 快速稳定性判定：对“刚刚还在写”的文件隔一小段时间再看一次。
 * 只对 mtime 距现在很近（< windowMs）的候选做二次 stat，避免每轮固定延迟。
 * @param {string} absPath 文件。
 * @param {{windowMs?: number, waitMs?: number}} [options] 窗口与等待。
 * @returns {Promise<boolean>} 两次 stat 的 size/mtime/ctime/ino 完全一致为 true。
 */
export async function isStableFile(absPath, options = {}) {
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : DEFAULT_STABLE_WINDOW_MS
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : DEFAULT_STABLE_WAIT_MS
  const first = statOf(absPath)
  if (first === null) return false
  if (Date.now() - first.mtimeMs > windowMs) return true
  await new Promise((resolve) => setTimeout(resolve, waitMs))
  const second = statOf(absPath)
  if (second === null) return false
  return first.size === second.size && first.mtimeMs === second.mtimeMs
    && first.ctimeMs === second.ctimeMs && first.ino === second.ino
}

/**
 * @param {string} absPath 文件。
 * @returns {{size: number, mtimeMs: number, ctimeMs: number, ino: number}|null} 精简 stat。
 */
function statOf(absPath) {
  try {
    const info = lstatSync(absPath)
    if (!info.isFile()) return null
    return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino }
  } catch {
    return null
  }
}
