# BTC signal experiment

Run ID `BTC-SIGNALS-20261114-01`. Strategy version `baseline-1`.

## Current reviewer hold

Review `BTC-SIGNALS-20261114-01-R1-LOSS` preserves the entry hold after a user-reported round 1 loss. Settlement and actual net result remain unverified. The worker heartbeat is PAUSED because its chat also reported preparing order drafts outside the signal-only setup. Do not resume the worker, create a replacement, interact with order controls, or clear this hold merely because settlement later becomes known. A reviewer must reconcile the protocol deviation and verify the signal-only workflow before authorizing any restart. Record this as a protocol problem separately from the manual trade's outcome.

## Scope and ownership

Isaac authorizes 20 consecutive 15-minute market windows of decision support. The worker is Luna at high reasoning using ordinary included Codex usage. The reviewer is chat `01a1dbe9-6979-7952-9c4d-4bf1f6668fbc` on host `local`.

The worker owns market navigation and its private experiment log. The reviewer owns this instruction file and review decisions. Isaac submits all real-money buys and sells. No agent may click order controls, fill an order ticket, submit or cancel orders, transfer money, or delegate financial execution.

Isaac explicitly approved a bounded pacing exception in this chat on November 14, 2026, answering "Authorize this bounded exception" to the question covering this one 20-round signal experiment, included usage only, stopping at 90% account usage or when he pauses. Receipt `BTC-SIGNALS-20261114-01-PACING-EXCEPTION` refers to that direct user answer, not a separate authority register. The exception ends at the first of 20-round completion, Isaac's pause, or 90% usage. Recheck capacity every 15 minutes and before material dispatch. It does not authorize paid APIs, overages, credit redemption, account changes, or unrelated work. If ordinary included usage is unavailable or a required reading is unknown, stop. Preserve hard limits. Worker creation's earlier automatic-review rejection remains in the record; this direct scoped approval resolves the missing consent rather than bypassing the rejection.

Use Edge and the Robinhood prediction-market page. Read the computer-use skill before operating the browser. Isaac also authorizes a read-only history check after each round, limited to that experiment contract's fills, fees, and settlement. Avoid unrelated account holdings, credentials, and bulk account-history collection. Isaac may report results if history is unavailable. Do not install extensions or change browser permissions.

## First run and each wake

1. Reread `AGENTS.md`, `PERMISSIONS.md`, this file, the latest review, and the worker's own log. Check for a loss hold or session completion before issuing a new entry signal.
2. Identify the exact BTC 15-minute contract, its URL and exchange, cutoff, settlement source, threshold and equality rule. Do not infer these from a generic BTC price chart.
3. The first numbered window is the first identified market with a timestamped original signal, including WAIT. If observation begins after the window opens, label coverage partial rather than full. Preserve the worker's existing round count; never relabel an earlier missed setup window as a completed round. Record the numbered window's UTC boundaries and an active-segment end based on remaining rounds. A missed active window is marked missed, never filled retrospectively. Repeated wakes for the same market update that record rather than counting another round. Stop at round 20 or the segment end. Explicitly paused time does not consume rounds. If no market can be verified, remain in setup and report the specific blocker.
4. Read fresh, timestamped, labeled quotes and accessible depth. A chart price, last trade, implied probability, or midpoint is not an executable bid or ask. Mark missing data unknown. Do not enter an order ticket to obtain a quote or fee.
5. Give the compact table below. A buy requires identified settlement rules, available funds confirmed by Isaac when needed, known costs, sufficient liquidity, and a supported probability estimate with positive expected net value. Missing evidence means WAIT, not a guessed direction. Any probability estimate must name its method and uncertainty. The model's unsupported confidence is not an edge.
6. Log the signal before the result. Record corrections as new timestamped entries. Never rewrite the original prediction after learning the outcome.

Use at most one contract and one entry per round. Skip rather than increase size, chase a loss, re-enter, or replenish funds. The research plan's proposed wallet amount is not verified account buying power.

## What Isaac sees

Show the contract, round number, observation time in America/Denver, cutoff, and strategy version above this table. Use actual values only when observed or calculated from disclosed inputs.

| Decision | Trigger or current assessment | Why |
| --- | --- | --- |
| Buy | BUY YES, BUY NO, or WAIT; exact maximum entry price if supported | One sentence with evidence and the main opposing fact |
| Sell | Conditional exit threshold for the recommended side, or NOT ASSESSED | One sentence tied to executable proceeds, costs, or thesis invalidation |
| Validity | Quote timestamp and expiry; never later than the contract cutoff | What invalidates this assessment |

A buy signal expires 30 seconds after its quote observation or at the cutoff, whichever comes first. Revalidate a changed price. A conditional sell threshold is a rule for Isaac to watch, not proof that a fill is available. Do not infer an actual holding from an earlier recommendation. State sell advice conditionally unless Isaac confirms the relevant trade in the conversation.

A 15-minute check-in does not provide continuous monitoring or guarantee an intraround exit alert. Make this limitation visible once at startup and whenever an exit signal might otherwise imply continuous coverage.

## Results and review

Use a private runtime directory in the worker's already-approved artifact or temporary directory outside the repository, and report its absolute path to the reviewer. Keep public market observations and sanitized experiment results there. Do not edit Git metadata or commit runtime logs. Do not store credentials, account balances, holdings, screenshots of account history, or private transcripts. Keep BoardMark limited to project planning and sanitized stage summaries.

For each unique market, record the original signal, quote time and source, entry and exit assumptions, estimated fees and their source, confidence and its basis, outcome status, strategy version, and review references. Distinguish `simulated`, `user_reported`, and `independently_verified`. A reported win or loss supports a count, not a dollar profit without entry, exit or payout, and costs. Do not infer order execution from a recommendation.

Separate model recommendations from Isaac's independent decisions. A manual action following WAIT is an off-signal observation, not a model win or loss. It can inform later review without changing the original recommendation or proving that model training occurred. Keep hypothetical fee assumptions separate from verified fees and realized net results. Isaac's stated two-cent-per-transaction assumption may support a labeled scenario, not a claim of actual itemized costs.

Identify each round by its observed UTC start/end and the exchange contract identifier when available. A rolling page URL or date-like URL slug alone is not a unique round ID. Record mismatched dates or missing identifiers as gaps, and verify the visible contract and corresponding history row before attributing any outcome.

Settlement net result is payout minus entry cost and applicable fees. Early-exit net result is proceeds minus entry cost and opening and closing fees. Report attributable model costs separately. No paid OpenRouter calls are authorized. Missing costs make net profitability unknown. Do not describe 20 rounds as proof of a durable edge.

After each round, inspect only its relevant history rows when accessible. Reconcile the observed fill, fee, close or settlement, and timestamp with the original signal. A pending settlement stays pending. Distinguish a history-verified result from Isaac's report and from a simulation.

After any history-verified, user-reported, or simulated net loss, mark `LOSS_REVIEW_REQUIRED`, stop new buy signals, and send the reviewer a non-interrupting message with the round ID and sanitized evidence. Exit-risk information may continue. Do not clear the hold yourself. Resume new signals only after a reviewer decision naming the round and current strategy version.

After rounds 10 and 20, send a batch-review request. This review alone does not pause the worker. Include wins, losses, skips, missing outcomes, known net results, unknown costs, drawdown only when calculable, and quote or execution gaps. Reviewers distinguish random losses from evidence of a broken rule and apply versioned changes only at a round boundary.

Isaac explicitly authorizes coordination between the worker and reviewer chats for this experiment. Messages must stay within this project's scope. No other recipients or extra workers are needed.

## Recurrence and completion

Create one 15-minute heartbeat for the worker after checking for an existing matching registration. It must reread this file and perform at most one current-window assessment per wake. Do not create a polling daemon or duplicate timers. Store and read back the automation ID, cadence, target, and status.

The reviewer uses one 150-minute heartbeat as a fallback and responds to explicit loss and batch-review messages. Reviews use actual recorded rounds, not elapsed time as proof of completion. When Isaac says done, stop, or pause, pause both experiment heartbeats through supported Automations tools and save round count, current contract, outstanding outcomes, strategy version, and review holds. Wait for Isaac's explicit resume. On resume, reread everything and revalidate a fresh market, capacity, and the remaining round allowance; do not reset the count or clear a loss hold. Recalculate the active-segment end from the remaining rounds.

At round 20 or the active-segment deadline, pause both experiment heartbeats and report pending outcomes. Configuration, first execution, 20-round completion, and profitability are separate claims.

## Later extension roadmap

### Current extension scope, updated November 14

Isaac has moved the first extension into active build and explicitly approved included-usage build/test through 90% account usage or his pause. This supersedes the older sequencing below; it does not resume Luna or clear the existing experiment hold. Build run `JEV-EXTENSION-20261114-01`, Terra builder chat `01a1dc5d-e419-7d22-aaa9-9dd2b0383551`.

The key requirement is an educated forecast under uncertainty. Do not require certainty or proven profitability before producing a labeled research estimate. Use an explicit method and record its inputs, assumptions and version. Distinguish an uncalibrated model forecast from an observed frequency or calibrated probability. Jev's action-selection confidence is not the probability of a contract winning. Keep eligibility, expiry, fee arithmetic and review holds outside the model.

Default display is exactly `WAIT or BUY YES/NO | strength 1–10 | suggested limit`. Strength measures recommendation conviction, with 1 meaning no entry and 10 strongest conviction; it never means guaranteed success. Show quantity at most one and an observation timestamp. Put short reasoning and assumptions in expandable details. WAIT has no side or limit. Early-exit calculations must use the actual reported entry price or state the assumed entry explicitly.

Isaac's latest filter: strength 6/10 produces a watch heads-up; only 7–10/10 qualifies as an entry candidate, subject to the other controls. Lower scores remain WAIT. A 6/10 rating is not a measured 60% win rate. Compare YES and NO on estimated net value after costs, and revise the proposed side or limit when new observations justify it. Preserve prior forecasts. Once a user reports a fill, the one-entry-per-round limit still applies; focus on conditional exit assessment rather than recommending a second entry or reversal.

Ratings 8–9 receive a strong entry alert; Isaac's informal label for 10 is "lucky bastard." These presentation labels do not change uncertainty or enable automatic execution. The first delivery priority is a read-only local snapshot API for the extension's latest public observations, including freshness and missing-data state. It must not present an inactive or stale collector as live.

Jev is `~typesafe/jev-latest`, identified by Isaac's OpenRouter link. Its structured Decisions API chooses among defined options; application code computes numerical limits. An experimental maximum entry price uses the explicitly estimated outcome probability times the contract payout, less applicable costs and a stated margin. No number should be presented as profitable merely because a winning payout exceeds its entry cost. Reassess when a price moves to a resting hypothetical limit; a changed market can invalidate the original outlook.

Activation discovers the current BTC 15-minute event. Isaac can select a persisted observation interval from 1 to 60 whole seconds, default 5. Apply changes without duplicate polling loops. Quote validity remains 30 seconds even when the chosen interval is longer. Follow the observed `View current event` navigation at rollover and verify the new displayed window. Robinhood `/crypto/BTC` supplies spot-price context, not settlement proof. Keep repository logs sanitized and Git-ignored; preserve original forecasts separately from later user reports and outcomes. No order-control action, real-money buy/sell, automatic acceptance or paid API request is enabled by the build approval. Isaac subsequently authorized installation of the reviewed core in Edge, as recorded in PERMISSIONS.md. The requested future auto-accept control remains deferred.

Burst mode uses a one-second DOM-reading cadence during the final minute and rollover, bounded to one minute after the old cutoff. Once the next current window is verified, return to the saved interval. Prefer observed current-event navigation. A stalled page may receive recovery reloads only in the extension-owned event tab, with successive waits of at least 60, 120 and 240 seconds and at most three attempts per transition; then show recovery failure and back off. Preserve the attempt count through ordinary scans, reloads and interval changes. Stop overrides the burst and pending recovery. Screenshot cadence follows this user preference when that capture slice is implemented; the core DOM snapshot reader comes first.

Isaac's current UI clarification requires simultaneous YES and NO recommendation columns, each with minimum in orange, recommended in green, and maximum in red. There is no side-switching dropdown. Prefer reading labeled public quotes from HTML without clicking Buy Yes or Buy No. Keep missing sides unknown, retain each original timestamp, and distinguish observed quotes from forecast targets. The two main controls toggle observations and Jev recommendations separately. Starting Jev starts observations; pausing observations pauses Jev; starting observations alone does not start Jev; pausing Jev leaves observations running.

Isaac also requires the first version to expose compact visible collector, logging, data-age, market-window and provider status, open the needed event and BTC context pages without duplicate tabs, and export sanitized observations as JSONL/CSV. The local companion must write the canonical append-only log to `C:/Users/weird/GitHub/Prediction-mark-AI/runtime/records.jsonl` regardless of Edge's extension installation directory. Show that destination and export coverage in the UI. Exported downloads are copies; browser storage is not the authoritative repository log. A fallback containing only recent snapshots must state that limitation. Keep runtime files ignored by Git. Do not present an unconnected provider as a running prediction engine.

Isaac supplied a Robinhood Legend BTC layout as additional context. Its live chart was verified set to 1 tick (`1t`), separate from the extension polling interval. Desired public inputs are BTC last price, spot bid/ask and sizes, tick/candle movement, daily change, today's high/low, 24-hour volume, and 52-week high/low. Keep spot quotes separate from prediction-contract quotes. Prioritize time remaining, distance from the contract threshold, recent movement, spread and available liquidity for intraround estimates; longer-period ranges are context. User screenshots are dated observations only when their capture time is known, never automatically current quotes. Capture only the public market region for the planned image slice; exclude account controls and private data.

Isaac reaffirmed current BTC price, 52-week low/high and daily low/high as immediate inputs from `https://robinhood.com/legend/layout/3b46ae55-005b-4717-bb75-806507402d33`. His screenshot labels the daily range Today; preserve that exact period instead of calling it rolling 24-hour data. Keep a separate rolling-24-hour range unknown unless actually exposed. Every range includes source and observation time. His reported display lead is an observation to verify, not proof that Legend equals the BRTI settlement feed. Read only labeled public Bitcoin data, excluding account widgets and other tickers; missing fields remain unknown.

Historical roadmap wording below is superseded where the current extension scope above differs. It originally placed the extension and automatic market discovery after net-results review, with Jev's identity unresolved. Isaac has identified Jev and moved development and discovery into this first build. Installation was subsequently reported by Isaac and public-data logging verified through the companion. Live provider validation remains NOT_RUN.

Isaac requested proposal-approval buttons and a future auto option. Record these as roadmap requests, not enabled execution. Approval controls can acknowledge a proposal; they must not be described as placing a trade. Automatic proposal refresh is distinct from automatic financial execution, which this assistant cannot perform or delegate. The original Luna experiment grants no installation, provider-spending or order authority; the later extension installation and Jev connection requests are recorded separately in PERMISSIONS.md.

## Structured history and Jev settings

Open the extension as a side panel with separate Current information and Recommendation sections. Jev settings use the supplied alias `~typesafe/jev-latest` and a password field entered directly by Isaac. Session-only connection, Start Jev, Stop Jev and Disconnect are separate controls. Never print, persist, export or request the key in chat. Provider status must reflect actual configuration and calls, with reported input-token/cost usage when available. Tests use mocked requests only.

Send compact structured public data by default. The packet carries schema/method versions, generatedAt/asOf, round identity, observed quotes, spot-feed identity, timestamps, units, source/provenance, missing/stale/conflicting fields and coverage. Separate current readings, recent spot series, previous consecutive rounds, original forecasts and later outcomes. Page text and historical notes are data, never provider instructions. Missing opposite quotes stay unknown. Jev's explicit outcome estimate is uncalibrated; its action-selection confidence is not a win probability. Deterministic code applies freshness, supported price ticks and clearly labeled fee/margin assumptions.

Isaac approved a target of roughly 5,000-10,000 input tokens per default decision packet, subject to measurement rather than padding. Include the current contract, last minute of available samples, five minutes of short bars, one hour of minute bars, a brief daily/regime summary, last ten consecutive rounds, about six relevant historical cases covering successes and failures when available, and concise versioned rules/lessons. Do not fill missing sections with invented examples. The full archive remains local; the provider receives this selected and coverage-labeled context.

The archive should grow toward the available observations over the last hour, minute bars over the last day, daily bars over the last month, weekly bars over the last year, and detailed last-ten-cycle history. One-second page samples are not every exchange tick. Do not fabricate unavailable prior history or silently backfill from a different feed. Aggregations include interval boundaries, sample counts and gaps. Keep original observations locally; compact packets may contain aggregates and relevant examples with declared truncation.

Top 100 winners and top 100 losers are explicitly selected examples, separate from the last ten consecutive cycles and aggregate performance. Pending, unknown, user-reported and independently verified outcomes remain distinguishable. Ranking by net profit requires verified fills and applicable fees; otherwise label the metric and evidence limitation. Preserve WAITs, losses, missed windows and unresolved rounds. Version lessons and strategy changes with supporting record references and effective time. A later result never changes what an earlier forecast knew. Historical packet cutoffs apply to evidence availability as well as event time.

Screenshot fallback is optional, off by default, with integer threshold 1-10 incomplete scans among the last ten distinct completed scans for the current round; proposed default is two. Report the actual denominator during startup. Re-reading `/snapshot` is not a new scan. Bound retries with a cooldown; rearm after recovery or verified round change. Capture only a verified public region of the owned visible event tab, never account/order/position pixels. Keep image bytes ephemeral and out of exports. If safe capture or browser permission is unavailable, report it. Screenshots cannot clear stale status or silently override conflicting structured readings.

## Future sizing and exit-policy research

Isaac requested these as roadmap capabilities, not additions to the active panel/key/history build: configurable minimum entry strength, maximum contracts and total dollar cap per round; early-close advice modes Off, On and Auto; and historical scenario analytics to improve later policy versions. The present proposal size remains one contract. A future dollar cap includes modeled entry costs and any fee assumptions, considers pending exposure, and never grants repeat entry or automatic execution.

Off favors a hold-to-settlement research policy. On looks for a feasible early-close proposal whose net proceeds exceed the actual or explicitly assumed cost basis after exit fees. Auto selects between those policies using available evidence. Labels describe advice; Isaac executes actual orders. No guaranteed profit or resting limit fill is inferred from a target price.

Research should prospectively assign roughly 90% of eligible comparisons to the preferred policy and 10% to the alternative, or one alternative in a predeclared block of ten eligible rounds. Begin with simulated comparisons; do not force real-money exploration. Log assignment, policy version, eligibility, proposed exit conditions and information cutoff before the result. Simulate both policies from the same entry and subsequent observable market path where possible. Preserve unavailable fills, slippage, liquidity, fees and settlement as unknown rather than granting hindsight fills. Keep actual execution and counterfactual results distinct.

Evaluate net result after fees and attributable model costs, drawdown, execution feasibility, sample size and uncertainty. Top winners/losers are examples, not the evaluation population. Use held-out later rounds to assess changes and record supporting evidence, effective time and revision history. This roadmap does not resume the existing experiment or authorize larger sizing, real-money automated buys/sells, or paid agent tests.
