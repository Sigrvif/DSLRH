---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-assistant-usage

English | [中文](2026-12-26-assistant-usage.zh.md)

## Summary

Adds an optional `usage` token-accounting field to `AssistantMessage`, affecting the `assistant/message` message and the `session/title-llm-request` messages array.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Same-version and read-compatible in both directions. Both roots carry optional data: existing records without `usage` remain valid and behave as before, while older readers ignore the optional field on records that carry it. The harness derives this field only on in-memory model history from the already-logged top-level `assistant/message.usage`; it does not change what the event writer persists, so logs written by this release keep the prior wire shape. New readers preserve historical meaning and derive the field from recorded event accounting.

<a id="verification"></a>
## Verification

Focused suites passed: packages/core/session (21 files, 587 tests), packages/llm/llm-pi-ai (22 files, 523 tests), packages/context/context-fold (9 files, 95 tests), and the llm package group run (69 files, 1642 tests). Aggregate `pnpm run typecheck` passed 5/5; `pnpm run lint` reported 0 warnings and 0 errors.

<a id="dev-note"></a>
## Dev Note

None.
