// test/simulate.mjs — 用临时目录模拟“写入 → 改版 → 删除 → 登记产物 → 提交”。
//
// 不依赖 DSH 宿主，只调用插件的 lib 层；跑法：node test/simulate.mjs
// 目标目录固定为 /tmp/fake-ws 与 /tmp/fake-dsha（脚本只清理这两个自己创建的目录）。

import assert from 'node:assert/strict'
import { rm, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createCaptureState, ensureTurn, mergeKeepPaths, noteFile, openTurn, takeCaptured } from '../lib/capture.mjs'
import { ensureRegistration } from '../lib/registry.mjs'
import { commitTurn } from '../lib/commit.mjs'
import { keepFileOf, readKeepFile, registerKeepPaths } from '../lib/keep.mjs'
import { DEFAULT_EXCLUDES } from '../lib/paths.mjs'

const WS = '/tmp/fake-ws'
const ROOT = '/tmp/fake-dsha'
const SESSION = 'session-sim'

// 只清理由本脚本固定使用的两个临时目录。
for (const target of [WS, ROOT]) {
  if (target !== '/tmp/fake-ws' && target !== '/tmp/fake-dsha') throw new Error(`拒绝清理 ${target}`)
  await rm(target, { recursive: true, force: true })
}
await mkdir(join(WS, 'notes'), { recursive: true })
await mkdir(join(WS, 'data'), { recursive: true })
await mkdir(join(WS, 'out'), { recursive: true })
await mkdir(ROOT, { recursive: true })

const registryPath = join(ROOT, 'dsha-projects.tsv')
const state = createCaptureState()

async function put(file, content) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, content, 'utf8')
  return { accepted: true, relPath: file }
}

let currentTurn = 1
openTurn(state, 1)

async function writeThroughTool(relative, content) {
  const abs = join(WS, relative)
  await put(abs, content)
  ensureTurn(state, currentTurn)
  const result = noteFile(state, abs, { workspace: WS, excludes: DEFAULT_EXCLUDES, source: 'write' })
  assert.equal(result.accepted, true, `${relative} 应被捕获: ${result.reason}`)
}

function beginTurn(turn) {
  currentTurn = turn
  openTurn(state, turn)
}

async function commit(turn, kept = []) {
  // 模拟 turn/end：同步取走本轮集合。
  const snapshot = takeCaptured(state)
  const bucket = createCaptureState()
  bucket.turn = turn
  for (const file of snapshot.files) bucket.files.set(file.relPath, file)
  if (kept.length > 0) mergeKeepPaths(bucket, kept, { workspace: WS, excludes: DEFAULT_EXCLUDES })
  return commitTurn({
    projectDir: PROJECT_DIR,
    sessionId: SESSION,
    turn,
    files: [...bucket.files.values()],
  })
}

// 2026-12-04：登记返回 { dir }，目录名是「会话创建时间_会话ID」；不再有 number。
const registration = ensureRegistration({ sessionId: SESSION, registryPath, targetRoot: ROOT })
const PROJECT_DIR = join(ROOT, registration.dir)

// —— 第 1 轮：写入两个文件 ——
await writeThroughTool('notes/a.md', 'alpha v1\n')
await writeThroughTool('data/b.csv', 'id,value\n1,10\n')
await put(join(WS, 'debug.log'), 'not archived\n')
const ignored = noteFile(state, join(WS, 'debug.log'), { workspace: WS, excludes: DEFAULT_EXCLUDES, source: 'write' })
assert.equal(ignored.accepted, false)
assert.equal(ignored.reason, 'exclude:*.log')
const turn1 = await commit(1)
assert.equal(turn1.files, 2)
assert.equal(turn1.versions.length, 0)

// —— 第 2 轮：改版 a.md，旧内容留 _versions ——
beginTurn(2)
await writeThroughTool('notes/a.md', 'alpha v2 — 改过了\n')
const turn2 = await commit(2)
assert.equal(turn2.files, 1)
assert.equal(turn2.versions.length, 1)

// —— 第 3 轮：删除 b.csv，镜像不回收 ——
beginTurn(3)
await writeThroughTool('data/b.csv', 'id,value\n1,10\n')
await unlink(join(WS, 'data/b.csv'))
const turn3 = await commit(3)
assert.equal(turn3.files, 0)
assert.equal(turn3.missing.length, 1)

// —— 第 4 轮：脚本产物经 .dsha-keep 登记 ——
beginTurn(4)
const pdf = join(WS, 'out/report.pdf')
await put(pdf, '%PDF-1.4 fake\n')
registerKeepPaths({ workspace: WS, marker: '.dsha-keep', sessionId: SESSION, paths: [pdf] })
const keepFile = keepFileOf(WS, '.dsha-keep', SESSION)
assert.deepEqual(readKeepFile(keepFile, WS), [pdf])
const turn4 = await commit(4, readKeepFile(keepFile, WS))
assert.equal(turn4.files, 1)
assert.ok(turn4.copies.some((copy) => copy.rel === 'out/report.pdf'))

const project = PROJECT_DIR

// —— 校验：目录结构、内容、版本、删除保留、清单 ——
const turn1Text = await readFile(join(project, 'turn-01/notes/a.md'), 'utf8')
const turn2Text = await readFile(join(project, 'turn-02/notes/a.md'), 'utf8')
assert.equal(turn1Text, 'alpha v1\n')
assert.equal(turn2Text, 'alpha v2 — 改过了\n')
assert.equal(await readFile(join(project, 'latest/notes/a.md'), 'utf8'), 'alpha v2 — 改过了\n')
assert.equal(await readFile(join(project, 'latest/data/b.csv'), 'utf8'), 'id,value\n1,10\n')
assert.equal(await readFile(join(project, turn2.versions[0]), 'utf8'), 'alpha v1\n')
assert.equal(await readFile(join(project, 'latest/out/report.pdf'), 'utf8'), '%PDF-1.4 fake\n')
await assert.rejects(readFile(join(project, 'latest/debug.log')), /ENOENT/)

const log = await readFile(join(project, '_archive-log.txt'), 'utf8')
assert.match(log, /turn=03 .*missing=data\/b\.csv/)

const check = spawnSync('sha256sum', ['-c', '--quiet', 'MANIFEST.sha256'], { cwd: project, encoding: 'utf8' })
assert.equal(check.status, 0, `sha256sum -c 失败: ${check.stderr}`)

async function tree(dir, prefix = '') {
  const lines = []
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : 1))
  for (const entry of entries) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      lines.push(`${prefix}${entry.name}/`)
      lines.push(...await tree(abs, `${prefix}  `))
    } else {
      const info = await readFile(abs)
      lines.push(`${prefix}${entry.name}  (${info.length}B)`)
    }
  }
  return lines
}

const manifest = (await readFile(join(project, 'MANIFEST.sha256'), 'utf8')).trim().split('\n')
console.log('== 模拟结果 ==')
console.log(`工作区: ${WS}`)
console.log(`归档根: ${ROOT}`)
console.log(`项目: ${project}`)
console.log(`登记表: ${(await readFile(registryPath, 'utf8')).trim()}`)
console.log(`轮次: 1=${turn1.files} 文件, 2=${turn2.files} 文件/${turn2.versions.length} 旧版, 3=${turn3.missing.length} 缺失, 4=${turn4.files} 文件`)
console.log(`清单文件数: ${manifest.length}`)
console.log('sha256sum -c: OK')
console.log('目录树:')
for (const line of await tree(project)) console.log(`  ${line}`)
