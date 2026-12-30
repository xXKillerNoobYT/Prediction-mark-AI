'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PMAI_PLAYWRIGHT_MODULE || 'playwright');
const Market = require('../extension/market.js');
const PublicRecords = require('../extension/public-records.js');

const cutoff = Date.parse('2026-11-14T23:45:00Z');
const iso = time => new Date(time).toISOString();

function sample(now, cycleId, generation, {staleSide, missingSide, staleEvent, staleSpot, missingSpot} = {}) {
  const next = now >= cutoff;
  const title = next ? 'BTC 15 min · 6:45–7:00 PM EST' : 'BTC 15 min · 6:30–6:45 PM EST';
  const [open, close] = next ? ['6:45', '7:00'] : ['6:30', '6:45'];
  const about = `Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${close} PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${open} PM EST on November 14, 2026, then the market resolves to Yes.`;
  const terms = Market.parseAbout(about, title, null);
  assert.ok(terms);
  const at = iso(now);
  const fresh = {lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
  const pairs = ['YES','NO'].map((side, index) => ({side, threshold:'63,713.28', condition:'or above',
    bid:49+index, ask:side === missingSide ? null : 51+index, observedAt:side === staleSide ? iso(now-5001) : at}));
  const observation = PublicRecords.sanitizeObservation({sourceUrl:`https://robinhood.com/events/synthetic-${next?'next':'prior'}`,
    title, terms, window:terms.window, observedAt:at, pairs,
    sourceHealth:staleEvent ? {...fresh, lastSourceUpdateAt:iso(now-5000), sourceStatus:'stale'} : fresh,
    acquisition:{status:'paired', generation, cycleId, capturedAt:at, eventReadAt:at, spotReadAt:at, pairSkewMs:0}});
  const spot = {price:'$63,800.00', observedAt:at, ...fresh};
  if (staleSpot) Object.assign(spot, {lastSourceUpdateAt:iso(now-5000), sourceStatus:'stale'});
  return {observation, spot:missingSpot ? null : spot, collectorReadyCommandId:1,
    observationBinding:{collectorCommandId:1, eventTabId:7, sourceUrl:observation.sourceUrl, roundKey:observation.roundKey},
    acquisitionDiagnostics:{generation, cycleId, status:'paired', at, event:{result:'captured'}, spot:{result:'captured'}}};
}

function publicSample(now, cycleId, generation) {
  const data = sample(now, cycleId, generation);
  const sourceUpdatedAt = iso(now-6000), receivedAt = iso(now-100), validatedAt = iso(now);
  const evidence = {kind:'companion-public-book', eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-222222222222', symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl:data.observation.sourceUrl, roundKey:data.observation.roundKey, sourceUpdatedAt, receivedAt, validatedAt,
    identityVerifiedAt:validatedAt, metadataReceivedAt:receivedAt};
  Object.assign(data.observation, {exchangeContractId:evidence.instrumentId,
    pairs:data.observation.pairs.map(pair => ({...pair, observedAt:sourceUpdatedAt, provenance:evidence.kind, quoteEvidence:evidence}))});
  data.observation.sourceHealth.lastSourceUpdateAt = sourceUpdatedAt;
  Object.assign(data.spot, {lastSourceUpdateAt:sourceUpdatedAt, sourceEvidence:{kind:'robinhood-public-btc',
    pairId:'3d961844-d360-45fc-989b-f6fca761d511', symbol:'BTCUSD', sourceUpdatedAt, receivedAt}});
  return data;
}

for (const surface of ['popup', 'sidepanel']) {
  test(`${surface} shows current Observer transport and advancing paired prices while Jev is idle`, async t => {
    const browser = await chromium.launch({headless:true, executablePath:process.env.PMAI_TEST_CHROMIUM_PATH});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width:350, height:900}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(/^https?:/, route => route.abort());
    await page.addInitScript(({now}) => {
      window.syntheticTime = now;
      Date.now = () => window.syntheticTime;
      const storage = {enabled:false, collectorCommandId:1, eventTabId:7, spotTabId:8, intervalSeconds:1};
      const listeners = [];
      window.calls = [];
      window.fixtureSnapshot = {observerConnection:{connected:false}};
      window.applyFixture = (time, update, snapshot) => {
        window.syntheticTime = time;
        if (snapshot) window.fixtureSnapshot = snapshot;
        const changes = {};
        for (const [key, value] of Object.entries(update)) {
          changes[key] = {oldValue:storage[key],newValue:value};
          storage[key] = value;
        }
        for (const listener of listeners) listener(changes, 'local');
      };
      window.chrome ??= {};
      window.chrome.storage = {local:{get:async keys => Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).map(key => [key, storage[key]])),set:async () => {}},
      onChanged:{addListener(listener) {listeners.push(listener);}}};
      window.chrome.runtime = {sendMessage:async message => {window.calls.push(message.type); return {};}};
      window.fetch = async url => ({ok:true,json:async () => url.endsWith('/snapshot') ? structuredClone(window.fixtureSnapshot)
        : url.endsWith('/provider/status') ? {configured:true,running:false,settings:{intervalSeconds:15}} : {}});
    }, {now:cutoff-10000});
    await page.goto(pathToFileURL(path.resolve(__dirname, `../extension/${surface}.html`)).href);
    const status = page.locator('#observationStatus');
    const detail = page.locator('#observationDataStatus');
    const update = (time, state) => page.evaluate(({time,state}) => window.applyFixture(time, state), {time,state});
    const check = async (name, expectedStatus, expectedDetail) => t.test(name, async () => {
      assert.equal(await status.textContent(), expectedStatus);
      assert.match(await detail.textContent(), expectedDetail);
      assert.match(await page.locator('#jevStatus').textContent(), /^(Stopped|Unavailable)/);
    });
    const capture = async label => {
      if (process.env.PMAI_OBSERVER_HEALTH_SCREENSHOTS) {
        await page.evaluate(() => window.applyFixture(Date.now(), {logStatus:'Recording'}));
        await page.waitForFunction(() => document.querySelector('#jevStatus').textContent.startsWith('Stopped'));
        await page.locator('.engines').screenshot({path:path.join(process.env.PMAI_OBSERVER_HEALTH_SCREENSHOTS, `${surface}-${label}.png`)});
      }
    };
    await page.waitForFunction(() => document.querySelector('#jevStatus').textContent.startsWith('Stopped'));
    await check('intentional Off', 'Stopped', /^$/);
    await update(cutoff-9000, {enabled:true,observerConnection:{status:'disconnected',at:iso(cutoff-9000)}});
    await check('an enabled switch can be disconnected', 'Disconnected', /No live connection/);
    await capture('disconnected');

    const firstConnection = {status:'connected',at:iso(cutoff-8500),generation:'first',intervalSeconds:1};
    await update(cutoff-8000, {observerConnection:firstConnection});
    await check('connected, waiting for a verified market', 'Connected', /Finding current market/);
    await update(cutoff-7000, sample(cutoff-7000, 1, 'first', {staleEvent:true}));
    await check('stale event', 'Connected', /Market data stale/);
    await update(cutoff-6500, sample(cutoff-6500, 2, 'first', {missingSpot:true}));
    await check('missing BTC spot', 'Connected', /BTC spot unavailable/);
    await update(cutoff-6250, sample(cutoff-6250, 3, 'first', {staleSpot:true}));
    await check('stale BTC spot', 'Connected', /BTC spot stale/);
    await update(cutoff-6000, sample(cutoff-6000, 4, 'first', {missingSide:'YES'}));
    await check('incomplete YES', 'Connected', /YES quotes incomplete/);
    await update(cutoff-5500, sample(cutoff-5500, 5, 'first', {staleSide:'NO'}));
    await check('stale NO', 'Connected', /NO quotes stale/);
    const first = sample(cutoff-5000, 6, 'first');
    await update(cutoff-5000, first);
    await check('one accepted pair', 'Connected', /Waiting for the next matching pair/);
    await update(cutoff-4500, first);
    await check('another render of the same pair', 'Connected', /Waiting for the next matching pair/);
    const last = sample(cutoff-4000, 7, 'first');
    await update(cutoff-4000, last);
    await check('advancing accepted pair', 'Connected', /Fresh paired prices · 0s old/);
    assert.match(await page.locator('#sourceHealth').textContent(), /Fresh paired data/);
    await capture('fresh');
    await update(cutoff-3800, {acquisitionDiagnostics:{at:iso(cutoff-3800),generation:'first',cycleId:8,status:'incomplete'}});
    await check('a newer incomplete capture cannot renew a retained pair', 'Connected', /Waiting for a fresh matching pair/);

    await update(cutoff-3300, {observerConnection:{status:'connected',at:iso(cutoff-3300),generation:'replacement',intervalSeconds:1}});
    await t.test('same-market reconnect clears all prices from the retired generation', async () => {
      assert.equal(await status.textContent(), 'Connected');
      assert.match(await detail.textContent(), /Waiting for a fresh matching pair/);
      for (const side of ['yes','no']) {
        assert.equal(await page.locator(`#${side}Bid`).textContent(), '—');
        assert.equal(await page.locator(`#${side}Ask`).textContent(), '—');
        assert.doesNotMatch(await page.locator(`#${side}QuoteStatus`).textContent(), /fresh/);
      }
      assert.equal(await page.locator('#headerSpotPrice').textContent(), 'BTC price unavailable');
      assert.equal(await page.locator('#spotPrice').textContent(), 'Unavailable');
      assert.equal(await page.locator('#spot').textContent(), 'BTC spot context unavailable');
      assert.doesNotMatch(await page.locator('#sourceHealth').textContent(), /Fresh paired data|Last verified pair/);
    });

    await update(cutoff-3000, {observationBinding:null, collectorReadyCommandId:null});
    await check('new page clears verified market binding', 'Connected', /Finding current market/);
    await capture('rollover');
    await update(cutoff, last);
    await check('earlier cycle evidence cannot restore health at cutoff', 'Connected', /Finding current market/);
    assert.doesNotMatch(await page.locator('#sourceHealth').textContent(), /Fresh paired data/);

    const nextConnection = {status:'connected',at:iso(cutoff+100),generation:'second',intervalSeconds:1};
    await update(cutoff+100, {observerConnection:nextConnection});
    await update(cutoff+200, sample(cutoff+200, 9, 'first', {staleSide:'YES'}));
    await check('the recovered market rejects a late capture from the retired generation', 'Connected', /Waiting for a fresh matching pair/);
    const retainedQuote = sample(cutoff+500, 1, 'second');
    retainedQuote.observation.pairs.find(quote => quote.side==='NO').observedAt = iso(cutoff+50);
    await update(cutoff+500, retainedQuote);
    await check('a recent quote from before reconnect does not prove the new pair', 'Connected', /Waiting for a fresh matching pair/);
    await t.test('a pre-reconnect side cannot appear as a current quote', async () => {
      assert.equal(await page.locator('#noAsk').textContent(), '—');
      assert.doesNotMatch(await page.locator('#noQuoteStatus').textContent(), /Quote capture fresh/);
    });
    const a = sample(cutoff+1100, 1, 'second');
    await update(cutoff+1100, a);
    await check('first new-generation pair after rollover', 'Connected', /Waiting for the next matching pair/);
    await update(cutoff+2100, sample(cutoff+2100, 2, 'second'));
    await check('new-generation pair advances', 'Connected', /Fresh paired prices · 0s old/);
    await capture('recovered');
    await update(cutoff+3400, {});
    await check('verified pair age increases without a new capture', 'Connected', /Fresh paired prices · 1s old/);
    await update(cutoff+7101, {});
    await check('silence expires both connection and pair evidence', 'No fresh connection', /Last verified pair · 5s old/);
    await update(cutoff+7200, {observerConnection:{status:'disconnected',at:iso(cutoff+7200)}});
    await check('a reported disconnect overrides the retained pair', 'Disconnected', /No live connection/);

    let opened = cutoff+10000;
    for (const [intervalSeconds, allowance] of [[1,5000],[2,10000],[3,15000],[15,15000]]) {
      const generation = `cadence-${intervalSeconds}`;
      const initial = opened+1000, captured = initial+1000*intervalSeconds;
      const connection = {status:'connected',at:iso(opened),generation,intervalSeconds};
      await update(opened, {intervalSeconds,observerConnection:connection,observationBinding:null});
      await update(initial, sample(initial, 1, generation));
      await update(captured, sample(captured, 2, generation));
      await update(captured+allowance-1, {});
      await check(`${intervalSeconds}s cadence is fresh just under its age limit`, 'Connected', /Fresh paired prices/);
      await update(captured+allowance, {});
      await check(`${intervalSeconds}s cadence remains fresh at the inclusive age limit`, 'Connected',
        new RegExp(`Fresh paired prices · ${allowance/1000}s old`));
      await t.test(`${intervalSeconds}s cadence uses the same boundary for both public quote labels`, async () => {
        for (const side of ['yes','no'])
          assert.match(await page.locator(`#${side}QuoteStatus`).textContent(), /^Quote capture fresh/);
      });
      await update(captured+allowance+1, {});
      await check(`${intervalSeconds}s cadence expires just beyond its age limit`, 'No fresh connection', /Last verified pair/);
      opened = captured+allowance+1000;
    }

    const intervalSeconds = 3, generation = 'original-times';
    const initial = opened+1000, captured = initial+3000;
    await update(opened, {intervalSeconds,observerConnection:{status:'connected',at:iso(opened),generation,intervalSeconds},observationBinding:null});
    await update(initial, sample(initial, 1, generation));
    const withSourceAges = sample(captured, 2, generation);
    withSourceAges.observation.sourceHealth.lastSourceUpdateAt = iso(captured-2200);
    withSourceAges.spot.lastSourceUpdateAt = iso(captured-1200);
    await update(captured, withSourceAges);
    await update(captured+3300, {});
    await check('paired prices show the original pair age', 'Connected', /Fresh paired prices · 3s old/);
    await t.test('event and spot retain independent original update ages', async () => {
      assert.match(await page.locator('#observed').textContent(), /Source fresh · last update 5s old/);
      assert.match(await page.locator('#spot').textContent(), /Source fresh · last update 4s old/);
    });
    const standaloneSpot = {...sample(captured+6000, 3, generation).spot,price:'$63,820.00'};
    await update(captured+6000, {spot:standaloneSpot,acquisitionDiagnostics:{at:iso(captured+6000),generation,cycleId:3,status:'incomplete'}});
    await check('a transient gap preserves the last verified pair age', 'Connected', /Last verified pair · 6s old/);
    await t.test('standalone BTC does not replace the last verified pair', async () => {
      assert.doesNotMatch(await detail.textContent(), /Fresh paired prices/);
      assert.match(await page.locator('#sourceHealth').textContent(),
        /Last verified pair · BTC \$63,800\.00 · YES 49¢ bid \/ 51¢ ask · NO 50¢ bid \/ 52¢ ask · Market update 8s old · BTC update 7s old/);
      assert.match(await page.locator('#spot').textContent(), /BTC context \$63,820\.00/);
    });
    await update(captured+6100, {intervalSeconds:1});
    await t.test('a changed saved cadence waits for matching effective cadence without carrying the pair', async () => {
      assert.doesNotMatch(await detail.textContent(), /Fresh paired prices|Last verified pair/);
    });
    const legacy = captured+7000;
    await update(legacy, {intervalSeconds:16,observerConnection:{status:'connected',at:iso(legacy),generation:'legacy',intervalSeconds:16},observationBinding:null});
    await update(legacy+1000, sample(legacy+1000, 1, 'legacy'));
    await update(legacy+2000, sample(legacy+2000, 2, 'legacy'));
    await t.test('legacy cadence above 15s cannot grant observational freshness', async () => {
      assert.doesNotMatch(await detail.textContent(), /Fresh paired prices|Last verified pair/);
    });
    const publicOpened = legacy+3000, firstPublic = publicOpened+8000, nextPublic = firstPublic+3000;
    const publicGeneration = 'original-public-evidence';
    await update(publicOpened, {intervalSeconds:3,observerConnection:{status:'connected',at:iso(publicOpened),generation:publicGeneration,intervalSeconds:3},
      observationBinding:null});
    await update(firstPublic, publicSample(firstPublic, 1, publicGeneration));
    const publicData = publicSample(nextPublic, 2, publicGeneration);
    await update(nextPublic, publicData);
    await t.test('the public proof qualifies only under the confirmed observational limit', async () => {
      const proof = await page.evaluate(({observation,spot}) => ({
        strictSides:PublicRecords.sanitizeObservation(observation).pairs.length,
        strictSpot:PublicRecords.sanitizeSpot(spot),
        displaySides:PublicRecords.sanitizeObservation(observation,15000).pairs.length,
        displaySpot:PublicRecords.sanitizeSpot(spot,15000)?.price
      }), publicData);
      assert.deepEqual(proof, {strictSides:0, strictSpot:null, displaySides:2, displaySpot:'$63,800.00'});
    });
    await check('older public evidence can verify a fresh pair for display', 'Connected', /Fresh paired prices · 0s old/);
    await t.test('both public quotes and BTC retain their original source ages', async () => {
      for (const side of ['yes','no'])
        assert.match(await page.locator(`#${side}QuoteStatus`).textContent(), /^Quote capture fresh · 6s old/);
      assert.match(await page.locator('#spot').textContent(), /BTC context \$63,800\.00.*Source fresh · last update 6s old/);
    });
    await update(nextPublic+50, sample(nextPublic+50, 3, publicGeneration));
    await update(nextPublic+100, {intervalSeconds:2});
    await t.test('a saved cadence mismatch clears the old quote and BTC price', async () => {
      assert.equal(await page.locator('#yesAsk').textContent(), '—');
      assert.equal(await page.locator('#headerSpotPrice').textContent(), 'BTC price unavailable');
    });
    await update(nextPublic+200, {observerConnection:{status:'connected',at:iso(nextPublic+200),generation:publicGeneration,intervalSeconds:2}});
    await t.test('same-generation cadence acknowledgement still needs new readings', async () => {
      assert.equal(await page.locator('#noAsk').textContent(), '—');
      assert.equal(await page.locator('#spotPrice').textContent(), 'Unavailable');
      assert.doesNotMatch(await page.locator('#sourceHealth').textContent(), /Last verified pair/);
    });
    await update(nextPublic+1200, sample(nextPublic+1200, 4, publicGeneration));
    await t.test('a newly captured pair can show prices under the confirmed cadence', async () => {
      assert.match(await detail.textContent(), /Waiting for the next matching pair/);
      assert.equal(await page.locator('#yesAsk').textContent(), '51¢');
      assert.equal(await page.locator('#headerSpotPrice').textContent(), '$63,800.00');
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.calls.filter(type => /START|ARM|COMMIT/.test(type))), []);
    assert.equal(await page.locator('.engines').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  });
}
