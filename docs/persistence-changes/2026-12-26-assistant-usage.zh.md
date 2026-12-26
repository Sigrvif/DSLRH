---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-assistant-usage

[English](2026-12-26-assistant-usage.md) | 中文

## 概述

为 `AssistantMessage` 增加可选的 `usage` token 计量字段，影响 `assistant/message` 的消息与 `session/title-llm-request` 的 messages 数组。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-assistant-usage
baseline: false
changes:
  - root: "event:assistant/message"
    previous: "2026-12-05-assistant-stream-optional"
    after: "30827cd7a7ba8120405be6661f856c3ae95565270737377356faafedb03ac594"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-03-retry-control-input"
    after: "1ba1484d53a0e68078c283e4b27b062383913358907a7ff37d1105d7fce76ffb"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

同版本，双向读取兼容。两个根均为可选数据：缺少 `usage` 的已有记录仍然有效并保持原有行为；较旧的读取器会忽略携带该字段的记录上的这个可选字段。Harness 只根据已经记录的 `assistant/message.usage` 顶层计量在内存中的模型历史上派生该字段，不改变事件写入方持久化的内容，因此本版本写出的日志保持原有线格式。新读取器保留历史语义，并从事件记录的计量派生该字段。

<a id="verification"></a>
## 验证

定向测试通过：packages/core/session（21 个文件，587 个测试）、packages/llm/llm-pi-ai（22 个文件，523 个测试）、packages/context/context-fold（9 个文件，95 个测试）以及 llm 包分组运行（69 个文件，1642 个测试）。聚合 `pnpm run typecheck` 5/5 通过；`pnpm run lint` 报告 0 警告、0 错误。

<a id="dev-note"></a>
## 开发备注

无。
