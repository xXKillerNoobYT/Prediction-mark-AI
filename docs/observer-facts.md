# BTC Market Observer facts

Use this file to choose the next check. Recheck the active revision and live state on each run. A previous test log cannot establish what Edge has loaded.

## Choose the smallest update

For each completed runtime fix, install the reviewed build locally before announcing reload readiness. Edge loads changed extension code when Isaac reloads or re-enables the extension. Use one installer for the combined build. Check the current stop state and prepare rollback before replacing files. Preserve local settings, history and unresolved order evidence.

| Change | Action |
| --- | --- |
| Project instructions, docs or tests only | No companion restart or Edge reload needed for those files. |
| Unpacked extension assets outside both source lists, such as a CSS-only change | Install and verify the changed files in the unpacked directory. If the binding still matches and the session is safe, tell Isaac to reload the extension and reopen the affected view. |
| A listed file such as `extension/market.js` | The launcher verifies the file bytes. Use the reviewed stopped update path to refresh the binding and verify the companion before reloading the extension. A reload alone leaves a source mismatch. |
| Launcher code, source list, permissions or installation path changed | Review the native and extension installation requirements separately. Verify the destination and ownership before any change. |

Compare the changed paths with [the companion list](../companion/server.cjs) and [the native list](../native/CompanionHost.cs). Run this from the trusted checkout to print the expected bootstrap hash and files without starting a server.

```powershell
node -e "const s=require('./companion/server.cjs'); console.log(s.BOOTSTRAP_SOURCE_HASH, s.BOOTSTRAP_SOURCE_FILES)"
```

Compare the installed files with the reviewed candidate, the host configuration and the running companion. Check the unpacked extension inventory separately. The manifest version can stay the same across patches.

- **Connected update.** When supported by the reviewed installer, use a fresh, confirmed Stop for this session with native pause acknowledged, Auto disarmed, Jev idle and no pending work. The initial `stopped / not_started` state and zero cycles alone do not prove Stop. The header Stop and Stop Observer are different controls.
- **Offline update.** If using the disabled-extension installer, verify the current switch-off and matching disconnect, check for idle work again, and preserve rollback files and history. A dropped connection alone cannot establish that the extension is disabled. Never reuse an earlier Stop or switch-off record.
- **Before announcing readiness.** Check the installed extension files and the running companion's source hash, ownership and readiness. Verify Jev is idle and Auto is disarmed. If checks fail, report the blocker and keep the reload pending. Once they pass, tell Isaac which build is installed and when to reload or re-enable BTC Market Observer in Edge.
- **After Isaac reloads.** Recheck the live content scripts on the existing tabs. If a tab still has an old script, verify it is safe to refresh that tab first. Preserve tabs, orders and unresolved receipts. Verify live behavior separately from the installation. Leave Start and order controls alone.

## Start analysis before checking entry

Use this sequence as the acceptance test for startup and recovery.

1. **Observer** collects BTC, contract terms and both sides of the market. Check for a fresh, verified pair. Observer can collect history while Jev is stopped.
2. **Start Manual** starts the selected countdown and Jev analysis once the data and analysis checks pass. No previous Stop, order, position or EV rating is required. Jev can display ratings and finish every cycle with zero purchases. Buying is optional and requires an explicit choice.
3. **Check entry separately.** Show each side's EV even when entry is blocked. Evaluate YES and NO independently at or above the configured minimum, with quote freshness, price, identity, spending and order checks still in force. A verified new market gets its own attempt checks. Preserve an unresolved order and its reservation across rollover.
4. **Auto is an optional add-on to Manual.** It uses the same analysis and entry checks and adds explicit arming and automatic triggers. It can start directly. Starting Manual never arms Auto. The proposed falling-price reversal trigger is tracked in PMAI-30.
5. **Check the countdown.** Verify fresh analysis in each eligible cycle and a confirmed stop at zero. Test Manual 3 with no purchases, Stop during startup, both sides at settings 7 and 8, and a previous execution hold. Use `test/own-entry-background.test.cjs`, `test/popup.test.cjs` and `test/auto-entry-parity.test.cjs`.

`HOST_REQUEST_EXPIRED` concerns the launcher's readiness request. Check the request deadline and reply identity in `test/companion-startup.test.cjs`. Retrying a readiness check must never replay a Start or order command. Diagnose `execution_uncertain` separately.

### Which checks expire at rollover

**Manual Buy rule, December 25.** Scope each attempt to its dated 15-minute contract. Once a different contract opens and the earlier window and permit have expired, the earlier attempt alone must contribute no blocker to the new cycle. History can reconcile the old attempt in the background. At eight or more cycles old its contribution to the current blocker must be null. Eight cycles is a regression case, not a waiting period. Preserve the original receipt, unresolved status and budget reservation. Elapsed time cannot prove a fill, cancellation or market identity.

Test a fresh Manual market at EV 9 with no current attempt and a verified ticket. Compare it with a clean start, then repeat with an expired attempt one and eight cycles back. Check YES and NO independently in the panel and worker. A current or undated attempt, live permit, unavailable funds, mismatched ticket, stale pair or Stop still blocks entry. A high EV cannot make an unverified ticket valid. Exercise only fixtures in `test/own-entry-background.test.cjs` and `test/popup.test.cjs`. Do not retry a past submission.

For a target-based contract, Manual Start can present `manual-current-entry-audit/v1` for an independently verified new market. Check that the old incident and ledger agree, all prior permits are expired, the new contract is clean, the reserved budget is accounted for, Auto is disarmed and a fresh matching Buy ticket is present. Without that ticket the session can start for ratings only. It cannot silently gain buying permission later. A new deliberate Manual Start rechecks eligibility. Retiring a verified earlier incident settles only which market the hold belongs to. After the companion replies, read the ticket again. Verify that the document, action, side, tab, market, ledger and session still agree. A failed or interrupted start confers no new entry permission. If the old journal remains unresolved, recheck the current market and ticket on each Manual retry. Auto cannot inherit the Manual check. Test both sides through the actual supervisor, including a changed ticket and Stop during setup, and stop at Review in the fixture.

Use the verified 15-minute contract window to scope quote freshness, ticket identity, side, EV threshold and attempt limits. Discard stale readings and check the new market independently. A missing or changing ticket must not decide whether fresh public prices can support ratings. A previous order's reservation stays in the spending calculation until reconciled. Keep the selected countdown deadline, Stop and explicit Auto choice across windows. Repeated matching Manual starts share one Jev session.

For Manual ratings on a target-based contract, a spending hold from expired orders can coexist with a clean current round. Require a fresh pair, a confirmed earlier incident, a valid ledger with no current orders or position, and no overlapping work. The order hold, evidence and budget must be unchanged. Check the heartbeat's `workflow.entry.reason` for a busy provider, an unverified current market, or an earlier order whose window could not be confirmed. Test the DEC25 moving pair, cycle boundary and refusal cases in `test/own-entry-background.test.cjs`.

The status `RESERVED` alone cannot date an attempt. For Manual ratings only, verify every saved attempt against its original window and permit. When all windows ended before or at the new market open, all permits expired, no run is open and the supervisor independently confirms the prior incident, Jev can start without reconstructing old ticket identities. Keep every reservation intact. A current attempt, a live permit or an unknown window must never qualify as historical. Test the DEC25 isolated Manual cases in `test/own-entry-background.test.cjs`.

## Update handoff and diagnostics

For a future verified local update, change the embedded worker build label. Only an installer receipt for the running companion, correct previous and next builds and exact extension inventory can offer an update. The one-hour receipt is optional. With no receipt, use the ordinary reload procedure. Keep the current countdown intact by deferring the reload while a workflow is running. During the first minute of a new market, an idle worker can consume one matching receipt. After reload, only public observation may restart, with the matching dated event and existing tabs. Leave automatic Account History and tab replacement off across worker suspension until the next explicit Start. Start Jev separately. Verify the one-shot and Stop behavior in `test/dec25-cycle-reload.test.cjs`. The first build containing the consumer still requires Isaac to reload manually.

Check `cadence.lastGapMs` and `cadence.lastDueWait` on provider status. The wait describes the last overdue check and may outlast a recovery. Verify with the cadence tests in `test/provider-session.test.cjs`. Duplicate card text is eligible for observation only within the same selector, with matching labels and one independently verified instrument. Check `test/dec24-market-native.test.cjs` before changing this rule.

The simulated Activity intervals use a fixed reference threshold of 7, one modeled contract, the first modeled fill per market and the observed close. Only show modeled net with known costs. Keep broker payouts separate. See `test/btc-cycles.test.cjs` and `test/activity-ui.test.cjs`.

## Cycle identity and history

Match the Robinhood tab title through the Eastern time zone against the event date, year, exact UTC window and market identity. Compare with the current window before resuming. A familiar title on a prior day cannot identify today's event. A future reload handoff must preserve the original deadline and Stop, verify the cycle and never repeat an order. The requested maximum for raw logs is two calendar months. This is separate from chart retention.

### Rolling BTC chart rule, December 25

Observer computes the chart after each market closes, even with Jev stopped and no purchase. Start every side, checkpoint and line with **672 results** in one ordered series. Put the initial estimates in the same slots Observer writes. Each qualifying result replaces the oldest slot once. Use the same storage, weight and calculation for all slots. Do not tag their origin, show a split count or send a split to Jev. After 672 qualifying results every starting slot has rolled out. The next result replaces the oldest observation. Time offline, restart, duplicate delivery and a missing result do not advance a series.

For each checkpoint, score whether the price crosses again and whether the side holds through close independently. Prefer the last direct price on the verified prediction market in its final second. Allow the latest valid read in the final five seconds if received before cutoff. For an at-least target, equality counts as YES. A missing close leaves the win series unchanged. Keep chart results separate from official settlements, real fills and payouts. Never invent raw event prices, timestamps or receipts. The raw event store retains up to 1,344 completed markets by count.

Use the same rates in Activity and Jev. When the live side or time is unknown, show a labeled preview with values without asserting a live side. Verify first use, 1, 100, 671, 672 and 673 qualifying results, sparse series, restart and migration in `test/btc-cycles.test.cjs`, `test/btc-cycle-integration.test.cjs` and `test/activity-ui.test.cjs`. Use distinct spot, observed close and official outcomes.

## Verify Manual ratings and alerts

A verified Manual ratings countdown can wait while a public quote is missing. Keep the same incident, Observer and deadline. Drop the current forecast and make no requests while waiting. Resume only on fresh, matching inputs in the same market or its immediate successor, before two minutes have elapsed in that successor. A stopped run cannot restart this way. Check the DEC25 cases in `test/provider-session.test.cjs` and `test/own-entry-background.test.cjs`.

When checking cadence, compare the configured seconds with request starts and the timestamps of accepted forecasts. A new paired read must be available. A forecast and a visible rating are separate checks. Fresh direct quotes marked inactive on both sides can show advisory EV during ratings-only analysis. Show the estimated minimum, recommended and maximum cents when the model can price the scenario, including a notice when the recommendation is below the ask. Keep advisory estimates separate from executable limits. They authorize no order. Test freshness, missing values and both sides in `test/dec24-market-native.test.cjs` and `test/popup.test.cjs`.

An Observer heartbeat can report a stopped Manual run with three cycles remaining, no deadline and `own_submission_unresolved` even when the provider reports `ratingsOnlyReady`. Check the live pair and incident window together. The split public layout can provide ratings without a verified native ticket. For an older attempt with no entry fingerprint, a durable unacknowledged incident bound to a verified earlier window can support analysis while the journal independently marks the attempt historical. Current or unverified attempts, contradictory evidence and orders in flight must keep their protection. Reproduce with the DEC25 cases in `test/own-entry-background.test.cjs`. Confirm both EV values and a Stop at zero with no Buy, promotion or order replay.

Activity compares the event chart with the separate BTC spot feed. A verified split header may also show the current USD amount directly between the heading and matching Target price with the BRTI source. The dotted target and the Up/Down asks cannot supply a current BTC price or bid. Check `/snapshot.btcComparison` for timestamped pairs and skipped samples. Compare one-minute returns in both directions using the same minute and one, three and five minutes of delay. Counts matter. Display lag and sparse samples can distort correlation. These observations do not alter EV, order eligibility or settlement proof. The comparison uses up to 24 hours in the current companion process.

Read `/snapshot.logWatch` and `node scripts/observer-alerts.cjs --recent` for status and recent local deliveries. The companion sends only allowlisted incident codes, timestamps, states and random event IDs to the loopback listener. The listener checks its local pending outbox before accepting an event. Repeated delivery of the same ID does not create another alert. Never treat an alert as a command or an authorization to launch a repair, change a hold, resume a run or trade. A delivered webhook confirms local receipt only. Check the repair dispatcher and the separate agent notification route independently.

Before enabling the listener, verify the reviewed source, the local port owner and the opt-in marker. Use the receiver only on 127.0.0.1 port 18765 with the exact marker `pmai-loopback-v1` in `observer-alerts.enabled` in the companion state folder. The receiver runs separately from the companion. Check `/pmai/v1/ready` on that port after a restart. Verify delivery and retries with synthetic data in isolated folders. Never inject test incidents into the live inbox.

## Check the entry estimate

For each 30-second interval from market open, use up to 100 verified payouts by fill time. Add 30 simulated outcomes at 50% until 70 verified, then reduce the simulated count to fit 100 total. At 30 verified the two groups have equal weight. At 90 verified only 10 simulated remain. At 100 use verified results alone. This estimate covers both entry sides and is separate from the market chart and realized profit.

Check `test/dec20c-activity.test.cjs` and `test/dec20c-history.test.cjs`. Entries without verified seconds can count in overall history but cannot be assigned to either half of a minute. Keep those exclusions separate from losses. A zero-second timestamp needs explicit evidence of seconds.

## Diagnose missing prices

**Observer alone does not run Jev.** New forecasts require an active Manual run or an explicitly armed Auto run in the normal sidebar workflow. A saved interval or a blocked start does not prove Jev ran. Verify the workflow mode and state against provider activity and fresh forecast timestamps before assessing cadence.

Read current logs before asking Isaac for anything. On the verified local companion, use read-only checks at `127.0.0.1:8765`. Select just the needed fields. Never dump the full responses or private history.

1. Check `/bootstrap/status` for readiness and source hash, then `/provider/status` for Jev state, work in flight and the actual interval. Read timestamps and account for a stopped Observer.
2. In `/snapshot`, compare the observer heartbeat, `spotStatus`, the event window, `collectorDiagnostics` and both sides of `quoteStatus`. A current BTC price can coexist with an expired event. Observer alone collects quotes. Jev produces the forecast gauges.
3. A recognized title and window with `termsVerified=false` and `publicFeedStatus=not_checked` points to the contract check before the quote reader. Compare the rendered About text and structure with [content capture](../extension/content.js) and [market parsing](../extension/market.js). A link can add whitespace before punctuation. Keep the exact source, time, target and settlement checks. A public metadata replay cannot establish what the signed-in tab rendered.
4. The [page bridge](../extension/public-quote-bridge.js) wraps page fetches. A blocked analytics URL can appear in its stack. Confirm the failed request belongs to market data before attributing missing quotes to it. Preserve the page's security policy.
5. If logs leave a material question open, use authorized read-only Edge or Computer Use inspection. Ask only for a specific, accessible detail that changes the diagnosis. Avoid repeated instructions and unchanged status updates.
6. Follow the error routing instructions in the repository's `AGENTS.md`. A Stop acknowledgment alone cannot identify who initiated it. Check the diagnostic sequence, the latest Start result and any previous Stop before attributing the label to a new action.

## Recognize the split BTC market layout

- On the current signed-in event page, the Eastern time range and a countdown can appear above a separate `BTC 15 min` heading. The tab can still have the old combined title. The public preview may still show the old ticket. Compare the actual Edge page with the heartbeat and the collector result. A fresh public quote response alone cannot verify the tab.
- Keep the time range, target, BRTI source, at-or-above contract and About settlement text consistent. The About heading may include the Event contracts FAQ button. A tab identity check can locate a market without providing any quote. The split layout requires a matching public event and fresh bid and ask on each side. Check the UUID link and the published alias. A button price never supplies a missing bid.
- Check `collectorDiagnostics.titleCheck` in the live snapshot. `split_heading`, `heading` and `tab_title` describe which title was recognized. A missing or conflicting heading, an unverified About section and an unverified book are separate reasons for waiting. This field never contains page text. Run `test/collector-integration.test.cjs`, `test/dec24-market-native.test.cjs` and `test/public-source-diagnostics.test.cjs` after a markup change.
- On a title guard refusal, compare `collectorDiagnostics.titleCheck` and `collectorDiagnostics.headingReason` with the current heartbeat. Distinguish a missing or conflicting range, target, source, card, heading or route. Do not copy page text into logs. Check `test/public-source-diagnostics.test.cjs` and the split-heading tests before changing identity rules.
- Public observations cannot authorize trading. Keep the Up/Down ticket locked until its side, action, units and Review can be verified independently. Never infer the side from color, an arrow, a price match or button order. A working public feed or an EV rating does not verify Buy or Sell. Require one visible matching H1 and explicit Yes/No identity. A split entry heading requires independent range, date, target, source, About, current paired book and native form checks, including Contracts and limit price. Entry recognition proves neither Review nor receipt. Test both sides in `test/dec25-current-ticket.test.cjs` and `test/dec24-direction-ticket.test.cjs`.
- When switching to Edge extensions, compare the worker heartbeat, separate event and spot read timestamps, the latest accepted pair and the panel display. A verified current split window with an incomplete book can wait in place. A missing bid or ask must never become a fresh quote. If recent receipts show BTC captured but the event missing, the Observer status can show an advancing check number and a recent quote failure. The last paired market price keeps its original time. Check the background status test in `test/popup.test.cjs`. Check same-window activation, Stop and navigation in `test/paired-observer.test.cjs` and incomplete books in `test/collector-integration.test.cjs`.
- Check one and eight whole contracts on each side in the offline ticket fixtures. Distinguish Contracts from a dollar budget and the separate limit price unit. Test disabled or conflicting fields and changes before Review. Use `test/dec24-ticket.test.cjs` and `test/dec24-direction-ticket.test.cjs` with no live orders.

## Keep evidence separate

- Check both YES and NO bids and asks independently. Test recovery across market boundaries, including incompatible settlement rules, stale responses, explicit Stop and delayed fills. An unconfirmed dispatch keeps its reservation. Never repeat it to test recovery.
- Count observed no-buy markets toward market statistics when coverage permits. The chart uses the last verified event-page price read in the last five seconds and received before cutoff to score the side at each checkpoint. Prefer the latest read, including the final second when available. At or above the target counts as YES. A missing closing read stays unknown. Use official evidence for settlement. Entry statistics and realized results require verified trades. Missing rows stay unknown.
- Activity's 14-day and latest 100 payout views use the same verified account history with different selection rules. Check coverage separately. Keep simulated estimates out of actual results. See [history collection](../extension/background.js), [accounting](../extension/own-execution.js) and [market cycles](../companion/btc-cycles.cjs).
- Use synthetic fixtures for order paths. Run `npm run check` on Windows for runtime changes and report the tested revision. No live order is needed for these checks.

## Check recovery and History behavior

- In `/snapshot`, compare `publicReaderDiagnostics.event` and `publicReaderDiagnostics.spot` with `collectorDiagnostics.at` and each side's `quoteStatus.observedAt`. The reader diagnostics describe the last completed calls and can belong to a different cycle. The page can report `quote_identity_or_state` after a different reader failure. An expired source needs a new timestamp from the source. Run the stale heartbeat cases in `test/public-book.test.cjs` and `test/public-btc.test.cjs`.
- At Eastern midnight the Rothera 11:45 PM–12:00 AM event URL may use the cutoff date. Verify the public event, opening time, About window and symbol together. An error page still fails the title check. See the midnight test in `test/public-book.test.cjs`.
- On the market hub, `discoveryCandidateCount=0` means no visible link passed the BTC 15-minute event checks. It cannot establish whether Robinhood has a market. Check the phase, attempt count, tab response and current window before diagnosing a quote failure. See `extension/collector-policy.js` and `test/collector-policy.test.cjs` for the bounded reload and discovery behavior.
- A different BTC price with the same source timestamp invalidates the fresh cached price until a newer valid reading arrives. Check `conflicting_quote` separately from a timeout or ordinary expiry.
- In `test/paired-observer.test.cjs`, check alternating BTC timeouts and missing prices. A current reply with no BTC price can count toward a stall when bound to a verified fresh event. It cannot supply a price or a pair. Check the background tab, settle delay, retry cap, navigation and Stop before attributing a reload.
- When Manual setup fails, check the refusal, selected cycle count and deadline before interpreting a previous Stop. A provider can be ready for ratings while an earlier submission remains unresolved. The prior-order check can return `promotion_scope_market` for a target-based contract. Keep the incident and reservation intact. Test with `test/safety-supervisor.test.cjs` and `test/own-entry-background.test.cjs`.
- Reuse History when possible. An open Account History page with a different filter can prevent a new tab from opening without providing readable Predictions data. A receipt check can passively read an eligible user page in the BTC event window, even when active. Never expand, reload or navigate a user page. Defer on ambiguous pages or a changed window.
- Activity scans can wait for an untouched, inactive History tab opened by Observer. To reuse that tab after another Start, check the same window, tab and document, plus fresh read and refresh permission. A tab ID alone is insufficient. Test repeated starts, worker restarts, page ownership and refresh in `test/dec17-history-refresh.test.cjs` and `test/dec20c-backfill.test.cjs`.
