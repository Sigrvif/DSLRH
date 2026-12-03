---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-03-retry-control-input

[English](2026-12-03-retry-control-input.md) | 中文

## 概述

新增 `retry` 消息来源类型。手动继续（Continue generating 操作）会记录一条空的用户消息，其来源标记为 retry，因此 user/message、developer/message、agent/inbox/spliced 与 session/title-llm-request 的来源联合类型都新增了这一变体。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-retry-control-input
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-22-workflow-stage"
    after: "c6943ab50e1028baab5f9b7af0433d2cbb64f1813584aa9b1559d9e36a15d29e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-22-workflow-stage"
    after: "c2e7e91e801c4e0c728fa9d092fe960d7be6d8abfe1b7be5f087b2e044ce96b0"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-22-workflow-stage"
    after: "2af7846440f57f3e625b921d4d2e0f360ed0de05143606d6f3bc3e030509980d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-22-workflow-stage"
    after: "2517045fbd83b485db8f80985635b9aeb1730ef69c30f6a6a42f4bb77349796f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

retry 来源是现有空用户消息表示上的生产方元数据；agent-loop 准入、模型历史推导与 SDK 提示行为均未改变。2.4.38 构建读取 2.4.39 写入的日志时，只把用户消息来源校验为带有非空字符串 kind 的对象，因此会保留该记录并把这条消息当作普通的空用户消息准入；它可能显示一个空的上下文行。2.4.39 读取旧日志不受影响，因为更早的记录不携带该类型。事件判别字段、必填字段与 Session 格式版本均未改变，也没有引入新的必填事件。

<a id="verification"></a>
## 验证

pnpm vitest run packages/api/session-controller：50 个文件，1116 个测试通过。packages/client/ui-chat：56 个文件，950 个测试通过。packages/client/ui-conversation：56 个文件，936 个测试通过。重新生成的持久化目录与当前源码一致，verify-persistence-changes 在本记录下通过。

<a id="dev-note"></a>
## 开发备注

无。
