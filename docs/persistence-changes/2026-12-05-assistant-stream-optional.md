---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-05-assistant-stream-optional

English | [中文](2026-12-05-assistant-stream-optional.zh.md)

## Summary

Makes `stream` optional on the `assistant/message` event data. A Context-tab replacement (an edit, restore, or checkpoint expansion appended after its turn has closed) is a durable Assistant settlement without a stream of its own: the message content is the settlement, and the original's stream stays with the original. Every stored replacement written by the Context Editor lacks the field, and the reader paths now treat absent as empty.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Same-version, read-compatible in both directions for every log that predates this change: streams were always present there, and optional cannot reject a present value. The one direction that needs this release is a NEW log carrying a stream-less replacement: the 2.4.39 reader refuses such sessions outright (the defect this change is part of fixing), so these logs require a 2.4.40-or-later reader. Writers are unaffected — live settlements still embed their stream; only the tab's cited replacements omit it.

<a id="verification"></a>
## Verification

The session-format validator's new spec (ten cases over the cited post-turn shapes and their refusals), the Context Editor's cold-read restart tests for an edited assistant message, an edited tool result, and a restore, and the full suites of every package whose reader was taught the absent-stream case (token-meter, session-stats, persistence generation, headless json-stream, subagent output, trajectory, session-query). The recorded-session gates pass unchanged (209 and 121, same reasoned skips). End to end: a home written by the released 2.4.39 package — its session carrying an assistant edit in the pre-fix stored shape — is listed, previewed, and resumed by the 2.4.40 build; the resumed request carries the old history with the edits in force.

<a id="dev-note"></a>
## Dev Note

None.
