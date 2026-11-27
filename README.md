# Prediction-mark-AI
The goal of this is to use AI to start building a strategy for the 15-minute prediction market, and then get that built into something that can use powerful AI for review and Jeb, the decision AI, for decisions. So we can run things ultra cheap and actually make a profit.

## Companion startup on Windows

The Edge extension uses a fixed native messaging host to start its local companion when needed. One-time setup builds `native/CompanionHost.cs` with the installed Windows Framework compiler and registers only `com.predictionmarketai.companion` for the current Windows user and exact extension ID. Use PowerShell 7 for `scripts/build-companion-host.ps1` and `scripts/install-companion-host.ps1`. The installer is read-only unless `-Apply` is supplied. Registration and the new `nativeMessaging` permission require approval before installation. No CI runner, system service, scheduled task, downloaded runtime or shell command from a web page is used.

The launcher accepts only its fixed ensure/status operation. It verifies the installed source, Node runtime, Windows owner and companion process before reuse or launch. A healthy or still-loading companion is preserved. Unknown ownership, a foreign port owner, changed source or exhausted retries produces a specific blocked code. Settings offers **Retry companion startup** after the underlying problem is resolved.

A newly launched companion restores a saved protected key through its existing Windows profile and remains stopped. Dependency startup never starts Jev, restores an old countdown or arms Auto. Start the selected Manual or Auto workflow separately after readiness. A slow startup invalidates any old Auto confirmation. Keep the native port open while Edge owns the app lifecycle. The launcher never kills a pre-existing companion on port closure.

The startup module has at most three attempts within one 30-second incident, preserved across worker wakes. The native host and installer do not read account balances or replace current-event position, order, fee or native submission checks. Installation, Edge integration and live trading acceptance are separate from source and synthetic test results.
