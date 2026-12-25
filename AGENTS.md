# Prediction market assistant workflow

## Project memory for coding agents

- Before coding, diagnosis, review or installation, read [Observer facts](docs/observer-facts.md) and apply the relevant checks. Include that path and the issue scope in each subagent handoff. This instruction applies throughout the repository.
- Check relevant saved project memory when available. Verify changeable facts against the current code, logs and installed build. Report conflicts to the coordinator.
- When a repair establishes a reusable fact, update the relevant section with its verification method in the same review. Keep personal details, logs, live state and credentials out of this file and the facts file. Save private memory notes only when requested.
- Use GPT-6.2 Sol for all Prediction-mark-AI subchats.

## Standing Buy requirements for planning and review

- Evaluate Buy YES (Up) and Buy NO (Down) separately. Manual and Auto use the same checks for the current dated BTC 15-minute contract. In an already armed Auto run, the configured Auto EV threshold is the only additional entry condition.
- The Manual EV minimum is a warning only. Show “Recommended” or “Not recommended” beside each valid score. That recommendation must never disable a Buy, reject a click, require an extra confirmation or change the Auto trigger.
- Apply the same Buy price test in both modes. Any strictly positive expected net per contract after fees and the reserve qualifies on price. Zero or a loss fails. Use the exact value before display rounding. Award EV 6, 7, 8, 9 and 10 at exact net edges of +10%, +20%, +25%, +30% and +35% of possible payouts, respectively. Use the same bands for both sides, Manual display and the Auto fee recheck. A cycle may end without a qualifying quote. Show expected wins per 100 from the side's capped valuation probability. Express the expected gain or loss as a share of possible payouts across 100 comparable one-contract entries. At 50 expected wins per 100, a $1 payout and a 40¢ all-in cost, the 10¢ expected net per contract is +10% of possible payouts and scores EV 6.
- Only armed Auto may buy automatically. A live refresh, reconnect, rollover or reload during Manual must never submit, replay a click or switch to Auto. Recheck current evidence and require a new click for any new Manual Buy.
- Start against the current dated market with fresh eligibility. No error, unresolved attempt or cooldown from a different cycle may disable either side in either mode, even one cycle later. Keep any position or pending submission in the current contract in the eligibility checks. Preserve receipts and reservations for accounting. Never replay a prior action.
- During Manual, recheck automatically as current evidence recovers. Unlock each eligible side without another Start or Recheck Buy. Only a fresh user click triggers a Manual Buy. Armed Auto triggers once when the same checks pass and that side's EV meets or exceeds its configured threshold. A recheck never arms Auto.
- Apply the Auto run loss budget to verified trading results after fees and the worst-case loss on open orders in that run. Use the existing maximum spend as the default loss budget. Stop Auto at the limit and retain open orders and reservations for reconciliation.
- After an explicit confirmed Auto Start, wait through a transient missing feed or ticket and reuse the original intent, limits and countdown when current evidence recovers. Stop, expiry or changed ownership cancels the pending Start. A passive recheck cannot create an Auto intent.
- For entry EV, blend a verified active chart's hold-through-close probability with Jev. Convert the chart's current side probability to YES first. The chart weight is 50% at 14:30 remaining and falls linearly to zero at close. Use Jev alone when the active chart cannot be verified. Apply the EV100 cap after the blend.
- Require the [rollover and trigger tests](docs/observer-facts.md#which-checks-expire-at-rollover) in independent review. These are product requirements. They grant no permission to trade, arm Auto or change live controls.

## Install fixes before the next Edge reload

Isaac's standing instruction for this project is to install completed runtime fixes locally and tell him when the next reload is ready. Follow this through verification without waiting for a separate install request. Respect an explicit staging-only, review-only or stop instruction.

- Specialists send tested changes to the coordinator. For completed fixes, run the full Windows checks, obtain independent review of the exact revision, and merge the authorized changes into `main` through a protected PR once required checks pass. Keep a blocked PR in draft and report the blocker. Never bypass checks, push directly to `main`, or mix in unrelated work.
- Use one installer for the combined build. Follow `docs/observer-facts.md`, prefer a supported connected update, and preserve current settings. Verify that the installed runtime matches the reviewed files. Track merge, local installation, Edge reload and live behavior separately. A local fix explicitly requested while remote checks are pending still needs successful local tests and independent review.
- Verify the installed files against the reviewed build and check the running companion. Only then tell Isaac to reload or re-enable BTC Market Observer in Edge. Leave that step to him unless he asks otherwise.
- If the install is blocked, say what failed and that the reload is pending. Preserve the tested build and continue when the blocker clears. A staged patch, passing tests or a package alone cannot establish reload readiness.
- Keep orders, unresolved receipts and history intact. Installation grants no permission to start Jev, Manual or Auto, place orders, or publish changes.

## Route errors to the responsible project chat

This applies to the coordinator, every specialist chat and every subagent working on Prediction-mark-AI.

1. When you find an error, check the project's existing chats and current assignments for the component and failure. If your chat owns it, investigate and test it there. Keep related findings together.
2. If another chat owns it, send that chat a direct, non-interrupting handoff. Include the symptom, expected behavior, affected revision, minimal sanitized evidence, reproduction steps, related files and requested verification. Distinguish observed facts from suspected causes.
3. If no suitable chat exists, check again for a concurrent assignment, then create one clearly labeled chat in this project for the uncovered issue. Give it the same handoff, a run ID, the scope, the path to these instructions and the coordinator's return route. Keep one writer per change. Coordinate shared files before editing.
4. Report the issue, destination and handoff status to the coordinator. The receiving chat must acknowledge ownership and report its fix or blocker, exact revision, tests and remaining gaps back to the coordinator. A sent message alone does not establish ownership or a fix.
5. If you cannot identify or contact the owner, lack chat tools, or encounter a hold, return the evidence and exact blocker to the coordinator for routing. Do not start a duplicate, resume a paused task, bypass a denial or expand permissions. Keep unrelated work moving.

Apply this rule to any further errors discovered during a repair. Do not bounce the same issue between chats. Return disputed ownership to the coordinator. Routing never authorizes trading, changing live controls, publishing or installing.

## Work together on overlapping fixes

- Before editing, compare the affected behavior, files, functions, shared data and tests with active assignments. Contact the other owners directly when changes overlap, even if their files differ. Share the base revision, reproduction and expected behavior.
- Agree on the interface, who edits each section, how the changes fit together, and who runs the combined tests. Name one integration owner. If two fixes need the same lines, one agent edits them and the other supplies requirements, tests or review. Pause only disputed edits while resolving ownership.
- Tell each other and the coordinator when an interface, shared assumption or patch changes. Preserve other contributors' work. Return exact revisions or patch hashes and outstanding risks.
- The integration owner checks the combined revision against each original failure and their interactions. Include any relevant Stop, rollover and duplicate-action protections. Report combined results separately from individual tests. Route failures back to the appropriate owners before claiming readiness.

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
