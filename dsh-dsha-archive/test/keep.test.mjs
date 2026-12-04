import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  consumeKeepFile,
  keepFileOf,
  parseKeepText,
  readKeepFile,
  registerKeepPaths,
  safeSessionFile,
} from '../lib/keep.mjs'

test('登记文件命名：会话 ID 清洗', () => {
  assert.equal(safeSessionFile('session-20645a04-016a'), 'session-20645a04-016a')
  assert.equal(safeSessionFile('a/b c'), 'a_b_c')
  assert.equal(safeSessionFile(''), 'unknown')
  assert.equal(
    keepFileOf('/root/DSH', '.dsha-keep', 'session-x'),
    '/root/DSH/.dsha-keep/session-x.txt',
  )
})

test('parseKeepText：相对路径按工作区解析、去重、跳过注释', () => {
  const paths = parseKeepText([
    '# 注释',
    'out/a.docx',
    '/root/DSH/out/b.pdf',
    '',
    'out/a.docx',
  ].join('\n'), '/root/DSH')
  assert.deepEqual(paths, ['/root/DSH/out/a.docx', '/root/DSH/out/b.pdf'])
})

test('登记 → 读取 → 只消费已归档的行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsha-keep-'))
  try {
    const workspace = join(root, 'ws')
    const marker = '.dsha-keep'
    const first = registerKeepPaths({
      workspace,
      marker,
      sessionId: 'session-k',
      paths: ['out/a.docx', join(workspace, 'out/b.pdf')],
    })
    assert.equal(first.added, 2)
    assert.equal(first.total, 2)
    const second = registerKeepPaths({
      workspace,
      marker,
      sessionId: 'session-k',
      paths: ['out/a.docx'],
    })
    assert.equal(second.added, 0, '重复登记不重复写')
    assert.equal(readKeepFile(first.file, workspace).length, 2)

    // 模拟提交后又登记了新文件：消费旧的两条，新的一条必须保留。
    await writeFile(first.file, `${await readFile(first.file, 'utf8')}${join(workspace, 'out/c.png')}\n`, 'utf8')
    const remaining = consumeKeepFile(first.file, [join(workspace, 'out/a.docx'), join(workspace, 'out/b.pdf')], workspace)
    assert.equal(remaining, 1)
    assert.deepEqual(readKeepFile(first.file, workspace), [join(workspace, 'out/c.png')])

    const empty = consumeKeepFile(first.file, [join(workspace, 'out/c.png')], workspace)
    assert.equal(empty, 0)
    assert.equal(readKeepFile(first.file, workspace).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
