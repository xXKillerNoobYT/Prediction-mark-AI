# Public-data backtesting

This research workflow compares original forecasts and passive-entry ideas using copied, sanitized public records. It does not control the running app or submit orders. PMAI-19 tracks this slice of PMAI-11, with entry-policy context in PMAI-7 and analytics in PMAI-13.

## Run a bounded study

Use Node 22 or newer from the checkout containing this script. Use absolute input/output paths and choose a new output directory under an existing parent for each invocation. The source runtime directory belongs to the running main checkout, even when the script runs in an isolated research worktree.

```powershell
node scripts/backtest-public.cjs --once --runtime "C:/path/to/main-checkout/runtime" --out "C:/path/to/study-parent/backtest-first"
```

The default selects three recent public archive segments, with a 32 MiB input bound and a 25,000-record bound. Selection and omissions are reported explicitly. These defaults produce a bounded sample, not a complete historical archive. Use `--segments`, `--max-bytes` and `--max-records` for an explicit bounded selection, and `--as-of` for a fixed ISO report cutoff.

This slice accepts only the canonical `records.isolwbox.jsonl`, its numbered public parts and `records.isolwbox.jsonl.shadow.jsonl`. It does not discover arbitrary runtime JSON files or private journals.

The output contains `dataset.json`, `report.json` and `review-packet.json`. Replay the same frozen dataset without accessing runtime:

```powershell
node scripts/backtest-public.cjs --once --dataset "C:/path/to/study-parent/backtest-first/dataset.json" --out "C:/path/to/study-parent/backtest-replay"
```

For a finite foreground collection/re-evaluation run:

```powershell
node scripts/backtest-public.cjs --watch-seconds 30 --every-seconds 10 --runtime "C:/path/to/main-checkout/runtime" --out "C:/path/to/study-parent/backtest-watch"
```

Watch output uses separate `snapshot-0001` directories, with at most 60 snapshots. The process stops taking new snapshots at its declared time bound; an in-progress bounded snapshot finishes before exit. It does not install a schedule, start an observer, change a provider setting or call a model. The report exposes whether evidence is sufficient; a successful command alone does not mean a strategy is profitable.

## What the three bid prices mean

Each side has its own targets, frozen with the information available when the forecast was issued.

| Color | Meaning | Evidence needed |
| --- | --- | --- |
| Yellow | An optimistic low resting bid that could plausibly fill before the current round ends. | A declared remaining-time horizon and evidence for the predicted price path and fill likelihood. |
| Green | The recommended passive limit bid balancing fill likelihood and expected net return. | Price-dependent fill estimates, win estimates conditional on filling, fees and a declared objective. |
| Red | The highest bid meeting the required positive net expected-value margin. | An estimated win probability, complete applicable costs, contract payout and a declared margin. |

Current bids and asks are observations. They are separate from these predicted targets. A later observed low is an outcome used to evaluate a prediction, never a replacement for the original yellow target. Green need not be the arithmetic midpoint of yellow and red. Missing target or probability evidence remains unknown.

For a one-contract hold-to-settlement scenario paying 100 cents if it wins, define `p(c)` as the estimated win probability conditional on a bid at price `c` filling. With fixed total trade costs `F`, expected profit conditional on filling is `100 * p(c) - c - F`, in cents. Price-dependent and outcome-dependent fees need their corresponding expected-cost terms. Red is the highest allowed price meeting the declared positive margin. Zero expected profit is break-even.

Define `q(c)` as the probability that the resting bid fills during its stated horizon. Expected return per offered opportunity is `q(c) * expectedProfitConditionalOnFill(c) - perCycleResearchCost`. This is the useful objective for comparing passive entries. Charge an already-incurred per-cycle provider cost once, including cycles without a fill. Do not multiply it by fill probability or charge it again for each forecast score.

The probability of YES winning given a YES bid fills and the probability of NO winning given a NO bid fills are conditioned on different events. They are not automatically complements. A cheap fill can coincide with worsening prospects. A quoted market probability, Jev strength rating, model confidence and calibrated conditional win probability are distinct measurements.

For illustration only, with a conditional win estimate of 60%, a fixed 2-cent total trading fee and no other cost, 58 cents is break-even and 57 cents is the highest whole-cent bid with strictly positive expected profit. A required 3-cent margin would instead cap the bid at 55 cents. This arithmetic does not establish that the 60% estimate is accurate or that either bid will fill.

At a 51% conditional win rate, paying 49 cents plus a hypothetical 2-cent total fee is break-even before provider costs. A win rate above 50% alone therefore does not establish profit. With constant fill probability `q`, conditional trading EV `E` and provider expense `A` per cycle, expected net over 100 offered cycles is `100 * q * E - 100 * A`, in consistent currency units. Actual estimates vary by price and round, so the report must retain the individual observations and costs. Earlier entry gives more time for price movement, but its advantage must be tested rather than assumed.

## Measurements kept separate

Forecast quality includes all eligible original forecast receipts, including untraded and WAIT cases. It reports its unresolved-outcome denominator and keeps repeated forecasts from one quarter separate from independent market cycles. Accuracy, Brier score and calibration describe forecasts, not realized trading profit.

Entry quality compares only targets recorded before their subsequent quote path. Public ask crossings for buys and bid crossings for closes can support hypothetical reference fills. Queue priority, available size, cancellation latency and actual execution remain unknown without the relevant evidence. A crossing is not a verified fill, and absence of a sampled crossing does not prove that no crossing happened during a gap.

Combined reference economics include trading fees and separately attributed provider expense, with skipped, unfilled and missing cycles visible. Known subtotals do not imply complete net profit. The existing shadow policy uses labeled reference assumptions, including a one-contract limit and hypothetical 2-cent opening and closing fees. It does not establish actual account returns.

The published Robinhood event-contract commission depends on contract price, quantity and subscription tier and is rounded up per order. Exchange fees also depend on the venue. A fixed 2-cent assumption is not a universal current fee schedule. Preserve the original recorded cost policy for historical evaluation and report its limitations. See the [Robinhood Derivatives fee schedule](https://cdn.robinhood.com/assets/robinhood/legal/RHD_Fee_Schedule.pdf) and [OddsJam expected-value calculator](https://oddsjam.com/betting-calculators/expected-value).

## Evidence and time boundaries

The dataset must identify its frozen as-of time, selected source-file prefixes, byte counts, hashes, rejected records, excluded segments and incomplete trailing lines. Public schema sanitization precedes export. Original source time, receive time, forecast input time and forecast issue time remain distinct. Dataset hashes establish correspondence to the captured bytes, not independent timestamp attestation.

Original forecasts can be joined only to matching contract identities and verified later settlement evidence available by the report's as-of time. Robinhood's reported settlement value and exact saved About terms are required for contract truth. Equality follows the saved contract wording. Robinhood BTC spot and Coinbase candle direction are separately labeled proxies.

The older Coinbase study's holdout has already been consumed. It remains development evidence and cannot become a fresh untouched test by renaming it. New retrospective model responses to old rounds are research hypotheses, not prospective forecasts. Select methods on earlier data and freeze a protocol before evaluating untouched later rounds.

## AI and runtime boundary

This workflow reuses original logged Jev forecasts and can prepare a public research-review packet. Its execution state is off. It does not request extra paid forecasts, read credentials, repurpose the repair-only Codex grant or create a new schedule. A dataset and a review packet do not prove that an automatic AI research executor is configured.

The running observer remains the public-data collector. Snapshotting copies its allowlisted public archive without changing its cadence, settings or files. Finite CLI watch mode is an explicit foreground invocation, not an installed recurring routine. Preserve the user's event and issue tabs and the incumbent's app/runtime custody.
