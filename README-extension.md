# BTC market observer

Run ID `JEV-EXTENSION-20261114-01`. This is an offline-first development candidate. The current loss and protocol hold forces WAIT. No order controls, trade execution, or paid provider calls are enabled.

Open `extension/popup.html` in a browser for an offline preview. The preview does not connect to Robinhood. Run checks with `node --test test/*.test.cjs`.

The extension is not installed. For a future authorized test, configure `EXTENSION_ID` to the exact browser extension ID and run `node companion/server.cjs`. The companion binds to `127.0.0.1:8765`, accepts only that extension origin, and stores allowlisted records in ignored `runtime/records.jsonl`. It has no provider route and makes no paid requests. Do not add a key to the extension. No service or daemon is installed.

The event parser reads public labels only. Missing or ambiguous date, window, fees, settlement rules, and probability edge keep the signal at WAIT. The displayed strength is a heuristic, not a probability. BTC spot is context, not settlement evidence. The two-cent transaction fee in `hypotheticalNet` is an assumption, not an observed fee. No holdings, balances, private transcripts, or raw page content belong in records.

Live page behavior, rollover, browser permissions, and provider integration require independent verification. The existing experiment hold is not cleared by this build. The candidate cannot submit or prepare orders.
