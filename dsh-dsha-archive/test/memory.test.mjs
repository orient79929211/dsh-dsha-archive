import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { syncMemoryProject, workspaceKey } from '../lib/memory.mjs'
import { hashFile } from '../lib/manifest.mjs'

async function box() {
  const root = await mkdtemp(join('/tmp', 'dsha-memory-'))
  const home = join(root, '.dsh')
  const workspace = join(root, 'ws')
  const targetRoot = join(root, 'DSHA', '项目编号')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  await mkdir(targetRoot, { recursive: true })
  return { root, home, workspace, targetRoot, cleanup: () => rm(root, { recursive: true, force: true }) }
}

async function put(file, content) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, content, 'utf8')
}

function parseManifest(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => {
    const index = line.indexOf('  ')
    return { hash: line.slice(0, index), rel: line.slice(index + 2).replace(/^\.\//, '') }
  })
}

test('记忆同步到独立项目：global + 工作区投影 + 清单', async () => {
  const b = await box()
  try {
    await put(join(b.home, 'dsh-memoir.json'), '{"version":4,"memories":[]}\n')
    await put(join(b.home, 'dsh-memoir.settings.json'), '{"language":"zh"}\n')
    await put(join(b.workspace, 'PROJECT_MEMORY.md'), '# 项目记忆\n')
    const result = await syncMemoryProject({
      targetRoot: b.targetRoot,
      project: '【记忆】',
      workspace: b.workspace,
      home: b.home,
    })
    assert.equal(result.unchanged, false)
    assert.equal(result.files, 3)
    const project = join(b.targetRoot, '【记忆】')
    assert.equal(await readFile(join(project, 'latest/global/dsh-memoir.json'), 'utf8'), '{"version":4,"memories":[]}\n')
    assert.equal(await readFile(join(project, 'latest/global/dsh-memoir.settings.json'), 'utf8'), '{"language":"zh"}\n')
    assert.equal(
      await readFile(join(project, 'latest', 'workspaces', workspaceKey(b.workspace), 'PROJECT_MEMORY.md'), 'utf8'),
      '# 项目记忆\n',
    )
    const rows = parseManifest(await readFile(join(project, 'MANIFEST.sha256'), 'utf8'))
    assert.equal(rows.length, 4, '3 个 latest + 1 行日志')
    for (const row of rows) assert.equal(await hashFile(join(project, row.rel)), row.hash)
    assert.match(await readFile(join(project, 'SYNC-INFO.txt'), 'utf8'), /项目名: 【记忆】/)
    assert.match(await readFile(join(project, '_archive-log.txt'), 'utf8'), /memory=【记忆】/)
  } finally {
    await b.cleanup()
  }
})

test('记忆改版留旧；内容不变时不重复写版本', async () => {
  const b = await box()
  try {
    const file = join(b.home, 'dsh-memoir.json')
    await put(file, '{"v":1}\n')
    await syncMemoryProject({ targetRoot: b.targetRoot, project: '【记忆】', workspace: b.workspace, home: b.home })
    await put(file, '{"v":2}\n')
    const second = await syncMemoryProject({ targetRoot: b.targetRoot, project: '【记忆】', workspace: b.workspace, home: b.home })
    assert.equal(second.versions.length, 1)
    assert.match(second.versions[0], /^_versions\/global\/dsh-memoir\.json\/\d{8}-\d{6}-dsh-memoir\.json$/)
    assert.equal(await readFile(join(b.targetRoot, '【记忆】', second.versions[0]), 'utf8'), '{"v":1}\n')
    const third = await syncMemoryProject({ targetRoot: b.targetRoot, project: '【记忆】', workspace: b.workspace, home: b.home })
    assert.equal(third.unchanged, true)
    const versions = await readdir(join(b.targetRoot, '【记忆】', '_versions/global/dsh-memoir.json'))
    assert.equal(versions.length, 1)
  } finally {
    await b.cleanup()
  }
})

test('不递归归档根、超限/符号链接跳过', async () => {
  const b = await box()
  try {
    const insideTarget = join(b.targetRoot, '【记忆】', 'should-not-be-source.json')
    await put(insideTarget, '{"x":1}\n')
    const big = join(b.home, 'big.json')
    await writeFile(big, Buffer.alloc(4096, 1))
    const link = join(b.home, 'link.json')
    await symlink(join(b.home, 'dsh-memoir.json'), link)
    const result = await syncMemoryProject({
      targetRoot: b.targetRoot,
      project: '【记忆】',
      workspace: b.workspace,
      home: b.home,
      sources: [insideTarget, big, link],
      maxFileMB: 0.001,
    })
    assert.equal(result.files, 0)
    assert.ok(result.skipped.some((item) => item.reason === 'oversize'))
    assert.equal(existsSync(join(b.targetRoot, '【记忆】', 'latest/global/link.json')), false)
    assert.equal(existsSync(join(b.targetRoot, '【记忆】', 'latest/global/big.json')), false)
  } finally {
    await b.cleanup()
  }
})

test('可选递归快照目录', async () => {
  const b = await box()
  try {
    await put(join(b.home, 'dsh-memoir.json.snapshots', 'a', 'one.json'), '{"snap":1}\n')
    const result = await syncMemoryProject({
      targetRoot: b.targetRoot,
      project: '【记忆】',
      workspace: b.workspace,
      home: b.home,
      includeSnapshots: true,
    })
    assert.equal(result.files, 1)
    assert.equal(
      await readFile(join(b.targetRoot, '【记忆】', 'latest/global/dsh-memoir.json.snapshots/a/one.json'), 'utf8'),
      '{"snap":1}\n',
    )
  } finally {
    await b.cleanup()
  }
})
