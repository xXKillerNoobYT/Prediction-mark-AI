# Run the BTC observer and local exports

Run `JEV-EXTENSION-20261114-03` adds the shared side panel, visible-panel collection requests, RAM-only Jev configuration, experimental outcome forecasts, and bounded public context/history. Builder verification uses fixtures only. Independent review and root-owned runtime restart are pending. The builder did not operate Edge, capture images, restart the existing companion, use a real key, or make a real provider request.

- [100%] Implement the bounded panel, configuration, packet, and request lifecycle.
- [100%] Verify security, stale-response, history, cadence, CLI, and regression behavior offline.
- [0%] Independent review of this run's frozen head.
- [0%] Root-owned runtime update and live verification.

## Run 03 controls and limitations

The toolbar opens the side panel. **Open compact view** preserves access to the shared compact UI. Current information and Recommendation are separate. The accessible strength meter appears only for a current guarded recommendation, with an explicit uncalibrated label. Save the password field directly to the fixed loopback companion; the field is immediately cleared. The key lives only in companion RAM. It is not stored in browser storage, files, logs, exports, or returned state. **Save** leaves requests stopped. **Start Jev**, **Stop Jev**, and **Disconnect** are explicit controls. Disconnect clears the RAM key. No actual key or provider request was used in builder tests.

The model alias is `~typesafe/jev-latest`. An explicit [Noul settlement question](https://openrouter.ai/docs/guides/community/jev-tutorial) produces an uncalibrated pYES, separately from action confidence and the heuristic 1–10 rating. Deterministic guards compare available actual asks, enforce a hypothetical 2¢ opening fee plus 3¢ margin, and floor maximum limits to whole cents. Missing opposite asks stay unknown. A contradictory action versus the observed scenario edge yields WAIT. These are one-contract research previews with no order controls. Human entry-state buttons are round-bound and RAM-only; reported entry blocks another entry candidate. They do not clear the separate Luna hold or verify a fill.

Start permits requests only through visible-panel ticks, at the selected 1–60 second provider cadence, without overlap or backlog. Stop, Disconnect, stale inputs, changed round/terms/quotes/spot, or expired original input lifetimes suppress late and cached candidates. Expiry uses the oldest original spot timestamp, quote timestamp, or cutoff. Refreshed identical values do not extend that forecast's original lifetime. A network failure hides cached BUY output. Closed or hidden panels disclose reduced cadence; no timer-throttling workaround is used.

Changing collection seconds runs an already-overdue scan immediately. An expired BTC check prioritizes the observed **View current event** control before network logging, even if the three-reload budget is exhausted; it still clicks once and requires a verified new window. No fourth recovery reload is introduced. After an extension update, root must reload the two owned tabs so their content scripts match the accepted source.

An invalidated extension context terminates its old collector timer without further Chrome API calls. Initial storage rejection is handled too. Ordinary collection errors remain visible while the extension context is valid. Root still owns the controlled tab reload and runtime verification.

`GET /context` and **Export current context JSON** expose the public packet supplied inline as documented Decisions state, not a local file path. It has current, price-history, round-history, and versioned-strategy sections. Retention covers at most 3600 spot timestamps and eleven round buckets; packets include available last-minute samples, scrape-derived short/minute OHLC, ten prior observed rounds, original forecasts, and separately labeled later outcomes. Historical evidence is cut off by both source time and receipt time. Legacy records become known at restore time. Conflicting duplicate spot timestamps are flagged rather than silently selected. Startup restores sanitized available repository records once.

The useful-context target is 5–10k tokens, an estimate until actual usage is reported. JSON is bounded at 48 KiB without padding; bytes are not presented as measured tokens. Missing month/year backfill, full-day regime evidence, balanced similar cases, top-result rankings, and lessons remain explicit unknowns. The 10 MiB append-only log cap remains a capacity limitation; no records are silently overwritten. JSONL and CSV preserve issued forecast fields, source timestamps and receipt times, model usage, and input fingerprints/hashes. Earlier forecasts are not rewritten after outcomes.

Screenshot fallback defaults off, with an adjustable 1–10 incomplete-scan threshold over the last ten distinct completed attempts (default two). Unknown-round attempts count separately and reset on verified transition. Run04 adds a guarded About-only capture path described below; actual live availability remains unverified. Image bytes never enter logs or exports. Legend's labeled-field parser preserves Today, 52W, and 24h-volume provenance, but live selectors are unverified: actual Legend data remain unavailable. Today is never relabeled as a rolling 24h range.

The [Side Panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel) uses the sidePanel permission. Run04 additionally requests activeTab for guarded visible-tab capture after the user invokes the extension on the current event; it adds no all_urls grant. Visible-panel ticks address the two owned content tabs through fixed collection messages; they do not create fake tab activity. The real CLI smoke test uses an isolated ephemeral loopback port, never the running companion's port. PR creation remains awaiting the user's interactive form submission; it is not an approval denial and was not retried.

Run `JEV-EXTENSION-20261114-02` adds local exports and visible popup status to the reviewed collector core. Root independently verified the earlier core's 25 tests and seven syntax checks. This run needs independent review of its own frozen commit. Desktop installation, real browser downloads, live snapshot freshness, live rollover, and sustained hidden-tab cadence remain NOT_RUN. The builder did not operate a browser in this run.

The popup says **No prediction** while the provider is disconnected. The entry hold remains visible. Stored deterministic hold records are not model predictions. The companion starts with its provider disabled, reads no provider key, and performs no paid requests.

## Start the companion at the original repository

1. Complete independent review and the authorized installation workflow through the existing owner. Existing browser-verification blocks must be resolved without a bypass before another installation attempt.
2. Set `EXTENSION_ID` in the terminal environment to the installed extension's public ID.
3. Run `node companion/server.cjs` from the original repository. The server binds only to `127.0.0.1:8765`; it installs no service or schedule.
4. If the repository is outside the default location, use `node companion/server.cjs --repo-root "C:/path/to/Prediction-mark-AI"`.
5. Select **Find BTC event** in the extension popup. It creates or reuses its owned BTC event and spot tabs. Overlapping activation clicks are coalesced. Stop cancels an activation that is still waiting for tab creation or a companion response.

The default repository root is the user profile's `GitHub/Prediction-mark-AI` directory. An explicit root must be an absolute local project directory with Git metadata and its README. New writes use `<resolved repository root>/runtime/records.<computer-name>.jsonl`, derived from the platform hostname. The legacy `runtime/records.jsonl` remains read-only and unchanged. Neither the installed extension's location nor the terminal's working directory determines that destination. Browser Downloads is only an export destination, never the authoritative runtime log. The resolved log path appears locally in the popup, snapshot, and export metadata. It is excluded from provider input.

Local API reads require no credential. Writes require the configured extension Origin, exact loopback Host, JSON, and the custom request header. Foreign browser Origins are rejected. `--repo-root` is a local startup option; API requests cannot select a file path. The extension adds no downloads or tabs permission. Its named permissions are storage, sidePanel and activeTab.

## Read public status

The compact popup shows the current event and UTC window, selected side and bid/ask, threshold, BTC context, observation age, missing public fields, collector state, provider state, and expected or resolved repository log destination. These fields are visible outside **Reason**. A saved `Recording` value is labeled **Last write report**. Companion reachability is shown separately with its last-check timestamp, so an old write report cannot imply current connectivity.

Read the JSON snapshot with `Invoke-RestMethod 'http://127.0.0.1:8765/snapshot'`. It includes normalized About terms and provenance, public round key, collector phase, log status, ages, and expiry. The opaque exchange instrument ID remains unknown. BTC spot is context and is not the settlement feed.

`unavailable` means there is no event observation or the collector is explicitly stopped. `stale` means the window or thirty-second quote lifetime expired. `incomplete` means the observation is recent but a required field is missing or conflicting. Only `fresh` with `usable: true` has all required public fields. A fresh snapshot is not an entry recommendation. Spot freshness is reported separately. A late observation, status message, or superseded activation command cannot clear Stop.

## Export local records

Select **Export JSONL** or **Export CSV**. The popup first requests the available companion repository log. This log may span process restarts, but does not establish full experiment coverage. Every row is re-sanitized through the same public-record schema used for collection. Invalid or unsupported records are skipped and counted. Public observation, spot, deterministic hold, reference, and explicitly user-reported outcome records retain their recorded timestamps and evidence labels. No outcomes are generated by exporting.

If the companion export cannot be retrieved or validated, the popup exports only the last twenty retained snapshots. The filename, popup result, JSONL metadata, and CSV coverage column all identify `last_20_snapshots`. This fallback is never called a full session. Its resolved log destination is unverified. Empty exports retain metadata with zero records.

JSONL begins with an `export_metadata` line, followed by sanitized records. CSV has one record per row with stable columns and repeated coverage metadata. Both formats include schema version `btc-public-records/v1`, generated UTC time, record and observation counts, recorded time range, skipped and dropped counts, partial-record-set status, and local log provenance. CSV quotes embedded commas and quotes and protects formula-leading text. Provider state and absence of model predictions remain explicit. Export files are local browser download requests; actual file saving is not proven by offline tests.

`GET http://127.0.0.1:8765/export` returns the sanitized JSON bundle used by both formats. It reads only the companion's configured log. It does not accept arbitrary file paths or remote URLs. User paths in export metadata are local provenance and must not be copied into future provider input.

## Preserve cadence and records

The popup persists an integer interval from 1 through 60 seconds, default five. The collector uses one timer and bursts at one second in the final verified minute and for at most sixty seconds after cutoff. A verified next window restores the configured cadence. Quotes still expire after thirty seconds even with a sixty-second interval.

The collector attempts the exact observed **View current event** control before recovery reloads. Only its owned event tab is eligible. Recovery waits at least sixty seconds, then uses120/240-second reload backoffs, with at most three reloads per transition. Exhaustion reports `recovery_failed` and backs off to at least sixty seconds. Healthy polls only read the DOM; the one-second burst is not a page reload. Stop overrides cadence, burst, recovery, and an in-flight activation. Ordinary scans, interval changes and activation preserve the attempt budget; a verified new window resets it.

Each append-only computer log is Git-ignored and capped at 10 MiB. A full or unwritable log reports unavailable without overwriting old records; snapshot reception continues. The extension retains twenty snapshots. Duplicate and signal-reference indexes retain one thousand entries. Outcome references are checked against admitted signal/forecast references restored at startup and those recorded in the current run. Ambiguous or conflicting references are withheld from restored history. This slice adds no outcome-entry UI.

## Verify and review

Run `node --test test/*.test.cjs`. Offline tests exercise real collector and popup handlers with synthetic DOM, browser, transport, and clock fixtures. They check redaction, CSV round trips, coverage, original-repository log resolution, activation reuse and Stop races, API restrictions, expiry, and bounded recovery. They do not prove installed Edge behavior or file saving.

- [100%] Implement local export, visible status, original-repository logging, and activation correctness.
- [100%] Pass the bounded offline verification suite.
- [0%] Obtain independent review of this run's frozen commit.
- [0%] Resolve installation verification blocks and verify live freshness, rollover, cadence, and downloads.

The earlier local HTML preview was rejected by Browser Use URL policy because the `file:` protocol was not allowed, with an explicit prohibition on alternate routes to that preview. Root later reported installation blocked by active-browser URL verification in both native interfaces. This builder did not retry or route around either block.

Live About-image acceptance, the future Legend context adapter, and live provider evaluation remain incomplete. Hidden-tab timing is a live acceptance gap; fake clocks do not establish sustained polling. No browser flags or anti-throttling workarounds are added. No account information, credentials, holdings, raw DOM, screenshots, or private transcripts belong in these records. Financial execution and order preparation remain outside the extension.


## Run04: side panel, Settings and guarded About images

`JEV-EXTENSION-20261114-04` applies the approved mint/charcoal layout in version0.4.0. Overview prioritizes a valid recommendation, otherwise observations. Activity contains diagnostics, reported session usage and local public exports. Settings opens the dedicated extension options page from either view or the browser options menu. The icon is from [Lucide](https://github.com/lucide-icons/lucide), with its license in `extension/icons/LICENSE`.

Settings saves the observation interval immediately to extension storage and reads Jev's actual session configuration from the companion. Both intervals accept1–60 seconds independently. Reopening hydrates saved values; refresh leaves focused or unsaved edits intact. Key Save/Start/Stop/Disconnect stay session-only. Options has no timer, collection heartbeat or model heartbeat. Its explicit status refresh and control replies carry last-check timestamps. Proposed order, sizing and early-close controls remain disabled previews.

Screenshot fallback defaults off. When enabled and the incomplete-scan threshold is reached, the visible side panel may request a real crop of **About / settlement terms only**. The current implementation requires those terms to be verified already; it cannot recover missing About terms, quotes, spot data or stale inputs. Chrome first returns the full visible-tab bitmap, which may include other visible page content, temporarily into browser RAM for local cropping. The full bitmap is never saved to disk or browser storage, exported, or transmitted to localhost or the provider. Only the verified public crop is sent. The user must invoke the extension on its active owned event tab and put the whole About section in view. Capture never scrolls or activates tabs automatically.

The guard requires the exact recognized public question and settlement sentence with no extra text; rejects controls, media, unknown tags, generated or unbounded paint, covered content and unsafe geometry; checks the same active tab/window/round/zoom and DOM/scroll state around capture; crops inward in memory; and pads only blank pixels where minimum image dimensions require it. A page that cannot satisfy these checks reports unavailable. Strict real-site compatibility and activeTab permission are live acceptance gates, not proven by fixtures.

Only the cropped PNG reaches the fixed loopback image endpoint. A one-use companion token binds it to the running session, round and issuance time. PNG dimensions, decoded bytes, chunks, CRC and decompressed bounds are checked; the image expires within15 seconds with a15-second cooldown. Stop, disconnect, opt-out and rollover invalidate image state and responses. Image bytes and capture tokens never enter the public packet, repository log, context export or record export. Forecasts retain only sanitized image metadata and the shorter expiry. A missing executable quote still yields WAIT even after research-only image analysis. The multimodal envelope follows [OpenRouter Decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions).

Upload cancellation is best-effort after bytes have been sent; it cannot recall already-delivered data across processes. An acknowledged companion Stop or collector Stop invalidates grants, images and in-flight results. An immutable verified public crop can remain valid for the same round for its bounded lifetime; the event tab need not stay active throughout provider analysis.

Offline checks cover the actual page handlers, options registration, saved-value hydration, no options heartbeat, stale/disconnected output, crop/overlay/race rejection, session token lifecycle, bounds, metadata-only exports and expiry. Independent exact-head review and installed Edge/live provider/capture acceptance remain separate. No real key, paid provider request, runtime restart, browser reload, order preparation or submission was performed by this builder.

Builder verification for this candidate: `node --test --test-reporter=spec test/*.test.cjs` passed78/78; `node --check` passed all17 JavaScript/CJS source files under `extension/` and `companion/`; manifest/options registration and asset links for all three HTML pages passed; `git diff --check` passed. Earlier test counts above describe earlier runs. Full-round Pending startup is future roadmap work and is excluded here.

Independent review repair R1 includes `html` and `body` in page-paint inspection. The regression reproduces the omitted roots before the fix, then rejects both roots' `::before` and `::after` content even when it ignores pointer hit-testing.


## Run05: computer-specific logs and shared public history

`JEV-EXTENSION-20261114-05` derives `records.<computer-name>.jsonl` from the platform hostname, never an API parameter. Host labels are lowercase ASCII letters/digits/hyphens,1–63 characters, with no leading/trailing hyphen. Empty, reserved, Unicode, separator and unsafe names are rejected rather than lossily mapped or truncated. Case-only file aliases are refused. Two physical computers with the same hostname need distinct names before combining their logs; this build does not invent a suffix or overwrite a copied source.

Each computer appends only to its configured own file. It does not move, delete, rewrite or migrate the legacy log or another computer's file. All files under `runtime/` remain Git-ignored. No history was committed or shared by this source change. Source sharing, recipient access, copied-history delivery and the running companion restart remain with the coordinator.

The aggregate reader considers only the legacy filename and valid machine-log names in that same runtime directory. It re-sanitizes the existing public record schema, retaining its market observations, forecasts, original decision times and outcome fields; unrelated account fields and unsupported records are excluded. Original files remain intact. It rejects symlinks/reparse points, hardlinks, ambiguous names and unsafe directories. New directory creation is limited to a direct `runtime` child of an existing validated parent. Existing-file IDs are compared before and after opening; new files use exclusive creation. On this Windows host path stats report volume0 while handle stats report a volume ID, so matching exact BigInt file IDs within the rechecked non-reparse directory is required. These checks are bounded race defenses, not an atomic guarantee against a malicious concurrent filesystem actor.

Loading is bounded to32 source files,10 MiB per file,32 MiB total bytes,50,000 nonempty lines and25,000 exported records with a10 MiB record-output budget. The directory scan is capped at1024 entries and each record at64 KiB. File exclusions, invalid/future records, output limits and incomplete sets are explicit metadata. Within the admitted read set, records have stable global chronological ordering; the latest records survive output limits. Exact sanitized copies deduplicate independently of receipt/provenance fields. Different prices or forecasts at the same time remain distinct. Repeated same-round deterministic WAIT signals remain valid history. Conflicting forecast identities sharing a reference retain source provenance and remain in exports, while ambiguous linked history is withheld from Jev rather than silently associated.

Imported and legacy records are known locally no earlier than their load time. Aggregate exports use that trusted effective receipt time and preserve original observation/decision timestamps. Local source metadata includes computer/legacy identity, original receipt ranges, duplicate counts, exclusions and reference conflicts. It survives JSONL/CSV export and browser re-sanitization. Machine names, filenames and paths do not enter Jev's context; only bounded coverage counters do.

**Copied history enters Jev's context only when the companion starts.** Export reads the available files again on request, so a new copy can appear in an export before it appears in the running context. Restart requires a coordinated user handoff because it loses the RAM-only key/session. The active companion and live user session were not restarted or altered by this builder. The existing local Activity destination and export hint identify the computer-specific write file; `/snapshot` also exposes the startup source list locally.

Run05 builder checks: `node --test --test-reporter=spec test/*.test.cjs` passed89/89; all18 source syntax checks and `git diff --check` passed. The11 new log-store tests and five export tests passed together. Native directory-link creation was unavailable in this test environment; hardlink refusal and file-identity replacement were exercised. Runtime ignore checks passed for both filename forms. Independent review, live restart/readback and sharing remain separate stages.


## Run06: persistent estimates and in-panel controls

Isaac's requested release label for this update is **0.0.5**. Earlier source labels0.4.0 and0.5.0 remain historical checkpoints; the current manifest now uses0.0.5. The following autofill source unit retains this same requested update version.

`JEV-EXTENSION-20261114-06` keeps the recommendation above observations without moving it when inputs change or a forecast expires. Predictions and Observations show that fixed summary. Settings, Executions and Activity open their own content immediately. Settings now runs inside the sidebar; the standalone options page remains a pop-out shortcut. There is still one visible-panel heartbeat and no standalone Settings heartbeat. Predictions has explicit Start/Pause Jev. Observations has independent Start/Pause controls. Execution controls remain disabled.

The last immutable forecast is separate from the currently eligible recommendation. Original pYES, strength, round, input time, expiry and quotes produce passive price targets for each side. Original estimates remain visible after a price change, Stop, expiry, disconnection or rollover, with current validity and WAIT reasons. The UI never substitutes newer quotes into an older estimate or extends its expiry. Without a valid original forecast there are no estimate numbers. The shared browser helper supports the older running companion's `lastForecast`, so target display does not require a runtime restart or key migration.

The disclosed whole-cent policy uses hypothetical2¢ opening fee and3¢ margin. For side probability p, maximum M is floor(min(99,100p-5)); below1¢ all target prices are unavailable. With that side's original valid bid/ask, low offer L=max(1,min(floor(bid),M-2)) and recommended R=clamp(floor((bid+ask)/2),L,max(L,M-1)). Thus1<=L<=R<=M<100. Maximum is red, minimum/low offer orange, recommended green. Unknown opposite quotes stay unknown. Green is the default extension analysis proposal, not proof of entry eligibility, a fill, measured fill odds or profit. A below-ask offer may not fill. Any scenario net edge uses the original observed ask and the labeled fee assumption. The active signal explicitly labels the recommended target instead of displaying an unlabeled legacy maximum.

All earlier BUY gates remain: current matching inputs/round, freshness, actual quote/value checks, strength, entry state/hold and running/reachable provider. The companion adds structured reason codes and estimate-validity status without relaxing those gates. Model WAIT and an ask above the maximum remain WAIT even when conditional prices are displayed.

The original run06 checkpoint preserved Jev's running intent when observations paused. Isaac's later four-case control correction below supersedes that behavior: stopping observations now stops Jev, while observation-only collection remains available. The production service/session was not restarted, no real key was read or migrated, and no live order fields were edited by this builder. User-controlled ticket autofill requires its separate source/mapping review; history-based threshold selection remains roadmap work.

Run06 builder checks: full regression101/101, including nine estimate/backend tests and sixteen page-handler tests; all19 source syntax checks and `git diff --check` passed. One shared canonical decimal helper governs displayed maximums and entry ceilings, with actual YES/NO gate-boundary regressions. The coordinator independently rendered the current, changed, expired, paused and empty states plus narrow panel/options views. Frozen-head review and installed acceptance remain separate.


## Current control correction

`JEV-EXTENSION-20261114-06-CONTROLS-01` applies Isaac's explicit one-way dependency. Start Jev automatically starts observations first; Stop observations stops both; Start observations alone does not start Jev; Stop Jev leaves observations collecting history. Prominent overview/header buttons switch their own Start/Stop labels. A confirmed stopped session says **Stopped — waiting for Jev** in the recommendation; retained numbers are historical estimates. These controls stop analysis/collection and do not cancel financial orders.

Queued Start cannot override a later Stop. A reopened panel reconciles a running provider with stopped observations to Stop. An unconfirmed Stop is labeled as unconfirmed and blocks new requests in that panel instead of claiming success or silently resuming. Collector Stop no longer accepts the superseded preserve-Jev-running flag. Session keys remain in RAM; stopping does not disconnect them.

Order lifecycle requirements remain distinct: submission pending, open order pending, entry filled, close pending, close filled and contract quantity. A pending entry is not ownership; a pending close does not reduce owned quantity before its fill. Before a confirmed fill both sides can be entry candidates; afterward the same-round entry hold blocks opposite/repeat entries. The current simple acknowledgement is not a verified order ledger; richer lifecycle/quantity support is still unbuilt and must use scoped fill evidence or explicit user reports, without persisting private holdings.

For upcoming dual-quote work, [Robinhood's event-contract explanation](https://robinhood.com/us/en/learn/articles/what-are-event-contracts/) says complementary prices need not add to$1, and its [trading documentation](https://robinhood.com/us/en/support/articles/trading-event-contracts/) identifies ask as the natural buy price. Those sources do not establish a verified opposite ask by subtracting one displayed ask from100. Actual per-side quotes, timestamps and provenance remain necessary. The following run08 adds dual-quote source support; installed acceptance and ticket autofill remain open.

Control-correction verification:108/108 regression tests, including34 focused control/backend/estimate cases; all19 source syntax checks and `git diff --check` passed. No production request, key access, tab action or runtime restart was performed by this builder. Manifest remains0.0.5.

Independent control-review repair removes duplicate Predictions buttons, requires verified provider state before claiming both stopped, and lets a newer explicit Start replace an earlier canceled activation without defeating a later Stop. The controls-only candidate passed111/111 tests and19 syntax checks in an isolated archive of its committed dependencies, while separate dual-quote work was held outside that check. The single overview/header toggle remains; Settings keeps its setup controls.

Pending Stop/disconnect requests retain the last observed provider state rather than optimistically rewriting it. Until acknowledgement, observer text reports an unconfirmed Jev stop and model requests remain blocked. The deferred-transport regression adds the112th controls-only test; all112 passed against the isolated committed dependency set.


## Run08: actual dual quotes and bounded liveness diagnostics

`JEV-EXTENSION-20261114-08` addresses [GitHub#4](https://github.com/xXKillerNoobYT/Prediction-mark-AI/issues/4) and the source-diagnostic portion of [GitHub#2](https://github.com/xXKillerNoobYT/Prediction-mark-AI/issues/2). It reads both public sides when the DOM exposes both, or retains the actual opposite-side observation when the user switches. It never clicks the order-side buttons to collect data and never calculates an opposite ask as100 minus the displayed ask. Each side keeps its own observation time and provenance. Legacy observations are labeled as legacy rather than claiming new DOM evidence.

Cache reuse requires the same verified event URL, window, target and current settlement terms. A changed/unverified identity or conflicting reading clears reuse. Stale quotes can remain visible with their age, but cannot rank as executable candidates. Both fresh sides can be used without inventing a selected side. Exact original per-side timestamps also bound issued forecast expiry; a newer container timestamp cannot refresh an older quote. Same-price later refresh cannot promote a formerly stale side in an old model result. Conditional maximum remains separate from executable quotes; stale original quotes cannot create green recommended offers or a scenario net edge.

The background retains the full local cache but posts direct current observations. The updated companion merges same-round sides itself and logs their original timestamps. This keeps posts to the older running companion from re-timestamping a cached quote. **The companion must be upgraded for both-side Jev context.** Until that coordinated restart, the panel labels its local two-side history and the backend limitation. A restart loses the RAM key/session; this builder did not restart it, read/migrate a key, start Jev, or make a real provider call.

Tab-message deadlines release stuck collection/status gates. Activity shows bounded per-tab reply/timeout and browser-reported frozen/discarded flags, plus allowlisted extraction booleans, counts, action plans/attempts and reload count. Metadata contains no DOM/account text or existing order values. It does not change focus, wake tabs, change browser settings or reset the three-reload cap. Edge Sleeping Tabs was observed by the coordinator; the keep-active site exception and live acceptance are separate from this source change. A deadline prevents a permanent wait but does not prove the cause of any particular stalled scan or fix every rollover condition.

Manifest remains0.0.5. User-enabled ticket autofill is still unbuilt; no ticket fields, review, submit or cancel controls are operated here. Full-session automatic operation and cost/net-profit reporting remain future plans, not part of this update.

Run08 verification:129/129 full tests, including eight dual-quote core tests, six integration regressions, two background bridge cases and28 page-handler cases; all19 source syntax checks, three-page asset/unique-ID checks and `git diff --check` passed. Tests use fake provider responses only. Independent exact-head review, updated-companion handoff and installed/live acceptance are not claimed by the builder.

## Run09: bounded reloads and simultaneous side estimates

`JEV-EXTENSION-20261114-09` raises recovery reload backoff to60/120/240 seconds and preserves the three-attempt budget across same-window healthy scans, settings changes and observation restarts. An observed current-event control still takes priority. Resuming observations performs an immediate DOM scan. The overview has two stateful Start/Pause controls; pending observation actions disable their toggle until resolved. Settings retains setup controls.

YES and NO now each show their orange minimum/low offer, green recommended limit and red maximum simultaneously, with original quote timestamps. The side dropdown and duplicate Observations start/pause buttons are removed. Retained estimates remain distinct from eligible recommendations. Manifest remains0.0.5. Full order lifecycle/quantities and user-enabled ticket autofill remain unfinished; no order fields or submission controls are operated by this update.

Run09 verification:132/132 tests passed via `node --test --test-reporter=spec` with the explicit `rg --files test -g '*.test.cjs'` file list;43 focused collector/policy/page-handler cases passed. All19 source syntax checks, three-page assets/unique IDs, six simultaneous target elements, manifest0.0.5 and `git diff --check` passed. The initial directory-form test invocation was unsupported by this Node runner; the explicit file-list invocation above passed. Independent exact-head review and installed/live acceptance remain separate coordinator stages.
