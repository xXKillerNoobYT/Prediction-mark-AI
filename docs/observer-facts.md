# BTC Market Observer facts

Use this file to choose the next check. Recheck the active revision and live state on each run. A previous test log cannot establish what Edge has loaded.

## Choose the smallest update

| Change | Action |
| --- | --- |
| Project instructions, docs or tests only | No companion restart or Edge reload needed for those files. |
| Unpacked extension assets outside both source lists, such as a CSS-only change | If the installed binding still matches and the change is safe for the current session, reload the extension. Reopen the affected view. |
| A listed file such as `extension/market.js` | The launcher verifies the file bytes. Use the reviewed stopped update path to refresh the binding and verify the companion before reloading the extension. A reload alone leaves a source mismatch. |
| Launcher code, source list, permissions or installation path changed | Review the native and extension installation requirements separately. Verify the destination and ownership before any change. |

Compare the changed paths with [the companion list](../companion/server.cjs) and [the native list](../native/CompanionHost.cs). Run this from the trusted checkout to print the expected bootstrap hash and files without starting a server.

```powershell
node -e "const s=require('./companion/server.cjs'); console.log(s.BOOTSTRAP_SOURCE_HASH, s.BOOTSTRAP_SOURCE_FILES)"
```

Compare the installed files with the reviewed candidate, the host configuration and the running companion. Check the unpacked extension inventory separately. The manifest version can stay the same across patches.

- **Connected update.** When supported by the reviewed installer, use a fresh, confirmed Stop for this session with native pause acknowledged, Auto disarmed, Jev idle and no pending work. The initial `stopped / not_started` state and zero cycles alone do not prove Stop. The header Stop and Stop Observer are different controls.
- **Offline update.** If using the disabled-extension installer, verify the current switch-off and matching disconnect, check for idle work again, and preserve rollback files and history. A dropped connection alone cannot establish that the extension is disabled. Never reuse an earlier Stop or switch-off record.
- **After installation.** Keep modes off. Tell Isaac when to reload or re-enable BTC Market Observer in Edge. Recheck the live content scripts on the existing tabs. If a tab still has an old script, verify it is safe to refresh that tab first. Preserve tabs, orders and unresolved receipts. Record on-disk verification separately from live acceptance.

## Diagnose missing prices

**Observer alone does not run Jev.** New forecasts require an active Manual run or an explicitly armed Auto run in the normal sidebar workflow. A saved interval or a blocked start does not prove Jev ran. Verify the workflow mode and state against provider activity and fresh forecast timestamps before assessing cadence.

Read current logs before asking Isaac for anything. On the verified local companion, use read-only checks at `127.0.0.1:8765`. Select just the needed fields. Never dump the full responses or private history.

1. Check `/bootstrap/status` for readiness and source hash, then `/provider/status` for Jev state, work in flight and the actual interval. Read timestamps and account for a stopped Observer.
2. In `/snapshot`, compare the observer heartbeat, `spotStatus`, the event window, `collectorDiagnostics` and both sides of `quoteStatus`. A current BTC price can coexist with an expired event. Observer alone collects quotes. Jev produces the forecast gauges.
3. A recognized title and window with `termsVerified=false` and `publicFeedStatus=not_checked` points to the contract check before the quote reader. Compare the rendered About text and structure with [content capture](../extension/content.js) and [market parsing](../extension/market.js). A link can add whitespace before punctuation. Keep the exact source, time, target and settlement checks. A public metadata replay cannot establish what the signed-in tab rendered.
4. The [page bridge](../extension/public-quote-bridge.js) wraps page fetches. A blocked analytics URL can appear in its stack. Confirm the failed request belongs to market data before attributing missing quotes to it. Preserve the page's security policy.
5. If logs leave a material question open, use authorized read-only Edge or Computer Use inspection. Ask only for a specific, accessible detail that changes the diagnosis. Avoid repeated instructions and unchanged status updates.
6. Follow the error routing instructions in the repository's `AGENTS.md`. A Stop acknowledgment alone cannot identify who initiated it. Check the diagnostic sequence, the latest Start result and any previous Stop before attributing the label to a new action.

## Keep evidence separate

- Check both YES and NO bids and asks independently. Test recovery across market boundaries, including incompatible settlement rules, stale responses, explicit Stop and delayed fills. An unconfirmed dispatch keeps its reservation. Never repeat it to test recovery.
- Count observed no-buy markets toward market statistics when coverage permits. A winning-side result requires official evidence. Entry statistics and realized results require verified trades. Missing rows stay unknown.
- Activity's 14-day and latest 100 payout views use the same verified account history with different selection rules. Check coverage separately. Keep simulated estimates out of actual results. See [history collection](../extension/background.js), [accounting](../extension/own-execution.js) and [market cycles](../companion/btc-cycles.cjs).
- Use synthetic fixtures for order paths. Run `npm run check` on Windows for runtime changes and report the tested revision. No live order is needed for these checks.
