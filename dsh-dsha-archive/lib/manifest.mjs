// lib/manifest.mjs — SHA-256 清单、SYNC-INFO 与文件遍历（§3.3）。
//
// 清单格式与 `sha256sum` 一致（`<hex>  ./<相对路径>`），可直接
// `sha256sum -c MANIFEST.sha256` 校验。

import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { toPosix } from './paths.mjs'

export const MANIFEST_NAME = 'MANIFEST.sha256'
export const SYNC_INFO_NAME = 'SYNC-INFO.txt'
export const ARCHIVE_LOG_NAME = '_archive-log.txt'
// 内部标记不进清单：turn 幂等标记是插件自己的账本，不算交付文件。
const INTERNAL_NAMES = new Set([MANIFEST_NAME, SYNC_INFO_NAME, '.dsha-turn.json'])

/**
 * 流式计算一个文件的 SHA-256（大文件不整块读入内存）。
 * @param {string} absPath 绝对路径。
 * @returns {Promise<string>} 十六进制摘要。
 */
export async function hashFile(absPath) {
  const hash = createHash('sha256')
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(absPath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })
  return hash.digest('hex')
}

/**
 * 递归列出真实文件（不跟随符号链接，跳过清单/同步说明）。
 * @param {string} root 目录。
 * @returns {Array<{rel: string, abs: string, size: number}>} 按相对路径排序的文件。
 */
export function walkFiles(root) {
  const files = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        visit(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (INTERNAL_NAMES.has(entry.name)) continue
      let size = 0
      try {
        size = lstatSync(abs).size
      } catch {
        continue
      }
      files.push({ rel: toPosix(relative(root, abs)), abs, size })
    }
  }
  visit(root)
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0))
  return files
}

/**
 * 重算并写入 MANIFEST.sha256。
 * @param {string} root 项目目录。
 * @returns {Promise<{count: number, bytes: number}>} 文件数与总字节数。
 */
export async function writeManifest(root) {
  const files = walkFiles(root)
  const lines = []
  let bytes = 0
  for (const file of files) {
    lines.push(`${await hashFile(file.abs)}  ./${file.rel}`)
    bytes += file.size
  }
  writeFileSync(join(root, MANIFEST_NAME), lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
  return { count: lines.length, bytes }
}

/**
 * 设备时区（+08:00）的 `YYYY-MM-DD HH:MM:SS +0800`。
 * @param {Date} [date] 时间。
 * @returns {string} 格式化时间。
 */
export function formatDeviceTime(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  const iso = shifted.toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0800`
}

/**
 * 人类可读的大小。
 * @param {number} bytes 字节数。
 * @returns {string} 形如 `1.2K`。
 */
export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0'
  const units = ['B', 'K', 'M', 'G', 'T']
  let index = 0
  let size = value
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  const rounded = size >= 10 || index === 0 ? Math.round(size) : Math.round(size * 10) / 10
  return `${rounded}${units[index]}`
}

/**
 * 生成 SYNC-INFO.txt 内容。
 * @param {{sessionId: string, project: number|string, targetDir: string, count: number, bytes: number, now?: Date, turn?: number}} input 信息。
 * @returns {string} 文本。
 */
export function formatSyncInfo({ sessionId, project, targetDir, count, bytes, now = new Date(), turn }) {
  const lines = [
    `同步时间: ${formatDeviceTime(now)}`,
    `会话 ID: ${sessionId}`,
    `项目名: ${project}`,
    `目标目录: ${targetDir}`,
    `文件数: ${count}`,
    `总大小: ${formatBytes(bytes)}`,
  ]
  if (Number.isFinite(Number(turn))) lines.push(`最近轮次: turn-${String(Number(turn)).padStart(2, '0')}`)
  lines.push('说明: 由 dsh-dsha-archive 按轮次增量归档；改版留旧、删除不回收。')
  return `${lines.join('\n')}\n`
}
