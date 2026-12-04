import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  allocateNumber,
  ensureRegistration,
  findEntry,
  formatProjectTime,
  numericDirNumbers,
  parseRegistry,
  planRegistration,
  usedNumbers,
} from '../lib/registry.mjs'

test('解析登记表：跳过空行、注释与坏行', () => {
  const text = [
    '# 注释',
    '',
    'session-a\t1\t2026-10-29 05:26',
    'bad-line',
    'session-b\tnot-a-number\t2026-10-29 05:27',
    'session-c\t11\t2026-10-29 05:28',
  ].join('\n')
  const entries = parseRegistry(text)
  // 2026-12-04 新格式：第二列不是数字时按“目录名”接受，因此 session-b 那行也合法。
  assert.equal(entries.length, 3)
  assert.deepEqual(entries.map((entry) => [entry.sessionId, entry.dir]), [
    ['session-a', '1'],
    ['session-b', 'not-a-number'],
    ['session-c', '11'],
  ])
  assert.equal(entries[2].line, 6)
})

test('编号分配：空表从 1 开始，已有 1–11 得 12', () => {
  assert.equal(allocateNumber([]), 1)
  assert.equal(allocateNumber([1, 2, 3, 10, 11]), 12)
  assert.equal(allocateNumber([9]), 10)
})

test('目录/登记编号按数值合并，不按字符串', () => {
  assert.deepEqual(numericDirNumbers(['1', '10', '2', '3', 'x', '011']), [1, 2, 3, 10, 11])
  const entries = parseRegistry('session-a\t9\t2026-10-29 00:00\n')
  assert.deepEqual(usedNumbers(entries, [1, 10, 11]), [1, 9, 10, 11])
  assert.equal(allocateNumber(usedNumbers(entries, [1, 10, 11])), 12)
})

test('同一会话复用编号，不重复登记', () => {
  const text = 'session-a\t3\t2026-10-29 00:00\nsession-b\t4\t2026-10-29 00:01\n'
  const plan = planRegistration({ sessionId: 'session-a', text, dirNumbers: [5] })
  assert.equal(plan.action, 'reuse')
  assert.equal(plan.number, 3)
  assert.equal(findEntry(parseRegistry(text), 'session-a')?.number, 3)
})

test('新会话取 max+1，同编号不会被两个会话共用', () => {
  const text = 'session-a\t3\t2026-10-29 00:00\nsession-b\t11\t2026-10-29 00:01\n'
  const plan = planRegistration({ sessionId: 'session-c', text, dirNumbers: [12] })
  assert.equal(plan.action, 'create')
  assert.equal(plan.number, 13)
})

test('重复会话行：取最后一条（人工修正优先）', () => {
  const text = 'session-a\t3\t2026-10-29 00:00\nsession-a\t7\t2026-10-29 00:01\n'
  assert.equal(findEntry(parseRegistry(text), 'session-a')?.number, 7)
})

test('空 sessionId 拒绝', () => {
  assert.throws(() => planRegistration({ sessionId: '', text: '' }), /sessionId/)
  assert.throws(() => planRegistration({ sessionId: '   ', text: '' }), /sessionId/)
})

test('formatProjectTime 使用 +08:00', () => {
  const value = formatProjectTime(new Date('2026-10-29T00:00:00.000Z'))
  assert.equal(value, '2026-10-29 08:00')
})

test('ensureRegistration 落盘：只追加一行，第二次复用同名目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsha-reg-'))
  try {
    const registryPath = join(root, 'dsha-projects.tsv')
    const targetRoot = join(root, '项目编号')
    const first = ensureRegistration({ sessionId: 'session-x', registryPath, targetRoot, createdAt: 0 })
    assert.equal(first.created, true)
    assert.match(first.dir, /^19700101-080000_session-x$/)
    const second = ensureRegistration({ sessionId: 'session-x', registryPath, targetRoot, createdAt: 0 })
    assert.equal(second.dir, first.dir)
    assert.equal(second.action, 'reuse')
    const lines = (await readFile(registryPath, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^session-x\t19700101-080000_session-x\t\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('未登记但磁盘已有同名目录：认领而不新建', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsha-reg-dir-'))
  try {
    const registryPath = join(root, 'dsha-projects.tsv')
    const targetRoot = join(root, '项目编号')
    const { mkdir } = await import('node:fs/promises')
    const name = '20261204-170816_session-session-new'
    await mkdir(join(targetRoot, name), { recursive: true })
    const result = ensureRegistration({ sessionId: 'session-new', registryPath, targetRoot, createdAt: 0 })
    assert.equal(result.dir, name)
    assert.equal(result.action, 'reuse')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
