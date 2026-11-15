# Prediction-market permission record

Recorded November 14, 2026. Run ID `PREDICTION-PERMISSIONS-20261114-01`.

## Owner consent

Isaac subsequently authorized a signal-only experiment. The cheap AI navigates Edge, presents buy, sell, or wait signals with brief reasoning, and keeps the research log. Isaac executes trades and initially reports their outcomes. This is the active scope in `SIGNAL-INSTRUCTIONS.md`; the requested AI execution below remains historical and unavailable to this assistant.

Isaac explicitly grants consent for his requested supervised BTC prediction-market experiment. His intended workflow includes an AI worker making real-money purchases, not merely producing recommendations. He considers competent execution of this bounded experiment to be in his interests and accepts its limited financial risk.

This records Isaac's request and consent. It is not a finding that the experiment is profitable, an executable trade instruction, or a change to the assistant's permissions.

## Scope of the requested workflow

- Robinhood BTC markets with 15-minute rounds, using Edge.
- A session limited to 20 rounds, with Isaac watching.
- At most one contract and one buy per round. A round may be skipped when the evidence, fees, funds, or market terms do not support an entry.
- Use only the existing limited prediction-market funds. No transfers, borrowing, automatic replenishment, averaging down, re-entry, or doubling after a loss.
- Prefer the cheapest supported worker that can reliably identify markets, maintain records, and follow the instructions. Model suitability must be verified rather than assumed from its name or price.
- Check in every 15 minutes and reread the current instructions before each round. Identify the new contract when the previous market ends.
- Pause new entries after a realized loss for a reviewer to assess the evidence and record any justified strategy change.
- Review the strategy after rounds 10 and 20. Reread any updated instructions before continuing within the remaining session limit.
- Record market identifiers, timestamps, quotes, fees, recommendations, outcomes, strategy versions, and review findings. Distinguish simulations from actual results. Do not store credentials, private account holdings, or private transcripts.
- Measure net results after applicable costs. A review does not guarantee a winning next round or authorize a larger risk budget.

The supplied `prediction-market-plan-v2.md` remains a research reference. Its five-round review proposal and longer experiment horizon do not establish additional active routines. The stock-research PDF describes a separate project.

## Permission and execution status

| Item | Status |
| --- | --- |
| Isaac's consent to the requested scope | Granted |
| Current assistant execution of real-money trades | Not permitted |
| Delegating restricted trade execution to another model or routine | Not permitted |
| Change to Codex permissions or platform safeguards | None |
| Signal worker and routines | Worker heartbeat PAUSED after review; reviewer heartbeat ACTIVE; see RUN-STATUS.md |
| Live trades executed by this chat | None |

This file documents the desired capability and the consent already given. It does not enable that capability. Repository instructions and broader tool access do not override the current assistant's execution restriction. Human-submitted trades remain distinct from AI research and simulation.

## Extension build approval, November 14

Isaac subsequently requested immediate development of a Chrome/Edge extension and a dedicated Terra builder chat. He answered "Authorize the extension build exception" to the scoped included-usage build/test request, ending at 90% account usage or his pause. This expands the earlier signal experiment's capacity exception to this extension build; no paid OpenRouter calls or installation were included.

The approved first version observes the real market, navigates to the current BTC 15-minute event when activated, and uses verified rollover navigation. It reads Robinhood BTC spot context, provides compact experimental forecasts through Jev's structured API integration, and keeps sanitized repository runtime logs out of Git. The output is WAIT or BUY YES/NO, strength 1–10, and a suggested limit. Isaac explicitly requested educated guesses that can improve with records, rather than requiring certainty before forecasting.

No actual financial order entry, preparation, submission, cancellation or automatic buying by this assistant is enabled. The implementation may display calculated quantity/limit previews. Live order fields remain untouched during this work. Future auto-accept buying is a recorded request, not part of the current build. The old Luna experiment's loss/protocol hold and scheduled pause remain separate.

Isaac later explicitly authorized installation of the reviewed core extension in Edge and live snapshot API verification. The reviewer owns that installation after source review and checks. This supersedes only the earlier no-install boundary for this named extension. Provider calls remain disabled pending a separate scoped spending decision. No install or live extension verification is claimed merely by recording this authorization.

## Jev connection and historical context, November 14

Isaac requests an extension-side setting to enter his OpenRouter API key directly and connect `~typesafe/jev-latest`. Build a password input that sends only to the configured loopback companion, retains the key in process memory for the session, clears the input and returns only configured status. Do not persist it in browser storage, files, logs, exports, canon or chat. Saving a key alone does not start requests. Explicit user Start Jev activates analysis at the selected interval; Stop Jev stops requests and Disconnect clears the session key. Agent verification uses fixtures and no paid API calls or real credentials. This is the connection workflow Isaac requested, not evidence of a configured or active provider.

Isaac also authorizes compiling sanitized public scraped readings and historical records into a structured text/JSON decision packet, with optional screenshot backup when repeated scans are incomplete. The full local historical archive remains separate from the compact provider packet. Public-region images must exclude account information before transmission; unsafe or unavailable capture is skipped. This authorization does not permit financial execution, account-history harvesting, secret disclosure, unknown paid historical data sources or resuming the paused Luna experiment.

## User-controlled autofill source build, November 14

Isaac subsequently clarified that he requests extension software capable of autofill, with activation entirely the user's choice in Settings. Build source and isolated form tests for a default-off mode with a manual strength threshold, a one-contract quantity, and the current recommended limit. The already-open ticket must uniquely match the verified market, round, side and supported limit-price field mapping. Submission stays manual. Agents do not activate or operate autofill against a live financial ticket, click review/submit controls, or execute or delegate real trades.

This updates the earlier preview-only source scope; it does not change the assistant's live-action restriction. Read-only inspection of the actual Robinhood form informs mapping. Synthetic fixtures alone do not prove installed Robinhood compatibility. Report source, offline checks, installed diagnostics and user-performed live testing separately.

History-based threshold adjustment is future roadmap work. When built, threshold-change recommendations default on; automatically applying them defaults off and requires a separate user setting. Manual control and override remain available. Gather original decisions and separately labeled outcome evidence before evaluation, without claiming past results guarantee profit.

## Explicit Live Sync and position-aware source scope, November 15 UTC
Isaac selected continuous updates while Live Sync is enabled, pausing if he edits the form. He then requested current-position recognition and Buy more/Hold/Close proposals with the same rating system in0.0.5. This authorizes source and isolated tests of those user-controlled features, not agent use of a real ticket. A deliberate user side/action selection binds the session to one verified round, side, operation and ticket. Stale inputs, changed mappings or manual edits pause sync; reactivation is explicit. Agents never exercise review, submission, closing or cancellation controls.
Read only matching-current-contract position fields into browser session memory. Do not persist, export or transmit positions, balances or private account screenshots through the public observation pipeline or to Jev. Missing/ambiguous position or pending-order state is unknown, not zero exposure. Existing quantity and round limits remain binding; Buy more may be displayed but blocked. Close quantities must not exceed verified available contracts.
Separate YES/NO gauges and Buy more/Hold/Close ratings are estimates at the applicable price, not guaranteed outcomes. Buy and sell targets retain distinct semantics and missing fees remain unknown. No full auto submission in0.0.5.
Isaac explicitly approved this bounded update's included usage through95%, with tests/review and no paid API calls or live financial order testing. All unrelated backlog and paused routines retain their existing holds.

Live Sync waiting clarification: an expired, absent or below-threshold proposal on the unchanged verified ticket causes zero-write ARMED/waiting, not revocation of the user's continuous-sync opt-in. Fresh eligible data may then update the fields. User edits, identity changes, review/navigation, Stop or loss of ownership still require explicit reactivation. This replaces the earlier blanket stale-input reactivation wording.

## Included-usage continuation — November 15, 2026

Isaac explicitly extended this current 0.0.5 update to one percent remaining, meaning a stop at 99 percent used. This supersedes the earlier 95 percent stop for the same scoped implementation, tests, independent review and authorized installation. Native account readback at 06:21 UTC showed 95 percent used, ordinary included usage available, weekly reset 1794819017. No paid fallback, account changes, unrelated work or agent operation of real financial controls is authorized by this extension. Preserve the prior stopped run and resume through PMAI-LIVE-SYNC-RECOVERY-20261115-01.
