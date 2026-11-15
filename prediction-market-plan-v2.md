# Prediction-Market Experiment Plan

**Status:** Research and decision-support design only. No betting, orders, paid model usage, extension installation, or implementation is authorized by this plan. Isaac executes any real-money transactions.

## Wallet and limits

- Start with $5 in the prediction wallet. No separate $2 weekly loss limit, automatic replenishment, borrowing, or transfer.
- Initially at most one contract per 15-minute round: one entry followed by one early exit or settlement. No averaging down, re-entry, or doubling after losses.
- Continue until the wallet cannot fund an otherwise eligible position and applicable fees. One week is a review checkpoint, not an automatic stop. Skip a round if evidence or funds are insufficient.
- At a wallet value of $120, cap each round's all-in entry debit at 0.5% of current available prediction buying power. At $120 that is $0.60. Retain the one-contract ceiling and do not round up to force a trade. Whether the specific BTC market supports fractional contracts is unverified.

## Initial setup and round analysis

Isaac intends to start with the Edge GPT extension. Its actual capabilities, access, model selection, permissions, pricing and suitability are unverified; do not assume it can execute this workflow. No installation, configuration or real-money action is authorized by this plan.

Luna analyzes available opportunities. Consecutive 15-minute windows are opportunities, not mandatory entries. Before a recommendation, record the exact contract, exchange, settlement threshold and source, cutoff, timestamped executable bid/ask, spread, depth, estimated fees, thesis, opposing evidence, confidence, invalidation conditions, and evidence of positive expected net return. Mark unknown probabilities unknown.

An early exit may be warranted when the outlook deteriorates, even at a loss. Compare executable sale proceeds after future fees with remaining expected value. Do not hold solely because the entry cost is sunk. An exit cannot be guaranteed if liquidity, market closure, or order failure prevents execution.

## Reviews and adaptation

- **After a realized loss:** pause new entries until GPT-6 Astra at high reasoning completes a loss review. Resume at the next eligible open round only after review, subject to wallet and other controls.
- **Every five completed rounds:** run a batch review alongside the current operation; do not pause entry for this review.
- **Every ten completed rounds:** run a broader review alongside the current operation; do not pause entry for this review.
- **One week:** evaluate results without automatically stopping.

Only a loss triggers the review pause. Reviews should fine-tune the analytical strategy through versioned changes: old rule, proposed change, evidence, predicted benefit, test method, and evaluation window. Apply changes at a safe round boundary, not mid-round. Keep budget, position limits, pause logic and required authorization outside model control. Avoid treating every loss as proof that a rule was wrong.

When a position was profitable and then lost, inspect contemporaneous executable quotes and fees to evaluate whether an earlier exit could have preserved net profit. Test any proposed exit rule without assuming a perfect peak or a fill that was not available.

## Accounting and evidence

A standard winning contract's $1 is payout, not $1 profit. Settlement result equals payout minus entry cost and applicable fees. Early-exit result equals sale proceeds minus entry cost and opening/closing fees. Experiment net result also deducts attributable model/API and operating costs.

Robinhood describes probability-weighted commissions, rounding, a per-contract cap, and exchange fees, including fees on opening and closing. Check the actual contract and order preview, not a universal assumed fee. Settlement is governed by the specific exchange terms and designated data source; buying power may not immediately become reusable at the round boundary. The $5 wallet cap does not cap API charges; model pricing and a separate paid-usage budget are unresolved.

Maintain a ledger of recommendations, actual fills or simulations, timestamps, quotes, fees, outcomes, costs, strategy versions, reviews, drawdown and execution failures. Separate simulated from real results. A profitable week does not establish a durable edge.

Sources checked November 14, 2026:
- https://robinhood.com/us/en/support/articles/robinhood-event-contracts/
- https://robinhood.com/us/en/support/articles/event-contracts-settlement/
- https://robinhood.com/us/en/support/articles/trading-event-contracts/

## Future extension

If net profitability is verified after contract fees and model costs, consider building a browser extension connected to a program in Isaac's chosen repository and comparing cheaper supported OpenRouter models with the baseline. Deterministic limits, accounting, duplicate-action prevention and audit logs must remain outside the model. Repository, model availability, prices, permissions and platform compatibility remain unresolved. Building, installing, paid usage and real-money actions are separate decisions and are not authorized by this plan.
