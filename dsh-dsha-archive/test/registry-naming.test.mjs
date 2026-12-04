// test/registry-naming.test.mjs — 目录命名「会话创建时间 + 会话 ID」与旧数字兼容
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRegistry, projectStamp, ensureRegistration } from '../lib/registry.mjs'

test('projectStamp 用设备时区 +08:00', () => {
  assert.equal(projectStamp(0), '19700101-080000')
})

test('parseRegistry 读新格式（第二列是目录名）', () => {
  const entries = parseRegistry('session-a\t20261204-170816_session-a\t2026-12-04 17:08\n')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].dir, '20261204-170816_session-a')
  assert.equal(entries[0].legacy, false)
})

test('ensureRegistration 新会话生成「时间_会话ID」并复用', () => {
  const root = mkdtempSync(join(tmpdir(), 'reg-root-'))
  const reg = join(root, 'registry.tsv')
  const created = ensureRegistration({ sessionId: 'session-x', registryPath: reg, targetRoot: root, createdAt: 0 })
  assert.equal(created.dir, '19700101-080000_session-x')
  assert.equal(created.action, 'create')
  const again = ensureRegistration({ sessionId: 'session-x', registryPath: reg, targetRoot: root, createdAt: 0 })
  assert.equal(again.dir, created.dir)
  assert.equal(again.action, 'reuse')
  assert.equal(readFileSync(reg, 'utf8').trim().split('\n').length, 1)
})

test('老数字登记目录继续复用，不改名', () => {
  const root = mkdtempSync(join(tmpdir(), 'reg-root-'))
  mkdirSync(join(root, '44'))
  const reg = join(root, 'registry.tsv')
  writeFileSync(reg, 'session-old\t44\t2026-12-01 00:00\n')
  const r = ensureRegistration({ sessionId: 'session-old', registryPath: reg, targetRoot: root, createdAt: 0 })
  assert.equal(r.dir, '44')
  assert.equal(r.action, 'reuse')
})
