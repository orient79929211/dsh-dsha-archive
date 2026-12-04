// test/watermark-gate.test.mjs — 0.1.2：只有“扫描完整 + 提交成功”才允许推进水位
import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldAdvanceWatermark } from '../lib/scan-state.mjs'

test('扫描完整且提交成功：允许推进', () => {
  assert.equal(shouldAdvanceWatermark({ scanIncomplete: false, committed: true }), true)
})

test('扫描不完整（含稳定性检查异常）：不推进', () => {
  assert.equal(shouldAdvanceWatermark({ scanIncomplete: true, committed: true }), false)
})

test('提交失败：不推进（即使扫描完整）', () => {
  assert.equal(shouldAdvanceWatermark({ scanIncomplete: false, committed: false }), false)
})

test('两者都失败：不推进', () => {
  assert.equal(shouldAdvanceWatermark({ scanIncomplete: true, committed: false }), false)
})
