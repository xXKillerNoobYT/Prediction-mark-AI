'use strict';

const visible = element => !!element.getClientRects().length;
const text = element => (element?.innerText || '').trim().replace(/\s+/g, ' ');
const exact = (selector, value) => [...document.querySelectorAll(selector)]
  .filter(element => visible(element) && text(element) === value);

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
    if (tabs.length === 1 && tabs[0].getAttribute('aria-selected') !== 'true') {
      tabs[0].click();
      return;
    }
    const links = [...document.querySelectorAll('a[href]')]
      .filter(element => visible(element) && Market.discoveryCandidate(element.href, text(element)));
    if (links.length === 1) location.assign(links[0].href);
    return;
  }

  if (location.pathname === '/crypto/BTC') {
    if (text(document.querySelector('h1')) !== 'Bitcoin') return;
    const values = [...document.querySelectorAll('[data-testid="PortfolioValue"] [aria-label]')]
      .filter(visible);
    const price = values[0]?.getAttribute('aria-label');
    if (values.length === 1 && /^\$[\d,]+(?:\.\d{2})?$/.test(price)) {
      chrome.runtime.sendMessage({type:'spot', price, observedAt:new Date().toISOString()});
    }
    return;
  }

  if (!eventPath(location.href)) return;
  const title = text(document.querySelector('h1'));
  if (!/^BTC 15 min · /.test(title)) return;
  const nodes = [...document.querySelectorAll('body *')].filter(visible);
  const leaves = nodes.filter(element => element.children.length === 0).map(text).filter(Boolean);
  const datePattern = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/;
  const dates = [...new Set(leaves.filter(value => datePattern.test(value)))];
  const window = dates.length === 1 ? Market.windowUtc(dates[0], title) : null;
  const {rolloverPending} = await chrome.storage.local.get('rolloverPending');
  if (rolloverPending) {
    if (!Market.validDestination(rolloverPending, window, Date.now())) return;
    await chrome.storage.local.remove('rolloverPending');
  }
  if (window && Date.now() >= Date.parse(window.end)) {
    const buttons = exact('button, a', 'View current event')
      .filter(element => element.tagName === 'BUTTON' || eventPath(element.href));
    if (buttons.length === 1) {
      await chrome.storage.local.set({rolloverPending:window});
      buttons[0].click();
      return;
    }
  }

  const headers = [...document.querySelectorAll('h2')]
    .filter(element => visible(element) && element.textContent.trim() === 'About');
  const sections = headers.map(element => element.closest('section')).filter(Boolean);
  const terms = sections.length === 1 ? Market.parseAbout(text(sections[0]), title, window) : null;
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
  chrome.runtime.sendMessage({type:'observation', observation});
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const state = await chrome.storage.local.get(['enabled','eventTabId','spotTabId']);
    if (state.enabled !== true) return;
    const allowed = await chrome.runtime.sendMessage({type:'checkTab'});
    if (allowed) await inspect();
  } finally {
    busy = false;
  }
}
tick();
setInterval(tick, 5000);
