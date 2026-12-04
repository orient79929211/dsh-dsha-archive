// lib/paths.mjs — 纯路径、相对化与排除规则。
//
// 不依赖 DSH 宿主，可在 node:test 里直接导入；index.mjs 与 test 共用同一份规则。

import { basename, isAbsolute, relative, sep } from 'node:path'

/**
 * 默认排除清单（§4）。目录项按路径段匹配，`*.log` 这类按文件名匹配。
 * @type {readonly string[]}
 */
export const DEFAULT_EXCLUDES = Object.freeze([
  '.git',
  'node_modules',
  '__pycache__',
  '.cache',
  '.venv',
  '.dsh',
  '.dsha-keep',
  '*.log',
  '*.tmp',
  '*.swp',
  '*.lock',
  '*.apk',
])

const GLOB_CHARS = /[*?]/

/**
 * 统一成正斜杠形式，便于跨平台比较与写入 manifest。
 * @param {unknown} value 任意路径片段。
 * @returns {string} 正斜杠路径（非字符串返回空串）。
 */
export function toPosix(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\\/g, '/')
}

/**
 * 是否含通配符（只支持 `*` 与 `?`）。
 * @param {string} value 规则或路径。
 * @returns {boolean} 是否含通配符。
 */
export function hasGlob(value) {
  return typeof value === 'string' && GLOB_CHARS.test(value)
}

/**
 * 把简单 glob 编译成锚定正则。
 * @param {string} pattern 仅含 `*`、`?` 的模式。
 * @returns {RegExp} 锚定正则。
 */
function globToRegExp(pattern) {
  let source = ''
  for (const ch of pattern) {
    if (ch === '*') source += '.*'
    else if (ch === '?') source += '.'
    else if ('\\^$.|+()[]{}'.includes(ch)) source += `\\${ch}`
    else source += ch
  }
  return new RegExp(`^${source}$`, 'u')
}

/**
 * 规整一条排除规则：去空白、去 `./` 前缀与尾部斜杠。
 * @param {unknown} rule 原始规则。
 * @returns {string} 规整后的规则，空规则返回空串。
 */
function normalizeRule(rule) {
  return toPosix(String(rule ?? ''))
    .trim()
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
}

/**
 * 计算相对路径被哪条排除规则命中。
 * @param {string} relPath 工作区相对路径（正斜杠）。
 * @param {readonly string[]} [excludes] 排除清单。
 * @returns {string|null} 命中的规则（形如 `exclude:node_modules`），未命中为 null。
 */
export function excludeReason(relPath, excludes = DEFAULT_EXCLUDES) {
  const rel = toPosix(relPath).replace(/^\.\//, '')
  if (!rel || rel === '.') return null
  const segments = rel.split('/').filter((segment) => segment !== '' && segment !== '.')
  for (const raw of Array.isArray(excludes) ? excludes : []) {
    const rule = normalizeRule(raw)
    if (!rule) continue
    if (rule.includes('/')) {
      // 带路径的规则：整条路径或它的祖先目录命中即排除。
      const matcher = hasGlob(rule) ? globToRegExp(rule) : null
      const ancestors = []
      for (let index = 1; index <= segments.length; index += 1) {
        ancestors.push(segments.slice(0, index).join('/'))
      }
      if (ancestors.some((candidate) => (matcher ? matcher.test(candidate) : candidate === rule))) {
        return `exclude:${rule}`
      }
      continue
    }
    const matcher = hasGlob(rule) ? globToRegExp(rule) : null
    if (segments.some((segment) => (matcher ? matcher.test(segment) : segment === rule))) {
      return `exclude:${rule}`
    }
  }
  return null
}

/**
 * 路径是否被排除。
 * @param {string} relPath 工作区相对路径。
 * @param {readonly string[]} [excludes] 排除清单。
 * @returns {boolean} 是否排除。
 */
export function isExcluded(relPath, excludes = DEFAULT_EXCLUDES) {
  return excludeReason(relPath, excludes) !== null
}

/**
 * 校验并规整一个“写入归档目录”的相对路径，拒绝绝对路径与 `..`。
 * @param {unknown} relPath 候选相对路径。
 * @returns {string|null} 安全的相对路径或 null。
 */
export function sanitizeRelPath(relPath) {
  if (typeof relPath !== 'string') return null
  const normalized = toPosix(relPath).trim().replace(/^\.\//, '')
  if (!normalized || normalized === '.') return null
  if (normalized.startsWith('/')) return null
  if (/^[A-Za-z]:\//.test(normalized)) return null
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return segments.join('/')
}

/**
 * 工作区内取相对路径，工作区外只取文件名（§3.2）。
 * @param {string} absPath 绝对路径。
 * @param {string} workspace 工作区根。
 * @returns {string} 相对路径或文件名。
 */
export function relativeToWorkspace(absPath, workspace) {
  const abs = toPosix(absPath)
  const root = toPosix(workspace)
  if (!abs || !root) return basename(abs || '')
  const rel = relative(root, abs)
  if (!rel || rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return basename(abs)
  }
  return toPosix(rel)
}

/**
 * 把 maxFileMB 配置换算成字节上限（2026-12-04 P0：统一 0 的语义）。
 * 为什么集中在这里：scan / commit / memory 三处原先各写一遍 `Math.max(0, …)`，
 * 而且对 0 的理解不一致（scan 当“不限”，commit/memory 当“全部超限”），
 * 统一成一个函数才不会再次漂移。
 * 语义：
 *   - 0        → 不限大小（返回 Infinity）；
 *   - 负数     → 不允许任何文件（返回 -1，任何 size ≥ 0 都 `> -1`，空文件也拒收）；
 *   - 正数     → 该 MB 数对应的字节；
 *   - 非数字/NaN/Infinity → 回落默认 128MB（坏配置不应悄悄变成“不限”）。
 * @param {unknown} maxFileMB 单文件大小上限（MB）。
 * @returns {number} 字节上限；判定超限用 `size > maxBytes`。
 * 副作用：无。
 */
export function maxBytesOf(maxFileMB) {
  const mb = typeof maxFileMB === 'number' && Number.isFinite(maxFileMB) ? maxFileMB : 128
  if (mb === 0) return Infinity
  if (mb < 0) return -1
  return mb * 1024 * 1024
}

/**
 * child 是否在 parent 内（含相等）。使用 path.relative，避免 `/a/bc` 误判为 `/a/b` 的子路径。
 * @param {string} parent 父路径。
 * @param {string} child 子路径。
 * @returns {boolean} 是否包含。
 */
export function isInsideOrEqual(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  if (!parent || !child) return false
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
