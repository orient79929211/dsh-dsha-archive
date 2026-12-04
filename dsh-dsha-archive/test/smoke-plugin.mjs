// test/smoke-plugin.mjs — 用假 ctx 驱动 index.mjs，验证钩子接线与提交队列。
//
// 这是集成冒烟，不属于 node:test 的纯函数单测；跑法：node test/smoke-plugin.mjs
// 需要 package 目录下存在 node_modules（加载宿主依赖）；不需要真实 DSH 进程。

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const root = await mkdtemp(join(tmpdir(), 'dsha-smoke-'))
const ws = join(root, 'ws')
const targetRoot = join(root, '项目编号')
const registryPath = join(root, 'dsha-projects.tsv')
await mkdir(ws, { recursive: true })
await mkdir(targetRoot, { recursive: true })

const listeners = new Map()
const logs = []
const tools = []

const ctx = {
  on(name, listener) {
    const list = listeners.get(name) ?? []
    list.push(listener)
    listeners.set(name, list)
    return () => {}
  },
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  logger() {
    return {
      info: (message) => logs.push(`info: ${message}`),
      warn: (message) => logs.push(`warn: ${message}`),
    }
  },
  tools: {
    register(definition) {
      tools.push(definition)
      return () => {}
    },
  },
}

function emit(name, ...args) {
  const list = listeners.get(name) ?? []
  return Promise.all(list.map((listener) => listener(...args)))
}

async function waitFor(check, timeoutMs = 3000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

const session = {
  id: 'session-smoke',
  header: { cwd: ws },
  ownEvents: () => [],
}

try {
  await apply(ctx, {
    targetRoot,
    registryPath,
    turnDirs: true,
    maxFileMB: 128,
    workspace: ws,
    memoryProject: '',
  })

  assert.ok(listeners.has('fs/write-intent'))
  assert.ok(listeners.has('fs/edit-intent'))
  assert.ok(listeners.has('session/event'))
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'dsha_keep')

  // 第 1 轮：turn/start → 写 a.md → turn/end
  await emit('session/event', session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
  const aMd = join(ws, 'notes/a.md')
  await mkdir(join(ws, 'notes'), { recursive: true })
  await writeFile(aMd, 'smoke v1\n', 'utf8')
  await emit('fs/write-intent', { displayPath: aMd }, { agent: { session } }, async () => undefined)
  await emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 2 })

  // 关键竞态：turn/end 之后立刻 turn/start 下一轮，旧轮必须只含旧轮文件。
  await emit('session/event', session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
  const pdf = join(ws, 'out/report.pdf')
  await mkdir(join(ws, 'out'), { recursive: true })
  await writeFile(pdf, '%PDF-1.4 smoke\n', 'utf8')
  const registered = await tools[0].execute({ paths: [pdf] }, { agent: { session } })
  assert.match(String(registered), /已登记 1 个文件/)
  await writeFile(aMd, 'smoke v2\n', 'utf8')
  await emit('fs/edit-intent', { displayPath: aMd }, { agent: { session } }, async () => undefined)
  await emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } }, seq: 4 })

  const project = join(targetRoot, '1')
  assert.equal(await waitFor(() => existsSync(join(project, 'turn-02/out/report.pdf'))), true, '登记产物未落盘')
  assert.equal(await readFile(join(project, 'turn-01/notes/a.md'), 'utf8'), 'smoke v1\n', '旧轮被下一轮内容污染')
  assert.equal(existsSync(join(project, 'turn-01/out/report.pdf')), false, '下一轮登记产物混进旧轮')
  assert.equal(await readFile(join(project, 'latest/notes/a.md'), 'utf8'), 'smoke v2\n')
  const registry = (await readFile(registryPath, 'utf8')).trim()
  assert.match(registry, /^session-smoke\t1\t/)
  const versions = await readFile(join(project, '_archive-log.txt'), 'utf8')
  assert.match(versions, /turn=02 .*versions=1/)

  // 子会话默认不单独建档
  const subagent = {
    id: 'session-sub',
    header: { cwd: ws, origin: 'subagent' },
    ownEvents: () => [],
  }
  await emit('session/event', subagent, { type: 'turn/start', data: { turn: 1 }, seq: 5 })
  await writeFile(join(ws, 'sub.md'), 'sub\n', 'utf8')
  await emit('fs/write-intent', { displayPath: join(ws, 'sub.md') }, { agent: { session: subagent } }, async () => undefined)
  await emit('session/event', subagent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 6 })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(existsSync(join(targetRoot, '2')), false, '子会话不应占用编号')

  assert.equal(logs.filter((line) => line.startsWith('warn:')).length, 0, `出现告警: ${logs.join('\n')}`)
  console.log('== 插件冒烟通过 ==')
  console.log(`项目目录: ${project}`)
  console.log(`登记表: ${registry}`)
  console.log(`工具: ${tools.map((tool) => tool.name).join(',')}`)
  console.log(`日志: ${logs.join(' | ')}`)
} finally {
  await rm(root, { recursive: true, force: true })
}
