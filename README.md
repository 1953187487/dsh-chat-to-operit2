# DSH ⇄ Operit2 双向聊天转换 / Two-way Chat Converter

作者：**鹙鸟** · 版本：v1.0.2

在 dsh-go 与 Operit2 之间双向转换聊天记录。
Convert chat history both ways between dsh-go and Operit2.

## v1.0.2 修复

- **修复往返转换 bug**：旧版每转一圈就给会话 ID 套一层 `session-dsh-<批次>-` 前缀，越套越长导致失败、步骤越来越多。现改为**稳定哈希 ID**（同一会话永远同一 ID），往返任意次数都不会累积。
- **重复导入不堆积**：稳定 ID 让同一归档反复导入只覆盖同一会话，不再新建重复会话。
- **全新 UI 布局**：标题区、方向切换、数据概览指标卡、会话列表、中文预览、执行步骤动画、终端日志，分区更清晰。
- 作者署名更新为「鹙鸟」。

## 功能 / Features

### DSH → Operit2
- 扫描本机所有会话，解压 `session.v4.jsonl.zstd`
- 提取用户消息与 AI 回复（自动过滤系统提示词）
- 面板勾选会话、预览中文对话
- 输出标准 `operit_chat_archive` v5 归档
- 稳定聊天 ID（同一会话恒定），避开 Operit2 删除墓碑冲突

### Operit2 → DSH
- 读取下载目录里的 Operit2 归档 JSON
- 转换成 DSH 的 `session.v4.jsonl.zstd` 会话文件
- 稳定会话 ID（前缀 `imp-`），重复导入覆盖而非堆积
- 重启引擎后即可在对话列表看到导入的会话

- 一键转换，带 4 步终端执行动画

## 用法 / Usage

打开输入框「加号」→ **转Operit2**，或「全部功能」里的面板。

**正向（DSH→Operit2）**
1. 勾选会话，点「转换成 Operit2」。
2. 文件生成到 `/sdcard/Download/DSH-Go/operit-chat-<时间>.json`。
3. 在 Operit2：**设置 → 数据 → 导入聊天 JSON**，选它。
4. 导入后打开该聊天，AI 才会带上记忆。

**反向（Operit2→DSH）**
1. 把 Operit2 导出的聊天归档 JSON 放到 `/sdcard/Download/DSH-Go/` 或 `/sdcard/Download/`。
2. 面板切到「Operit2→DSH」，选归档，点「导入为 DSH 会话」。
3. **重启引擎**，会话出现在对话列表。

## 归档格式 / Archive format

`operit_chat_archive` v5，符合 Operit2 `ChatHistoryManager` 校验：
`variants` 为空（base message 即 variant 0），每条消息时间戳唯一。

## 安装 / Install

dsh-go「设置 → 插件 → 插件市场」按包名安装；或 `dsh plugin --profile web add <目录>`。

## 许可 / License

MIT · 作者：鹙鸟
