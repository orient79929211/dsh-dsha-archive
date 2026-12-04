// test/commit-p0.test.mjs — P0 三个行为的单测（maxFileMB=0 / turn 去重 / 删除记 missing）
// 为什么单独成文件：这三条是 2026-12-04 新增语义，独立文件便于回滚与定位。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitTurn } from '../lib/commit.mjs'

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'dsha-p0-ws-'))
  return dir
}
function project() {
  return mkdtempSync(join(tmpdir(), 'dsha-p0-out-'))
}
function put(dir, rel, text) {
  const p = join(dir, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text, 'utf8')
  return p
}

test('maxFileMB=0 表示不限大小（小文件不应被跳过）', async () => {
  const ws = workspace(); const out = project()
  const p = put(ws, 'a.txt', 'hello')
  const r = await commitTurn({ projectDir: out, sessionId: 's', turn: 1, files: [{ absPath: p, relPath: 'a.txt' }], maxFileMB: 0 })
  assert.deepEqual(r.skippedFiles, [])
  assert.deepEqual(r.written, ['a.txt'])
})

test('maxFileMB 为负数时全部拒收（可解释语义）', async () => {
  const ws = workspace(); const out = project()
  const p = put(ws, 'a.txt', 'hello')
  const r = await commitTurn({ projectDir: out, sessionId: 's', turn: 1, files: [{ absPath: p, relPath: 'a.txt' }], maxFileMB: -1 })
  assert.equal(r.written.length, 0)
  assert.equal(r.skippedFiles[0].reason, 'oversize')
})

test('内容未变时第二轮不复制进 turn-02，但记录仍进入 files', async () => {
  const ws = workspace(); const out = project()
  const p = put(ws, 'a.txt', 'same')
  await commitTurn({ projectDir: out, sessionId: 's', turn: 1, files: [{ absPath: p, relPath: 'a.txt' }] })
  const r2 = await commitTurn({ projectDir: out, sessionId: 's', turn: 2, files: [{ absPath: p, relPath: 'a.txt' }] })
  assert.deepEqual(r2.written, [])
  assert.equal(existsSync(join(out, 'turn-02', 'a.txt')), false)
  const marker = JSON.parse(readFileSync(join(out, 'turn-02', '.dsha-turn.json'), 'utf8'))
  assert.deepEqual(marker.written, [])
})

test('内容变化时第二轮复制并保留旧版本', async () => {
  const ws = workspace(); const out = project()
  const p = put(ws, 'a.txt', 'v1')
  await commitTurn({ projectDir: out, sessionId: 's', turn: 1, files: [{ absPath: p, relPath: 'a.txt' }] })
  writeFileSync(p, 'v2', 'utf8')
  const r2 = await commitTurn({ projectDir: out, sessionId: 's', turn: 2, files: [{ absPath: p, relPath: 'a.txt' }] })
  assert.deepEqual(r2.written, ['a.txt'])
  assert.equal(r2.versions.length, 1)
  assert.equal(readFileSync(join(out, 'latest', 'a.txt'), 'utf8'), 'v2')
})

test('文件已不存在时记为 missing（删除/重命名可见）', async () => {
  const out = project()
  const r = await commitTurn({ projectDir: out, sessionId: 's', turn: 1, files: [{ absPath: join(out, 'nope.txt'), relPath: 'nope.txt' }] })
  assert.equal(r.missing.length, 1)
  assert.equal(r.missing[0].rel, 'nope.txt')
})
