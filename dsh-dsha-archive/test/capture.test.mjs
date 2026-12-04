import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  clearCaptured,
  createCaptureState,
  ensureTurn,
  mergeKeepPaths,
  noteBashCall,
  noteFile,
  openTurn,
  takeCaptured,
} from '../lib/capture.mjs'
import { DEFAULT_EXCLUDES } from '../lib/paths.mjs'

const workspace = '/root/DSH'

test('openTurn 开启新集合并清空上一轮', () => {
  const state = createCaptureState()
  openTurn(state, 2)
  noteFile(state, join(workspace, 'a.md'), { workspace })
  assert.equal(state.files.size, 1)
  openTurn(state, 3)
  assert.equal(state.turn, 3)
  assert.equal(state.files.size, 0)
})

test('ensureTurn 在缺 turn/start 时按 lastTurn+1 兜底', () => {
  const state = createCaptureState()
  assert.equal(ensureTurn(state, 0), 1)
  state.lastTurn = 4
  const next = createCaptureState()
  next.lastTurn = 4
  assert.equal(ensureTurn(next, 0), 5)
})

test('noteFile 只收工作区内、非排除、非 DSHA 目录的文件', () => {
  const state = createCaptureState()
  openTurn(state, 1)
  assert.equal(noteFile(state, join(workspace, 'notes/a.md'), { workspace }).accepted, true)
  assert.equal(noteFile(state, join(workspace, 'run.log'), { workspace }).reason, 'exclude:*.log')
  assert.equal(noteFile(state, join(workspace, '.git/config'), { workspace }).reason, 'exclude:.git')
  assert.equal(noteFile(state, join(workspace, 'node_modules/x/y.js'), { workspace }).reason, 'exclude:node_modules')
  assert.equal(
    noteFile(state, '/storage/emulated/0/Download/DSHA/项目编号/11/x.md', {
      workspace,
      targetRoot: '/storage/emulated/0/Download/DSHA/项目编号',
    }).reason,
    'target-root',
  )
  assert.equal(state.files.size, 1)
})

test('工作区外文件按文件名归档', () => {
  const state = createCaptureState()
  openTurn(state, 1)
  const result = noteFile(state, '/tmp/exports/report.pdf', { workspace })
  assert.equal(result.accepted, true)
  assert.equal(result.relPath, 'report.pdf')
})

test('同一文件多次改写只留一个条目，来源记为 mixed', () => {
  const state = createCaptureState()
  openTurn(state, 1)
  noteFile(state, join(workspace, 'a.md'), { workspace, source: 'write' })
  noteFile(state, join(workspace, 'a.md'), { workspace, source: 'edit' })
  assert.equal(state.files.size, 1)
  assert.equal([...state.files.values()][0].source, 'mixed')
})

test('mergeKeepPaths 合并登记并报告拒收原因', () => {
  const state = createCaptureState()
  openTurn(state, 1)
  const merged = mergeKeepPaths(state, [
    join(workspace, 'out/report.docx'),
    join(workspace, 'out/debug.log'),
  ], { workspace, excludes: DEFAULT_EXCLUDES })
  assert.equal(merged.accepted, 1)
  assert.equal(merged.rejected.length, 1)
  assert.equal(merged.rejected[0].reason, 'exclude:*.log')
  assert.equal(state.files.size, 1)
  assert.equal([...state.files.values()][0].source, 'keep')
})

test('takeCaptured 取走快照并清空；clearCaptured 只清理不返回', () => {
  const state = createCaptureState()
  openTurn(state, 7)
  noteFile(state, join(workspace, 'a.md'), { workspace })
  noteBashCall(state)
  const snapshot = takeCaptured(state)
  assert.equal(snapshot.turn, 7)
  assert.equal(snapshot.files.length, 1)
  assert.equal(state.files.size, 0)
  assert.equal(state.turn, undefined)
  openTurn(state, 8)
  noteFile(state, join(workspace, 'b.md'), { workspace })
  clearCaptured(state)
  assert.equal(state.files.size, 0)
  assert.equal(state.turn, undefined)
})
