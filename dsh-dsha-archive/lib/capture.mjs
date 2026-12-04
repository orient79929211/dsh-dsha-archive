// lib/capture.mjs — 每会话/每轮的“捕获集合”（§3.1、§3.3、§3.6）。
//
// 只记路径与来源，不读文件内容；真正的复制在 turn/end 提交时做，避免写入
// 尚未完成时截到半截内容（§9 已知坑）。

import { isAbsolute, resolve } from 'node:path'
import {
  DEFAULT_EXCLUDES,
  excludeReason,
  isInsideOrEqual,
  relativeToWorkspace,
  sanitizeRelPath,
} from './paths.mjs'

/**
 * 新会话的捕获状态。
 * @returns {{turn: number|undefined, lastTurn: number, files: Map<string, {absPath: string, relPath: string, source: string, at: number}>, bashCalls: number}} 状态。
 */
export function createCaptureState() {
  return {
    turn: undefined,
    lastTurn: 0,
    files: new Map(),
    bashCalls: 0,
  }
}

/**
 * 开启新一轮：轮次 +1 并清空上一轮集合（§3.3）。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @param {number} turn 事件里的轮次。
 * @returns {number|undefined} 当前轮次。
 */
export function openTurn(state, turn) {
  const value = Number(turn)
  if (Number.isFinite(value) && value > 0) {
    state.turn = Math.trunc(value)
    state.lastTurn = state.turn
  }
  state.files.clear()
  state.bashCalls = 0
  return state.turn
}

/**
 * 保证有当前轮次；未收到 turn/start（插件晚挂载）时按 lastTurn+1 兜底。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @param {number} [fallback] 建议轮次。
 * @returns {number} 当前轮次。
 */
export function ensureTurn(state, fallback = 0) {
  if (state.turn !== undefined) return state.turn
  const value = Number(fallback)
  state.turn = Number.isFinite(value) && value > 0 ? Math.trunc(value) : Math.max(1, (state.lastTurn ?? 0) + 1)
  return state.turn
}

/**
 * 记录一次写入/编辑/登记意图。排除项、DSHA 目录自身、非法路径一律拒收。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @param {string} rawPath 目标绝对路径（相对路径按 workspace 解析）。
 * @param {{workspace: string, excludes?: readonly string[], targetRoot?: string, source?: 'write'|'edit'|'keep'}} options 选项。
 * @returns {{accepted: boolean, relPath?: string, reason?: string}} 结果。
 */
export function noteFile(state, rawPath, options) {
  const source = options?.source ?? 'write'
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { accepted: false, reason: 'empty-path' }
  }
  const workspace = typeof options?.workspace === 'string' && options.workspace !== '' ? options.workspace : process.cwd()
  const absPath = isAbsolute(rawPath) ? rawPath : resolve(workspace, rawPath)
  if (options?.targetRoot && isInsideOrEqual(options.targetRoot, absPath)) {
    return { accepted: false, reason: 'target-root' }
  }
  const relPath = sanitizeRelPath(relativeToWorkspace(absPath, workspace))
  if (relPath === null) return { accepted: false, reason: 'invalid-path' }
  const reason = excludeReason(relPath, options?.excludes ?? DEFAULT_EXCLUDES)
  if (reason !== null) return { accepted: false, reason, relPath }

  const previous = state.files.get(relPath)
  state.files.set(relPath, {
    absPath,
    relPath,
    source: previous && previous.source !== source ? 'mixed' : source,
    at: Date.now(),
  })
  return { accepted: true, relPath }
}

/**
 * 把 `dsha-keep` 登记的文件并进当前集合。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @param {readonly string[]} paths 登记路径。
 * @param {{workspace: string, excludes?: readonly string[], targetRoot?: string}} options 选项。
 * @returns {{accepted: number, rejected: Array<{path: string, reason: string}>}} 合并结果。
 */
export function mergeKeepPaths(state, paths, options) {
  let accepted = 0
  const rejected = []
  for (const path of Array.isArray(paths) ? paths : []) {
    const result = noteFile(state, path, { ...options, source: 'keep' })
    if (result.accepted) accepted += 1
    else rejected.push({ path: String(path), reason: result.reason ?? 'rejected' })
  }
  return { accepted, rejected }
}

/**
 * 记一次 bash 调用（只做统计，不据此收文件，见 §9）。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @returns {number} 当前轮 bash 调用次数。
 */
export function noteBashCall(state) {
  state.bashCalls += 1
  return state.bashCalls
}

/**
 * 取走当前轮的文件并清空集合。turn/end 时同步调用，避免下一轮写入混进来。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @returns {{turn: number|undefined, files: Array<{absPath: string, relPath: string, source: string, at: number}>}} 快照。
 */
export function takeCaptured(state) {
  const files = [...state.files.values()]
  const turn = state.turn
  state.files.clear()
  state.bashCalls = 0
  state.turn = undefined
  return { turn, files }
}

/**
 * 提交成功后清理残余状态。
 * @param {ReturnType<typeof createCaptureState>} state 捕获状态。
 * @returns {void}
 */
export function clearCaptured(state) {
  state.files.clear()
  state.bashCalls = 0
  state.turn = undefined
}
