# Prediction market assistant workflow

## Project memory for coding agents

- Before coding, diagnosis, review or installation, read [Observer facts](docs/observer-facts.md) and apply the relevant checks. Include that path and the issue scope in each subagent handoff. This instruction applies throughout the repository.
- Check relevant saved project memory when available. Verify changeable facts against the current code, logs and installed build. Report conflicts to the coordinator.
- When a repair establishes a reusable fact, update the relevant section with its verification method in the same review. Keep personal details, logs, live state and credentials out of this file and the facts file. Save private memory notes only when requested.

## Observer workflow

Isaac's workflow corrections, November 14, 2026. These instructions preserve platform safeguards, usage pacing, and active review holds.

- Use the Edge browser integration. Keep the Robinhood event tab open for Isaac throughout the workflow and after each turn. Mark it as a handoff before ending a browser turn so automatic cleanup does not close it. Never close it as routine cleanup.
- Keep Robinhood's BTC price page in a separate tab for live comparison. Do not replace an unrelated user tab. Price observations need fresh timestamps; Robinhood's crypto quote is not proven identical to the contract settlement feed.
- Read the current contract's About section beneath the chart for target, exact Yes/No condition, designated source, averaging method, and cutoff. Preserve equality wording exactly; do not infer terms from shorthand above/below.
- When an expired event offers View current event, use that button in the same event tab and verify the resulting window and target.
- Initially use one contract. Distinguish a draft, a placed order, a confirmed fill, and settlement. A placed order is not a position available to close. Never infer a fill from Isaac saying an order was placed.
- Isaac requests analysis balancing net profit, probability of winning, and realistic fill likelihood. A low bid alone is not evidence of positive expected value. State unknown probability and liquidity honestly.
- Where draft preparation is permitted and authorized, use Contracts, quantity one, a limit price, and Good till date. Leave Review order and all final submission controls untouched. Isaac decides whether to submit.
- After a confirmed entry fill, use the actual fill and fresh executable close quotes to calculate an early-close draft for Isaac's decision. Prioritize realistic exit execution if the outlook reverses; preserve profit after fees where available. Do not invent an available profitable exit.
- Use two cents per opening or closing transaction only as Isaac's requested hypothetical assumption; separately report actual displayed fees when available.
- Do not end the overall watch merely because one check finishes. Keep the chat context and tabs available until Isaac says done, while accurately describing active-turn checks versus background monitoring. Do not resume paused routines or override loss-review or capacity holds.
- Keep simulated predictions, user decisions, verified fills, and model performance distinct. Do not persist holdings, balances, credentials, or private transcripts in this repository.
