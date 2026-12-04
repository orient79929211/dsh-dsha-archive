import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  DEFAULT_EXCLUDES,
  excludeReason,
  hasGlob,
  isExcluded,
  isInsideOrEqual,
  relativeToWorkspace,
  sanitizeRelPath,
  toPosix,
} from '../lib/paths.mjs'

test('默认排除清单覆盖 §4', () => {
  for (const rule of ['.git', 'node_modules', '__pycache__', '.cache', '.venv', '.dsh', '*.log', '*.tmp', '*.swp', '*.lock', '*.apk']) {
    assert.ok(DEFAULT_EXCLUDES.includes(rule), `缺少默认规则 ${rule}`)
  }
})

test('排除规则：目录段、文件名 glob、嵌套路径', () => {
  assert.equal(excludeReason('.git/config'), 'exclude:.git')
  assert.equal(excludeReason('node_modules/foo/index.js'), 'exclude:node_modules')
  assert.equal(excludeReason('src/__pycache__/a.pyc'), 'exclude:__pycache__')
  assert.equal(excludeReason('notes.log'), 'exclude:*.log')
  assert.equal(excludeReason('deep/nested/app.log'), 'exclude:*.log')
  assert.equal(excludeReason('deep/nested/app.LOG'), null, '大小写敏感')
  assert.equal(excludeReason('app.logx'), null)
  assert.equal(excludeReason('src/app.js'), null)
  assert.equal(isExcluded('build/out/x.bin', ['build/out']), true)
  assert.equal(isExcluded('build/out2/x.bin', ['build/out']), false)
  assert.equal(isExcluded('a/b/c.txt', ['a/*/c.txt']), true)
  assert.equal(hasGlob('*.log'), true)
  assert.equal(hasGlob('plain'), false)
})

test('工作区外只取文件名', () => {
  assert.equal(relativeToWorkspace('/root/DSH/a/b.txt', '/root/DSH'), 'a/b.txt')
  assert.equal(relativeToWorkspace('/tmp/other/c.txt', '/root/DSH'), 'c.txt')
  assert.equal(relativeToWorkspace('/root/DSH', '/root/DSH'), 'DSH')
  assert.equal(toPosix('a\\b\\c.txt'), 'a/b/c.txt')
})

test('sanitizeRelPath 拒绝越界路径', () => {
  assert.equal(sanitizeRelPath('a/b.txt'), 'a/b.txt')
  assert.equal(sanitizeRelPath('./a/b.txt'), 'a/b.txt')
  assert.equal(sanitizeRelPath('../evil.txt'), null)
  assert.equal(sanitizeRelPath('a/../../evil.txt'), null)
  assert.equal(sanitizeRelPath('/etc/passwd'), null)
  assert.equal(sanitizeRelPath('C:/windows/x'), null)
  assert.equal(sanitizeRelPath(''), null)
  assert.equal(sanitizeRelPath('a//b'), null)
  assert.equal(sanitizeRelPath('a\\..\\b'), null)
})

test('isInsideOrEqual 不把 /a/bc 当成 /a/b 的子路径', () => {
  assert.equal(isInsideOrEqual('/a/b', '/a/b/c'), true)
  assert.equal(isInsideOrEqual('/a/b', '/a/b'), true)
  assert.equal(isInsideOrEqual('/a/b', '/a/bc'), false)
  assert.equal(isInsideOrEqual('/a/b', '/a'), false)
  assert.equal(isInsideOrEqual('/a/b', join('/a/b', '..', 'x')), false)
})
