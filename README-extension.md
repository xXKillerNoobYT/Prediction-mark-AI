# Run the BTC collector core

Run `JEV-EXTENSION-20261114-01`. Root owns independent review, the authorized Edge installation, and live acceptance. The builder has not installed the extension or operated Edge for this slice. The existing entry hold remains active and the popup displays WAIT. The installed-core companion always starts with its provider disabled and does not read a provider key.

## Start the local companion

1. After independent review, load the `extension/` directory as an unpacked Edge extension through the authorized installation workflow.
2. Copy its public extension ID into `EXTENSION_ID` in the terminal environment.
3. Run `node companion/server.cjs` from this repository. It binds only to `127.0.0.1:8765`. No daemon or scheduled service is installed.
4. Open the extension popup and select **Find BTC event**. It creates or reuses its own event and BTC spot tabs. It leaves unrelated tabs alone.
5. Read the public snapshot with `Invoke-RestMethod 'http://127.0.0.1:8765/snapshot'`. This endpoint is a JSON API, separate from the blocked local HTML preview.

Local reads need no secret or Origin header. Writes require the configured extension Origin, the exact loopback Host, JSON, and the custom request header. Foreign browser Origins are rejected. The extension needs storage and the declared host access; it does not request the broad tabs permission.

## Read snapshot availability

The API returns the event URL, verified UTC window, threshold and provenance, selected-side bid and ask, normalized About terms, public round key, BTC spot context, observation times, age, expiry, missing fields, collector phase, and log status. The opaque exchange instrument ID remains unknown. BTC spot is context and is not the settlement feed.

`unavailable` means there is no event observation or the collector was explicitly stopped. `stale` means the event window or thirty-second quote lifetime expired. `incomplete` means the observation is recent but a required field is missing or conflicting. Only `fresh` with `usable: true` has all required public fields. A fresh snapshot is not an entry recommendation. Spot freshness is reported separately.

The companion starts without a cached event after restart. A late observation or phase notification cannot undo **Stop observing**. Only explicit activation resumes it. Collector state describes received observations, not a process-liveness guarantee. A stopped collector retains its last numbers with unavailable status.

## Set observation cadence

The popup persists an integer interval from 1 through 60 seconds. The default is five seconds. The collector uses one timer. It switches to one second during the final minute of a verified round and for up to sixty seconds after its cutoff. Verifying the next current window restores the configured interval. Sixty-second polling still expires quotes after thirty seconds.

The collector attempts the exact observed **View current event** control before recovery reloads. Recovery is limited to its owned event tab, at least fifteen seconds between reloads, and at most three reloads per transition. Exhaustion reports `recovery_failed` and backs off to at least sixty seconds. Stop overrides burst and recovery. A new explicit activation starts a new recovery attempt; its previous public observations remain in history.

## Inspect records and checks

Sanitized append-only records go to ignored `runtime/records.jsonl`. The log stops accepting writes at 10 MiB and reports unavailable rather than overwriting records. Snapshot reception continues if logging fails. The extension retains at most twenty snapshots; companion duplicate and signal-reference indexes retain at most one thousand entries. Outcome references are checked within the current companion run and are not reconstructed after restart. There is no outcome-entry UI in this core.

Run `node --test test/*.test.cjs`. The suite includes synthetic nested-DOM collector checks, fake-clock burst and timer checks, HTTP snapshot tests, redaction, stop races, expiry, and a mocked provider. Synthetic fixtures do not prove live Edge behavior.

The dormant experimental recommendation function compares separately supplied YES and NO forecasts with method, version, and assumptions. Strength is a heuristic, not a win probability. Six is a watch; seven or above can qualify subject to the other gates. No outcome forecasting method is connected in the installed core. Jev action confidence is not an outcome probability. The two-cent opening and closing fees in scenario math are hypothetical; entry60 to exit70 yields6 cents after those assumptions.

## Remaining acceptance and next slice

- [100%] Implement collector, snapshot API, cadence, and bounded recovery.
- [100%] Verify offline behavior with deterministic tests and syntax checks.
- [0%] Independent review of the frozen commit.
- [0%] Root-owned Edge installation and live snapshot freshness and rollover verification.

Visual HTML preview is NOT_RUN. Browser Use rejected the `file:` URL under its URL security policy with the reason "The requested URL protocol is not allowed. Allowed protocols: http:, https:." It prohibited alternate routes to achieve that preview. The builder did not retry or route around the denial. This was not an automatic approval-review rejection.

The immediate next slice is documented browser screenshot support for a public-market-only crop, bounded to the active owned tab, with measured input cost. It is not implemented here. No account screenshots, holdings, credentials, raw DOM, or private transcripts belong in logs or provider input. The future Legend context adapter is outside this core. Paid provider evaluation and financial execution remain unauthorized.
