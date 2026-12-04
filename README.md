# dsh-dsha-archive

**DSH 对话产物自动归档 / DSH Conversation Artifacts Archive**

每轮对话结束时，自动把工作区里发生变化的文件（含 bash / Python / pandoc / 下载工具产物）归档到 `项目编号/<时间>_session-<会话ID>/`，保留 `turn-XX` 历史、`latest` 与 `_versions`，并附带恢复与校验 CLI。


## 运行环境（实际验证）

本项目在 **DSHA（DSH 的 Android 客户端）** 上开发和验证，不是纯桌面 DSH：

| 项 | 实际值 |
|---|---|
| 宿主 | DSHA / dsh.android.client，Android 11+ |
| 运行层 | Ubuntu proot 容器，root（KernelSU/Su） |
| Node.js | v24.19.0 |
| DSH | 0.2.2-rc.1（插件要求 `>= 0.2.1-rc.2`） |
| 归档目标 | `/storage/emulated/0/Download/DSHA/项目编号/`（FUSE，大小写不敏感） |
| 状态目录 | `$DSH_HOME/dsha-archive-scan/` |
| 恢复 CLI | Python 3（容器内 `/root/dsh-bin/dsha-restore`，开源包内 `dsha-restore`） |

测试记录：67 个单元测试、`test/simulate.mjs` 全流程、隔离 DSH 启动、真实回合（turn-71/84）验收。

> DSHA 是 DSH 的 Android 客户端，所以路径前缀是 `DSHA`；在 PC/Linux 上把 `targetRoot` 改成任意可写目录即可，Windows 还需改默认路径（见“边界”）。

## 功能

- 每轮扫描工作区（不是只收 agent 主动写的文件）
- 扫描错误可见：读取失败/截断时不推进水位，下一轮重扫
- 历史版本：`turn-XX` + `latest` + `_versions`，只增不减（不自动清理）
- 删除/改名记为 `missing`，不毁归档
- 恢复工具 `dsha-restore`：list / file / turn / verify，带路径越界与符号链接防护
- 目录名：`<会话创建时间>_session-<会话ID>`，老数字目录兼容

## 安装

1. 把 `dsh-dsha-archive/` 放到 `$DSH_HOME/plugin-store/packages-all/`
2. 在 profile 的 `package.json` 加 `"dsh-dsha-archive": "link:<绝对路径>"`，`dsh.profile.bundles` 加 `"dsh-dsha-archive"`
3. 重启 DSH，日志出现 `插件加载完成：dsh-dsha-archive`

## 配置（profile cordis.patch.yml）

```yaml
- id: dsha-archive
  config:
    targetRoot: /storage/emulated/0/Download/DSHA/项目编号
    scanWorkspace: true
    scanMaxFiles: 20000
    maxFileMB: 128        # 0=不限，负数=全拒
```

## 恢复

```bash
dsha-restore list <项目|会话ID> <相对路径>
dsha-restore file <项目> <相对路径> --turn 12 --to /tmp/out
dsha-restore turn <项目> 12 --to /tmp/out
dsha-restore verify <项目>
```

## 边界

- 目标端 Android FUSE 大小写不敏感，同名仅大小写不同的文件会冲突
- 不自动清理历史（刻意取舍：宁可多占空间，不可少一份历史）
- 同一 targetRoot 不要让两个 DSH 实例并发提交
- 主要在 DSHA/Android proot root 验证；Windows 需改 `targetRoot` 默认值（`process.platform` 分支 + `%USERPROFILE%`）

## 测试

`node --test test/*.test.mjs`（67 个），`node test/simulate.mjs`，隔离 DSH 启动与真实回合验收。

## License

MIT
