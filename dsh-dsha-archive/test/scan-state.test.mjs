// test/scan-state.test.mjs — 扫描水位状态的读写（含 known 集合与路径清洗）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readScanState, writeScanState } from '../lib/scan-state.mjs'

test('水位与 known 集合可往返', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsha-state-'))
  writeScanState('session-1', { lastScanAt: 123, known: { 'a.txt': 3 } }, dir)
  const s = readScanState('session-1', dir)
  assert.equal(s.lastScanAt, 123)
  assert.deepEqual(s.known, { 'a.txt': 3 })
})

test('会话 ID 清洗后仍是合法文件名', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsha-state-'))
  writeScanState('a/../b', { lastScanAt: 1, known: {} }, dir)
  const s = readScanState('a/../b', dir)
  assert.equal(s.lastScanAt, 1)
})

test('旧格式（只有 lastScanAt）兼容，known 为空对象', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsha-state-'))
  writeScanState('old', { lastScanAt: 9, known: {} }, dir)
  const s = readScanState('old', dir)
  assert.deepEqual(s.known, {})
})
