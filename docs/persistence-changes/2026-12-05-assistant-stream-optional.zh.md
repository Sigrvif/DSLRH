---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-05-assistant-stream-optional

[English](2026-12-05-assistant-stream-optional.md) | 中文

## 概述

将 `assistant/message` 事件数据中的 `stream` 改为可选。上下文标签页的替换事件（在所属回合关闭后追加的编辑、恢复或检查点展开）是一个没有自身流式记录的持久化 Assistant 结算：消息内容即结算本身，原始流仍保留在原始事件上。上下文编辑器写入的每个已存储替换事件都缺少该字段，各读取路径现在将缺失视为空。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-05-assistant-stream-optional
baseline: false
changes:
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "a77fcdbb2eb96988914f8197af730167d3e2d17bddd0d6fd5233e5e8b53bff5b"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

同版本，双向读取兼容：此变更之前的所有日志中流始终存在，而可选字段不会拒绝存在的值。唯一需要本版本的方向是新日志携带无流替换事件：2.4.39 读取器会直接拒绝此类会话（本变更正是修复该缺陷的一部分），因此这些日志需要 2.4.40 或更高版本的读取器。写入方不受影响 —— 实时结算仍内嵌其流；只有标签页的引用替换事件省略它。

<a id="verification"></a>
## 验证

会话格式校验器的新规格（覆盖引用后回合形态及其拒绝的十个用例）、上下文编辑器针对助手消息编辑、工具结果编辑和恢复的冷读重启测试，以及每个被教会处理缺失流情况的包的完整套件（token-meter、session-stats、持久化生成、headless json-stream、子代理输出、trajectory、session-query）。录制会话门禁不变通过（209 和 121，理由化跳过相同）。端到端：由已发布的 2.4.39 包写入的首页 —— 其会话携带修复前存储形态的助手编辑 —— 在 2.4.40 构建下被列出、预览并恢复；恢复后的请求携带旧历史且编辑生效。

<a id="dev-note"></a>
## 开发备注

无。
