// test/watermark.test.mjs — 水位回退规则（2026-12-04 防漏档修复）
import test from 'node:test'
import assert from 'node:assert/strict'
import { nextWatermark } from '../lib/scan-state.mjs'

test('正常完整扫描：水位推进到 cutoff', () => {
  assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200 }), 200)
})

test('扫描异常：水位退回 since（整段重扫）', () => {
  assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, failed: true }), 100)
})

test('扫描截断：水位退回 since', () => {
  assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, truncated: true }), 100)
})

test('有延迟文件：水位回退到最早延迟文件 mtime 之前', () => {
  assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, deferredMtimes: [180, 150] }), 149)
})

test('水位不倒退：延迟文件早于 since 时仍取 since', () => {
  assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, deferredMtimes: [50] }), 100)
})
