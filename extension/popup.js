'use strict';

if (globalThis.chrome?.storage) {
  let state = {};
  let companion = null;
  let companionReachability = 'checking';
  let companionCheckedAt = null;
  let refreshing = false;
  let activating = false;
  let exporting = false;
  let activationGeneration = 0;
  let lastCommandId = 0;
  let providerStatus = null;
  let providerReachable = false;
  let providerCheckedAt = -Infinity;
  let entryStatus = null;
  let providerGeneration = 0;
  let panelBusy = false;
  let providerBusy = false;
  let lastProviderRoundKey = null;
  let captureStatus = '';
  let observationAction = null;
  let observationActionId = 0;
  let jevControlError = '';
  let pendingJevAction = null;
  let activationTask = null;
  let activationTaskGeneration = null;
  let observationStopGeneration = 0;
  let stateLoaded = false;
  let dependencyStopping = false;
  let stopRequested = false;
  let panelBridgeWarning = '';
  let keyBusy = false;
  let privateSnapshot=null,privateStatus={kind:'OFF',reason:'Select a proposal to arm Live Sync'},selectedIntent=null,privateBusy=false,privateUiGeneration=0,privateSequence=0;
  let manualStatus={kind:'IDLE'},manualBusy=false;
  const isPanel = document.body.dataset?.surface === 'panel';
  const isSettings = document.body.dataset?.surface === 'settings';
  const dirtyInputs = new Set();
  const byId = id => document.getElementById(id);
  const on = (id, event, handler) => byId(id)?.addEventListener(event, handler);
  const cancelCapture = () => {void chrome.runtime.sendMessage({type:'cancelCapture'}).catch(()=>{});};
  function acceptProviderStatus(value) {
    if(value?.analysisSession?.phase==='completed'&&providerStatus?.analysisSession?.phase!=='completed'&&globalThis.Proposals){
      privateUiGeneration++;privateStatus={kind:'PAUSED',reason:'analysis_session_complete'};void privateRequest('PAUSE');
    }
    providerStatus=value;providerReachable=true;providerCheckedAt=Date.now();
  }
  async function reconcileDependency() {
    if (!stateLoaded || dependencyStopping || state.enabled===true || !providerStatus?.running || pendingJevAction) return;
    dependencyStopping=true;
    try {await providerControl('stop');} finally {dependencyStopping=false;}
  }
  function commandId() {
    lastCommandId = Math.max(Date.now(), lastCommandId, state.collectorCommandId || 0) + 1;
    return lastCommandId;
  }

  function setText(id, value) { const element = byId(id); if (element) element.textContent = value; }
  function hydrate(id, value, checkbox = false) {
    const element = byId(id);
    if (!element || element === document.activeElement || dirtyInputs.has(id)) return;
    element[checkbox ? 'checked' : 'value'] = value;
  }
  function hydrateSettings() {
    hydrate('interval', Market.intervalSeconds(state.intervalSeconds));
    hydrate('liveSyncEnabled',state.liveSyncEnabled===true,true);
    hydrate('strengthThreshold',Number.isInteger(state.strengthThreshold)?state.strengthThreshold:7);
    if (!providerStatus?.settings) return;
    hydrate('providerInterval', Market.intervalSeconds(providerStatus.settings.intervalSeconds,15));
    hydrate('roundLimit',Number.isInteger(providerStatus.settings.roundLimit)?providerStatus.settings.roundLimit:0);
    hydrate('screenshotEnabled', providerStatus.settings.screenshotEnabled === true, true);
    hydrate('missingScanThreshold', providerStatus.settings.missingScanThreshold ?? 2);
  }
  function ageLabel(value) {
    const age = Date.now() - Date.parse(value);
    return Number.isFinite(age) ? `${Math.floor(age / 1000)}s old` : 'age unknown';
  }
  function sourceDisplay(value) {
    const ages=['lastReadAt','lastSourceUpdateAt'].map(field=>Date.now()-Date.parse(value?.[field]));
    const status=PublicRecords.sourceFresh(value,Date.now())?'fresh'
      :['stale','missing'].includes(value?.sourceStatus)?value.sourceStatus
        :value?.sourceStatus==='fresh'&&ages.every(age=>Number.isFinite(age)&&age>=0)?'stale':'unknown';
    const updated=value?.lastSourceUpdateAt;
    const update=Number.isFinite(ages[1])&&ages[1]>=0?`${ageLabel(updated)} (${updated})`:`unverified${updated?` (${updated})`:''}`;
    return {status,update};
  }
  function currentMarketReady() {
    const o=state.observation,now=Date.now();
    return state.enabled===true && Number.isSafeInteger(state.collectorCommandId)
      && state.collectorReadyCommandId===state.collectorCommandId
      && /^BTC 15 min · /.test(o?.title || '') && !!o?.terms
      && Date.parse(o.window?.start)<=now && now<Date.parse(o.window?.end);
  }
  function currentObservationBound(observation) {
    const binding=state.observationBinding,now=Date.now();
    const start=Date.parse(observation?.window?.start),end=Date.parse(observation?.window?.end),captured=Date.parse(observation?.observedAt);
    return state.enabled===true&&Number.isSafeInteger(state.collectorCommandId)&&Number.isInteger(state.eventTabId)
      &&binding?.collectorCommandId===state.collectorCommandId&&binding.eventTabId===state.eventTabId
      &&binding.sourceUrl===observation?.sourceUrl&&binding.roundKey===observation?.roundKey
      &&/^BTC 15 min · /.test(observation?.title||'')&&!!observation?.terms&&!observation.conflicts.length
      &&start<=now&&now<end&&start<=captured&&captured<=now;
  }
  function actionProposals(){
    if(!globalThis.Proposals)return null;
    let o=null;try{if(state.observation)o=PublicRecords.sanitizeObservation(state.observation);}catch{}
    return Proposals.build({forecast:providerStatus?.lastForecast,observation:o,spot:PublicRecords.sanitizeSpot(state.spot),
      running:currentMarketReady(),jevRunning:providerStatus?.running&&providerStatus?.configured&&providerReachable&&Date.now()-providerCheckedAt<3000
        &&!stopRequested&&!pendingJevAction&&providerStatus?.analysisSession?.phase!=='completed',entry:entryStatus,privateContext:privateSnapshot,
      tabId:privateSnapshot?.binding?.tabId,collectorCommandId:state.collectorCommandId,threshold:state.strengthThreshold||7,
      sessionDeadline:typeof providerStatus?.analysisSession?.deadline==='number'?new Date(providerStatus.analysisSession.deadline).toISOString():providerStatus?.analysisSession?.deadline||null},Date.now());
  }
  function renderActions(){
    const model=actionProposals();
    setText('liveSyncStatus',`${privateStatus.kind}${privateStatus.reason?' · '+privateStatus.reason.replaceAll('_',' '):''}. Select an action, review the exact order, then submit.`);
    setText('ticketDiagnostic',privateSnapshot?.ticket?.verified?'Matching ticket verified locally.':`Form check: ${(privateSnapshot?.ticket?.reason||'not checked').replaceAll('_',' ')}.`);
    const position=model?.position;
    setText('positionStatus',position?.state==='held'?`Matching ${position.side} position · ${position.quantity} contracts · available to close ${position.availableCloseQuantity??'unknown'} · actual fees/net profit unknown.`
      :position?.state==='none'?'No matching position reported by the scoped position section.':'Matching position or relevant order state unknown; syncing is blocked.');
    for(const side of ['YES','NO']){
      const prefix=side.toLowerCase(),options=model?.sides[side]||[];
      const action=selectedIntent?.side===side?selectedIntent.action:options.some(p=>p.action==='HOLD')?'HOLD':'BUY';
      const p=options.find(value=>value.action===action)||options[0];
      setText(prefix+'ActionStrength',p?.strength==null?'—':String(p.strength));
      setText(prefix+'ActionName',p?`${p.action.replace('_',' ')} · price-aware heuristic`:'No action estimate');
      const gauge=byId(prefix+'StrengthGauge');
      if(p?.strength==null){gauge?.removeAttribute?.('aria-valuenow');gauge?.setAttribute('aria-valuetext','Unavailable');}
      else{gauge?.setAttribute('aria-valuenow',String(p.strength));gauge?.setAttribute('aria-valuetext',`${p.strength} out of10; price-aware heuristic`);}
      byId(prefix+'StrengthArc')?.setAttribute('stroke-dasharray',`${p?.strength==null?0:(p.strength-1)/9*157} 157`);
      if(p?.limits)for(const [field,value]of Object.entries({Minimum:p.limits.minimumCents,Recommended:p.limits.recommendedCents,Maximum:p.limits.maximumCents}))setText(prefix+field,Number.isFinite(value)?`${value}¢`:'—');
      if(p?.action==='HOLD')for(const field of ['Minimum','Recommended','Maximum'])setText(prefix+field,'—');
      setText(prefix+'FillState',p?.action==='HOLD'?'Hold is not a form action.':p?.eligible?'Fill eligible for your selected threshold.':`Fill blocked · ${(p?.reasons?.[0]||'proposal unavailable').replaceAll('_',' ')}.`);
      setText(prefix+'ActionReason',p?.eligible?`Eligible at your ${p.threshold}/10 threshold. ${p.quoteKind} quotes; hypothetical 2¢ fee and 3¢ margin. Actual fees unknown.`
        :p?`${p.reasons.join(', ').replaceAll('_',' ')}. Ratings are not fill probabilities.`:'No fresh proposal.');
      for(const actionName of ['BUY','BUY_MORE','HOLD','CLOSE']){
        const proposal=options.find(value=>value.action===actionName),button=byId(prefix+'Select'+actionName);
        if(button){button.hidden=!proposal;button.disabled=privateBusy||manualBusy||!!pendingJevAction||state.enabled!==true||actionName!=='HOLD'&&!proposal?.eligible;button.textContent=proposal?`${actionName.replace('_',' ')} ${proposal.strength??'—'}/10`:actionName;}
      }
      if(state.liveSyncEnabled===true){
        const chosen=selectedIntent?.side===side&&selectedIntent.action===p?.action&&p?.eligible&&['ARMED','SYNCING'].includes(privateStatus.kind);
        byId(prefix+'EstimateBox')?.setAttribute('data-recommended',String(!!chosen));
        setText(prefix+'Candidate',chosen?'Selected eligible action':'Estimate only');
      }
      if(selectedIntent?.side===side&&selectedIntent.action===p?.action){
        const label=p.action.replace('_',' ');
        setText('primarySignalLabel','Selected action');
        setText('recommendationTitle',p.action==='HOLD'?`HOLD ${side}`:p.eligible?`${label} ${side}`:`WAIT · ${label} ${side}`);
        setText('signal',`${label} ${side} · ${p.mode==='CLOSE'?'sell limit':p.mode==='BUY'?'buy limit':'no order limit'} ${Number.isFinite(p.limits?.recommendedCents)?p.limits.recommendedCents+'¢':'—'} · price-aware ${p.strength??'unknown'}/10 · ${p.eligible?'fill eligible':'fill blocked; see action details'}`);
        setText('strengthNumber',p.strength==null?'—':`${p.strength}/10`);
      }
    }
    renderManualOrder(model);
  }

  function renderManualOrder(model){
    const position=model?.position,held=position?.state==='held';
    if(byId('positionChoices'))byId('positionChoices').hidden=!held;
    const money=value=>Number.isFinite(value)?`$${(value/100).toFixed(2)}`:'unknown';
    const options=held?model.sides[position.side]||[]:[];
    for(const action of ['BUY_MORE','CLOSE','HOLD']){
      const proposal=options.find(p=>p.action===action),id='held'+action;
      const latestForecast=providerStatus?.lastForecast;
      const probability=latestForecast?.roundKey===state.observation?.roundKey&&Date.now()<Date.parse(latestForecast?.expiresAt)
        &&(latestForecast.contractFingerprint||PublicRecords.contractFingerprint(latestForecast.inputObservation))===PublicRecords.contractFingerprint(state.observation)
        ?latestForecast.probabilityYes:null;
      const p=Number.isFinite(probability)?position?.side==='YES'?probability:1-probability:null;
      setText(id+'Rating',proposal?.strength==null?'Rating unavailable':`${proposal.strength}/10 action strength`);
      const q=proposal?.quantity||0,limit=proposal?.limits?.recommendedCents;
      const detail=action==='BUY_MORE'?`Add one contract at ${money(limit)}. Resulting exposure ${(position?.quantity||0)+1} contracts. Fees confirmed in review.`
        :action==='CLOSE'?`${q} available contracts. Gross proceeds ${money(Number.isFinite(limit)?q*limit:null)}. Estimated net profit/loss if filled: ${money(proposal?.netProfitCents)}. ${Number.isFinite(proposal?.netProfitCents)?'Verified cost basis and fees required.':'Entry basis or actual fees unavailable.'}`
        :`Estimated chance of this side winning: ${p===null?'unknown':(p*100).toFixed(1)+'%'}. Uncalibrated, as of ${providerStatus?.lastForecast?.inputAsOf||'unknown'}. Settlement payout if this side wins: ${money((position?.quantity||0)*100)}.`;
      setText(id+'Values',detail);
      const button=byId(id+'Select');if(button)button.disabled=manualBusy||privateBusy||action!=='HOLD'&&!proposal?.eligible;
    }
    const review=manualStatus.review,ready=manualStatus.kind==='REVIEW_READY'&&!!review;
    if(byId('manualReviewCard'))byId('manualReviewCard').hidden=!review;
    setText('manualOrderStatus',`Manual actions: ${manualStatus.kind.replaceAll('_',' ')}${manualStatus.reason?' · '+manualStatus.reason.replaceAll('_',' '):''}`);
    const reviewedMarket=review&&state.observation&&review.binding?.roundKey===state.observation.roundKey?`${state.observation.title} · Target $${state.observation.threshold}`:'Previously reviewed market';
    setText('manualReviewTerms',review?`${reviewedMarket}\n${review.action.replaceAll('_',' ')} ${review.side||''} · ${review.quantity??'—'} contracts\nLimit ${money(review.limitCents)} · Fees ${money(review.feesCents)}\n${review.timeInForce||'Time in force unknown'} · ${review.expiration||'Expiry unavailable'}`:'No order selected.');
    setText('previousRoundOrders',privateSnapshot?.previousRounds?.length?`${privateSnapshot.previousRounds.length} previous market(s) have an unresolved order or position. Settlement has not been verified.`:'No retained unresolved previous-market state.');
    const submit=byId('submitManualOrder');if(submit){submit.disabled=!ready||manualBusy||state.enabled!==true;submit.textContent=review?.action==='CANCEL'?'Confirm cancellation':'Submit order';}
    const orders=privateSnapshot?.orders?.items||[],orderList=byId('openOrderList');
    if(orderList?.replaceChildren){
      orderList.replaceChildren();
      for(const order of orders){
        const row=document.createElement('div'),label=document.createElement('p');
        label.textContent=`${order.side||''} ${order.action||''} · ${order.status} · ${order.quantity??'unknown'} contracts`;
        row.appendChild(label);
        if(['PENDING','PARTIALLY_FILLED'].includes(order.status)&&order.id){
          const button=document.createElement('button');button.textContent='Review cancellation';button.disabled=manualBusy;
          button.addEventListener('click',()=>prepareCancellation(order.id));row.appendChild(button);
        }
        orderList.appendChild(row);
      }
    }
  }

  function render() {
    setText('primarySignalLabel','Jev research signal');
    let observation = null;
    try {
      if (state.observation) observation = PublicRecords.sanitizeObservation(state.observation);
    } catch {}
    const spot = PublicRecords.sanitizeSpot(state.spot);
    const status = PublicRecords.snapshot(observation, spot, state.enabled === false,
      state.logStatus || 'unknown', Date.now());
    const eventSource=sourceDisplay(status.sourceHealth),btcSource=sourceDisplay(status.spotContext);
    const liveQuotes=PublicRecords.quoteStatuses(observation,Date.now(),5000);
    const issued = providerStatus?.lastForecast;
    const localMatch = issued && issued.roundKey === observation?.roundKey
      && (issued.contractFingerprint||PublicRecords.contractFingerprint(issued.inputObservation)) === PublicRecords.contractFingerprint(observation);
    const marketReady=currentMarketReady(),quoteDisplayBound=currentObservationBound(observation);
    const findingMarket=state.enabled===true&&!quoteDisplayBound;
    const valid = !pendingJevAction && !stopRequested && marketReady && providerStatus?.running && providerStatus?.configured
      && providerReachable && Date.now()-providerCheckedAt < 3000 && status.liveUsable
      && localMatch && Date.now() < Date.parse(issued.expiresAt);
    const rec = valid ? providerStatus.recommendation : null;
    const proposedSide=rec?.side || rec?.action?.split(' ')[1];
    const entryCandidate=rec?.action?.startsWith('BUY ') && rec.strength>=7 && entryStatus?.state==='none' && entryStatus?.hold===false
      && liveQuotes[proposedSide]?.status==='fresh' ? proposedSide : null;
    const estimate = globalThis.Estimates?.buildEstimate(issued) || null;
    const side = issued?.recommendation?.side || issued?.inputObservation?.pairs?.[0]?.side || 'YES';
    const target = estimate?.targets?.[side];
    const cents = value => Number.isFinite(value) ? `${Number(value.toFixed(2))}¢` : '—';
    const states=[];
    if (estimate) {
      if (!providerReachable) states.push('provider unavailable');
      else if (!providerStatus?.running) states.push('Jev paused');
      if (state.enabled!==true) states.push('observations paused');
      if (estimate.roundKey!==observation?.roundKey) states.push('previous round');
      else if (!localMatch) states.push('contract terms changed');
      if (Date.now()>=Date.parse(estimate.expiresAt)) states.push('expired');
      if (!status.liveUsable) states.push('live source evidence incomplete');
      if (issued?.researchOnly) states.push('image research only');
      if (entryStatus?.state==='filled') states.push('entry already reported');
      else if (entryStatus?.state!=='none') states.push('entry state unknown');
      if (entryStatus?.hold!==false) states.push('entry held');
      if (estimate.strength===6) states.push('watch strength');
      else if (estimate.strength<6) states.push('strength below watch');
      if (target?.observedAskCents==null) states.push('original ask missing');
      else if (target.freshAtInput===false) states.push('original side quote was stale');
      else if (target.maximumCents==null || target.observedAskCents>target.maximumCents) states.push('original ask above maximum');
      if (!rec?.action?.startsWith('BUY') && issued?.recommendation?.action==='WAIT') states.push('model/policy WAIT');
    }
    const currentProvider = providerReachable && (isSettings || Date.now()-providerCheckedAt < 3000);
    const observationAge=Date.now()-Date.parse(observation?.observedAt);
    const headerReady=currentMarketReady()&&observationAge>=0&&observationAge<5000&&PublicRecords.sourceFresh(status.spotContext,Date.now());
    const price=Number(status.spotContext?.price?.replace(/[$,]/g,'')),threshold=Number(status.threshold?.replace(/,/g,''));
    const relation=headerReady&&Number.isFinite(price)&&Number.isFinite(threshold)?price>threshold?'above':price<threshold?'below':'equal':'unknown';
    setText('headerTarget',status.threshold?`Round target $${status.threshold}`:'Round target unavailable');
    setText('headerSpotPrice',status.spotContext?.price||'BTC price unavailable');
    setText('headerRelation',relation==='above'?'↑ Above target':relation==='below'?'↓ Below target':relation==='equal'?'At target':'Comparison unavailable');
    byId('headerPriceComparison')?.setAttribute('data-relation',relation);
    setText('headerPriceAge',status.spotContext?`Captured ${ageLabel(status.spotContext.observedAt)} · source ${btcSource.status} · ${status.spotContext.observedAt} · ${observation?.title||'round unknown'}`:'BTC observation unavailable.');
    const card = byId('recommendationCard');
    if (card) card.style.order = '0';
    const stopped = currentProvider && providerStatus?.running===false;
    const pendingLabel=pendingJevAction==='stop'?'Stopping Jev…':pendingJevAction==='disconnect'?'Disconnecting Jev…'
      :pendingJevAction==='start'?'Starting Jev…':null;
    setText('recommendationTitle', pendingLabel ? pendingLabel
      : stopped ? 'Stopped — waiting for Jev' : stopRequested ? 'Stop not confirmed' : findingMarket ? 'Finding current market' : entryCandidate ? `BUY ${entryCandidate}` : issued ? 'WAIT' : 'No prediction');
    setText('toggleJev',pendingJevAction==='stop'?'Pausing Jev recommendations…':pendingJevAction==='start'||providerStatus?.running ? 'Pause Jev recommendations' : 'Start Jev recommendations');
    if(byId('toggleJev'))byId('toggleJev').disabled=keyBusy||pendingJevAction==='stop'||pendingJevAction==='disconnect';
    setText('toggleObservations',observationAction==='start'?'Starting observations…':observationAction==='stop'?'Pausing observations…':state.enabled===true?'Pause observations':'Start observations');
    if(byId('toggleObservations'))byId('toggleObservations').disabled=!!observationAction;
    for(const viewSide of ['YES','NO']){
      const prices=estimate?.targets?.[viewSide],prefix=viewSide.toLowerCase();
      setText(prefix+'Minimum',cents(prices?.lowOfferCents));setText(prefix+'Recommended',cents(prices?.preferredCents));setText(prefix+'Maximum',cents(prices?.maximumCents));
      setText(prefix+'EstimateAge',prices?.observedAt?`${prices.quoteKind==='implied'?`Implied from ${prices.sourceSide}; not executable`:'Observed original quote'} · ${prices.sourceProvenance || 'legacy observation'} · ${prices.observedAt}${prices.freshAtInput?'':' · stale/conflicting at input'}`:'Original quote unknown');
      const chosen=entryCandidate===viewSide;
      byId(prefix+'EstimateBox')?.setAttribute('data-recommended',String(chosen));
      setText(prefix+'Candidate',chosen?'Recommended side':'Estimate only');
    }
    const comparable=['YES','NO'].filter(value=>Number.isFinite(estimate?.targets?.[value]?.scenarioNetEdgeCents));
    const best=comparable.length===2 ? estimate.targets.YES.scenarioNetEdgeCents===estimate.targets.NO.scenarioNetEdgeCents ? 'Equal' : estimate.targets.YES.scenarioNetEdgeCents>estimate.targets.NO.scenarioNetEdgeCents?'YES':'NO' : null;
    setText('comparisonStatus',best?`${best==='Equal'?'Equal original scenario value':`${best} has better estimated original scenario value`}. YES ${cents(estimate.targets.YES.scenarioNetEdgeCents)}, NO ${cents(estimate.targets.NO.scenarioNetEdgeCents)}. Observed or labeled implied asks; hypothetical opening fee. This comparison is not an eligible BUY or fill guarantee.`:'Both original scenario values unavailable.');
    setText('proposalLimit',entryCandidate?cents(estimate?.targets?.[entryCandidate]?.preferredCents):'—');
    setText('strengthNumber', estimate ? `${estimate.strength}/10` : '—');
    setText('estimateState', estimate ? `Last estimate · ${states.length?states.join(' · '):'current inputs match'} · ${estimate.inputAsOf}` : 'No original estimate available');
    setText('estimateQuote', estimate ? `${side} ${target?.quoteKind || 'unknown'} original quote ${target?.observedAt || 'time unknown'}: bid ${cents(target?.quoteBidCents)}, ask ${cents(target?.quoteAskCents)}; ${target?.freshAtInput===false?'stale/conflicting at forecast input; offers unavailable.':`scenario net at that ask ${cents(target?.scenarioNetEdgeCents)}.`}` : 'Original quote unavailable');
    setText('proposalStatus', estimate ? `${side} preferred target from the original estimate. ${rec?.action?.startsWith('BUY') && rec.side===side && !states.length?'Current entry candidate; all gates still apply.':'WAIT / historical analysis only; not an eligible current entry.'}` : 'No eligible current proposal.');
    setText('jevControlStatus', jevControlError || (providerStatus?.running ? 'Jev is running; observations and current-data checks still apply.' : 'Jev is paused or disconnected.'));
    setText('observerControlStatus',state.enabled===false
      ? !pendingJevAction && currentProvider && providerStatus?.running===false ? 'Observations stopped. Jev is stopped too.'
        : 'Observations stopped locally. Jev stop is unconfirmed.'
      : 'Observations can collect history while Jev is stopped.');
    setText('observationStatus', state.enabled === false ? 'Stopped' : state.enabled
      ? findingMarket ? 'Finding current market' : `${status.liveUsable?'Sources fresh':'Waiting for current data'} · ${Market.intervalSeconds(state.intervalSeconds)}s` : 'Not started');
    setText('jevStatus', !currentProvider ? 'Unavailable' : !providerStatus?.configured ? 'Not connected'
      : `${providerStatus.running ? 'Running' : 'Stopped'} · ${Market.intervalSeconds(providerStatus.settings?.intervalSeconds,15)}s`);
    setText('lastSuccess', issued ? `Last forecast ${issued.inputAsOf} · ${ageLabel(issued.inputAsOf)}` : 'No successful forecast yet');
    setText('providerChecked', Number.isFinite(providerCheckedAt)
      ? `Session last checked ${new Date(providerCheckedAt).toISOString()}` : 'Session has not been verified');
    setText('usageCalls', providerStatus?.calls ?? '—');
    const session=providerStatus?.analysisSession;
    setText('analysisSessionStatus',session?`${session.limit===0?'Unlimited':`${Math.min(session.elapsedWindows||0,session.limit)}/${session.limit}`} elapsed windows · ${session.phase}${session.firstPartial?' · initial window partial':''}. Observations continue independently.`
      :'Round limit requires the updated companion; no automatic session-stop claim.');
    setText('usageCost', providerStatus?.reportedCost == null ? 'Unknown' : new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:6}).format(providerStatus.reportedCost));
    setText('contextSize', providerStatus?.contextBytes == null ? 'Unknown' : `${providerStatus.contextBytes} bytes`);
    setText('sessionState', !currentProvider ? 'Companion unavailable; session state unverified.'
      : providerStatus?.configured ? 'Key configured for this session. Saving a key keeps requests stopped. Disconnect clears this RAM session; forgetting a saved key is separate.'
        : 'No key configured. Saving a key keeps requests stopped.');
    const savedKey=providerStatus?.savedKey,persistenceAvailable=currentProvider && savedKey?.supported===true;
    if(byId('rememberKey'))byId('rememberKey').disabled=keyBusy||!persistenceAvailable;
    if(byId('forgetSavedKey'))byId('forgetSavedKey').disabled=keyBusy||!persistenceAvailable;
    if(byId('saveKey'))byId('saveKey').disabled=keyBusy;
    setText('savedKeyStatus',!currentProvider?'Saved-key status unavailable; refresh connection status.'
      :!persistenceAvailable?'Protected key storage unavailable. Update the companion if this option is needed; RAM-only Save remains available.'
      :savedKey.saved?'A key is saved in protected storage on this computer. Restored sessions start stopped. Forget removes the saved copy; Disconnect clears the current RAM session.'
      :'No usable saved key reported. Forget can remove any saved copy. Remember is optional and off by default.');
    hydrateSettings();
    const recommendedSide = rec?.side || rec?.action?.split(' ')[1];
    const recommendedTarget = estimate?.targets?.[recommendedSide]?.preferredCents;
    const reasonLabels={ask_above_maximum:'the observed ask exceeds the maximum limit',better_scenario_other_side:'the other observed side has better estimated scenario value',
      missing_quotes:'a fresh observed quote is missing',model_wait:'Jev recommends waiting',no_positive_maximum:'no positive limit remains after the fee and margin scenario',
      incomplete:'current inputs are incomplete',strength_watch:'watch strength 6/10; entry requires at least 7/10',strength_below_watch:'strength is below the watch threshold',
      entry_already:'an entry is already reported for this round',entry_hold:'research entries are paused',entry_unknown:'the entry state is unknown',image_research:'image research does not establish an executable quote'};
    const policyReasons=[...new Set([...(rec?.reasonCodes || []),...(providerStatus?.estimateValidity?.reasonCodes || [])]
      .map(code=>reasonLabels[code]).filter(Boolean))];
    const waitReason=!providerReachable?'Jev connection unavailable':!providerStatus?.configured?'Jev not connected'
      :state.enabled!==true?'observations paused':!issued?'waiting for first forecast'
      :!localMatch?'market inputs changed; waiting for next forecast'
      :Date.now()>=Date.parse(issued.expiresAt)?'forecast expired; waiting for next forecast'
      :!status.usable?'current observations incomplete or stale'
      :rec?.action?.startsWith('BUY ')&&liveQuotes[proposedSide]?.status!=='fresh'?'current observed quote exceeds 5s; waiting for a fresh reading'
      :entryStatus?.state!=='none'||entryStatus?.hold!==false?'research entry is held or unknown'
      :issued.strength<7?`strength ${issued.strength}/10; entry requires at least 7/10`
      :policyReasons.length?policyReasons.join('; ')
      :'Jev/policy recommends waiting; no eligible entry';
    setText('signal', pendingJevAction==='stop' ? 'Stopping Jev; no new requests from this panel.'
      : stopped ? 'Stopped — waiting for Jev'
      : stopRequested ? 'Stop not confirmed; new requests are blocked in this panel.'
      : findingMarket ? 'Finding current market; Jev is waiting for a verified current BTC window.'
      : entryCandidate
      ? `${rec.action} · recommended target ${cents(recommendedTarget)} · ${rec.strength}/10`
      : `WAIT · ${waitReason}`);
    setText('provider', providerStatus?.configured
      ? `Jev ~typesafe/jev-latest ${providerStatus.state} · key configured in companion RAM` : 'Provider not connected · no model prediction');
    const meter = document.getElementById('strengthMeter');
    if (meter) { meter.hidden = !estimate; if (estimate) meter.value = estimate.strength; }
    setText('strengthLabel',estimate ? `Last estimate strength ${estimate.strength}/10 · heuristic, not win probability` : 'Strength unavailable');
    setText('entryGate', `Research entry: ${entryStatus?.state || 'unknown'} · hold ${entryStatus?.hold !== false}. Existing experiment restrictions remain active.`);
    setText('forecastDetails', providerStatus?.lastForecast
      ? `Last issued uncalibrated pYES ${providerStatus.lastForecast.probabilityYes}; action confidence is separate. `
        + `Input asOf ${providerStatus.lastForecast.inputAsOf}; expires ${providerStatus.lastForecast.expiresAt}. `
        + `Scenario only: 2¢ fee + 3¢ margin. No execution.` : 'No experimental outcome forecast issued.');
    setText('cadenceMode',companion?.observerConnection?.connected
      ?'Background observer connected. Closing this panel does not pause observations or Jev.'
      :'Background connection unavailable. Live actions wait for paired source evidence.');
    setText('sourceHealth',`Event source: ${eventSource.status} · BTC source: ${btcSource.status}. ${status.liveUsable?'Fresh paired data.':(status.liveMissing||[]).join(', ')}`);
    const image = providerStatus?.screenshot;
    setText('screenshotStatus', `About / settlement terms image: ${!currentProvider ? 'availability unverified'
      : image?.available ? 'temporarily available in session memory'
        : image?.optedIn ? image.reason || 'waiting for an eligible visible public region' : 'off'}. `
      + `Incomplete scans ${providerStatus?.incompleteScans?.numerator || 0}/${providerStatus?.incompleteScans?.denominator || 0}. `
      + `${captureStatus} This image does not establish current quotes. Legend ranges remain unavailable.`);
    setText('event', observation?.title || 'Current BTC event unavailable');
    setText('eventUrl', observation?.sourceUrl || 'Event URL unavailable');
    if (observation?.window) {
      const seconds = Math.max(0, Math.ceil((Date.parse(observation.window.end) - Date.now()) / 1000));
      setText('countdown', `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`);
      setText('window', `UTC ${observation.window.start} to ${observation.window.end} · ${seconds}s remaining`);
    } else {
      setText('countdown', '—');
      setText('window', 'Verified UTC window unavailable');
    }
    const selected = status.selectedQuote;
    setText('spotPrice', status.spotContext?.price || 'Unavailable');
    setText('targetPrice', status.threshold ? `$${status.threshold}` : 'Unavailable');
    const displayQuotes={};
    for (const side of ['YES','NO']) {
      const quote=liveQuotes[side],captured=Date.parse(quote?.observedAt);
      const pair=quoteDisplayBound&&captured>=Date.parse(observation.window.start)
        &&captured<Date.parse(observation.window.end)&&captured<=Date.now()?quote:null;
      if(pair)displayQuotes[side]=pair;
      setText(side.toLowerCase()+'Bid', pair?.bid == null ? '—' : `${pair.bid}¢`);
      setText(side.toLowerCase()+'Ask', pair?.ask == null ? '—' : `${pair.ask}¢`);
      setText(side.toLowerCase()+'QuoteStatus',!quoteDisplayBound?'Refreshing current market; earlier readings remain in history.':pair
        ? `Quote capture ${pair.status} · ${ageLabel(pair.observedAt)} · ${pair.observedAt} · ${pair.provenance==='page-public-feed'?'Robinhood public feed · page corroborated':pair.provenance==='visible-dom'?'observed DOM':'legacy observation'}. Event source ${eventSource.status} · last update ${eventSource.update}.`
        : `No actual ${side} quote captured for this market.`);
    }
    const liveSelected=selected&&displayQuotes[selected.side]?.status==='fresh'?selected:null;
    setText('quote', !quoteDisplayBound?'Refreshing current market.':liveSelected
      ? `${selected.side} · Bid ${selected.bid}¢ · Ask ${selected.ask}¢ · Target $${status.threshold}`
      : displayQuotes.YES?.status==='fresh'&&displayQuotes.NO?.status==='fresh'
        ? 'Both YES and NO quotes observed; no single selected side.'
        : 'No fresh side selected; retained quotes are labeled with their age.');
    setText('quoteContextStatus',companion?.capabilities?.currentQuoteEstimates
      ? 'Jev receives captured sides plus separately labeled live estimates; implied quotes are not executable.'
      :companion?.capabilities?.perSideQuotes?'Jev receives captured sides. Live estimated context requires the updated companion.'
      : 'Both-side history is local. The running companion needs an update for both-side Jev context.');
    const bridge=state.panelBridgeDiagnostics;
    const bridgeLabel=value=>`${value?.result || 'unknown'} (frozen ${typeof value?.frozen==='boolean'?value.frozen:'unknown'}, discarded ${typeof value?.discarded==='boolean'?value.discarded:'unknown'})`;
    setText('bridgeStatus',panelBridgeWarning || (bridge ? `Last tab check ${bridge.at}: event ${bridgeLabel(bridge.event)}, BTC ${bridgeLabel(bridge.spot)}. Sleeping tabs may require waking.` : 'Owned-tab response status unavailable.'));
    const diagnostics=state.collectorDiagnostics || companion?.collectorDiagnostics;
    setText('collectorDiagnostics',diagnostics ? `Extraction ${diagnostics.phase} at ${diagnostics.at}: title ${diagnostics.titleRecognized}, window ${diagnostics.windowVerified}, terms ${diagnostics.termsVerified}; sides ${diagnostics.observedSideCount}, quotes ${diagnostics.pairedQuoteCount}, current-event controls ${diagnostics.currentControlCount}; action ${diagnostics.plannedAction}, attempted ${diagnostics.attemptedAction}; reloads ${diagnostics.recoveryAttemptCount}/3.` : 'Extraction diagnostics unavailable.');
    setText('observed', observation
      ? `Event captured ${observation.observedAt} · ${ageLabel(observation.observedAt)}. Source ${eventSource.status} · last update ${eventSource.update}.`
      : 'Observation unavailable');
    setText('spot', status.spotContext
      ? `BTC context ${status.spotContext.price} · captured ${ageLabel(status.spotContext.observedAt)}. Source ${btcSource.status} · last update ${btcSource.update}.`
      : 'BTC spot context unavailable');
    setText('legendStatus','Legend price/ranges unavailable: safe public DOM provenance unverified. Today is not rolling 24h.');
    setText('missing', `Missing public fields: ${status.missing.length ? status.missing.join(', ') : 'none'}`);
    setText('collector', state.enabled === false ? 'Collector stopped'
      : `Collector ${state.enabled ? findingMarket ? `Finding current market · ${state.collectorStatus || 'waiting'}` : state.collectorStatus || 'waiting' : 'not activated'}`);
    setText('log', `Last write report: ${state.logStatus || companion?.logStatus || 'unknown'}`);
    setText('companionState', `Companion ${companionReachability}`
      + (companionCheckedAt ? ` at last check ${companionCheckedAt}` : ''));
    setText('logDestination', companion?.logDestination
      ? `Repository log: ${companion.logDestination}`
      : `Expected repository log: ${ExportData.LOG_HINT} · resolved destination unverified`);
    renderActions();
    setText('reason', rec?.reasons?.join('. ').replace(/Luna/gi,'existing experiment') || 'Outcome forecasts are experimental and uncalibrated. BTC context is not the settlement source.');
  }

  async function refreshCompanion() {
    if (refreshing) return;
    refreshing = true;
    const generation = providerGeneration;
    try {
      const response = await fetch('http://127.0.0.1:8765/snapshot', {
        cache:'no-store', signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
      companion = await response.json();
      companionReachability = 'reachable';
      try {
        const statusResponse = await fetch('http://127.0.0.1:8765/provider/status', {cache:'no-store',signal:AbortSignal.timeout(3000)});
        if (statusResponse.ok) {
          const value = await statusResponse.json();
          if (generation === providerGeneration) {
            acceptProviderStatus(value);
          }
        } else providerReachable = false;
        const entryResponse = await fetch('http://127.0.0.1:8765/entry', {cache:'no-store',signal:AbortSignal.timeout(3000)});
        if (entryResponse.ok) entryStatus = await entryResponse.json();
      } catch { providerReachable = false; }
    } catch {
      companion = null;
      providerReachable = false;
      companionReachability = 'unavailable';
    } finally {
      companionCheckedAt = new Date().toISOString();
      refreshing = false;
      render();
      void reconcileDependency();
    }
  }

  async function providerPost(route, value) {
    const response = await fetch('http://127.0.0.1:8765' + route, {
      method:'POST', headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      body:JSON.stringify(value), signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('provider operation unavailable');
    return response.json();
  }
  async function providerControl(action) {
    if(action!=='start'&&globalThis.Proposals){privateUiGeneration++;manualStatus={kind:'PAUSED',reason:'jev_paused'};void privateRequest('PAUSE');}
    const generation = ++providerGeneration;
    pendingJevAction=action;
    stopRequested=action!=='start';
    jevControlError='';
    cancelCapture();
    if (action === 'disconnect' && byId('apiKey')) byId('apiKey').value = '';
    render();
    try {
      if (action==='start') {
        const current=await chrome.storage.local.get('enabled');
        if (current.enabled!==true) await startObservations();
        if (generation!==providerGeneration) return;
        const ready=await chrome.storage.local.get('enabled');
        if (generation!==providerGeneration) return;
        if (ready.enabled!==true) throw Error('observations did not start');
        state.enabled=true;
      }
      const value = await providerPost('/provider/control',{action,commandId:commandId()});
      if (generation !== providerGeneration) return;
      acceptProviderStatus(value);
      render();
    } catch {
      providerReachable=false;jevControlError='Jev control unavailable; refresh connection status.';
      setText('keyStatus','Jev control unavailable; no key echoed.');render();
    } finally {
      if (generation===providerGeneration) {pendingJevAction=null;render();}
    }
  }
  async function visiblePanelTick() {
    if (!isPanel || document.visibilityState !== 'visible' || panelBusy) return;
    panelBusy = true;
    try {
      await refreshCompanion();
      if (!stopRequested && currentMarketReady() && providerStatus?.running && providerStatus.settings?.screenshotEnabled
        && providerStatus.screenshot?.requested && !providerStatus.screenshot.available && !providerBusy) {
        providerBusy=true;
        try {
          const capture=await chrome.runtime.sendMessage({type:'captureFallback'});
          captureStatus=capture?.status==='received'?'Public About image accepted for this session.':`Capture unavailable: ${capture?.reason||'verified region missing'}.`;
        } finally {providerBusy=false;}
      }
      await refreshPrivateTicket();
    } catch {panelBridgeWarning='Status refresh unavailable.';}
    finally {panelBusy=false;}
  }
  async function privateRequest(event,proposal,extra={}){
    let timer;
    try {
      privateSequence=Math.max(privateSequence+1,Date.now());
      const lifetime=['PREPARE','PREPARE_CANCEL'].includes(event)?8000:2000;
      const response=await Promise.race([chrome.runtime.sendMessage({type:'privateTicket',event,proposal,...extra,commandId:privateSequence,expiresAt:Date.now()+lifetime}),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('ticket_timeout')),lifetime+1000);})]);
      return response;
    }catch{return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'},order:{kind:'UNKNOWN',reason:'request_outcome_unconfirmed'}};}
    finally{clearTimeout(timer);}
  }
  function acceptPrivate(value){
    if(value?.snapshot)privateSnapshot=value.snapshot;
    if(value?.status&&typeof value.status==='object')privateStatus=value.status;
    if(value?.order&&typeof value.order==='object')manualStatus=value.order;
  }
  async function refreshPrivateTicket(){
    if(!globalThis.Proposals||privateBusy||manualBusy||isSettings)return;
    privateBusy=true;const generation=privateUiGeneration;
    try{
      const response=await privateRequest('READ');if(generation!==privateUiGeneration)return;acceptPrivate(response);
      if(selectedIntent&&['ARMED','SYNCING'].includes(privateStatus.kind)){
        const p=actionProposals()?.sides[selectedIntent.side]?.find(value=>value.action===selectedIntent.action);
        const update=await privateRequest('UPDATE',p);if(generation!==privateUiGeneration)return;acceptPrivate(update);
      }
    }finally{privateBusy=false;render();}
  }
  async function selectProposal(side,action){
    if(privateBusy||manualBusy||pendingJevAction||state.enabled!==true)return;
    const generation=++privateUiGeneration;selectedIntent={side,action};privateBusy=true;manualBusy=true;
    try{
      await privateRequest('PAUSE');if(generation!==privateUiGeneration)return;
      const value=await privateRequest('READ');if(generation!==privateUiGeneration)return;acceptPrivate(value);
      if(action==='HOLD'){manualStatus={kind:'IDLE',reason:'holding_confirmed_position'};return;}
      const proposal=actionProposals()?.sides[side]?.find(value=>value.action===action);
      if(!proposal?.eligible){manualStatus={kind:'PAUSED',reason:proposal?.reasons?.[0]||'proposal_unavailable'};return;}
      manualStatus={kind:'PREPARING'};render();
      const result=await privateRequest('PREPARE',proposal);if(generation!==privateUiGeneration)return;acceptPrivate(result);
    }finally{privateBusy=false;manualBusy=false;render();if(manualStatus.kind==='REVIEW_READY')byId('manualReviewCard')?.scrollIntoView?.({block:'nearest'});}
  }
  async function submitManualOrder(){
    if(manualBusy||manualStatus.kind!=='REVIEW_READY'||!manualStatus.review?.id)return;
    const reviewId=manualStatus.review.id;manualBusy=true;manualStatus={...manualStatus,kind:'SUBMITTING'};render();
    try {acceptPrivate(await privateRequest('COMMIT',undefined,{reviewId}));}
    finally {manualBusy=false;render();}
  }
  async function prepareCancellation(orderId){
    if(manualBusy||privateBusy)return;
    manualBusy=true;manualStatus={kind:'PREPARING'};render();
    try {acceptPrivate(await privateRequest('PREPARE_CANCEL',undefined,{orderId}));}
    finally {manualBusy=false;render();if(manualStatus.kind==='REVIEW_READY')byId('manualReviewCard')?.scrollIntoView?.({block:'nearest'});}
  }

  async function notifyCollector(active, id) {
    try {
      const response = await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({active, commandId:id}), signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
    } catch {
      await chrome.storage.local.set({logStatus:'Companion unavailable'});
    }
  }

  async function saveExport(format) {
    if (exporting) return;
    exporting = true;
    setText('exportStatus', 'Preparing local export…');
    try {
      const value = await ExportData.loadExport(fetch, chrome.storage.local, Date.now);
      const contents = format === 'jsonl' ? ExportData.jsonl(value) : ExportData.csv(value);
      const mime = format === 'jsonl' ? 'application/x-ndjson' : 'text/csv;charset=utf-8';
      const blobUrl = URL.createObjectURL(new Blob([contents], {type:mime}));
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `btc-public-${value.metadata.coverage}-${value.metadata.generatedAt.replace(/[:.]/g, '-')}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      const m = value.metadata;
      setText('exportStatus', `${m.coverageLabel}. ${m.recordCount} records; ${m.observationCount} observations. `
        + `${m.firstRecordAt || 'No start'} to ${m.lastRecordAt || 'no end'}. `
        + `Skipped ${m.skippedRecordCount}; dropped ${m.droppedRecordCount}. Download requested.`);
    } catch {
      setText('exportStatus', 'Local export unavailable. No file was requested.');
    } finally {
      exporting = false;
    }
  }

  chrome.storage.local.get(['observation','observationBinding','eventTabId', 'spot', 'logStatus', 'intervalSeconds', 'collectorStatus', 'enabled', 'collectorCommandId','collectorReadyCommandId','collectorDiagnostics','panelBridgeDiagnostics','liveSyncEnabled','strengthThreshold']).then(value => {
    state = value;
    stateLoaded=true;
    render();
    void reconcileDependency();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, value] of Object.entries(changes)) state[key] = value.newValue;
    render();
    if (changes.enabled) void reconcileDependency();
    if (changes.logStatus) void refreshCompanion();
  });
  if (!isSettings) setInterval(()=>{ render(); void visiblePanelTick(); }, 1000);
  if (isPanel) document.addEventListener?.('visibilitychange',()=>{render();void visiblePanelTick();});
  void refreshCompanion();

  for (const id of ['interval','providerInterval','roundLimit','screenshotEnabled','missingScanThreshold','liveSyncEnabled','strengthThreshold']) {
    on(id,'input',()=>dirtyInputs.add(id));
    on(id,'change',()=>dirtyInputs.add(id));
  }
  on('openSettings','click',()=>showTab('settings'));
  on('openOptionsShortcut','click',()=>chrome.runtime.openOptionsPage());
  on('refreshSettings','click',()=>refreshCompanion());
  function showTab(selected) {
    for (const [tab,pane,button] of [['predictions','overview','overviewTab'],['observations','observationsPane','observationsTab'],
      ['executions','executionsPane','executionsTab'],['settings','settingsPane','openSettings'],['activity','activity','activityTab']]) {
      if (byId(pane)) byId(pane).hidden=tab!==selected;
      byId(button)?.setAttribute('aria-selected',String(tab===selected));
    }
    if (byId('summary')) byId('summary').hidden=selected!=='predictions';
  }
  on('overviewTab','click',()=>showTab('predictions'));
  on('observationsTab','click',()=>showTab('observations'));
  on('executionsTab','click',()=>showTab('executions'));
  on('activityTab','click',()=>showTab('activity'));
  for(const side of ['YES','NO'])for(const action of ['BUY','BUY_MORE','HOLD','CLOSE'])on(side.toLowerCase()+'Select'+action,'click',()=>selectProposal(side,action));
  on('checkTicket','click',()=>refreshPrivateTicket());
  on('submitManualOrder','click',submitManualOrder);
  on('cancelManualReview','click',async()=>{privateUiGeneration++;acceptPrivate(await privateRequest('PAUSE'));render();});
  on('catchUp','click',async()=>{const value=await chrome.runtime.sendMessage({type:'catchUp'});setText('catchUpStatus',value?.status||'Catch-up requested');});
  for(const action of ['BUY_MORE','CLOSE','HOLD'])on('held'+action+'Select','click',()=>{const side=privateSnapshot?.position?.side;if(side)void selectProposal(side,action);});
  on('pauseLiveSync','click',async()=>{privateUiGeneration++;acceptPrivate(await privateRequest('PAUSE'));render();});
  on('saveLiveSync','click',async()=>{
    const threshold=Number(byId('strengthThreshold').value);
    if(!Number.isInteger(threshold)||threshold<1||threshold>10){setText('liveSyncSettingsStatus','Choose a whole-number threshold from1 through10.');return;}
    privateUiGeneration++;await chrome.storage.local.set({liveSyncEnabled:byId('liveSyncEnabled').checked===true,strengthThreshold:threshold});
    dirtyInputs.delete('liveSyncEnabled');dirtyInputs.delete('strengthThreshold');
    setText('liveSyncSettingsStatus','Saved. Select a matching action to arm; prior selections are never restored.');render();
  });

  on('exportJsonl','click', () => saveExport('jsonl'));
  on('exportCsv','click', () => saveExport('csv'));
  on('saveKey','click', async () => {
    if(keyBusy)return;
    cancelCapture();
    const input = document.getElementById('apiKey');
    const key = input.value;
    input.value = '';
    const remember=byId('rememberKey')?.checked===true;
    if(remember && (!providerReachable || providerStatus?.savedKey?.supported!==true)) {
      setText('keyStatus','Protected key storage unavailable; update or refresh the companion. No key was sent and the input was cleared.');return;
    }
    keyBusy=true;render();
    const generation = ++providerGeneration;
    try {
      const value = await providerPost('/provider/key',{key,commandId:commandId(),...(remember?{remember:true}:{})});
      if (generation !== providerGeneration) return;
      acceptProviderStatus(value);
      setText('keyStatus',remember && value.savedKey?.saved===true?'Key saved in protected storage on this computer and configured for this session. Requests remain stopped.'
        :remember?'Protected key save not confirmed. Refresh status.':'Key configured in companion RAM only. Any existing remembered key is unchanged. Requests remain stopped.');
      if(byId('rememberKey'))byId('rememberKey').checked=false;
      render();
    } catch { setText('keyStatus','Key setup not confirmed. The input was cleared; refresh status.'); }
    finally {keyBusy=false;render();}
  });
  on('forgetSavedKey','click',async()=>{
    if(keyBusy||!providerReachable||providerStatus?.savedKey?.supported!==true)return;
    keyBusy=true;const generation=++providerGeneration;render();
    try {
      const value=await providerPost('/provider/forget',{commandId:commandId()});
      if(generation!==providerGeneration)return;
      acceptProviderStatus(value);
      setText('keyStatus',value.savedKey?.saved===false?'Saved key forgotten. The current RAM session is unchanged; Disconnect clears that session.':'Saved-key removal not confirmed. Refresh status.');
    } catch {setText('keyStatus','Saved-key removal not confirmed. Refresh status.');}
    finally {keyBusy=false;render();}
  });
  on('startJev','click',()=>providerControl('start'));
  on('stopJev','click',()=>providerControl('stop'));
  on('toggleJev','click',()=>{if(pendingJevAction==='stop'||pendingJevAction==='disconnect')return;return providerControl(pendingJevAction==='start'||providerStatus?.running?'stop':'start');});
  on('toggleObservations','click',()=>{if(observationAction)return;return state.enabled===true?stopObservations():startObservations();});
  on('settingsStartJev','click',()=>providerControl('start'));
  on('settingsStopJev','click',()=>providerControl('stop'));
  on('disconnectJev','click',()=>providerControl('disconnect'));
  on('saveProviderSettings','click',async()=>{
    if (!byId('screenshotEnabled').checked) cancelCapture();
    const generation=providerGeneration;
    try {
      const value = await providerPost('/provider/settings',{
        intervalSeconds:Number(document.getElementById('providerInterval').value),
          ...(providerStatus?.analysisSession?{roundLimit:Number(byId('roundLimit').value)}:{}),
        screenshotEnabled:document.getElementById('screenshotEnabled').checked,
        missingScanThreshold:Number(document.getElementById('missingScanThreshold').value),
      });
      if (generation!==providerGeneration) return;
      acceptProviderStatus(value);
        for (const id of ['providerInterval','roundLimit','screenshotEnabled','missingScanThreshold']) dirtyInputs.delete(id);
      setText('keyStatus','Settings saved. About capture requires an eligible visible public region.'); render();
    } catch { setText('keyStatus','Use integer cadence 1–60 and missing-scan threshold 1–10.'); }
  });
  for (const [id,value] of [['allowResearchEntry',{state:'none',hold:false}],['reportEntry',{state:'filled',hold:true}],['holdResearchEntry',{state:'unknown',hold:true}]]) {
    on(id,'click',async()=>{
      try {
        await providerPost('/entry',{...value,roundKey:companion?.roundKey});
        await refreshCompanion();
      } catch { setText('keyStatus','Current round acknowledgement unavailable.'); }
    });
  }
  on('openCompact','click',()=>{
    chrome.windows.create({url:chrome.runtime.getURL('popup.html'),type:'popup',width:430,height:700});
  });
  on('exportContext','click',async()=>{
    try {
      const response = await fetch('http://127.0.0.1:8765/context',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if (!response.ok) throw Error('unavailable');
      const packet = await response.json();
      const url = URL.createObjectURL(new Blob([JSON.stringify(packet,null,2)],{type:'application/json'}));
      const anchor=document.createElement('a'); anchor.href=url; anchor.download='btc-public-context.json';
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
      setText('exportStatus','Current public context export requested; each Jev call freezes its own asOf packet.');
    } catch { setText('exportStatus','Current public context unavailable.'); }
  });
  on('saveInterval','click', async () => {
    const value = Number(document.getElementById('interval').value);
    if (!Number.isInteger(value) || value < 1 || value > 60) {
      setText('intervalStatus', 'Enter an integer from 1 to 60.');
      return;
    }
    await chrome.storage.local.set({intervalSeconds:value});
    dirtyInputs.delete('interval');
    setText('intervalStatus', `Saved ${value}s.`);
  });
  async function stopObservations() {
    const actionId=++observationActionId;observationAction='stop';
    activationGeneration++;
    observationStopGeneration++;
    const id = commandId();
    const stopping=providerControl('stop');
    try {
      await chrome.storage.local.set({enabled:false, collectorCommandId:id});
      await notifyCollector(false, id);
      await stopping;
    } finally {if(actionId===observationActionId)observationAction=null;render();}
  }
  on('stop','click',stopObservations);
  on('pauseObserver','click',stopObservations);
  async function startObservations() {
    const stopGeneration=observationStopGeneration;
    while (activationTask) {
      const pending=activationTask;
      if (activationTaskGeneration===activationGeneration) return pending;
      try {await pending;} catch {}
      if (stopGeneration!==observationStopGeneration) return;
      if (activationTask===pending) {activationTask=null;activationTaskGeneration=null;}
    }
    if (stopGeneration!==observationStopGeneration) return;
    const pending=activateObservations();
    activationTask=pending;activationTaskGeneration=activationGeneration;
    try {return await pending;} finally {
      if (activationTask===pending) {activationTask=null;activationTaskGeneration=null;}
    }
  }
  async function activateObservations() {
    if (activating) return;
    const generation = ++activationGeneration;
    const id = commandId();
    activating = true;
    const actionId=++observationActionId;observationAction='start';
    if (byId('activate')) byId('activate').disabled = true;
    render();
    try {
      const current = await chrome.storage.local.get(['eventTabId', 'spotTabId']);
      if (generation !== activationGeneration) return;
      await chrome.storage.local.set({collectorCommandId:id,collectorReadyCommandId:null,observationBinding:null});
      if (generation !== activationGeneration) return;
      async function ensureTab(id, url) {
        if (id) {
          try {
            const tab = await chrome.tabs.get(id);
            const isSpot = url.endsWith('/crypto/BTC') && tab.url?.startsWith(url);
            const isEvent = !url.endsWith('/crypto/BTC')
              && (tab.url === 'https://robinhood.com/prediction-markets'
                || (tab.url?.startsWith('https://robinhood.com/events/')
                  && /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url)));
            if (isSpot || isEvent) return id;
          } catch {}
        }
        return (await chrome.tabs.create({url, active:false})).id;
      }
      const eventTabId = await ensureTab(current.eventTabId, 'https://robinhood.com/prediction-markets');
      await chrome.storage.local.set({eventTabId});
      if (generation !== activationGeneration) return;
      const spotTabId = await ensureTab(current.spotTabId, 'https://robinhood.com/crypto/BTC');
      await chrome.storage.local.set({spotTabId});
      if (generation !== activationGeneration) return;
      await chrome.storage.local.remove(['rolloverPending']);
      if (generation !== activationGeneration) return;
      await notifyCollector(true, id);
      if (generation !== activationGeneration) return;
      await chrome.storage.local.set({enabled:true,collectorStatus:'waiting'});
      if (generation !== activationGeneration) await chrome.storage.local.set({enabled:false});
    } finally {
      activating = false;
      if(actionId===observationActionId)observationAction=null;
      if (byId('activate')) byId('activate').disabled = false;
      render();
    }
  }
  on('activate','click',startObservations);
} else {
  for (const id of ['activate', 'stop', 'saveInterval', 'exportJsonl', 'exportCsv']) {
    const element = document.getElementById(id); if (element) element.disabled = true;
  }
}
