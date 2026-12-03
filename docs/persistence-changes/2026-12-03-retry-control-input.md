---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-retry-control-input

English | [中文](2026-12-03-retry-control-input.zh.md)

## Summary

Adds the `retry` message source kind. A manual continuation (the Continue generating action) records an empty user message whose source names the retry, so the user/message, developer/message, agent/inbox/spliced and session/title-llm-request source unions gain that variant.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The retry source is producer-owned metadata on the existing empty user-message representation; agent-loop admission, model-history derivation and SDK prompt behavior are unchanged. A 2.4.38 build reading a log written by 2.4.39 validates a user-message source only as an object with a non-empty string kind, so it keeps the record and admits the message as an ordinary empty user message; it may display an empty context row. 2.4.39 reading an older log is unchanged, since no earlier record carries the kind. Event discriminators, required fields and the Session format version are unchanged, and no new required event is introduced.

<a id="verification"></a>
## Verification

pnpm vitest run packages/api/session-controller: 50 files, 1116 tests passed. packages/client/ui-chat: 56 files, 950 tests passed. packages/client/ui-conversation: 56 files, 936 tests passed. The regenerated persistence catalog matches current source, and verify-persistence-changes passes with this record.

<a id="dev-note"></a>
## Dev Note

None.
