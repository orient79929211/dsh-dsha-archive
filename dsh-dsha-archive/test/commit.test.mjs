import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { commitTurn, readTurnMarker, turnDirName, versionStamp } from '../lib/commit.mjs'
import { hashFile } from '../lib/manifest.mjs'

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), 'dsha-commit-'))
  return {
    root,
    ws: join(root, 'ws'),
    project: join(root, 'dsha', '12'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

async function put(file, content) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content, 'utf8')
}

function parseManifest(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => {
    const index = line.indexOf('  ')
    return { hash: line.slice(0, index), rel: line.slice(index + 2).replace(/^\.\//, '') }
  })
}

test('提交一轮：turn-XX / latest / 日志 / 清单并可通过 sha256 复核', async () => {
  const box = await sandbox()
  try {
    await put(join(box.ws, 'notes/a.md'), 'hello v1\n')
    await put(join(box.ws, 'data/b.csv'), 'x,y\n1,2\n')
    const files = [
      { absPath: join(box.ws, 'notes/a.md'), relPath: 'notes/a.md', source: 'write' },
      { absPath: join(box.ws, 'data/b.csv'), relPath: 'data/b.csv', source: 'write' },
    ]
    const result = await commitTurn({ projectDir: box.project, sessionId: 'session-t', turn: 1, files })
    assert.equal(result.skipped, false)
    assert.equal(result.files, 2)
    assert.equal(result.versions.length, 0)
    assert.equal(await readFile(join(box.project, 'turn-01/notes/a.md'), 'utf8'), 'hello v1\n')
    assert.equal(await readFile(join(box.project, 'latest/notes/a.md'), 'utf8'), 'hello v1\n')
    assert.equal(await readFile(join(box.project, 'latest/data/b.csv'), 'utf8'), 'x,y\n1,2\n')

    const manifestText = await readFile(join(box.project, 'MANIFEST.sha256'), 'utf8')
    const rows = parseManifest(manifestText)
    assert.equal(rows.length, 5, '日志 + latest 2 个 + turn-01 2 个')
    const rels = rows.map((row) => row.rel)
    assert.ok(rels.includes('_archive-log.txt'))
    assert.ok(rels.includes('latest/notes/a.md'))
    assert.ok(rels.includes('turn-01/notes/a.md'))
    for (const row of rows) {
      assert.equal(await hashFile(join(box.project, row.rel)), row.hash, `清单哈希不一致：${row.rel}`)
    }

    const syncInfo = await readFile(join(box.project, 'SYNC-INFO.txt'), 'utf8')
    assert.match(syncInfo, /项目名: 12/)
    assert.match(syncInfo, /文件数: 5/)
    assert.match(syncInfo, /最近轮次: turn-01/)
    const log = await readFile(join(box.project, '_archive-log.txt'), 'utf8')
    assert.match(log, /session=session-t \| turn=01 \| files=2/)
    const marker = readTurnMarker(join(box.project, 'turn-01/.dsha-turn.json'))
    assert.equal(marker.sessionId, 'session-t')
    assert.equal(marker.turn, 1)
  } finally {
    await box.cleanup()
  }
})

test('重复提交同一轮幂等：跳过且日志不重复', async () => {
  const box = await sandbox()
  try {
    await put(join(box.ws, 'a.md'), 'v1\n')
    const files = [{ absPath: join(box.ws, 'a.md'), relPath: 'a.md', source: 'write' }]
    await commitTurn({ projectDir: box.project, sessionId: 'session-i', turn: 1, files })
    const before = await readFile(join(box.project, 'MANIFEST.sha256'), 'utf8')
    const again = await commitTurn({ projectDir: box.project, sessionId: 'session-i', turn: 1, files })
    assert.equal(again.skipped, true)
    assert.equal(again.reason, 'already-committed')
    assert.equal(await readFile(join(box.project, 'MANIFEST.sha256'), 'utf8'), before)
    const log = await readFile(join(box.project, '_archive-log.txt'), 'utf8')
    assert.equal(log.trim().split('\n').length, 1)
  } finally {
    await box.cleanup()
  }
})

test('改版留旧：旧内容进 _versions，内容不变则不新增版本', async () => {
  const box = await sandbox()
  try {
    const file = join(box.ws, 'notes/a.md')
    await put(file, 'v1\n')
    await commitTurn({
      projectDir: box.project,
      sessionId: 'session-v',
      turn: 1,
      files: [{ absPath: file, relPath: 'notes/a.md', source: 'write' }],
    })
    await put(file, 'v2\n')
    const second = await commitTurn({
      projectDir: box.project,
      sessionId: 'session-v',
      turn: 2,
      files: [{ absPath: file, relPath: 'notes/a.md', source: 'edit' }],
    })
    assert.equal(second.versions.length, 1)
    assert.match(second.versions[0], /^_versions\/notes\/a\.md\/\d{8}-\d{6}-a\.md$/)
    assert.equal(await readFile(join(box.project, second.versions[0]), 'utf8'), 'v1\n')
    assert.equal(await readFile(join(box.project, 'latest/notes/a.md'), 'utf8'), 'v2\n')
    assert.equal(await readFile(join(box.project, 'turn-02/notes/a.md'), 'utf8'), 'v2\n')

    const third = await commitTurn({
      projectDir: box.project,
      sessionId: 'session-v',
      turn: 3,
      files: [{ absPath: file, relPath: 'notes/a.md', source: 'edit' }],
    })
    assert.equal(third.versions.length, 0, '内容未变不应产生新版本')
    const versionsDir = await readdir(join(box.project, '_versions/notes/a.md'))
    assert.equal(versionsDir.length, 1)
  } finally {
    await box.cleanup()
  }
})

test('删除不回收：源文件消失只记 missing，latest 保留', async () => {
  const box = await sandbox()
  try {
    const file = join(box.ws, 'data/b.csv')
    await put(file, 'keep me\n')
    await commitTurn({
      projectDir: box.project,
      sessionId: 'session-d',
      turn: 1,
      files: [{ absPath: file, relPath: 'data/b.csv', source: 'write' }],
    })
    await unlink(file)
    const result = await commitTurn({
      projectDir: box.project,
      sessionId: 'session-d',
      turn: 2,
      files: [{ absPath: file, relPath: 'data/b.csv', source: 'write' }],
    })
    assert.equal(result.files, 0)
    assert.equal(result.missing.length, 1)
    assert.equal(await readFile(join(box.project, 'latest/data/b.csv'), 'utf8'), 'keep me\n')
    const log = await readFile(join(box.project, '_archive-log.txt'), 'utf8')
    assert.match(log, /turn=02 .*missing=data\/b\.csv/)
  } finally {
    await box.cleanup()
  }
})

test('超限、符号链接、目录、越界路径都跳过复制并记录', async () => {
  const box = await sandbox()
  try {
    const big = join(box.ws, 'big.bin')
    await mkdir(box.ws, { recursive: true })
    await writeFile(big, Buffer.alloc(2048, 1))
    const target = join(box.ws, 'real.txt')
    await put(target, 'real\n')
    const link = join(box.ws, 'link.txt')
    await symlink(target, link)
    const dir = join(box.ws, 'somedir')
    await mkdir(dir)
    const result = await commitTurn({
      projectDir: box.project,
      sessionId: 'session-s',
      turn: 1,
      maxFileMB: 0.001,
      files: [
        { absPath: big, relPath: 'big.bin' },
        { absPath: link, relPath: 'link.txt' },
        { absPath: dir, relPath: 'somedir' },
        { absPath: target, relPath: '../evil.txt' },
      ],
      turnDirs: false,
    })
    assert.equal(result.files, 0)
    const reasons = result.skippedFiles.map((item) => item.reason).sort()
    assert.deepEqual(reasons, ['invalid-path', 'not-file', 'oversize', 'symlink'])
    const log = await readFile(join(box.project, '_archive-log.txt'), 'utf8')
    assert.ok(log.includes('big.bin'))
  } finally {
    await box.cleanup()
  }
})

test('turnDirs=false 时只维护 latest 与 _versions', async () => {
  const box = await sandbox()
  try {
    const file = join(box.ws, 'a.md')
    await put(file, 'x\n')
    await commitTurn({
      projectDir: box.project,
      sessionId: 'session-n',
      turn: 1,
      turnDirs: false,
      files: [{ absPath: file, relPath: 'a.md' }],
    })
    const top = await readdir(box.project)
    assert.equal(top.includes('turn-01'), false)
    assert.ok(top.includes('latest'))
    assert.equal(await readFile(join(box.project, 'latest/a.md'), 'utf8'), 'x\n')
    const rows = parseManifest(await readFile(join(box.project, 'MANIFEST.sha256'), 'utf8'))
    assert.deepEqual(rows.map((row) => row.rel).sort(), ['_archive-log.txt', 'latest/a.md'])
  } finally {
    await box.cleanup()
  }
})

test('项目目录必须是绝对路径且不能是 /', async () => {
  await assert.rejects(
    commitTurn({ projectDir: '/', sessionId: 's', turn: 1, files: [] }),
    /projectDir/,
  )
  await assert.rejects(
    commitTurn({ projectDir: 'relative/dir', sessionId: 's', turn: 1, files: [] }),
    /projectDir/,
  )
})

test('turnDirName 与 versionStamp 格式', () => {
  assert.equal(turnDirName(1), 'turn-01')
  assert.equal(turnDirName(12), 'turn-12')
  assert.equal(turnDirName(100), 'turn-100')
  assert.match(versionStamp(new Date('2026-10-29T00:00:00Z')), /^20261029-080000$/)
  assert.match(versionStamp(), /^\d{8}-\d{6}$/)
})
