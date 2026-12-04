# 测试报告：dsh-dsha-archive

- 时间：2026-10-29 08:10（Asia/Shanghai）
- 环境：Node v24.19.0 · DSH 0.2.1-rc.2 · 容器内 root
- 状态：**已于 2026-10-29 08:25 安装**（`plugin_manager install_bundle`，profile `web`；
  安装后实测见第 7 节）

---

## 1. 静态检查

```text
$ node --check index.mjs
$ for f in lib/*.mjs test/*.mjs; do node --check "$f"; done
all syntax ok

$ grep -Rn "fetch\|http" lib index.mjs
empty (ok)

$ node -e "yaml.parse('cordis.patch.yml')"
[{"insert":[{"id":"dsha-archive","name":"dsh-dsha-archive", ...}]}]
yaml ok
```

- 无网络相关导入，无 `child_process` / `execSync` / `sudo`。
- 删除操作审计：`lib/keep.mjs` 只 `unlinkSync` 登记文件（`<workspace>/.dsha-keep/<sid>.txt`，
  §3.6 明确要求“处理完删除”）；其余模块没有 `unlink` / `rm`。
- 写入点：`projectDir`（`targetRoot/<N>`）、`MANIFEST`、`SYNC-INFO`、`_archive-log`、
  登记表（`registryPath`）、登记文件（`keepMarker`）。源文件只读。

---

## 2. 单元测试（纯函数，不依赖 DSH 宿主）

```text
$ node --test "test/*.test.mjs"
ℹ tests 33
ℹ pass 33
ℹ fail 0
```

覆盖分组：

| 模块 | 覆盖点 |
|---|---|
| `paths` | 默认排除清单、目录段/glob/嵌套匹配、大小写、工作区相对化、工作区外取文件名、`..`/绝对路径/盘符拒绝、`/a/bc` 边界 |
| `registry` | 空表→1、已有 1–11→12、目录与登记表按数值合并、同会话复用、不同会话不撞号、重复行取最后、空会话拒绝、+08:00 时间、落盘只追加一行、目录编号计入分配 |
| `capture` | turn 开闭清空、缺 turn/start 兜底、排除与 DSHA 目录自身、工作区外 basename、同文件多次改写去重、keep 合并与拒收原因、take/clear |
| `keep` | 会话文件名清洗、相对路径解析、去重、只消费已归档行、空文件清理 |
| `commit` | turn-01/latest/日志/清单 + SHA 复核、重复提交幂等、改版留旧且不变不新增版本、删除只记 missing、超限/符号链接/目录/越界跳过、`turnDirs=false`、根目录保护、命名格式 |
| `manifest` | 清单哈希逐行复核（`hashFile`）、内部标记不进清单 |

---

## 3. 临时目录全流程模拟

```text
$ node test/simulate.mjs
== 模拟结果 ==
工作区: /tmp/fake-ws
归档根: /tmp/fake-dsha
项目: /tmp/fake-dsha/1
登记表: session-sim	1	2026-10-29 08:10
轮次: 1=2 文件, 2=1 文件/1 旧版, 3=1 缺失, 4=1 文件
清单文件数: 9
sha256sum -c: OK
目录树:
  MANIFEST.sha256
  SYNC-INFO.txt
  _archive-log.txt
  _versions/notes/a.md/20261029-081029-a.md     ← 旧内容
  latest/{data/b.csv, notes/a.md, out/report.pdf}
  turn-01/{data/b.csv, notes/a.md}
  turn-02/notes/a.md
  turn-03/                                      ← 删除轮：只记 missing
  turn-04/out/report.pdf
```

场景：写入 → 改版（旧版留存）→ 删除（不回收）→ `dsha-keep` 登记脚本产物 → 四轮提交；
`debug.log` 被排除规则挡住，未出现在归档里；清单用 `sha256sum -c` 校验通过。

---

## 4. 假 ctx 冒烟（index.mjs 接线）

```text
$ node test/smoke-plugin.mjs
== 插件冒烟通过 ==
项目目录: /tmp/dsha-smoke-.../项目编号/1
登记表: session-smoke	1	2026-10-29 08:10
工具: dsha_keep
日志: 第 1 轮已归档（1 文件） | 第 2 轮已归档（2 文件，旧版 1）
```

验证点：

- `fs/write-intent` / `fs/edit-intent` / `session/event` / `tools/pre-execute` 钩子都能挂上；
- `dsha_keep` 工具注册成功且能把产物并入本轮；
- **竞态**：`turn/end` 后立刻 `turn/start` 下一轮，`turn-01/` 仍只含第 1 轮文件，
  下一轮的登记产物没有混进旧轮；
- 子会话（`header.origin === 'subagent'`）不占编号；
- 全程无 warn 日志。

---

## 5. 验收清单（对照提示词 §7）

- [x] `node --check index.mjs` 与所有 `lib/*.mjs` 通过。
- [x] 单测覆盖：登记表分配（空表 / 已有 1–11 / 重复会话）、排除规则、改版留旧、删除不回收、超限跳过。
- [x] `/tmp/fake-ws` + `/tmp/fake-dsha` 模拟写入 → 改版 → 删除 → 提交，检查 `turn-01/`、`latest/`、`_versions/`、manifest。
- [x] 无网络请求；`grep -R "fetch\|http" lib index.mjs` 为空。
- [x] 代码审查：除 §3.6 要求的登记文件清理外，不删除 `targetRoot` 之外任何路径；不删工作区文件。
- [x] `README.md` 写清启用、停用、手动补一次、迁移历史。

---

## 6. 注意事项

- 安装后依赖解析依赖包内 `node_modules` 软链（指向宿主依赖）；README 已说明。
- 单测目录中 `simulate.mjs` / `smoke-plugin.mjs` 不是 `*.test.mjs`，不会被 `node --test`
  自动收集，需手动运行。

---

## 7. 安装后实测（2026-10-29 08:25–08:29）

1. 安装前用 `SIGTERM` 只停掉一个 `dsha-watch`（PID 4570，dest 为项目 11），
   确认进程退出，没有使用 `pkill`。
2. `plugin_manager install_bundle /root/DSH/dsh-dsha-archive` 返回
   `application: applied`、`warnings: []`；profile 加入 bundle 与 `link:` 依赖；
   `dsh --profile web --dump-config` 能看到 `id: dsha-archive` 与配置。
3. 安装后 `dsha_keep` 工具出现在工具列表，说明插件已激活（不是只写了配置）。
4. 首次归档实测：

```text
项目: /storage/emulated/0/Download/DSHA/项目编号/12
登记: session-6c010f4c-...  12  2026-10-29 08:29
turn-04: 22 个文件（21 个插件文件 + DSHA-插件安装验证.md）
latest:  22 个文件
清单:    45 行（turn-04 22 + latest 22 + _archive-log.txt 1）
sha256sum -c: all hashes OK
latest 与工作区逐文件比对: 0 处差异
keep 登记文件: 已消费并删除
日志: 2026-10-29 08:29:11 | turn=04 | files=22 | versions=0 | missing=- | skipped=-
```

5. 说明：本会话是新对话，登记表里 11 已属于另一个会话，因此插件按规则分配 12；
   项目 11 是旧 `dsha-watch` 的历史归档，不再自动追加。

---

## 2026-12-04 追加：0.1.1 / 0.1.2 测试记录

- 单元测试：`node --test test/*.test.mjs` → **67 passed / 0 failed**（含扫描错误、路径安全、水位闸门）
- 全流程模拟：`node test/simulate.mjs` → exit 0（turn-01..turn-04、latest、_versions、missing 全部符合预期）
- 扫描错误专项：注入 EACCES/ENAMETOOLONG → `errors` 记录、`complete=false`、水位不推进
- 恢复安全专项：绝对路径/`..` 拒绝；整轮遇符号链接拒绝；`--to` 不得在归档根内
- 0.1.2 新增：稳定性检查抛异常与归档提交失败都保留旧水位（`shouldAdvanceWatermark` 单测 4 条）
- 隔离启动：`DSH_HOME=/root/.dsh.verify` + `--port 0` → “插件加载完成：dsh-dsha-archive”，0 报错；真实归档指纹前后一致
