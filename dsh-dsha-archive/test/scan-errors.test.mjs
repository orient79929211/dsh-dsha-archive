// test/scan-errors.test.mjs — 扫描完整性专项（0.1.1 P0-1）。
//
// 验证 lib/scan.mjs 的 errors / errorCount / complete 语义：
//   - 目录读取失败、文件 stat 失败都必须记入 errors 且 complete=false（不得静默跳过）；
//   - 正常扫描 complete=true、errors 为空；
//   - maxFiles 截断同样 complete=false；
//   - errors 明细受 maxErrors 限制但 errorCount 仍是真实总数；
//   - 一次真实的系统级失败（路径超长 ENAMETOOLONG，root 身份也会失败）。
// 为什么用注入：root 下 chmod 000 读不失败，没法靠权限稳定制造错误，
// 所以 scanChangedFiles 暴露了仅供测试的 fs 注入点；真实失败另有 ENAMETOOLONG 用例兜底。
// 临时目录均在 os.tmpdir() 下创建并在结束时清理。

import test from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanChangedFiles } from '../lib/scan.mjs'
import { nextWatermark } from '../lib/scan-state.mjs'

/** 建一个带两个子目录的临时工作区，返回根路径。 */
function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'dsha-scan-err-'))
  mkdirSync(join(root, 'good'))
  mkdirSync(join(root, 'bad'))
  writeFileSync(join(root, 'good', 'a.md'), 'a\n')
  writeFileSync(join(root, 'bad', 'hidden.md'), 'h\n')
  writeFileSync(join(root, 'top.md'), 't\n')
  return root
}

const base = (workspace) => ({ workspace, sinceMs: 0, cutoffMs: Date.now() + 10_000 })

test('正常扫描：complete=true，errors 为空', () => {
  const root = makeWorkspace()
  try {
    const scan = scanChangedFiles(base(root))
    assert.equal(scan.complete, true)
    assert.deepEqual(scan.errors, [])
    assert.equal(scan.errorCount, 0)
    assert.equal(scan.files.length, 3)
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('目录读取失败：记入 errors，complete=false，其余目录仍被扫描', () => {
  const root = makeWorkspace()
  try {
    const failing = {
      lstatSync,
      readdirSync(dir, opts) {
        if (dir === join(root, 'bad')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return readdirSync(dir, opts)
      },
    }
    const scan = scanChangedFiles({ ...base(root), fs: failing })
    assert.equal(scan.complete, false)
    assert.equal(scan.errorCount, 1)
    assert.deepEqual(scan.errors.map((e) => [e.op, e.path, e.code]), [['readdir', join(root, 'bad'), 'EACCES']])
    assert.match(scan.errors[0].message, /permission denied/)
    // 读得到的部分照常返回（不是整体放弃），但 bad/hidden.md 一定不在里面。
    assert.deepEqual(scan.files.map((f) => f.relPath).sort(), ['good/a.md', 'top.md'])
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('文件 stat 失败：记入 errors，complete=false', () => {
  const root = makeWorkspace()
  try {
    const failing = {
      readdirSync,
      lstatSync(path) {
        if (path === join(root, 'top.md')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
        return lstatSync(path)
      },
    }
    const scan = scanChangedFiles({ ...base(root), fs: failing })
    assert.equal(scan.complete, false)
    assert.deepEqual(scan.errors.map((e) => [e.op, e.code]), [['lstat', 'EIO']])
    assert.equal(scan.errors[0].path, join(root, 'top.md'))
    assert.ok(!scan.files.some((f) => f.relPath === 'top.md'))
    assert.ok(!scan.seen.has('top.md'), '没 stat 成功的文件不能进 seen，否则删除检测会误判')
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('错误明细受 maxErrors 限制，但 errorCount 是真实总数', () => {
  const root = makeWorkspace()
  try {
    const failing = {
      lstatSync,
      readdirSync(dir, opts) {
        if (dir !== root) throw Object.assign(new Error('boom'), { code: 'EIO' })
        return readdirSync(dir, opts)
      },
    }
    const scan = scanChangedFiles({ ...base(root), fs: failing, maxErrors: 1 })
    assert.equal(scan.errorCount, 2)
    assert.equal(scan.errors.length, 1)
    assert.equal(scan.complete, false)
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('maxFiles 截断：truncated=true 且 complete=false', () => {
  const root = makeWorkspace()
  try {
    const scan = scanChangedFiles({ ...base(root), maxFiles: 1 })
    assert.equal(scan.truncated, true)
    assert.equal(scan.complete, false)
    assert.equal(scan.errorCount, 0)
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('工作区路径无效：不算完整扫描', () => {
  const scan = scanChangedFiles({ workspace: '', sinceMs: 0, cutoffMs: 1 })
  assert.equal(scan.complete, false)
  assert.equal(scan.errors[0].op, 'workspace')
})

test('不存在的工作区根：readdir 失败被记录（真实 ENOENT，无注入）', () => {
  const scan = scanChangedFiles({ workspace: join(tmpdir(), 'dsha-no-such-dir-' + process.pid), sinceMs: 0, cutoffMs: 1 })
  assert.equal(scan.complete, false)
  assert.equal(scan.errors[0].op, 'readdir')
  assert.equal(scan.errors[0].code, 'ENOENT')
})

test('系统级错误码（ENAMETOOLONG）被如实记录，不降级为静默', () => {
  // 说明：root 身份下无法稳定制造真实的 EACCES/ENAMETOOLONG（chmod 000 对 root 无效；
  // 单层名字 200<255 合法，累计超 PATH_MAX 的条目又无法先创建出来）。
  // 因此这里通过注入 lstat 模拟系统级错误码，验证“错误码原样进 errors、complete=false”。
  const root = makeWorkspace()
  try {
    const scan = scanChangedFiles({
      ...base(root),
      fs: {
        readdirSync,
        lstatSync(path) {
          if (path.endsWith(join('good', 'a.md'))) {
            throw Object.assign(new Error('name too long'), { code: 'ENAMETOOLONG' })
          }
          return lstatSync(path)
        },
      },
    })
    assert.equal(scan.complete, false)
    assert.ok(scan.errors.some((e) => e.code === 'ENAMETOOLONG' && e.op === 'lstat'), JSON.stringify(scan.errors))
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})

test('与水位联动：complete=false 时 nextWatermark(failed) 不推进，complete=true 才推进', () => {
  const root = makeWorkspace()
  try {
    const failing = {
      lstatSync,
      readdirSync(dir, opts) {
        if (dir === join(root, 'bad')) throw Object.assign(new Error('x'), { code: 'EACCES' })
        return readdirSync(dir, opts)
      },
    }
    const bad = scanChangedFiles({ ...base(root), fs: failing })
    assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, failed: !bad.complete }), 100)
    const ok = scanChangedFiles(base(root))
    assert.equal(nextWatermark({ sinceMs: 100, cutoffMs: 200, failed: !ok.complete }), 200)
  } finally {
    spawnSync('rm', ['-rf', root])
  }
})
