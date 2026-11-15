'use strict';

const visible = element => !!element.getClientRects().length;
const text = element => (element?.innerText || '').trim().replace(/\s+/g, ' ');
const exact = (selector, value) => [...document.querySelectorAll(selector)]
  .filter(element => visible(element) && text(element) === value);
let hubTabClicked = false;

function eventPath(href) {
  try {
    const url = new URL(href, location.origin);
    return url.origin === location.origin && /^\/events\/[^/]+$/.test(url.pathname)
      && url.searchParams.get('source') !== 'event_contract_position';
  } catch {
    return false;
  }
}

async function inspect() {
  if (location.pathname === '/prediction-markets') {
    const tabs = exact('[role="tab"]', '15 min');
    if (tabs.length === 1 && tabs[0].getAttribute('aria-selected') !== 'true' && !hubTabClicked) {
      hubTabClicked = true;
      tabs[0].click();
      return {progress:true};
    }
    const links = [...document.querySelectorAll('a[href]')]
      .filter(element => visible(element) && Market.discoveryCandidate(element.href, text(element)));
    const destinations = [...new Map(links.map(link => [new URL(link.href).pathname, link])).values()];
    if (destinations.length === 1) {
      location.assign(destinations[0].href);
      return {progress:true};
    }
    return {progress:false};
  }

  if (location.pathname === '/crypto/BTC') {
    if (text(document.querySelector('h1')) !== 'Bitcoin') return;
    const values = [...document.querySelectorAll('[data-testid="PortfolioValue"] [aria-label]')]
      .filter(visible);
    const price = values[0]?.getAttribute('aria-label');
    if (values.length === 1 && /^\$[\d,]+(?:\.\d{2})?$/.test(price)) {
      await chrome.runtime.sendMessage({type:'spot', price, observedAt:new Date().toISOString()});
    }
    return null;
  }

  if (!eventPath(location.href)) return null;
  const title = text(document.querySelector('h1'));
  if (!/^BTC 15 min · /.test(title)) return title ? null : {progress:false};
  const nodes = [...document.querySelectorAll('body *')].filter(visible);
  const leaves = nodes.filter(element => element.children.length === 0).map(text).filter(Boolean);
  const datePattern = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/;
  const dates = [...new Set(leaves.filter(value => datePattern.test(value)))];
  const dateWindow = dates.length === 1 ? Market.windowUtc(dates[0], title) : null;
  const headers = [...document.querySelectorAll('h2')]
    .filter(element => visible(element) && element.textContent.trim() === 'About');
  const sections = headers.map(element => element.closest('section')).filter(Boolean);
  const aboutTerms = sections.length === 1
    ? Market.parseAbout(text(sections[0]), title, dateWindow) : null;
  const dateConflict = dates.length > 1 || (dates.length === 1 && !dateWindow);
  const window = dateConflict ? null : dateWindow || aboutTerms?.window || null;
  const terms = dateConflict ? null : aboutTerms;
  const buttons = exact('button, a', 'View current event')
    .filter(element => element.tagName === 'BUTTON' || eventPath(element.href));

  const labelPattern = /^(Yes|No) · \$(?:[\d,.]+|TBD) (?:or above|or below)$/;
  const quotePattern = /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/;
  const labels = [...new Set(nodes.map(text).filter(value => labelPattern.test(value)))];
  const quotes = [...new Set(nodes.map(text).filter(value => quotePattern.test(value)))];
  const pairs = [];
  for (const label of labels) {
    const starts = nodes.filter(element => text(element) === label);
    const candidates = [];
    for (const node of starts) {
      let parent = node.parentElement;
      for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
        const inside = nodes.filter(element => parent.contains(element));
        const sideLabels = [...new Set(inside.map(text).filter(value => labelPattern.test(value)))];
        const sideQuotes = [...new Set(inside.map(text).filter(value => quotePattern.test(value)))];
        if (sideLabels.length > 1 || sideQuotes.length > 1) break;
        if (sideLabels.length === 1 && sideQuotes.length === 1) {
          candidates.push(sideQuotes[0]);
          break;
        }
      }
    }
    const unique = [...new Set(candidates)];
    if (unique.length !== 1) continue;
    const effective = terms ? label.replace('$TBD', '$' + terms.threshold) : label;
    const pair = Market.quotePair(effective, unique[0]);
    if (pair && (!terms || pair.threshold === terms.threshold)) {
      pairs.push({...pair, thresholdProvenance:label.includes('$TBD') ? 'About' : 'quote'});
    }
  }
  const observation = {
    sourceUrl:location.origin + location.pathname,
    observedAt:new Date().toISOString(),
    window,
    eventId:location.pathname.split('/').pop(),
    roundKey:Market.roundKey(window, terms?.threshold, location.origin + location.pathname),
    exchangeContractId:null,
    title,
    terms,
    labels:labels.slice(0, 2),
    quotes:quotes.slice(0, 2),
    pairs,
    spotContext:null,
    unknownGaps:[
      ...(!terms ? ['Settlement rules not verified'] : []),
      'Exchange contract identifier unknown',
      'Actual fees and outcome forecast unknown',
      ...(!window || Date.now() < Date.parse(window.start) || Date.now() >= Date.parse(window.end)
        ? ['Current window not verified'] : []),
    ],
  };
  await chrome.runtime.sendMessage({type:'observation', observation});
  return {window, usableQuote:pairs.length === 1 && !!terms,
    currentControl:buttons.length === 1 ? buttons[0] : null};
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const state = await chrome.storage.local.get(['enabled','eventTabId','spotTabId','collectorRecovery']);
    if (state.enabled !== true) return;
    const allowed = await chrome.runtime.sendMessage({type:'checkTab'});
    if (!allowed) return;
    const info = await inspect();
    if (!info || location.pathname === '/crypto/BTC') return;
    const decision = CollectorPolicy.nextStep(state.collectorRecovery, {
      now:Date.now(), enabled:true, intervalSeconds:interval,
      window:info.window, usableQuote:info.usableQuote,
      currentControlObserved:!!info.currentControl, progress:info.progress,
    });
    policyDelayMs = decision.delayMs;
    await chrome.storage.local.set({collectorRecovery:decision.state, collectorStatus:decision.status});
    await chrome.runtime.sendMessage({type:'collectorStatus', status:decision.status});
    const current = await chrome.storage.local.get('enabled');
    if (current.enabled !== true || !await chrome.runtime.sendMessage({type:'checkTab'})) return;
    if (decision.action === 'CLICK_CURRENT') info.currentControl.click();
    if (decision.action === 'RELOAD') location.reload();
  } finally {
    busy = false;
  }
}
let timer = null;
let running = false;
let interval = 5;
let enabled = false;
let policyDelayMs = null;
function schedule() {
  if (timer !== null) clearTimeout(timer);
  timer = enabled ? setTimeout(cycle, policyDelayMs || interval * 1000) : null;
}
async function cycle() {
  if (running) return;
  if (timer !== null) clearTimeout(timer);
  timer = null;
  running = true;
  try {
    await tick();
  } catch {
    await chrome.storage.local.set({collectorStatus:'Observation unavailable'});
  } finally {
    running = false;
    schedule();
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.intervalSeconds) {
    interval = Market.intervalSeconds(changes.intervalSeconds.newValue);
    if (policyDelayMs !== 1000) policyDelayMs = interval * 1000;
    if (!running) schedule();
  }
  if (changes.enabled) {
    enabled = changes.enabled.newValue === true;
    if (!running) schedule();
  }
});
chrome.storage.local.get(['intervalSeconds','enabled']).then(state => {
  interval = Market.intervalSeconds(state.intervalSeconds);
  enabled = state.enabled === true;
  if (enabled) void cycle();
});
