// index.mjs — dsh-dsha-archive 插件入口（Host 面）。
//
// 目标：把本对话工作区里的文件变更（每轮扫描 + write/edit/dsha_keep 三通道）按
// 对话编号 + 轮次镜像到设备 Download/DSHA/项目编号/<项目目录>/，并维护 turn-XX、
// latest、_versions 与 MANIFEST.sha256。只监听、只旁路，绝不占据写入策略的决策槽（§9）。
//
// 【0.1.1 扫描完整性】每轮扫描返回 complete/errors：complete=false（有目录/文件读取失败，
// 或被 scanMaxFiles 截断）时本轮不推进水位（复用 nextWatermark 的 failed 语义）、
// 不做删除检测，并 warn（含失败计数与前几条明细），下一轮自然重扫。

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DEFAULT_EXCLUDES, isInsideOrEqual } from './lib/paths.mjs'
import { ensureRegistration } from './lib/registry.mjs'
import {
  createCaptureState,
  ensureTurn,
  mergeKeepPaths,
  noteBashCall,
  noteFile,
  openTurn,
  takeCaptured,
} from './lib/capture.mjs'
import { commitTurn } from './lib/commit.mjs'
import { consumeKeepFile, keepFileOf, readKeepFile, registerKeepPaths } from './lib/keep.mjs'
import { defaultMemorySources, syncMemoryProject } from './lib/memory.mjs'
import {
  DEFAULT_MAX_ERRORS,
  DEFAULT_MAX_FILES,
  DEFAULT_STABLE_WAIT_MS,
  DEFAULT_STABLE_WINDOW_MS,
  isStableFile,
  scanChangedFiles,
} from './lib/scan.mjs'
import { DEFAULT_SCAN_STATE_DIR, nextWatermark, readScanState, shouldAdvanceWatermark, writeScanState } from './lib/scan-state.mjs'

export const name = 'dsh-dsha-archive'
export const inject = ['tools', 'sessions']

const DEFAULT_TARGET_ROOT = '/storage/emulated/0/Download/DSHA/项目编号'
// 登记表默认放当前用户的 home（不再写死 /root）：非 root 环境也能用；
// 需要固定位置时用 DSHA_ARCHIVE_REGISTRY 覆盖（与 dsha-restore 一致）。
const DEFAULT_REGISTRY_PATH = process.env.DSHA_ARCHIVE_REGISTRY
  || join(homedir(), '.agents', 'dsha-projects.tsv')
const BASH_TOOL_NAMES = new Set(['bash'])

export const Config = z.object({
  targetRoot: z.string().min(1).default(DEFAULT_TARGET_ROOT),
  registryPath: z.string().min(1).default(DEFAULT_REGISTRY_PATH),
  turnDirs: z.boolean().default(true),
  keepMarker: z.string().min(1).default('.dsha-keep'),
  excludes: z.array(z.string().min(1)).default([...DEFAULT_EXCLUDES]),
  maxFileMB: z.number().min(0).default(128),
  // 工作区：留空时用会话 header.cwd；显式设置可让插件只认一个根。
  workspace: z.string().default(''),
  // 子会话默认不单独建档：它们的产物归父对话，避免每条子任务都占一个编号。
  includeSubagents: z.boolean().default(false),
  // 记忆插件（dsh-memoir）单独归档到一个具名项目；空字符串 = 关闭。
  memoryProject: z.string().default('【记忆】'),
  // 记忆源：留空时用内置默认（全局 JSON + 设置 + 当前工作区 PROJECT_MEMORY.md）。
  memorySources: z.array(z.string().min(1)).default([]),
  // 是否连 dsh-memoir 的会话快照目录一起归档（默认关，避免把大量快照塞进手机）。
  memoryIncludeSnapshots: z.boolean().default(false),
  // 2026-12-04：turn/end 时扫描工作区，补收 bash/pandoc/下载等非 write/edit 产物。
  scanWorkspace: z.boolean().default(true),
  scanMaxFiles: z.number().step(1).min(1).default(DEFAULT_MAX_FILES).description('单轮最多扫描的文件数上限'),
  scanStableWindowMs: z.number().step(1).min(0).default(DEFAULT_STABLE_WINDOW_MS).description('mtime 距今小于该值才做二次稳定性检查'),
  scanStableWaitMs: z.number().step(1).min(0).default(DEFAULT_STABLE_WAIT_MS).description('二次 stat 的等待毫秒数'),
  scanStateDir: z.string().min(1).default(DEFAULT_SCAN_STATE_DIR).description('扫描水位状态目录'),
  scanMaxErrors: z.number().step(1).min(0).default(DEFAULT_MAX_ERRORS).description('单轮扫描最多记录的读取失败明细条数（超出只计数）'),
})

/**
 * 把配置值解析成整数；非整数、非有限数或小于下限时回落默认值。
 * 扫描参数来自用户配置，坏值不能让扫描或稳定性检查行为失控。
 * @param {unknown} raw 原始值。
 * @param {number} fallback 回落默认值。
 * @param {number} min 允许的最小值（含）。
 * @returns {number} 合法整数。
 */
function intOr(raw, fallback, min) {
  return Number.isInteger(raw) && raw >= min ? raw : fallback
}

/**
 * 合并调用方配置与默认值，并把相对根路径解析成绝对路径。
 * @param {Record<string, unknown>|undefined} raw 原始配置。
 * @returns {{targetRoot: string, registryPath: string, turnDirs: boolean, keepMarker: string, excludes: string[], maxFileMB: number, workspace: string, includeSubagents: boolean, scanWorkspace: boolean, scanMaxFiles: number, scanStableWindowMs: number, scanStableWaitMs: number, scanStateDir: string, scanMaxErrors: number, memoryProject: string, memorySources: string[], memoryIncludeSnapshots: boolean}} 规整后的配置。
 */
function resolveSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const targetRootRaw = typeof value.targetRoot === 'string' && value.targetRoot.trim() !== ''
    ? value.targetRoot.trim()
    : DEFAULT_TARGET_ROOT
  const workspaceRaw = typeof value.workspace === 'string' ? value.workspace.trim() : ''
  const excludes = Array.isArray(value.excludes) && value.excludes.length > 0
    ? value.excludes.map((item) => String(item)).filter((item) => item !== '')
    : [...DEFAULT_EXCLUDES]
  const memoryProject = typeof value.memoryProject === 'string' ? value.memoryProject.trim() : '【记忆】'
  const memorySources = Array.isArray(value.memorySources)
    ? value.memorySources.map((item) => String(item)).filter((item) => item !== '')
    : []
  if (memoryProject !== '' && !excludes.includes('PROJECT_MEMORY.md')) excludes.push('PROJECT_MEMORY.md')
  return {
    targetRoot: isAbsolute(targetRootRaw) ? targetRootRaw : resolve(process.cwd(), targetRootRaw),
    registryPath: typeof value.registryPath === 'string' && value.registryPath.trim() !== ''
      ? value.registryPath.trim()
      : DEFAULT_REGISTRY_PATH,
    turnDirs: value.turnDirs !== false,
    keepMarker: typeof value.keepMarker === 'string' && value.keepMarker.trim() !== ''
      ? value.keepMarker.trim()
      : '.dsha-keep',
    excludes,
    maxFileMB: Number.isFinite(value.maxFileMB) ? Number(value.maxFileMB) : 128,
    workspace: workspaceRaw === '' ? '' : (isAbsolute(workspaceRaw) ? workspaceRaw : resolve(process.cwd(), workspaceRaw)),
    includeSubagents: value.includeSubagents === true,
    scanWorkspace: value.scanWorkspace !== false,
    scanMaxFiles: intOr(value.scanMaxFiles, DEFAULT_MAX_FILES, 1),
    scanStableWindowMs: intOr(value.scanStableWindowMs, DEFAULT_STABLE_WINDOW_MS, 0),
    scanStableWaitMs: intOr(value.scanStableWaitMs, DEFAULT_STABLE_WAIT_MS, 0),
    scanStateDir: typeof value.scanStateDir === 'string' && value.scanStateDir.trim() !== ''
      ? value.scanStateDir.trim()
      : DEFAULT_SCAN_STATE_DIR,
    scanMaxErrors: intOr(value.scanMaxErrors, DEFAULT_MAX_ERRORS, 0),
    memoryProject,
    memorySources,
    memoryIncludeSnapshots: value.memoryIncludeSnapshots === true,
  }
}

/**
 * 把错误压成一行，避免日志里出现堆栈噪声。
 * @param {unknown} error 错误。
 * @returns {string} 消息。
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 折叠会话日志，得到最近一次 turn/start 或 turn/end 的轮次；插件晚挂载时用它兜底。
 * @param {any} session 会话。
 * @returns {number} 最近轮次，未知为 0。
 */
function lastTurnOf(session) {
  try {
    const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : []
    let last = 0
    for (const event of Array.isArray(events) ? events : []) {
      if (event?.type !== 'turn/start' && event?.type !== 'turn/end') continue
      const turn = Number(event?.data?.turn)
      if (Number.isFinite(turn) && turn > last) last = Math.trunc(turn)
    }
    return last
  } catch {
    return 0
  }
}

/**
 * 插件主体：登记钩子、维护每会话捕获集合、在 turn/end 串行提交。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {Record<string, unknown>} [config] Loader 配置。
 * @returns {void}
 */
export async function apply(ctx, config) {
  const settings = resolveSettings(config)
  const states = new Map()
  const queues = new Map()
  const logger = typeof ctx.logger === 'function' ? ctx.logger(name) : undefined
  const warn = (message) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(message)
      else console.warn(message)
    } catch {
      // 日志失败不影响归档主流程。
    }
  }
  const info = (message) => {
    try {
      if (logger && typeof logger.info === 'function') logger.info(message)
    } catch {
      // 同上。
    }
  }

  const sessionIdOf = (session) => {
    const id = session?.id
    if (id !== undefined && id !== null && String(id) !== '') return String(id)
    return String(process.env.DSH_SESSION_ID ?? '')
  }

  const workspaceOf = (session) => {
    if (settings.workspace !== '') return settings.workspace
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  }

  const acceptSession = (session) => {
    if (!session) return false
    if (settings.includeSubagents) return true
    const header = session.header
    if (header?.origin === 'subagent') return false
    return !(Number(header?.delegationDepth ?? 0) > 0)
  }

  const stateFor = (session) => {
    const sid = sessionIdOf(session)
    let state = states.get(sid)
    if (state === undefined) {
      state = createCaptureState()
      state.lastTurn = lastTurnOf(session)
      // 扫描水位：优先用持久化值，重启后仍能补收停机期间的变化；没有则从此刻起算。
      const savedScan = readScanState(sid, settings.scanStateDir)
      state.lastScanAt = savedScan.lastScanAt ?? Date.now()
      state.known = savedScan.known || {}
      states.set(sid, state)
    }
    return state
  }

  let memoryQueue = Promise.resolve()
  const syncMemory = (workspace) => {
    const run = memoryQueue.then(() => syncMemoryProject({
      targetRoot: settings.targetRoot,
      project: settings.memoryProject,
      workspace,
      sources: settings.memorySources.length > 0
        ? settings.memorySources
        : defaultMemorySources(workspace, { includeSnapshots: settings.memoryIncludeSnapshots }),
      includeSnapshots: settings.memoryIncludeSnapshots,
      maxFileMB: settings.maxFileMB,
    }))
    memoryQueue = run.catch(() => {})
    return run
  }
  const syncMemoryFor = async (workspace) => {
    if (settings.memoryProject === '') return
    try {
      const result = await syncMemory(workspace)
      if (!result.unchanged) {
        info(`dsha-archive: 记忆已同步到 ${result.projectDir}（${result.files} 个文件，旧版 ${result.versions.length}）`)
      }
    } catch (error) {
      warn(`dsha-archive: 记忆同步失败：${messageOf(error)}`)
    }
  }

  const enqueue = (sid, task) => {
    const previous = queues.get(sid) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch((error) => warn(`dsha-archive: 提交失败：${messageOf(error)}`))
    queues.set(sid, tail)
    tail.then(() => {
      if (queues.get(sid) === tail) queues.delete(sid)
    }).catch(() => {})
    return tail
  }

  /**
   * turn/end 的同步快照：先把文件取走，再排队提交，避免下一轮写入混进旧轮。
   * @param {any} session 会话。
   * @param {any} event turn/end 事件。
   * @returns {void}
   */
  const handleTurnEnd = (session, event) => {
    const sid = sessionIdOf(session)
    if (sid === '') return
    const workspace = workspaceOf(session)
    if (isInsideOrEqual(workspace, settings.targetRoot)) {
      warn(`dsha-archive: 归档根位于工作区内（${settings.targetRoot}），已跳过本轮`)
      return
    }
    const state = stateFor(session)
    const sessionCreatedAt = Number(session?.header?.createdAt)
    const snapshot = takeCaptured(state)
    const rawTurn = Number(event?.data?.turn)
    if (Number.isFinite(rawTurn) && rawTurn > 0) {
      state.lastTurn = Math.max(state.lastTurn, Math.trunc(rawTurn))
    }
    const keepPath = keepFileOf(workspace, settings.keepMarker, sid)
    let kept = []
    try {
      if (existsSync(keepPath)) kept = readKeepFile(keepPath, workspace)
    } catch (error) {
      warn(`dsha-archive: 读取登记文件失败：${messageOf(error)}`)
    }
    const hasCapture = snapshot.files.length > 0 || kept.length > 0
    if (!hasCapture && settings.memoryProject === '' && !settings.scanWorkspace) return
    const turn = Number.isFinite(rawTurn) && rawTurn > 0
      ? Math.trunc(rawTurn)
      : (snapshot.turn ?? Math.max(1, state.lastTurn + 1))
    const cutoffMs = Date.now()
    const sinceMs = Number.isFinite(state.lastScanAt) ? state.lastScanAt : cutoffMs
    enqueue(sid, async () => {
      let merged = snapshot.files
      // nextKnown：本轮结束后“工作区仍存在的文件”集合；扫描被截断时保留旧集合，
      // 避免把没扫到的文件误判成删除。null 表示本轮没扫描，状态原样保留。
      let nextKnown = null
      // 水位回退依据（2026-12-04）：异常/截断/延迟文件都会让本轮不完整，不能直接把水位推到 cutoff。
      let scanFailed = false
      let scanTruncated = false
      // 0.1.1：扫描读到目录/文件错误时为 true，与 scanFailed 同样导致水位不推进。
      let scanIncomplete = false
      const deferredMtimes = []
      try {
        if (settings.scanWorkspace) {
          const scan = scanChangedFiles({
            workspace,
            sinceMs,
            cutoffMs,
            excludes: settings.excludes,
            maxFileMB: settings.maxFileMB,
            maxFiles: settings.scanMaxFiles,
            targetRoot: settings.targetRoot,
            maxErrors: settings.scanMaxErrors,
          })
          scanTruncated = scan.truncated === true
          if (scanTruncated) warn(`dsha-archive: 第 ${turn} 轮扫描达到上限，部分文件未收（scanned=${scan.scanned}），本轮水位不推进`)
          // 读取错误（readdir/lstat 失败）不得静默：warn 里带总数 + 前 3 条明细，水位不推进。
          if ((scan.errorCount ?? 0) > 0 || (scan.complete === false && !scanTruncated)) {
            scanIncomplete = true
            const sample = (scan.errors ?? []).slice(0, 3)
              .map((e) => `${e.op}:${e.path}:${e.code}`).join('; ')
            warn(`dsha-archive: 第 ${turn} 轮扫描不完整（errors=${scan.errorCount ?? 0}，scanned=${scan.scanned}）${sample === '' ? '' : `：${sample}`}，本轮水位不推进，下一轮重扫`)
          }
          if (scan.files.length > 0) {
            const seen = new Set(merged.map((f) => f.absPath))
            const scanned = []
            for (const item of scan.files) {
              if (seen.has(item.absPath)) continue
              try {
                if (!(await isStableFile(item.absPath, {
                  windowMs: settings.scanStableWindowMs,
                  waitMs: settings.scanStableWaitMs,
                }))) {
                  // 还在写：本轮不收，但记录 mtime 让水位回退到它之前，下一轮必须重扫到。
                  if (Number.isFinite(item.mtimeMs)) deferredMtimes.push(item.mtimeMs)
                  continue
                }
              } catch (error) {
                // 0.1.2：稳定性检查本身抛异常也算“本轮不完整”，必须回退水位，否则该文件可能永远漏档。
                scanIncomplete = true
                if (Number.isFinite(item.mtimeMs)) deferredMtimes.push(item.mtimeMs)
                warn(`dsha-archive: 第 ${turn} 轮稳定性检查异常（${item.relPath}）：${messageOf(error)}，本轮水位不推进`)
                continue
              }
              seen.add(item.absPath)
              scanned.push(item)
            }
            if (scanned.length > 0) {
              merged = [...merged, ...scanned]
              info(`dsha-archive: 第 ${turn} 轮扫描补收 ${scanned.length} 个文件（${scan.elapsedMs}ms，遍历 ${scan.scanned}）`)
            }
          }
          if (scan.complete !== false) {
            // 删除/重命名检测（仅完整扫描：有读取错误时 seen 缺项，会把没读到的文件误判为已删除）：上一轮记录过、这一轮不在工作区的路径，交给提交层记 missing。
            const knownMap = state.known || {}
            const deleted = Object.keys(knownMap).filter((rel) => !scan.seen.has(rel))
            if (deleted.length > 0) {
              const missingEntries = deleted.map((rel) => ({
                absPath: join(workspace, rel),
                relPath: rel,
                source: 'scan-missing',
              }))
              merged = [...merged, ...missingEntries]
              info(`dsha-archive: 第 ${turn} 轮发现 ${deleted.length} 个已删除/改名文件`)
            }
            nextKnown = Object.fromEntries(scan.seen)
          } else {
            nextKnown = { ...(state.known || {}), ...Object.fromEntries(scan.seen) }
          }
        }
      } catch (error) {
        scanFailed = true
        warn(`dsha-archive: 工作区扫描失败：${messageOf(error)}，本轮水位不推进`)
      }
      // 只有完整扫描才允许推进到 cutoff；否则回退，保证下一轮重扫到未收文件。
      const nextSince = settings.scanWorkspace
        ? nextWatermark({ sinceMs, cutoffMs, failed: scanFailed || scanIncomplete, truncated: scanTruncated, deferredMtimes })
        : cutoffMs
      try {
        const committed = await commitSnapshot({ sid, workspace, turn, files: merged, kept, keepPath, createdAt: sessionCreatedAt })
        if (!committed) {
          warn(`dsha-archive: 第 ${turn} 轮归档失败，水位保持 ${new Date(sinceMs).toISOString()}，下一轮重试`)
        } else if (scanIncomplete) {
          warn(`dsha-archive: 第 ${turn} 轮扫描不完整，水位保持 ${new Date(sinceMs).toISOString()}，下一轮重扫`)
        }
        if (shouldAdvanceWatermark({ scanIncomplete, committed })) {
        state.lastScanAt = nextSince
        if (nextKnown !== null) state.known = nextKnown
        writeScanState(sid, { lastScanAt: nextSince, known: state.known || {} }, settings.scanStateDir)
        if (nextSince !== cutoffMs) {
          info(`dsha-archive: 第 ${turn} 轮水位回退到 ${new Date(nextSince).toISOString()}（延迟 ${deferredMtimes.length}，截断 ${scanTruncated}，失败 ${scanFailed}，读取错误 ${scanIncomplete}）`)
        }
        }
      } finally {
        await syncMemoryFor(workspace)
      }
    })
  }

  /**
   * 提交一轮：合并登记文件 → 登记编号 → 复制/留版本 → 清单/日志。
   * @param {{sid: string, workspace: string, turn: number, files: object[], kept: string[], keepPath: string}} input 快照。
   * @returns {Promise<void>}
   */
  const commitSnapshot = async ({ sid, workspace, turn, files, kept, keepPath, createdAt }) => {
    const bucket = createCaptureState()
    bucket.turn = turn
    for (const file of files) bucket.files.set(file.relPath, file)
    if (kept.length > 0) {
      const merged = mergeKeepPaths(bucket, kept, {
        workspace,
        excludes: settings.excludes,
        targetRoot: settings.targetRoot,
      })
      if (merged.rejected.length > 0) {
        info(`dsha-archive: 登记项拒收 ${merged.rejected.length} 个（${merged.rejected.map((item) => item.reason).join(',')}）`)
      }
    }
    const captured = [...bucket.files.values()]
    if (captured.length === 0) {
      if (kept.length > 0) consumeKeepFile(keepPath, kept, workspace)
      return true
    }
    try {
      const registration = ensureRegistration({
        sessionId: sid,
        registryPath: settings.registryPath,
        targetRoot: settings.targetRoot,
        createdAt,
      })
      // 2026-12-04 起：目录名 = 会话创建时间 + 会话 ID；老会话沿用登记表里的旧目录名。
      const projectDir = join(settings.targetRoot, registration.dir)
      const result = await commitTurn({
        projectDir,
        sessionId: sid,
        turn,
        files: captured,
        turnDirs: settings.turnDirs,
        maxFileMB: settings.maxFileMB,
      })
      if (kept.length > 0) consumeKeepFile(keepPath, kept, workspace)
      if (result.skipped) {
        info(`dsha-archive: 第 ${turn} 轮已提交过，跳过（${projectDir}）`)
        return true
      }
      // 0.1.3：单文件读取/复制/stat 的瞬时错误不能当“本轮成功”，否则水位推进后不再重试。
      // 只对这些“可重试”原因判定失败；oversize/symlink/excluded 等策略性跳过仍算成功。
      const retryable = new Set(['stat-error', 'read-error', 'copy-error'])
      const retry = (result.skippedFiles ?? []).filter((item) => retryable.has(item.reason))
      info(
        `dsha-archive: 第 ${turn} 轮已归档到 ${projectDir}（${result.files} 个文件，${result.size}，`
        + `旧版 ${result.versions.length}，缺失 ${result.missing.length}，跳过 ${result.skippedFiles.length}）`,
      )
      if (retry.length > 0) {
        warn(`dsha-archive: 第 ${turn} 轮有 ${retry.length} 个文件读取/复制失败（${retry.slice(0, 3).map((item) => item.rel).join(',')}），水位保持，下一轮重试`)
        return false
      }
      return true
    } catch (error) {
      warn(`dsha-archive: 第 ${turn} 轮归档失败：${messageOf(error)}`)
      try {
        registerKeepPaths({
          workspace,
          marker: settings.keepMarker,
          sessionId: sid,
          paths: captured.map((file) => file.absPath),
        })
      } catch {
        // 重试登记失败只能放弃本轮，源文件仍在工作区。
      }
      return false
    }
  }

  const recordIntent = (target, actor, source) => {
    try {
      const session = actor?.agent?.session
      if (!acceptSession(session)) return
      const sid = sessionIdOf(session)
      if (sid === '') return
      const state = stateFor(session)
      ensureTurn(state, state.lastTurn + 1)
      noteFile(state, target?.displayPath, {
        workspace: workspaceOf(session),
        excludes: settings.excludes,
        targetRoot: settings.targetRoot,
        source,
      })
    } catch (error) {
      warn(`dsha-archive: 记录 ${source} 意图失败：${messageOf(error)}`)
    }
  }

  // 只旁路记录，绝不占据 fs 写入的决策槽。
  ctx.on('fs/write-intent', (target, actor, next) => {
    recordIntent(target, actor, 'write')
    return next()
  }, { prepend: true })

  ctx.on('fs/edit-intent', (target, actor, next) => {
    recordIntent(target, actor, 'edit')
    return next()
  }, { prepend: true })

  // 仅统计 bash 调用；不把 bash 输出当“都要收”的信号（§9）。
  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const session = exec?.agent?.session
      if (BASH_TOOL_NAMES.has(exec?.name) && acceptSession(session)) {
        noteBashCall(stateFor(session))
      }
    } catch {
      // 统计失败不影响工具执行。
    }
    return next()
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event || !acceptSession(session)) return
      if (event.type === 'turn/start') {
        openTurn(stateFor(session), event.data?.turn)
        return
      }
      if (event.type === 'turn/end') handleTurnEnd(session, event)
    } catch (error) {
      warn(`dsha-archive: 处理 ${event?.type ?? 'session'} 事件失败：${messageOf(error)}`)
    }
  })

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'dsha_keep',
      description: 'Register files produced by scripts for this conversation\'s DSHA archive. Registered files are mirrored to Download/DSHA at the end of the current turn, together with write/edit outputs.',
      parameters: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: 'Absolute paths, or paths relative to the session workspace.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session
        if (!session) return 'dsha_keep: 当前没有活动会话，未登记'
        const sid = sessionIdOf(session)
        if (sid === '') return 'dsha_keep: 无法确定会话 ID，未登记'
        const workspace = workspaceOf(session)
        const paths = Array.isArray(args?.paths) ? args.paths : []
        const result = registerKeepPaths({ workspace, marker: settings.keepMarker, sessionId: sid, paths })
        return `已登记 ${result.added} 个文件；当前待归档 ${result.total} 个（${result.file}）`
      },
    })), 'dsh-dsha-archive.keep-tool')
  }
}
