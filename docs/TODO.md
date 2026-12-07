# Deferred work

Work that waits for an outside event or an owner input. Each entry names its trigger and where its
evidence or instructions live. When the trigger fires, start from the named record, not from memory.

| Work | Waits for | Start from |
|---|---|---|
| Goal 0018: macOS upgrades keep the Keychain permission (stable signing identity) | An Apple Developer ID | [Goal 0018](goals/0018-keychain-survives-upgrade.md) |
| Code signing and in-app update | An Apple Developer ID and a Windows code-signing certificate | The goals table in [goals/README.md](goals/README.md) |
| 0022's macOS and Linux manual checks (traffic lights, drag, double-click, resize, minimize, close, inactive look) | A Mac with macOS 26/27, or a Linux desktop; deferred by the owner on 2026-11-26 (Q-0022-05) | The owner list in [the 0022 record](evidence/0022-integrated-title-bar.md) |
| A real Responses provider probe (does a real endpoint or gateway accept `store: false` and `instructions`) | The owner's provider key and endpoint (Q-0021-08) | [The 0021 record](evidence/0021-responses-api.md) |
| Regenerate the 0012 reference sheets and the README's `feedback-coach.webp`, which predate 0021's settings line and 0022's title area | A coordinator pass with the `design/` tooling (Q-0021-06, Q-0022-07) | [evidence/0012/README.md](evidence/0012/README.md) |
| Telemetry check (low priority) | The owner's go-ahead | — |
