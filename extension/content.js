'use strict';
const visible = el => !!el.getClientRects().length;
const text = el => (el?.innerText || '').trim().replace(/\s+/g, ' ');
const exact = (selector, value) => [...document.querySelectorAll(selector)].filter(e => visible(e) && text(e) === value);
const eventPath = href => { try { const u = new URL(href, location.origin); return u.origin === location.origin && /^\/events\/[^/]+$/.test(u.pathname) && u.searchParams.get('source') !== 'event_contract_position'; } catch { return false; } };
function inspect() {
  if (location.pathname === '/prediction-markets') {
    const tabs = exact('[role="tab"]', '15 min');
    if (tabs.length === 1 && tabs[0].getAttribute('aria-selected') !== 'true') { tabs[0].click(); return; }
    const links = [...document.querySelectorAll('a[href]')].filter(e => visible(e) && eventPath(e.href) && /BTC 15 min ·/.test(text(e)));
    if (links.length === 1) location.assign(links[0].href);
    return;
  }
  if (location.pathname === '/crypto/BTC') {
    if (text(document.querySelector('h1')) !== 'Bitcoin') return;
    const values = [...document.querySelectorAll('[data-testid="PortfolioValue"] [aria-label]')].filter(visible);
    if (values.length === 1 && /^\$[\d,]+(?:\.\d{2})?$/.test(values[0].getAttribute('aria-label'))) chrome.runtime.sendMessage({type:'spot', price:values[0].getAttribute('aria-label'), observedAt:new Date().toISOString()});
    return;
  }
  if (!eventPath(location.href)) return;
  const title = text(document.querySelector('h1'));
  if (!/^BTC 15 min · /.test(title)) return;
  const leaves = [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && visible(e)).map(text).filter(Boolean);
  const dates = [...new Set(leaves.filter(s => /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/.test(s)))];
  const window = dates.length === 1 ? Market.windowUtc(dates[0], title) : null;
  if (window && Date.now() >= Date.parse(window.end)) {
    const buttons = exact('button, a', 'View current event').filter(e => e.tagName === 'BUTTON' || eventPath(e.href));
    if (buttons.length === 1) { buttons[0].click(); return; }
  }
  const labels = leaves.filter(s => /^(Yes|No) · \$[\d,.]+ (?:or above|or below)$/.test(s));
  const quotes = leaves.filter(s => /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/.test(s));
  const observation = {sourceUrl: location.origin + location.pathname, observedAt:new Date().toISOString(), window, contractId:location.pathname.split('/').pop(), title, labels:labels.slice(0,2), quotes:quotes.slice(0,2), spotContext:null, unknownGaps:['Settlement rules not verified', 'Actual fees and probability edge unknown', ...(!window || Date.now() < Date.parse(window.start) || Date.now() >= Date.parse(window.end) ? ['Current window not verified'] : [])]};
  chrome.runtime.sendMessage({type:'observation', observation});
}
async function tick() { const state = await chrome.storage.local.get(['enabled','eventTabId','spotTabId']); if (state.enabled !== true) return; chrome.runtime.sendMessage({type:'checkTab'}, allowed => { if (allowed) inspect(); }); }
tick();
setInterval(tick, 5000);
