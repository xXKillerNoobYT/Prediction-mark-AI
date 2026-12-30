(function(root){
  'use strict';
  const SCHEMA='app-owned-execution-store/v1',SCOPE='app-owned-entry',BOOK='app-owned-entry/v1';
  const uncertain=new Set(['RESERVED','DISPATCHED','UNKNOWN']),pending=new Set(['PENDING','PARTIALLY_FILLED']);
  const copy=value=>JSON.parse(JSON.stringify(value));
  const text=value=>typeof value==='string'&&value.length>0&&value.length<=4096;
  const integer=value=>Number.isSafeInteger(value)&&value>=0;
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys.split(' ').sort().join(',');
  const stable=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
  function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
  const fail=reason=>{throw Error(reason);};
  const receiptBinding=value=>({documentId:value.documentId,collectorCommandId:value.collectorCommandId,generation:value.generation});
  function observedCompletion(item,context,completion){
    return item?.state==='UNKNOWN'&&item.brokerOrderId===null&&context.receipt===null&&item.remainingQuantity===item.quantity
      &&exact(completion,'observedAt priceCents')&&integer(completion.observedAt)&&completion.observedAt>=item.createdAt
      &&completion.observedAt<=item.updatedAt&&completion.observedAt<context.attempt.expiresAt&&completion.observedAt<Date.parse(context.marketWindow?.end)
      &&Number.isFinite(completion.priceCents)&&completion.priceCents>0&&completion.priceCents<=item.limitCents;
  }
  function validSubmission(item,context,submission){
    if(!item||item.state==='NO_CLICK'||item.state==='RESERVED'||!exact(submission,'at source'))return false;
    const {at,source}=submission;
    if(source==='conflict')return at===null&&item.brokerOrderId!==null;
    return ['ticket','history'].includes(source)&&integer(at)&&at>=item.createdAt&&at<Date.parse(context.marketWindow.end)
      &&(source==='ticket'?at<context.attempt.expiresAt:item.brokerOrderId!==null&&at<=item.sourceUpdatedAt);
  }
  // Keep optional observations in the enrollment marker. Older readers validate the journal's exact v1 keys.
  function separateObservations(value){
    const observations=[],submissions=[],contexts=value.contexts.map(({completion,submission,...context})=>{
      if(completion)observations.push({attemptId:context.attempt.attemptId,...completion});
      if(submission)submissions.push({attemptId:context.attempt.attemptId,...submission});
      return context;
    });
    return {journal:{...value,contexts},observations,submissions};
  }
  function restoreObservations(value,marker){
    const rows=marker?.observations??[],timing=marker?.submissions??[];
    if(!Array.isArray(rows)||!Array.isArray(timing)||!rows.length&&!timing.length||!Array.isArray(value?.contexts)||!Array.isArray(value.ledger?.attempts)
      ||Math.max(rows.length,timing.length)>value.contexts.length||marker.schema!=='app-owned-enrollment/v1'||marker.ledgerId!==value.ledger.ledgerId
      ||marker.profileScope!==value.ledger.accountScope)return value;
    const observations=new Map(),submissions=new Map(),attempts=new Map(value.ledger.attempts.map(a=>[a?.attemptId,a]));
    for(const row of rows){
      if(!exact(row,'attemptId observedAt priceCents')||observations.has(row.attemptId))return value;
      observations.set(row.attemptId,{observedAt:row.observedAt,priceCents:row.priceCents});
    }
    for(const row of timing){
      if(!exact(row,'attemptId at source')||submissions.has(row.attemptId))return value;
      submissions.set(row.attemptId,{at:row.at,source:row.source});
    }
    return {...value,contexts:value.contexts.map(context=>{
      const id=context?.attempt?.attemptId,item=attempts.get(id),completion=observations.get(id),submission=submissions.get(id);
      return {...context,...(observedCompletion(item,context,completion)?{completion}:{}),
        ...(validSubmission(item,context,submission)?{submission}:{})};
    })};
  }
  // A market result can label a proved fill. It cannot prove the fill or change its accounting.
  function settlementIndex(rows,at){
    const index=new Map();
    for(const row of rows){
      if(!text(row?.roundKey))continue;
      const prior=index.get(row.roundKey),observed=Date.parse(row.observedAt);
      if(!exact(row,'roundKey sourceUrl window threshold condition winner observedAt')||!exact(row.window,'start end')
        ||!['YES','NO'].includes(row.winner)||!integer(observed)||new Date(observed).toISOString()!==row.observedAt
        ||observed>at||observed<Date.parse(row.window.end)
        ||prior===null||prior&&(['sourceUrl','threshold','condition','winner'].some(key=>row[key]!==prior[key])
          ||prior.window.start!==row.window.start||prior.window.end!==row.window.end)){
        index.set(row.roundKey,null);
      }else index.set(row.roundKey,row);
    }
    return index;
  }
  function create({storage,core,receipts,now=Date.now,noKnownLegacyOwnUnresolved,settlements=()=>[]}){
    if(!storage||typeof storage.read!=='function'||typeof storage.write!=='function'||!core||!receipts||typeof noKnownLegacyOwnUnresolved!=='function')fail('execution_dependencies_required');
    let queue=Promise.resolve(),epoch=0,outcomeGeneration=0,held=null,loaded=false;const permits=new WeakMap(),decoders=new Map();
    // Only the exact claimed permit can supply the last Auto receipt. History
    // hints never establish ownership or change this diagnostic.
    let tracked=null;
    function observeReadback(value){
      if(!tracked)return;
      const {ledger,contexts}=value;
      const item=ledger.attempts.find(a=>a.attemptId===tracked.attemptId);
      const context=contexts.find(c=>c.attempt.attemptId===tracked.attemptId);
      tracked.stage=null;
      if(ledger.ledgerId!==tracked.ledgerId||!item||!context||item.runId!==tracked.runId
        ||item.reviewId!==tracked.reviewId||item.reviewFingerprint!==tracked.fingerprint
        ||item.roundKey!==tracked.roundKey||context.attempt.submitRequestId!==tracked.requestId)return;
      if(item.state==='NO_CLICK'){tracked.stage='not_clicked';return;}
      if(!context.receipt){tracked.stage=context.completion?'completion_unlinked':'awaiting_receipt';return;}
      if(item.state==='UNKNOWN'){tracked.stage=context.receipt.status==='ACKNOWLEDGED'?'reference_pending':'awaiting_receipt';return;}
      tracked.stage=item.state==='FILLED'?'filled_receipt':item.state==='PARTIALLY_FILLED'?'partial_receipt':
        item.state==='PENDING'?'pending_receipt':'terminal_receipt';
    }
    function receiptStage(reviewId,fingerprint,roundKey){
      return !held&&tracked&&tracked.reviewId===reviewId&&tracked.fingerprint===fingerprint&&tracked.roundKey===roundKey?tracked.stage:null;
    }
    const enqueue=task=>{const result=queue.then(task);queue=result.catch(()=>{});return result;};
    function legacyClear(){if(noKnownLegacyOwnUnresolved()!==true){held='legacy_own_submission_unresolved';return false;}return true;}
    function validate(value){
      if(!exact(value,'schema ledger contexts')||value.schema!==SCHEMA||!Array.isArray(value.contexts))fail('own_ledger_unavailable');
      const ledger=core.restore(value.ledger);if(value.contexts.length!==ledger.attempts.length)fail('own_ledger_unavailable');
      const seen=new Set(),requests=new Set(),byId=new Map(ledger.attempts.map(a=>[a.attemptId,a]));
      for(const context of value.contexts){
        const {completion,submission,...stored}=context??{};
        if(!exact(stored,'attempt receipt marketWindow'))fail('own_ledger_unavailable');
        const a=context.attempt,item=byId.get(a?.attemptId);
        const start=Date.parse(context.marketWindow?.start),end=Date.parse(context.marketWindow?.end);
        if(!exact(a,'attemptId accountScope contractFingerprint reviewFingerprint quantity createdAt expiresAt binding adapterId submitRequestId')
          ||!item||seen.has(a.attemptId)||!exact(a.binding,'documentId collectorCommandId generation')
          ||!text(a.adapterId)||!text(a.submitRequestId)||requests.has(a.submitRequestId)||!integer(a.expiresAt)||a.expiresAt<=a.createdAt
          ||!integer(a.binding.generation)||a.binding.documentId!==item.documentId||a.binding.collectorCommandId!==item.collectorCommandId
          ||['accountScope','contractFingerprint','reviewFingerprint','quantity','createdAt'].some(key=>a[key]!==item[key])
          ||!exact(context.marketWindow,'start end')||!Number.isFinite(start)||start%900000!==0||end!==start+900000||a.createdAt<start||a.createdAt>=end)fail('own_ledger_unavailable');
        seen.add(a.attemptId);requests.add(a.submitRequestId);
        const r=context.receipt;
        if(r!==null&&(!exact(r,'attemptId brokerOrderId accountScope contractFingerprint reviewFingerprint receiptSequence status filledQuantity remainingQuantity ownership observedAt receivedAt sourceUpdatedAt feeCents feeUnit')
          ||r.attemptId!==a.attemptId||r.brokerOrderId!==item.brokerOrderId||r.receiptSequence!==item.receiptSequence
          ||['accountScope','contractFingerprint','reviewFingerprint','filledQuantity','remainingQuantity','observedAt','receivedAt','sourceUpdatedAt'].some(key=>r[key]!==item[key])
          ||item.state!=='UNKNOWN'&&r.status!==item.state||r.ownership!=='native-submit-correlated'
          ||r.feeCents!==(item.confirmedFeeCents??null)||r.feeUnit!==(r.feeCents===null?null:'cents')))fail('own_ledger_unavailable');
        if(item.brokerOrderId!==null&&r===null)fail('own_ledger_unavailable');
        if(Object.hasOwn(context,'completion')&&!observedCompletion(item,context,completion)
          ||Object.hasOwn(context,'submission')&&!validSubmission(item,context,submission))fail('own_ledger_unavailable');
      }
      return {schema:SCHEMA,ledger,contexts:copy(value.contexts)};
    }
    async function load(absent=false){
      if(held)fail(held);if(!legacyClear())fail(held);
      try{
        const value=await storage.read();
        if(value===null||value===undefined){if(loaded){held='own_ledger_unavailable';fail(held);}if(absent)return null;fail('declared_pool_required');}
        const result=validate(value);if(!integer(now())||now()<result.ledger.updatedAt)fail('clock_invalid');loaded=true;observeReadback(result);return result;
      }catch(error){if(error.message!=='declared_pool_required')held='own_ledger_unavailable';throw error;}
    }
    async function persist(previous,next,canWrite){
      try{
        const current=await storage.read();if(stable(current??null)!==stable(previous??null))fail('own_revision_changed');
        if(canWrite&&!canWrite())return null;
        validate(next);await storage.write(copy(next));const result=validate(await storage.read());
        if(stable(result)!==stable(next))fail('own_write_unverified');loaded=true;observeReadback(result);return result;
      }catch{held='own_ledger_unavailable';fail(held);}
    }
    const scope=(value,market,mode=market?.mode)=>market?{market,mode,contexts:value.contexts}:undefined;
    // Cache the immutable About parse only. Receipts and late or conflicting results are checked on every read.
    const verifiedTerms=new Map();
    function settlementTerms(a,window){
      let terms=verifiedTerms.get(a.roundKey);
      if(!terms||terms.fingerprint!==a.contractFingerprint||terms.sourceUrl!==a.sourceUrl
        ||terms.start!==window.start||terms.end!==window.end){
        if(!core.verifiedHistoricalAttempt(a,{start:Date.parse(window.start),end:Date.parse(window.end),window}))return null;
        const contract=JSON.parse(a.contractFingerprint);
        terms={fingerprint:a.contractFingerprint,sourceUrl:a.sourceUrl,start:window.start,end:window.end,
          threshold:contract.threshold,condition:contract.terms.condition};
        verifiedTerms.set(a.roundKey,terms);
      }
      return terms;
    }
    function matchesSettlement(a,window,result){
      if(!result||result.sourceUrl!==a.sourceUrl||result.window.start!==window.start||result.window.end!==window.end)return false;
      const terms=settlementTerms(a,window);
      return !!terms&&result.threshold===terms.threshold&&result.condition===terms.condition;
    }
    // Exact settled amounts are reporting evidence only. They cannot change a reservation.
    function costIndex(ledger){
      const saved=storage.costs?.();
      if(saved===undefined)return new Map();
      if(!exact(saved,'ledgerId profileScope rows')||saved.ledgerId!==ledger.ledgerId||saved.profileScope!==ledger.accountScope||!Array.isArray(saved.rows)
        ||saved.rows.length>ledger.attempts.length)return null;
      const index=new Map();
      for(const row of saved.rows){
        if(!text(row?.attemptId)||index.has(row.attemptId))return null;
        index.set(row.attemptId,row);
      }
      return index;
    }
    function validSettledCost(a,cost){
      return exact(cost,'attemptId brokerOrderId priceCents debitCents netPayoutCents sourceUpdatedAt')
        &&a.state==='SETTLED'&&cost.attemptId===a.attemptId&&cost.brokerOrderId===a.brokerOrderId
        &&integer(cost.sourceUpdatedAt)&&cost.sourceUpdatedAt>=(Math.floor(a.createdAt/900000)+1)*900000
        &&integer(cost.priceCents)&&cost.priceCents>0&&cost.priceCents<=a.limitCents
        &&integer(cost.debitCents)&&cost.debitCents>=cost.priceCents*a.filledQuantity
        &&integer(cost.netPayoutCents)&&cost.netPayoutCents<=100*a.filledQuantity;
    }
    function verifiedCost(a,receipt,cost){
      return validSettledCost(a,cost)&&receipt?.status==='SETTLED'&&cost.sourceUpdatedAt===receipt.sourceUpdatedAt
        &&integer(receipt.feeCents)&&cost.debitCents===cost.priceCents*a.filledQuantity+receipt.feeCents;
    }
    async function saveSettledCosts(ledger,contexts,rows,isCurrent){
      if(!storage.writeCosts||!rows.some(r=>r?.status==='SETTLED'&&r.netPayoutCents!==undefined))return true;
      const costs=costIndex(ledger);
      if(!costs)return false;
      const receipts=new Map(contexts.map(c=>[c.attempt.attemptId,c.receipt]));
      let changed=false;
      for(const a of ledger.attempts){
        if(a.state!=='SETTLED')continue;
        const receipt=receipts.get(a.attemptId),matching=rows.filter(r=>r?.brokerOrderId===a.brokerOrderId);
        if(matching.length!==1)continue;
        const row=matching[0];
        if(!['sourceUrl','side','quantity','limitCents'].every(k=>row[k]===a[k])
          ||!['status','filledQuantity','remainingQuantity','feeCents','feeUnit','sourceUpdatedAt'].every(k=>row[k]===receipt[k]))continue;
        const {brokerOrderId,priceCents,debitCents,netPayoutCents,sourceUpdatedAt}=row;
        const cost={attemptId:a.attemptId,brokerOrderId,priceCents,debitCents,netPayoutCents,sourceUpdatedAt};
        if(!verifiedCost(a,receipt,cost))continue;
        const prior=costs.get(a.attemptId);
        if(prior?.conflict||prior&&stable(prior)===stable(cost))continue;
        const feeIncrease=validSettledCost(a,prior)&&prior.sourceUpdatedAt<sourceUpdatedAt&&prior.debitCents<debitCents;
        const conflict=prior&&(prior.priceCents!==priceCents||prior.netPayoutCents!==netPayoutCents
          ||prior.debitCents!==debitCents&&!feeIncrease);
        costs.set(a.attemptId,conflict?{attemptId:a.attemptId,conflict:true}:cost);
        changed=true;
      }
      if(!changed)return true;
      const next={ledgerId:ledger.ledgerId,profileScope:ledger.accountScope,rows:[...costs.values()]};
      return isCurrent()&&stable(await storage.writeCosts(copy(next)))===stable(next);
    }
    function readSettlementResults(){
      try{
        const rows=settlements();
        if(Array.isArray(rows))return settlementIndex(rows,now());
      }catch{}
      return null;
    }
    function tradeHistory(attempts,contexts,costs){
      const results=readSettlementResults();
      const outcomes=[],cycles=new Map();
      let awaiting=0,resultUnavailable=false;
      for(const a of attempts){
        if(uncertain.has(a.state)||pending.has(a.state)){cycles.set(a.roundKey,null);awaiting++;continue;}
        if(!a.filledQuantity)continue;
        const context=contexts.get(a.attemptId);
        if(!a.brokerOrderId||context.receipt?.status!==a.state){
          cycles.set(a.roundKey,null);awaiting++;continue;
        }
        const cost=costs?.get(a.attemptId);
        const hasAmounts=verifiedCost(a,context.receipt,cost);
        const payoutWon=hasAmounts?cost.netPayoutCents>0:null;
        const result=results?.get(a.roundKey);
        let won=null;
        if(matchesSettlement(a,context.marketWindow,result))won=a.side===result.winner;
        else if(!results?.has(a.roundKey)&&hasAmounts&&settlementTerms(a,context.marketWindow))won=payoutWon;
        if(won===null||cost?.conflict||hasAmounts&&won!==payoutWon){
          resultUnavailable||=!results;
          cycles.set(a.roundKey,null);awaiting++;continue;
        }
        outcomes.push({at:a.createdAt,won});
        if(!hasAmounts){cycles.set(a.roundKey,null);continue;}
        if(cycles.get(a.roundKey)!==null){
          const prior=cycles.get(a.roundKey)?.netCents??0;
          cycles.set(a.roundKey,{start:context.marketWindow.start,netCents:prior+cost.netPayoutCents-cost.debitCents});
        }
      }
      const recent=outcomes.sort((a,b)=>a.at-b.at).slice(-100),settled=recent.length;
      if(!settled&&resultUnavailable)return {appHistory:{status:'unavailable'},realizedCycles:[]};
      const wins=recent.filter(row=>row.won).length,actualRate=settled?wins/settled:null;
      const realizedCycles=[...cycles.values()].filter(Boolean).sort((a,b)=>Date.parse(b.start)-Date.parse(a.start));
      return {realizedCycles,appHistory:{wins,losses:settled-wins,settled,pending:awaiting,actualRate,evRate:settled?Math.min(actualRate,0.5):null}};
    }
    function entrySubmissions(attempts,contexts,costs){
      const results=readSettlementResults();
      return attempts.filter(a=>!['RESERVED','NO_CLICK'].includes(a.state)).map(a=>{
        const {receipt,marketWindow,submission}=contexts.get(a.attemptId);
        const cost=costs?.get(a.attemptId),result=results?.get(a.roundKey);
        const terms=settlementTerms(a,marketWindow);
        const proved=terms&&verifiedCost(a,receipt,cost)
          &&(!results?.has(a.roundKey)||matchesSettlement(a,marketWindow,result)
            &&(a.side===result.winner)===(cost.netPayoutCents>0));
        const state=a.state==='DISPATCHED'?'UNKNOWN':a.state;
        return {submittedAt:terms?submission?.at??null:null,marketWindow,state,
          confirmed:!!receipt&&a.brokerOrderId!==null,side:a.side,quantity:a.quantity,filledQuantity:a.filledQuantity,
          limitCents:a.limitCents,actual:proved?{priceCents:cost.priceCents,feeCents:receipt.feeCents,
            netCents:cost.netPayoutCents-cost.debitCents,payoutCents:cost.netPayoutCents}:null};
      });
    }
    function currentAutoLoss(value,runId){
      const {ledger,contexts}=value;
      if(!ledger.runs.some(run=>run.runId===runId&&run.mode==='auto'&&run.closedAt===null))return null;
      const costs=costIndex(ledger),byAttempt=new Map(contexts.map(context=>[context.attempt.attemptId,context]));
      let results;
      try{
        const rows=settlements();
        if(Array.isArray(rows))results=settlementIndex(rows,now());
      }catch{results=null;}
      let exposureCents=0;
      for(const attempt of ledger.attempts){
        if(attempt.runId!==runId||attempt.state==='NO_CLICK')continue;
        const context=byAttempt.get(attempt.attemptId),cost=costs?.get(attempt.attemptId),result=results?.get(attempt.roundKey);
        if(verifiedCost(attempt,context.receipt,cost)&&matchesSettlement(attempt,context.marketWindow,result)
          &&(attempt.side===result.winner)===(cost.netPayoutCents>0)){
          exposureCents+=cost.debitCents-cost.netPayoutCents;
        }else{
          const atRisk=uncertain.has(attempt.state)||pending.has(attempt.state);
          const quantity=atRisk?attempt.quantity:attempt.filledQuantity;
          const fees=attempt.confirmedFeeCents??attempt.feesCents;
          exposureCents+=quantity*attempt.limitCents+(atRisk?Math.max(fees,attempt.feesCents):fees);
        }
        if(!Number.isSafeInteger(exposureCents))return null;
      }
      return {runId,ledgerId:ledger.ledgerId,revision:ledger.revision,exposureCents,checkedAt:now()};
    }
    function readAutoLoss(runId){
      return enqueue(async()=>{try{return currentAutoLoss(await load(),runId);}catch{return null;}});
    }
    // A filled row without an order reference can corroborate ticket terms, but
    // cannot mint a receipt. Keep it outside both the journal and spending math.
    function historyIndex(value){
      const byId=new Map(value.contexts.map(c=>[c.attempt.attemptId,c]));
      const terms=new Map(),counts=new Map();
      for(const a of value.ledger.attempts){
        if(a.state==='NO_CLICK')continue;
        const context=byId.get(a.attemptId),window=context.marketWindow;
        const key=JSON.stringify([Date.parse(window.start),a.side,a.quantity,a.limitCents]);
        counts.set(key,(counts.get(key)||0)+1);
        const orphaned=a.state==='DISPATCHED'&&!decoders.has(a.attemptId);
        if((a.state==='UNKNOWN'||orphaned)&&a.brokerOrderId===null)terms.set(a.attemptId,{a,context,key});
      }
      for(const [id,t] of terms)if(counts.get(t.key)!==1)terms.delete(id);
      return terms;
    }
    function validFill(row,term,at){
      const {a,context}=term||{},price=context?.completion?.priceCents;
      return !!a&&exact(row,'attemptId priceCents feeCents observedAt')&&integer(row.observedAt)
        &&row.observedAt>=a.createdAt&&row.observedAt<=at&&integer(row.feeCents)&&row.feeCents<=2000000000
        &&integer(row.priceCents)&&row.priceCents>0&&row.priceCents<=a.limitCents
        &&(price===undefined||price===a.limitCents||price===row.priceCents);
    }
    function savedFills(value,terms,at){
      const saved=storage.history?.();
      if(saved===undefined)return new Map();
      if(!exact(saved,'ledgerId profileScope rows')||saved.ledgerId!==value.ledger.ledgerId
        ||saved.profileScope!==value.ledger.accountScope||!Array.isArray(saved.rows)||saved.rows.length>value.contexts.length)return null;
      const rows=new Map();
      for(const row of saved.rows){
        if(!row||rows.has(row.attemptId)||!validFill(row,terms.get(row.attemptId),at))return null;
        rows.set(row.attemptId,row);
      }
      return rows;
    }
    function recordHistoryFills({ledgerId,revision,observedAt,matches,isCurrent}){
      return enqueue(async()=>{
        const value=await load(),at=now();
        if(ledgerId!==value.ledger.ledgerId||revision!==value.ledger.revision||!integer(observedAt)
          ||observedAt>at||at-observedAt>=5000||!Array.isArray(matches)||matches.length>256||!isCurrent())return null;
        const terms=historyIndex(value),rows=savedFills(value,terms,at),seen=new Set();
        if(!rows)return null;
        const before=rows.size;
        for(const match of matches){
          if(!exact(match,'attemptId priceCents feeCents')||seen.has(match.attemptId))return null;
          const row={...match,observedAt},prior=rows.get(row.attemptId);
          if(!validFill(row,terms.get(row.attemptId),at)
            ||prior&&(prior.priceCents!==row.priceCents||prior.feeCents!==row.feeCents))return null;
          seen.add(row.attemptId);
          if(!prior)rows.set(row.attemptId,row);
        }
        if(rows.size===before)return 0;
        const next={ledgerId,profileScope:value.ledger.accountScope,rows:[...rows.values()]};
        if(!isCurrent()||!storage.writeHistory)return null;
        const readback=await storage.writeHistory(copy(next));
        return stable(readback)===stable(next)?rows.size-before:null;
      });
    }
    function historyProjection(value,terms,saved){
      let historyPendingAt=null;
      const historyComparisons=[];
      for(const a of value.ledger.attempts){
        if(a.brokerOrderId===null){
          const context=terms.get(a.attemptId)?.context,window=context?.marketWindow;
          if(!window||!core.verifiedHistoricalAttempt(a,{window,start:Date.parse(window.start),end:Date.parse(window.end)}))continue;
          const matched=saved?.has(a.attemptId)===true;
          historyComparisons.push({attemptId:a.attemptId,matched,createdAt:a.createdAt,
            roundKey:a.roundKey,marketWindow:copy(window),side:a.side,quantity:a.quantity,
            limitCents:a.limitCents,priceCents:context.completion?.priceCents??null});
          if(matched)continue;
        }else if(!pending.has(a.state)&&a.state!=='UNKNOWN'&&a.state!=='FILLED')continue;
        historyPendingAt=Math.max(historyPendingAt??0,a.createdAt);
      }
      return {historyPendingAt,historyComparisons,
        historyMarketEnds:Array.from(new Set(value.contexts.map(c=>new Date(c.marketWindow.end).toISOString()))).sort()};
    }
    function book(value,binding,market,{includeHistory=false,includeEntrySubmissions=false,runId=null,checkRatingsWindow=false}={}){
      const s=value.ledger,summary=market?core.entrySummary(s,binding,scope(value,market),now()):core.summarize(s),all=s.attempts,current=all.filter(a=>a.roundKey===binding?.roundKey);
      const byId=new Map(all.map(a=>[a.attemptId,a])),contextById=new Map(value.contexts.map(c=>[c.attempt.attemptId,c]));
      const unresolved=all.filter(a=>uncertain.has(a.state));
      // load() already validated each context against its attempt and 15-minute window.
      // Check age independently of entry reconciliation. This is never an order clearance.
      const at=now();
      const ratingsWindow=checkRatingsWindow&&['manual','auto'].includes(market?.mode)&&core.currentEntryMarket(binding,market,at)?.window;
      const currentWindowUnused=!!ratingsWindow&&current.length===0
        &&!s.runs.some(run=>run.closedAt===null)
        &&value.contexts.every(c=>Date.parse(c.marketWindow.end)<=Date.parse(ratingsWindow.start)&&c.attempt.expiresAt<=at);
      const priorOnly=currentWindowUnused&&unresolved.length>0;
      const terms=includeHistory||storage.history?.()?.rows?.length?historyIndex(value):new Map();
      const saved=savedFills(value,terms,now()),costs=costIndex(s);
      const historyFills=Array.from(saved?.values()||[],({attemptId,priceCents,feeCents,observedAt})=>{
        const {a,context}=terms.get(attemptId);
        return {side:a.side,quantity:a.quantity,priceCents,feeCents,observedAt,completionSeen:!!context.completion,
          marketWindow:copy(context.marketWindow)};
      });
      const withReference=unresolved.filter(a=>a.brokerOrderId!==null).length;
      const observedCompletions=unresolved.filter(a=>contextById.get(a.attemptId).completion).map(a=>{
        const {completion,marketWindow}=contextById.get(a.attemptId);
        return {attemptId:a.attemptId,roundKey:a.roundKey,contractFingerprint:a.contractFingerprint,sourceUrl:a.sourceUrl,
          side:a.side,quantity:a.quantity,limitCents:a.limitCents,...completion,marketWindow:copy(marketWindow),
          ...(saved?.has(a.attemptId)?{matched:true}:{})};
      });
      const priorIds=new Set(summary.priorAttemptIds),receiptedIds=new Set(summary.priorReceiptAttemptIds),
        historicalIds=new Set(summary.historicalAttemptIds);
      const historicalAwaitingVerification=all.filter(a=>historicalIds.has(a.attemptId)
        &&(uncertain.has(a.state)||pending.has(a.state)||a.state!=='NO_CLICK'&&a.confirmedFeeCents===null)).length;
      const priorMarkets=new Map();let priorConflict=false,auditConflict=false;
      for(const attempt of all){
        const submissionHeld=priorIds.has(attempt.attemptId);
        if(!submissionHeld&&!receiptedIds.has(attempt.attemptId))continue;
        const context=contextById.get(attempt.attemptId);
        const row={roundKey:attempt.roundKey,start:context.marketWindow.start,end:context.marketWindow.end};
        const key=Date.parse(row.start),previous=priorMarkets.get(key);
        if(previous&&(!previous.row||['roundKey','start','end'].some(field=>previous.row[field]!==row[field])))auditConflict=true;
        if(!previous||submissionHeld&&!previous.submissionHeld)priorMarkets.set(key,{row,submissionHeld});
        else if(previous.row&&['roundKey','start','end'].some(field=>previous.row[field]!==row[field])){
          if(submissionHeld)priorConflict=true;
          else if(!previous.submissionHeld)previous.row=null;
        }
      }
      const verifiedRows=[...priorMarkets.values()].map(value=>value.row).filter(Boolean);
      const priorOrderMarkets=verifiedRows.length&&!priorConflict?verifiedRows:null;
      let reason=summary.blockedReason&&summary.blockedReason!=='own_order_pending'?summary.blockedReason:null;
      if(!reason&&all.some(a=>pending.has(a.state)&&a.confirmedFeeCents===null&&!historicalIds.has(a.attemptId)))reason='own_fees_unknown';
      if(current.some(a=>a.contractFingerprint!==binding?.contractFingerprint))reason='own_contract_conflict';
      const fills={YES:0,NO:0};for(const a of current)if(a.state!=='SETTLED')fills[a.side]+=a.filledQuantity;
      if(fills.YES&&fills.NO)reason='own_opposite_positions';
      const unknown=['own_submission_unresolved','own_contract_conflict','own_opposite_positions'].includes(reason),side=fills.YES?'YES':fills.NO?'NO':null;
      // Losing market proof cannot assign an expired reservation to this ticket.
      // Keep the book blocked with its full liability until the next verified read.
      if(reason==='own_submission_unresolved'&&binding&&runId&&s.runs.some(r=>r.runId===runId&&r.closedAt===null)
        &&unresolved.every(a=>{
          const c=contextById.get(a.attemptId);
          return a.roundKey!==binding.roundKey&&c.attempt.expiresAt<=now()&&Date.parse(c.marketWindow.end)<=now();
        })&&!core.currentEntryMarket(binding,market,now()))reason='current_market_unverified';
      const ownPosition=unknown?{state:'unknown'}:side?{state:'held',side,quantity:fills[side]}:{state:'none'};
      const ownOrders={state:unknown?'unknown':'known',submissionPendingQuantity:current.filter(a=>uncertain.has(a.state)).reduce((n,a)=>n+a.quantity,0),
        pendingEntryQuantity:current.filter(a=>pending.has(a.state)).reduce((n,a)=>n+a.remainingQuantity,0),filledEntryQuantity:current.reduce((n,a)=>n+a.filledQuantity,0),
        pendingCloseQuantity:0,filledCloseQuantity:0,items:current.filter(a=>a.brokerOrderId!==null).map(a=>({id:a.brokerOrderId,roundKey:a.roundKey,contractFingerprint:a.contractFingerprint,status:a.state,action:'BUY',side:a.side,
          quantity:a.quantity,filledQuantity:a.filledQuantity,remainingQuantity:a.remainingQuantity,limitCents:a.limitCents,feeCents:a.confirmedFeeCents,
          observedAt:a.observedAt,sourceUpdatedAt:a.sourceUpdatedAt}))};
      return freeze({schema:BOOK,scope:SCOPE,authority:'projection-only',state:reason?'blocked':'ready',reason,ledgerId:s.ledgerId,revision:s.revision,
        ...tradeHistory(all,contextById,costs),
        ...(includeEntrySubmissions?{entrySubmissions:entrySubmissions(all,contextById,costs)}:{}),
        appReceiptsPending:all.filter(a=>uncertain.has(a.state)||pending.has(a.state)).length,
        evHistory:storage.evHistory?.()??{wins:0,losses:0,settled:0,pending:0,actualRate:null,evRate:null,checkedAt:null},
        ...(priorOnly?{earlierAttemptsOnly:true}:{}),
        ...(currentWindowUnused?{currentWindowUnused:true}:{}),
        ...(market?{coverageStartedAt:s.createdAt}:{}),...(priorOrderMarkets?{priorOrderMarkets}:{}),...(auditConflict?{priorIdentityConflict:true}:{}),
        ...((priorOrderMarkets||historicalAwaitingVerification)&&summary.priorMarketSubmissionHeld?{priorMarketSubmissionHeld:true}:{}),
        ...(historicalIds.size?{historicalAccounting:true,historicalAwaitingVerification}:{}),
        ...(unresolved.length?{receiptEvidence:withReference===0?'first_receipt_missing':withReference===unresolved.length?'known_reference':'mixed'}:{}),
        ...(observedCompletions.length?{observedCompletions}:{}),
        ...(historyFills.length?{historyFills,unreferencedCount:unresolved.length-withReference}:{}),
        ...(includeHistory?historyProjection(value,terms,saved):{}),
        profileScope:s.accountScope,validatedAt:now(),activeRun:copy(s.runs.find(r=>r.closedAt===null)||null),budget:{kind:'user-declared',declaredCapCents:s.declaredCapCents,reservedCents:summary.reservedCents,
          debitedCents:summary.debitedCents,availableDeclaredCents:summary.availableDeclaredCents},
        currentRound:binding?{roundKey:binding.roundKey,contractFingerprint:binding.contractFingerprint,ownPosition,ownOrders,
          initialBuyBlockedReason:reason||(ownOrders.pendingEntryQuantity?'own_order_pending':ownOrders.filledEntryQuantity?'own_cycle_entry_consumed':null)}:null,
        priorOwnedRounds:all.filter(a=>a.roundKey!==binding?.roundKey).map(a=>({attemptId:a.attemptId,roundKey:a.roundKey,brokerOrderId:a.brokerOrderId,state:a.state,
          ...(priorIds.has(a.attemptId)||historicalIds.has(a.attemptId)?{contractFingerprint:a.contractFingerprint,sourceUrl:a.sourceUrl,
            reviewFingerprint:a.reviewFingerprint}:{}),
          ...(historicalIds.has(a.attemptId)?{historical:true,reviewId:a.reviewId}:{}),
          ...(ratingsWindow&&(priorIds.has(a.attemptId)||receiptedIds.has(a.attemptId))?{createdAt:a.createdAt}:{}),
          reservedCents:a.reservedCents,filledQuantity:a.filledQuantity,remainingQuantity:a.remainingQuantity,observedAt:a.observedAt,sourceUpdatedAt:a.sourceUpdatedAt})),
        readTargets:value.contexts.filter(c=>c.receipt!==null).map(c=>{const a=byId.get(c.attempt.attemptId);return {
          attemptId:a.attemptId,reviewId:a.reviewId,brokerOrderId:a.brokerOrderId,accountScope:a.accountScope,contractFingerprint:a.contractFingerprint,reviewFingerprint:a.reviewFingerprint,
          ...(includeHistory&&core.verifiedHistoricalAttempt(a,{window:c.marketWindow,start:Date.parse(c.marketWindow.start),end:Date.parse(c.marketWindow.end)})
            ?{marketWindow:copy(c.marketWindow),createdAt:a.createdAt}:{}),
          quantity:a.quantity,adapterId:c.attempt.adapterId,roundKey:a.roundKey,sourceUrl:a.sourceUrl,action:'BUY',side:a.side,limitCents:a.limitCents,state:a.state,lastReceipt:copy(c.receipt)};})});
    }
    const blocked=reason=>freeze({schema:BOOK,scope:SCOPE,authority:'projection-only',state:'blocked',reason,validatedAt:now(),currentRound:null});
    function revoke(){epoch++;for(const [id,state]of decoders)decoders.set(id,receipts.revoke(state));}
    const current=(token,context)=>token===epoch&&context.isCurrent?.()===true&&legacyClear()&&integer(now())&&now()>=context.notBefore&&integer(context.expiresAt)&&now()<context.expiresAt
      &&now()>=Date.parse(context.marketWindow?.start)&&now()<Date.parse(context.marketWindow?.end)
      &&(!context.entryMarket||!!core.currentEntryMarket(context.binding,context.entryMarket,now()));
    function checkReview(review,context){
      const b=context.binding,w=context.marketWindow,at=now(),start=Date.parse(w?.start),end=Date.parse(w?.end);
      if(review?.verified!==true||review.action!=='BUY'||!['YES','NO'].includes(review.side)||!text(review.id)||!text(review.fingerprint)
        ||!Number.isSafeInteger(review.quantity)||review.quantity<1||!Number.isInteger(review.limitCents)||review.limitCents<1||review.limitCents>99
        ||!integer(review.feesCents)||review.timeInForce!=='Good till date'||!text(review.expiration)
        ||!Number.isFinite(Date.parse(review.preparedAt))||at-Date.parse(review.preparedAt)<0||at-Date.parse(review.preparedAt)>=5000
        ||!b||!integer(b.generation)||['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].some(key=>b[key]!==review.binding?.[key])
        ||!Number.isFinite(start)||start%900000!==0||end!==start+900000||at<start||at>=end)fail('owned_review_unverified');
    }
    async function enrollDeclaredPool(input){input=copy(input);return enqueue(async()=>{
      if(input?.declared!==true||!legacyClear())fail('declared_pool_required');const token=epoch,previous=await load(true);if(previous)fail('own_ledger_exists');
      if(token!==epoch||!legacyClear())fail('execution_revoked');
      const ledger=core.initialize({ledgerId:input.ledgerId,accountScope:input.accountScope,declaredCapCents:input.declaredCapCents,at:now()});
      const saved=await persist(null,{schema:SCHEMA,ledger,contexts:[]});if(token!==epoch||!legacyClear())fail('execution_revoked');return book(saved,null);
    });}
    function updateDeclaredPoolCap(declaredCapCents,stoppedState){
      return enqueue(async()=>{
        const previous=await load(),state=stoppedState(),at=now();
        const openRun=previous.ledger.runs.find(run=>run.closedAt===null);
        if(!['stopped','confirmed_stopped','completed'].includes(state)||state==='stopped'&&openRun)fail('working_budget_not_stopped');
        const dispatches=new Map(previous.ledger.attempts.filter(a=>a.state==='RESERVED'||a.state==='DISPATCHED').map(a=>[a.attemptId,a.state]));
        for(const {attempt,marketWindow} of previous.contexts){
          const stage=dispatches.get(attempt.attemptId);
          // A restarted worker loses its native reply listener. Permit expiry cannot recall an already dispatched request.
          if(stage&&(at<attempt.expiresAt||stage==='DISPATCHED'&&at<Date.parse(marketWindow.end)))fail('working_budget_submission_pending');
        }
        const base=openRun?core.stopRun(previous.ledger,{runId:openRun.runId,expectedRevision:previous.ledger.revision,at}):previous.ledger;
        const ledger=core.updateDeclaredCap(base,{declaredCapCents,expectedRevision:base.revision,at});
        const saved=ledger===previous.ledger?previous:await persist(previous,{...previous,ledger},()=>stoppedState()===state);
        if(!saved)fail('working_budget_not_stopped');
        return book(saved,null);
      });
    }
    function beginRun(input,entryMarket){
      input=copy(input);const market=entryMarket?freeze({...copy(entryMarket),mode:entryMarket.mode===input.mode?input.mode:null}):null;
      return enqueue(async()=>{
        const previous=await load(),ledger=core.beginRun(previous.ledger,{...input,expectedRevision:previous.ledger.revision,at:now()},scope(previous,market));
        return book(await persist(previous,{...previous,ledger}),market?.binding??null,market);
      });
    }
    function stopRun(input){input=copy(input);revoke();return enqueue(async()=>{const previous=await load(),ledger=core.stopRun(previous.ledger,{...input,expectedRevision:previous.ledger.revision,at:now()});return book(await persist(previous,{...previous,ledger}),null);});}
    function discardProvisionalRun(runId){return enqueue(async()=>{
      const previous=await load();
      if(!previous.ledger.runs.some(run=>run.runId===runId&&run.closedAt===null))return;
      const ledger=core.stopRun(previous.ledger,{runId,expectedRevision:previous.ledger.revision,at:now()});
      await persist(previous,{...previous,ledger});
    });}
    function readBook(binding,entryMarket,{includeHistory=false,includeEntrySubmissions=false,runId=null,checkRatingsWindow=false}={}){
      const market=entryMarket?freeze(copy(entryMarket)):null,target=binding?copy(binding):null;
      return enqueue(async()=>{try{const value=await load(true);return value?book(value,target,market,{includeHistory,includeEntrySubmissions,runId,checkRatingsWindow}):blocked('declared_pool_required');}catch(error){return blocked(held||error.message);}});
    }
    function reserveForCommit(review,context){const token=epoch,initialOutcomes=outcomeGeneration,guard=context.isCurrent,observe=context.observationCurrent;
      review=freeze(copy(review));context=freeze({...copy(context),isCurrent:guard,observationCurrent:observe,notBefore:now()});return enqueue(async()=>{
      if(!current(token,context))fail('execution_revoked');checkReview(review,context);const previous=await load();if(!current(token,context))fail('execution_revoked');
      const s=previous.ledger;if(s.attempts.some(a=>a.attemptId===context.attemptId||a.reviewId===review.id))fail('review_already_used');
      if(previous.contexts.some(c=>c.attempt.submitRequestId===context.submitRequestId))fail('submit_request_reused');
      const event={expectedRevision:s.revision,at:now(),attemptId:context.attemptId,reviewId:review.id,runId:context.runId,roundKey:context.binding.roundKey,
        accountScope:s.accountScope,contractFingerprint:context.binding.contractFingerprint,reviewFingerprint:review.fingerprint,
        quantitySettingsFingerprint:context.quantitySettingsFingerprint,tabId:context.binding.tabId,documentId:context.binding.documentId,
        collectorCommandId:context.binding.collectorCommandId,sourceUrl:context.binding.sourceUrl,action:'BUY',side:review.side,quantity:review.quantity,
        limitCents:review.limitCents,feesCents:review.feesCents,reservedCents:context.reservedCents??review.quantity*review.limitCents+review.feesCents};
      const mode=s.runs.find(r=>r.runId===context.runId)?.mode;
      if(context.maxLossCents!==undefined){
        const loss=currentAutoLoss(previous,context.runId);
        if(mode!=='auto'||!integer(context.maxLossCents)||context.maxLossCents===0||!loss)fail('loss_budget_unverified');
        const reviewedLoss=loss.exposureCents+event.quantity*event.limitCents+event.feesCents;
        if(!Number.isSafeInteger(reviewedLoss))fail('loss_budget_unverified');
        if(loss.exposureCents>=context.maxLossCents||reviewedLoss>context.maxLossCents)fail('loss_limit_reached');
      }
      const facts=context.entryMarket;
      const evidence=scope(previous,facts,facts?.mode===mode?mode:null),admission=core.entryAdmission(s,event,evidence);
      if(admission.allowed!==true)fail(admission.reason||'owned_entry_blocked');
      const start=Date.parse(context.marketWindow.start),quarter=previous.contexts.filter(c=>Date.parse(c.marketWindow.start)===start)
        .map(c=>s.attempts.find(a=>a.attemptId===c.attempt.attemptId));
      if(quarter.some(a=>['roundKey','sourceUrl','contractFingerprint'].some(key=>a[key]!==context.binding[key])))fail('own_quarter_identity_changed');
      const consumed=quarter.reduce((sum,a)=>sum+(uncertain.has(a.state)||pending.has(a.state)?a.quantity:a.filledQuantity),0),run=s.runs.find(r=>r.runId===context.runId);
      if(consumed+review.quantity>run.maxContractsPerCycle)fail('cycle_quantity_exceeded');
      // Only the receipt decoder may outlive dispatch. The permit and claim still use context.expiresAt.
      const receiptUntil=mode==='manual'&&integer(context.observeUntil)&&context.observeUntil<=event.at+60000
        &&context.observeUntil<=Date.parse(context.marketWindow.end)&&context.observeUntil>context.expiresAt
        ?context.observeUntil:context.expiresAt;
      const attempt={attemptId:event.attemptId,accountScope:s.accountScope,contractFingerprint:event.contractFingerprint,reviewFingerprint:review.fingerprint,
        quantity:review.quantity,createdAt:event.at,expiresAt:receiptUntil,binding:receiptBinding(context.binding),adapterId:context.adapterId,submitRequestId:context.submitRequestId};
      const decoder=receipts.begin(attempt,now());if(!decoder)fail('owned_attempt_unverified');
      const reserved={schema:SCHEMA,ledger:core.reserveAttempt(s,event,evidence),contexts:[...previous.contexts,{attempt,receipt:null,marketWindow:copy(context.marketWindow)}]};
      const saved=await persist(previous,reserved);if(!current(token,context))fail('execution_revoked');checkReview(review,context);
      const dispatched={...saved,ledger:core.markDispatched(saved.ledger,{expectedRevision:saved.ledger.revision,at:now(),attemptId:event.attemptId})};
      const committed=await persist(saved,dispatched);if(!current(token,context))fail('execution_revoked');checkReview(review,context);
      const permit=freeze({scope:SCOPE,ledgerId:s.ledgerId,revision:committed.ledger.revision,attemptId:event.attemptId,reviewId:review.id,
        submitRequestId:context.submitRequestId,binding:copy(context.binding),expiresAt:context.expiresAt});
      permits.set(permit,{token,context,mode,fingerprint:review.fingerprint,used:false,
        outcomes:context.maxLossCents!==undefined||admission.priorMarketSubmissionHeld||admission.historicalAccounting?initialOutcomes:null});
      decoders.set(event.attemptId,decoder);return permit;
    });}
    function confirmAutoLossPermit(permit){
      return enqueue(async()=>{
        const grant=permits.get(permit);
        if(!grant||grant.used||grant.context.maxLossCents===undefined||!current(grant.token,grant.context))return false;
        try{
          const loss=currentAutoLoss(await load(),grant.context.runId);
          if(!current(grant.token,grant.context)||loss?.ledgerId!==permit.ledgerId||loss.revision!==permit.revision
            ||loss.exposureCents>grant.context.maxLossCents)return false;
          grant.lossChecked=true;
          return true;
        }catch{return false;}
      });
    }
    function releaseUnclaimedPermit(permit,mode){
      const grant=permits.get(permit);
      if(!grant||grant.used||grant.mode!==mode||mode==='auto'&&grant.context.maxLossCents===undefined)return Promise.resolve(false);
      // Invalidate the one-use permit before waiting on storage. Only an unclaimed permit proves no dispatch here.
      permits.delete(permit);
      decoders.delete(permit.attemptId);
      return enqueue(async()=>{
        try{
          const previous=await load(),s=previous.ledger;
          const attempt=s.attempts.find(row=>row.attemptId===permit.attemptId);
          const context=previous.contexts.find(row=>row.attempt.attemptId===permit.attemptId);
          if(s.ledgerId!==permit.ledgerId||s.revision<permit.revision||!attempt||!context
            ||attempt.runId!==grant.context.runId||attempt.state!=='DISPATCHED'||attempt.reviewId!==permit.reviewId
            ||attempt.reviewFingerprint!==grant.fingerprint||context.receipt!==null||context.completion
            ||context.attempt.submitRequestId!==permit.submitRequestId
            ||stable(context.attempt.binding)!==stable(receiptBinding(permit.binding)))return false;
          const at=now();
          const ledger=core.applyNoClick(s,{kind:'affirmed-no-click',clicked:false,dispatched:false,
            expectedRevision:s.revision,attemptId:permit.attemptId,accountScope:s.accountScope,
            contractFingerprint:attempt.contractFingerprint,reviewFingerprint:attempt.reviewFingerprint,
            observedAt:at,receivedAt:at,at});
          await persist(previous,{...previous,ledger});
          return true;
        }catch{return false;}
      });
    }
    function claimPermit(permit){const grant=permits.get(permit);if(!grant||grant.used)return null;permits.delete(permit);
      if(!current(grant.token,grant.context)||held||grant.context.maxLossCents!==undefined&&grant.lossChecked!==true
        ||grant.outcomes!==null&&grant.outcomes!==outcomeGeneration)return null;
      tracked=grant.mode==='auto'?{ledgerId:permit.ledgerId,attemptId:permit.attemptId,runId:grant.context.runId,
        requestId:permit.submitRequestId,roundKey:permit.binding.roundKey,reviewId:permit.reviewId,fingerprint:grant.fingerprint,stage:null}:null;
      grant.used=true;permits.set(permit,grant);return permit;}
    // A watcher that actually ran to its deadline can supply a correlation
    // key for the same run. It grants no entry by itself and never releases
    // the original DISPATCHED attempt or its reserve.
    let expiredWatch=null;
    function expireManualWatch(permit){
      const grant=permits.get(permit),until=grant?.context.observeUntil;
      if(!grant?.used||grant.mode!=='manual'||grant.token!==epoch||!integer(until)
        ||until<=permit.expiresAt||now()<until||!decoders.delete(permit.attemptId))return;
      permits.delete(permit);
      expiredWatch={attemptId:permit.attemptId,runId:grant.context.runId,ledgerId:permit.ledgerId,until};
    }
    function recordNativeOutcome(attemptId,outcome){
      if(outcome?.kind!=='unobserved')outcomeGeneration++;
      return enqueue(async()=>{
      const previous=await load(),s=previous.ledger,index=s.attempts.findIndex(a=>a.attemptId===attemptId),context=previous.contexts.find(v=>v.attempt.attemptId===attemptId);
      if(index<0||!context)fail('attempt_unknown');let ledger,nextReceipt=context.receipt;
      const item=s.attempts[index];
      const binding={roundKey:item.roundKey,contractFingerprint:item.contractFingerprint};
      const grant=permits.get(outcome?.permit),capture=outcome?.submission,at=now();
      const live=grant?.used&&grant.token===epoch&&outcome.permit.attemptId===attemptId;
      const observed={at:capture?.at,source:'ticket'};
      const newSubmission=!context.submission&&outcome?.kind!=='no-click'&&live&&item.state==='DISPATCHED'
        &&validSubmission(item,context,observed)&&capture.at>=item.updatedAt
        &&integer(capture.observedAt)&&integer(capture.receivedAt)&&capture.at<=capture.observedAt
        &&capture.observedAt<=capture.receivedAt&&capture.receivedAt<=at&&at-capture.observedAt<5000?observed:null;
      if(outcome?.kind==='unobserved'||context.completion||outcome?.kind==='completion'&&item.state!=='DISPATCHED'){
        if(!newSubmission)return book(previous,binding);
        const contexts=previous.contexts.map(value=>value===context?{...value,submission:newSubmission}:value);
        return book(await persist(previous,{...previous,contexts}),binding);
      }
      let completion;
      try{
        const observing=outcome.continuation===true&&live&&grant.mode==='manual'
          &&context.attempt.expiresAt===grant.context.observeUntil&&now()<context.attempt.expiresAt
          &&grant.context.observationCurrent?.()===true&&legacyClear();
        // A concurrent known-ID read can advance the journal before the observer returns.
        // Never replace that newer proof or downgrade it to UNKNOWN.
        if(outcome.continuation===true&&(!observing||(outcome.kind==='read'
          ?!pending.has(item.state)||context.receipt?.receiptSequence+1!==outcome.receipt?.receiptSequence
          :item.state!=='DISPATCHED')))
          return book(previous,{roundKey:item.roundKey,contractFingerprint:item.contractFingerprint});
        if(outcome.kind==='completion'){
          const c=outcome.completion,a=context.attempt,at=now();
          ledger=core.markUnknown(s,{expectedRevision:s.revision,attemptId,at});
          if(live&&(observing||current(grant.token,grant.context))&&exact(c,'attemptId submitRequestId reviewId generation observedAt priceCents')
            &&c.attemptId===attemptId&&c.submitRequestId===a.submitRequestId&&c.reviewId===item.reviewId&&c.generation===a.binding.generation
            &&exact(outcome.currentBinding,'documentId collectorCommandId generation')&&Object.keys(a.binding).every(key=>a.binding[key]===outcome.currentBinding[key])
            &&integer(outcome.requestStartedAt)&&item.updatedAt<=outcome.requestStartedAt&&outcome.requestStartedAt<=c.observedAt
            &&integer(outcome.receivedAt)&&c.observedAt<=outcome.receivedAt&&outcome.receivedAt<=at&&at-c.observedAt<5000
            &&observedCompletion(ledger.attempts[index],context,{observedAt:c.observedAt,priceCents:c.priceCents}))
            completion={observedAt:c.observedAt,priceCents:c.priceCents};
        }else if(outcome.kind==='no-click'){
          if(!live)fail('no_click_unverified');ledger=core.applyNoClick(s,{...outcome.proof,expectedRevision:s.revision,attemptId,at:now()});
        }else{
          let result;
          if(outcome.kind==='read'&&context.receipt&&typeof receipts.resumeKnown==='function'){
            const r=context.receipt,anchor={ledgerId:s.ledgerId,revision:s.revision,attempt:context.attempt,receipt:r};
            const proof={kind:'validated-own-journal',ledgerId:s.ledgerId,revision:s.revision,attemptId,brokerOrderId:r.brokerOrderId,
              accountScope:r.accountScope,contractFingerprint:r.contractFingerprint,reviewFingerprint:r.reviewFingerprint,receiptSequence:r.receiptSequence,validatedAt:now()};
            result=receipts.resumeKnown(anchor,outcome.receipt,proof,outcome.proof,outcome.currentBinding,now());
          }else if(outcome.kind==='receipt'&&live&&(observing||now()<outcome.permit.expiresAt)&&outcome.proof?.kind==='submit_ack'&&decoders.has(attemptId)){
            const initial=decoders.get(attemptId);
            result=receipts.accept(initial,outcome.receipt,outcome.proof,outcome.currentBinding,now());
            // The original submit can replay after a newer journal read. A replay never supersedes it.
            if(result===initial&&!result.revoked&&context.receipt)
              return book(previous,{roundKey:item.roundKey,contractFingerprint:item.contractFingerprint});
          }
          const acknowledged=result?.status==='UNKNOWN'&&result.reason==='submission_acknowledged'&&outcome.receipt?.status==='ACKNOWLEDGED'&&!!result.brokerOrderId&&!result.revoked;
          if(!result||result.status==='UNKNOWN'&&!acknowledged||result.revoked)fail('own_submission_unresolved');
          if(outcome.kind==='read'&&item.state===result.status&&context.receipt&&
            ['brokerOrderId','status','filledQuantity','remainingQuantity','feeCents','feeUnit','sourceUpdatedAt']
              .every(key=>result[key]===context.receipt[key]))
            return book(previous,{roundKey:item.roundKey,contractFingerprint:item.contractFingerprint});
          const a=context.attempt,row={attemptId,brokerOrderId:result.brokerOrderId,accountScope:a.accountScope,contractFingerprint:a.contractFingerprint,
            reviewFingerprint:a.reviewFingerprint,receiptSequence:result.receiptSequence,status:acknowledged?'ACKNOWLEDGED':result.status,filledQuantity:result.filledQuantity,
            remainingQuantity:result.remainingQuantity,ownership:'native-submit-correlated',observedAt:result.observedAt,receivedAt:result.receivedAt,
            sourceUpdatedAt:result.sourceUpdatedAt,feeCents:result.feeCents,feeUnit:result.feeUnit};
          ledger=core.applyOwnedReceipt(s,{...row,status:acknowledged?'UNKNOWN':row.status,expectedRevision:s.revision,at:now()});
          if(acknowledged)ledger=core.markUnknown(ledger,{expectedRevision:ledger.revision,attemptId,at:now()});
          nextReceipt=row;
          if(outcome.kind==='receipt')decoders.set(attemptId,result);
        }
      }catch{ledger=core.markUnknown(s,{expectedRevision:s.revision,attemptId,at:now()});}
      const {submission:oldSubmission,...savedContext}=context;
      const submission=ledger.attempts[index].state==='NO_CLICK'?null:oldSubmission??newSubmission;
      const contexts=previous.contexts.map(value=>value===context?{...savedContext,receipt:nextReceipt,
        ...(completion?{completion}:{}),...(submission?{submission}:{})}:value);
      const saved=await persist(previous,{schema:SCHEMA,ledger,contexts});return book(saved,binding);
    });}
    function reconcilePredictHistory({rows,binding,requestId,requestStartedAt,observedAt,receivedAt,isCurrent}){
      return enqueue(async()=>{
        if(!isCurrent()||!Array.isArray(rows)||rows.length>256)return null;
        const previous=await load(),at=now();
        if(!isCurrent()||!integer(requestStartedAt)||!integer(observedAt)||!integer(receivedAt)
          ||requestStartedAt>observedAt||observedAt>receivedAt||receivedAt>at||at-observedAt>=5000)return null;
        let ledger=previous.ledger,updated=0,timingChanged=false;
        function withSubmittedTime(context,attempt,row){
          const prior=context.submission;
          if(prior?.source==='ticket'||prior?.source==='conflict'||prior?.at===row.submittedAt)return context;
          const submission={at:row.submittedAt,source:'history'};
          if(!validSubmission({...attempt,sourceUpdatedAt:row.sourceUpdatedAt},context,submission))return context;
          timingChanged=true;
          return {...context,submission:prior?{at:null,source:'conflict'}:submission};
        }
        const contexts=previous.contexts.map(context=>{
          const last=context.receipt;
          if(!last)return context;
          const attempt=ledger.attempts.find(item=>item.attemptId===last.attemptId);
          const matching=rows.filter(row=>row?.brokerOrderId===last.brokerOrderId);
          if(matching.length!==1)return context;
          const row=matching[0];
          if(!['sourceUrl','side','quantity','limitCents'].every(key=>row[key]===attempt[key]))return context;
          if(attempt.state===last.status&&['status','filledQuantity','remainingQuantity','feeCents','feeUnit','sourceUpdatedAt'].every(key=>row[key]===last[key]))
            return withSubmittedTime(context,attempt,row);
          const next={...last,receiptSequence:last.receiptSequence+1,status:row.status,filledQuantity:row.filledQuantity,
            remainingQuantity:row.remainingQuantity,feeCents:row.feeCents,feeUnit:row.feeUnit,sourceUpdatedAt:row.sourceUpdatedAt,observedAt,receivedAt};
          const anchor={ledgerId:ledger.ledgerId,revision:ledger.revision,attempt:context.attempt,receipt:last};
          const proof={kind:'validated-own-journal',ledgerId:ledger.ledgerId,revision:ledger.revision,attemptId:last.attemptId,
            brokerOrderId:last.brokerOrderId,accountScope:last.accountScope,contractFingerprint:last.contractFingerprint,
            reviewFingerprint:last.reviewFingerprint,receiptSequence:last.receiptSequence,validatedAt:at};
          const evidence={adapterId:context.attempt.adapterId,requestId,kind:'own_order_read',binding,requestStartedAt,observedAt,receivedAt};
          const accepted=receipts.resumeKnown(anchor,next,proof,evidence,binding,at);
          if(!accepted||accepted.status==='UNKNOWN'||accepted.revoked)return context;
          try{ledger=core.applyOwnedReceipt(ledger,{...next,expectedRevision:ledger.revision,at});}
          catch{return context;}
          updated++;
          return withSubmittedTime({...context,receipt:next},attempt,row);
        });
        if(!isCurrent())return null;
        if(updated||timingChanged){
          if(updated)outcomeGeneration++;
          if(!await persist(previous,{...previous,ledger,contexts},isCurrent))return null;
        }
        if(!await saveSettledCosts(ledger,contexts,rows,isCurrent))return null;
        return updated;
      });
    }
    function heldRunForMarket({roundKey,windowStart,windowEnd,attemptId,reviewFingerprint,ledgerId,runId},mode,market){
      return enqueue(async()=>{
        const value=await load(),{ledger,contexts}=value,at=now(),auto=mode==='auto';
        const run=ledger.runs.find(value=>value.closedAt===null);
        if(run?.mode!==mode||auto&&(!market||!text(attemptId)||!text(reviewFingerprint)||ledgerId!==ledger.ledgerId||runId!==run.runId))return null;
        const successor=market?.observation?.window?.start===windowEnd;
        const history=auto||successor?core.entrySummary(ledger,market.binding,scope(value,market,mode),at):null;
        const olderExpired=order=>(!auto||order.roundKey!==roundKey)&&history?.historicalAttemptIds?.includes(order.attemptId)
          &&contexts.some(context=>context.attempt.attemptId===order.attemptId&&Date.parse(context.marketWindow.end)<=Date.parse(windowStart));
        const timedOut=order=>!auto&&successor&&order.state==='DISPATCHED'&&order.runId===run.runId
          &&order.roundKey===roundKey&&expiredWatch?.attemptId===order.attemptId&&expiredWatch.runId===run.runId
          &&expiredWatch.ledgerId===ledger.ledgerId&&at>=expiredWatch.until&&history.priorAttemptIds?.includes(order.attemptId);
        if(ledger.attempts.some(order=>['RESERVED','DISPATCHED'].includes(order.state)&&!olderExpired(order)&&!timedOut(order)))return null;
        const held=ledger.attempts.find(order=>order.runId===run.runId&&order.roundKey===roundKey
          &&(order.state==='UNKNOWN'||timedOut(order)||successor&&history.priorReceiptAttemptIds?.includes(order.attemptId))
          &&(!auto||order.attemptId===attemptId&&order.reviewFingerprint===reviewFingerprint)
          &&contexts.some(context=>context.attempt.attemptId===order.attemptId
            &&context.marketWindow.start===windowStart&&context.marketWindow.end===windowEnd));
        if(!held)return null;
        if(auto){
          // Creation needs the held contract. At rollover the exact attempt must qualify as prior evidence.
          if(successor){
            if(held.state==='UNKNOWN'&&!history.priorAttemptIds?.includes(attemptId))return null;
          }else if(market.observation?.window?.start!==windowStart||market.observation.window.end!==windowEnd
            ||history.blockedReason==='own_quarter_identity_changed'||!core.currentEntryMarket(held,market,at))return null;
        }
        return run.runId;
      }).catch(()=>null);
    }
    const heldManualRunForMarket=(market,successor)=>heldRunForMarket(market,'manual',successor);
    const heldAutoRunForMarket=(marker,market)=>heldRunForMarket(marker||{},'auto',market?freeze(copy(market)):null);
    return {enrollDeclaredPool,updateDeclaredPoolCap,beginRun,stopRun,discardProvisionalRun,readBook,readAutoLoss,receiptStage,reserveForCommit,confirmAutoLossPermit,
      releaseUnclaimedAutoLossPermit:permit=>releaseUnclaimedPermit(permit,'auto'),
      releaseUnclaimedManualPermit:permit=>releaseUnclaimedPermit(permit,'manual'),claimPermit,expireManualWatch,recordNativeOutcome,heldManualRunForMarket,heldAutoRunForMarket,reconcilePredictHistory,recordHistoryFills,revoke};
  }
  // History is account-wide. These facts never enter the execution journal or an ownership proof.
  const activitySchema='predict-activity/v1',activityRange=14*86400000;
  const activityId=value=>typeof value==='string'&&/^[A-Za-z0-9_:-]{1,120}$/.test(value);
  const activityTime=value=>integer(value)&&value>0&&value<=8640000000000000;
  const contractFields=['sourceUrl','marketWindow','side','targetCents','quantity'];
  const fillFields=[...contractFields,'brokerOrderId','action','filledAt','filledQuantity','priceCents','limitCents',
    'feeCents','debitCents','creditCents','status','netPayoutCents'];
  const payoutFields=[...contractFields,'settledAt','settlementPriceCents','payoutCents'];
  const activityShape=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
  function hundredthsOfCent(value){
    if(!Number.isFinite(value)||value<0||value>999999999)return null;
    const units=Math.round(value*100);
    return units/100===value?units:null;
  }
  function activityRow(input,fields,at){
    if(!activityShape(input?.marketWindow,['start','end']))return null;
    const keys=[...fields];
    if(fields===fillFields&&Object.hasOwn(input,'exactMinute')){
      if(input.exactMinute!==true||input.filledAt%60000!==0)return null;
      keys.push('exactMinute');
    }
    if(Object.hasOwn(input,'contractId')){
      if(typeof input.contractId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.contractId))return null;
      keys.push('contractId');
    }
    if(fields===payoutFields&&Object.hasOwn(input,'reportedGrossCents')){
      if(!Number.isSafeInteger(input.reportedGrossCents)
        ||Math.abs(input.reportedGrossCents)>999999999)return null;
      keys.push('reportedGrossCents');
    }
    if(!activityShape(input,keys))return null;
    const row=Object.fromEntries(keys.map(key=>[key,input[key]]));
    if(row.contractId)row.contractId=row.contractId.toLowerCase();
    const {start,end}=row.marketWindow,from=Date.parse(start),to=Date.parse(end);
    const {sourceUrl,side,targetCents,quantity}=row;
    if(typeof sourceUrl!=='string'||!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]{1,200}$/.test(sourceUrl)
      ||!activityTime(from)||from%900000||to!==from+900000||new Date(from).toISOString()!==start||new Date(to).toISOString()!==end
      ||!['YES','NO'].includes(side)||!integer(targetCents)||!targetCents||targetCents>999999999
      ||!integer(quantity)||!quantity||quantity>9999999)return null;
    row.marketWindow={start,end};
    if(fields===payoutFields){
      const {settledAt,settlementPriceCents,payoutCents}=row;
      return activityTime(settledAt)&&to<=settledAt&&settledAt<=at&&settledAt-to<=activityRange
        &&integer(settlementPriceCents)&&(settlementPriceCents===0||settlementPriceCents>=100)
        &&settlementPriceCents<=999999999&&integer(payoutCents)?row:null;
    }
    const {brokerOrderId,action,filledAt,filledQuantity,priceCents,limitCents,feeCents,debitCents,creditCents,status,netPayoutCents}=row;
    const buy=action==='BUY',total=buy?debitCents:creditCents;
    const price=hundredthsOfCent(priceCents),fees=hundredthsOfCent(feeCents);
    return (brokerOrderId===null||activityId(brokerOrderId))&&(buy||action==='SELL')
      &&activityTime(filledAt)&&from<=filledAt&&filledAt<to&&filledAt<=at&&filledQuantity===quantity
      &&price>0&&price<10000&&integer(limitCents)&&limitCents>0&&limitCents<100
      &&(buy?price<=100*limitCents:price>=100*limitCents)&&fees!==null&&integer(total)&&total>0&&total<=999999999
      &&100*total===quantity*price+(buy?fees:-fees)&&(buy?creditCents:debitCents)===null
      &&(status==='FILLED'||status==='SETTLED'&&to<=at)
      &&(netPayoutCents===null||buy&&status==='SETTLED'&&integer(netPayoutCents)&&netPayoutCents<=quantity*100)?row:null;
  }
  const contractKey=row=>row.contractId??row.sourceUrl;
  const minuteOnly=row=>row.filledAt%60000===0&&!row.exactMinute;
  const sameActivityContract=(a,b)=>contractKey(a)===contractKey(b)&&a.marketWindow.start===b.marketWindow.start
    &&a.side===b.side&&a.targetCents===b.targetCents&&a.quantity===b.quantity;
  function reportedGrossMatches(buy,payout){
    if(payout.reportedGrossCents===undefined)return true;
    const gross=100*payout.payoutCents-buy.quantity*hundredthsOfCent(buy.priceCents);
    return Math.sign(gross)===Math.sign(payout.reportedGrossCents)&&Math.abs(100*payout.reportedGrossCents-gross)<=50;
  }
  function mergePredictActivity(previous,input){
    const fields=['ledgerId','profileScope','observedAt','historicalFills'];
    if(input&&Object.hasOwn(input,'historicalPayouts'))fields.push('historicalPayouts');
    if(input&&Object.hasOwn(input,'cutoffQuarter'))fields.push('cutoffQuarter');
    if(!activityShape(input,fields))return null;
    const {ledgerId,profileScope,observedAt,historicalFills,historicalPayouts=[]}=input;
    if(!activityId(ledgerId)||!activityId(profileScope)||!activityTime(observedAt)
      ||!Array.isArray(historicalFills)||!Array.isArray(historicalPayouts))return null;
    if(previous!=null&&(!activityShape(previous,['schema','ledgerId','profileScope','fills','payouts','conflicts'])
      ||previous.schema!==activitySchema||previous.ledgerId!==ledgerId||previous.profileScope!==profileScope
      ||![previous.fills,previous.payouts,previous.conflicts].every(Array.isArray)))return null;
    const cutoff=observedAt-activityRange,conflicts=new Map();
    if(Object.hasOwn(input,'cutoffQuarter')&&(!activityTime(input.cutoffQuarter)
      ||input.cutoffQuarter!==Math.floor(cutoff/900000)*900000))return null;
    const hold=(start,kind)=>{
      if(conflicts.get(start)!=='fill')conflicts.set(start,kind);
    };
    for(const conflict of previous?.conflicts??[]){
      if(!activityShape(conflict,['start','kind'])||!['fill','payout'].includes(conflict.kind)
        ||!activityTime(conflict.start)||conflict.start%900000||conflict.start>observedAt)return null;
      hold(conflict.start,conflict.kind);
    }
    const rows=[],payouts=new Map(),startOf=row=>Date.parse(row.marketWindow.start);
    const partialQuarter=input.cutoffQuarter??null;
    const contractWindows=new Map();
    function checkContract(row){
      if(!row.contractId)return;
      const start=startOf(row),prior=contractWindows.get(row.contractId);
      if(prior!==undefined&&prior!==start){hold(prior,'fill');hold(start,'fill');}
      contractWindows.set(row.contractId,start);
    }
    // Separate scans can rediscover a card. Two cards in one scan need distinct evidence.
    const minuteKey=row=>[contractKey(row),row.action,row.side,Math.floor(row.filledAt/60000)].join('|');
    const overlaps=(a,b)=>a.filledAt===b.filledAt||Math.floor(a.filledAt/60000)===Math.floor(b.filledAt/60000)
      &&(minuteOnly(a)||minuteOnly(b));
    for(const scan of [previous?.fills??[],historicalFills]){
      const seen=new Map();
      for(const entry of scan){
        const row=activityRow(entry,fillFields,observedAt);
        if(!row)return null;
        checkContract(row);
        const key=minuteKey(row),slot=seen.get(key)??[];
        if(slot.some(prior=>(!row.brokerOrderId||!prior.brokerOrderId)&&overlaps(row,prior)))hold(startOf(row),'fill');
        slot.push(row);seen.set(key,slot);rows.push(row);
      }
    }
    // Older scans could stop partway through the boundary quarter. Keep that uncertainty.
    if(partialQuarter!==null&&rows.some(row=>startOf(row)===partialQuarter))hold(partialQuarter,'payout');
    for(const scan of [previous?.payouts??[],historicalPayouts]){
      const seen=new Set();
      for(const entry of scan){
        const row=activityRow(entry,payoutFields,observedAt);
        if(!row)return null;
        const start=startOf(row);
        checkContract(row);
        // The per-contract settlement already incorporates the side. Older cards show the BTC price.
        const won=row.settlementPriceCents<=100?row.settlementPriceCents===100
          :(row.settlementPriceCents>=row.targetCents)===(row.side==='YES');
        const prior=payouts.get(start);
        if(seen.has(start)||row.payoutCents!==(won?100*row.quantity:0)||prior&&(!sameActivityContract(prior,row)
          ||stable({...row,sourceUrl:prior.sourceUrl})!==stable(prior)))hold(start,'payout');
        else if(!prior)payouts.set(start,row);
        seen.add(start);
      }
    }
    // Some cards show only the fill minute. Match a later ID-bearing row before counting an anonymous copy.
    const byId=new Map(),minutes=new Map(),fills=[];
    const byTime=(a,b)=>a.filledAt-b.filledAt||stable(a).localeCompare(stable(b));
    rows.sort((a,b)=>Number(!a.brokerOrderId)-Number(!b.brokerOrderId)||b.filledAt%60000-a.filledAt%60000||byTime(a,b));
    for(const row of rows){
      const {brokerOrderId:id,action,filledAt}=row;
      const key=minuteKey(row);
      const slot=minutes.get(key)??[];
      const matches=id?[]:slot.filter(other=>overlaps(row,other));
      const prior=id?byId.get(id):matches[0];
      if(!prior){
        fills.push(row);
        if(id)byId.set(id,row);
        slot.push(row);minutes.set(key,slot);continue;
      }
      if(matches.length>1||!sameActivityContract(prior,row)||prior.action!==action
        ||!overlaps(prior,row)
        ||['limitCents','priceCents','feeCents'].some(key=>prior[key]!==row[key])
        ||prior.netPayoutCents!==null&&row.netPayoutCents!==null&&prior.netPayoutCents!==row.netPayoutCents){
        hold(startOf(prior),'fill');hold(startOf(row),'fill');continue;
      }
      prior.filledAt=Math.max(prior.filledAt,filledAt);
      if(prior.filledAt%60000)delete prior.exactMinute;
      else if(row.exactMinute)prior.exactMinute=true;
      if(row.status==='SETTLED')prior.status='SETTLED';
      prior.netPayoutCents??=row.netPayoutCents;
    }
    const contracts=new Map();
    for(const row of fills){
      const start=startOf(row),payout=payouts.get(start);
      if(contracts.has(start)&&contracts.get(start)!==row.contractId)hold(start,'payout');
      contracts.set(start,row.contractId);
      if(payout&&row.action==='BUY'&&(!sameActivityContract(row,payout)||!reportedGrossMatches(row,payout)
        ||row.netPayoutCents!==null&&row.netPayoutCents!==payout.payoutCents))hold(start,'payout');
    }
    return {schema:activitySchema,ledgerId,profileScope,
      fills:fills.filter(row=>conflicts.get(startOf(row))!=='fill').sort(byTime),
      payouts:[...payouts.values()].filter(row=>!conflicts.has(startOf(row))).sort((a,b)=>startOf(a)-startOf(b)),
      conflicts:[...conflicts].sort(([a],[b])=>a-b).map(([start,kind])=>({start,kind}))};
  }
  function intervalReport(entries,complete){
    const buckets=Array.from({length:30},()=>[]);
    let unassigned=0;
    for(const entry of entries){
      const {buy}=entry;
      // Older cards with no seconds are indistinguishable from an exact :00.
      if(minuteOnly(buy)){unassigned++;continue;}
      const index=Math.floor((buy.filledAt-Date.parse(buy.marketWindow.start))/30000);
      buckets[index].push(entry);
    }
    function summarize(items){
      let wins=0,losses=0,pending=0,ambiguous=0,sales=0,net=0,contracts=0,payoutNet=0,payoutContracts=0;
      for(const {buy,exit,excluded} of items){
        if(excluded){ambiguous++;continue;}
        if(!exit){pending++;continue;}
        const realized=(exit.creditCents??exit.payoutCents)-buy.debitCents;
        net+=realized;
        contracts+=buy.quantity;
        if(exit.action==='SELL'){sales++;continue;}
        payoutNet+=realized;
        payoutContracts+=buy.quantity;
        if(exit.payoutCents>0)wins++;else losses++;
      }
      return {entries:items.length,wins,losses,sample:wins+losses,pending,ambiguous,sales,
        netCents:contracts?net:null,contracts,averageNetCents:contracts?net/contracts:null,
        payoutAverageNetCents:payoutContracts?payoutNet/payoutContracts:null,
        coverage:complete&&!unassigned&&!ambiguous&&!pending?'complete':'partial'};
    }
    const rows=buckets.map((bucket,index)=>{
      bucket.sort((a,b)=>b.buy.filledAt-a.buy.filledAt);
      const latest=bucket.slice(0,100);
      const groups=new Map();
      for(const entry of latest){
        const key=entry.buy.side+'|'+entry.buy.priceCents;
        if(!groups.has(key))groups.set(key,[]);
        groups.get(key).push(entry);
      }
      const metrics=summarize(latest);
      // Pending entries and sales occupy Activity slots but cannot displace verified payouts.
      let verified=0,wins=0;
      for(const {exit,excluded} of bucket){
        if(excluded||!exit||exit.action==='SELL')continue;
        if(exit.payoutCents>0)wins++;
        verified++;
        if(verified===100)break;
      }
      const simulated=Math.min(30,100-verified);
      const payoutProbability=(wins+simulated/2)/(verified+simulated);
      return {index,...metrics,preview:{verified,simulated,payoutProbability},groups:Array.from(groups.values(),items=>{
        const {side,priceCents}=items[0].buy;
        return {side,priceCents,...summarize(items)};
      })};
    });
    return {unassigned,rows};
  }
  function predictActivityReport(activity,now,checkedAt=now,intervals=null){
    if(!activityTime(now)||checkedAt>now)return null;
    const saved=mergePredictActivity(activity,{ledgerId:activity?.ledgerId,profileScope:activity?.profileScope,
      observedAt:checkedAt,historicalFills:[]});
    if(!saved)return null;
    const cutoff=now-activityRange,quarters=new Map(),outcomes=[];
    function quarter(start){
      if(!quarters.has(start))quarters.set(start,{start,buys:[],sales:[]});
      return quarters.get(start);
    }
    for(const conflict of saved.conflicts)quarter(conflict.start).conflict=true;
    for(const payout of saved.payouts)quarter(Date.parse(payout.marketWindow.start)).payout=payout;
    const recent={buys:0,sells:0,wins:0,losses:0,conflicts:0,oldestAt:null,pairedSells:0,netCents:null,ambiguous:0};
    const latest={pending:0,pairedSells:0,ambiguous:0,unmatchedPayouts:0,unmatchedSells:0,conflicts:saved.conflicts.length};
    for(const row of saved.fills){
      const group=quarter(Date.parse(row.marketWindow.start));
      (row.action==='BUY'?group.buys:group.sales).push(row);
      if(row.filledAt<cutoff)continue;
      recent.oldestAt??=row.filledAt;
      if(row.action==='BUY')recent.buys++;else recent.sells++;
    }
    const entries=[];
    // Resolve the entire quarter before filtering. Aging out a buy cannot make a second one unique.
    for(const {start,buys,sales,payout,conflict} of quarters.values()){
      const [buy]=buys,[sale]=sales,inRange=start+900000>cutoff;
      const exit=sale||payout;
      const earliestSale=buy&&buy.filledAt+(minuteOnly(buy)?60000:1);
      const ambiguous=conflict||buys.length>1||sales.length>1||sale&&payout
        ||buy&&exit&&(!sameActivityContract(buy,exit)||sale&&(sale.filledAt<earliestSale||buy.netPayoutCents!==null));
      if(intervals)for(const row of buys)entries.push({buy:row,exit,excluded:ambiguous||intervals.excluded?.has(start)});
      if(ambiguous)latest.ambiguous++;
      else if(!buy){
        if(payout)latest.unmatchedPayouts++;
        if(sale)latest.unmatchedSells++;
      }else if(!exit)latest.pending++;
      else if(sale)latest.pairedSells++;
      else outcomes.push({start,settledAt:payout.settledAt,won:payout.payoutCents>0});
      if(!inRange)continue;
      if(conflict)recent.conflicts++;
      if(ambiguous||!buy||buy.filledAt<cutoff){recent.ambiguous++;continue;}
      if(!exit)continue;
      recent.netCents=(recent.netCents??0)+(sale?sale.creditCents:payout.payoutCents)-buy.debitCents;
      if(sale)recent.pairedSells++;
      else if(payout.payoutCents>0)recent.wins++;else recent.losses++;
    }
    recent.pairedPayouts=recent.wins+recent.losses;
    recent.pending=recent.buys-recent.pairedPayouts-recent.pairedSells;
    recent.actualRate=recent.pairedPayouts?recent.wins/recent.pairedPayouts:null;
    const sample=outcomes.sort((a,b)=>b.settledAt-a.settledAt||b.start-a.start).slice(0,100);
    const settled=sample.length,wins=sample.filter(row=>row.won).length,actualRate=settled?wins/settled:null;
    return {recent,...(intervals?{intervals:intervalReport(entries,intervals.complete&&!saved.conflicts.length)}:{}),
      latest:{...latest,wins,losses:settled-wins,settled,actualRate,evRate:settled?Math.min(actualRate,.5):null,
      older:outcomes.length-settled,oldestStart:settled===100?Math.min(...sample.map(row=>row.start)):null}};
  }
  function predictActivitySummary(activity,now){
    return predictActivityReport(activity,now)?.recent??null;
  }
  function submissionIntervalReport(records){
    if(!Array.isArray(records))return null;
    const orderStates=['UNKNOWN','PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'];
    const buckets=Array.from({length:30},()=>({submissions:[],unconfirmed:0}));
    let unassigned=0,unassignedUnconfirmed=0;
    for(const row of records){
      if(!orderStates.includes(row?.state)||typeof row.confirmed!=='boolean'
        ||!Number.isSafeInteger(row.quantity)||row.quantity<=0||!Number.isSafeInteger(row.filledQuantity)
        ||row.filledQuantity<0||row.filledQuantity>row.quantity)continue;
      const start=Date.parse(row.marketWindow?.start),end=Date.parse(row.marketWindow?.end);
      const {submittedAt}=row;
      if(end-start!==900000||start%900000!==0||!Number.isSafeInteger(submittedAt)||submittedAt<start||submittedAt>=end){
        if(row.confirmed)unassigned++;else unassignedUnconfirmed++;
        continue;
      }
      const bucket=buckets[Math.ceil((end-submittedAt)/30000)-1];
      if(row.confirmed)bucket.submissions.push(row);else bucket.unconfirmed++;
    }
    const rows=buckets.map(({submissions,unconfirmed},index)=>{
      const latest=submissions.sort((a,b)=>b.submittedAt-a.submittedAt).slice(0,100);
      const states=Object.fromEntries(orderStates.map(state=>[state,0]));
      let wins=0,losses=0,net=0,fees=0,canceledUnfilled=0,expiredUnfilled=0,closedWithoutFill=0,unresolvedContracts=0;
      for(const {state,filledQuantity,actual} of latest){
        states[state]++;
        if(!filledQuantity&&['CANCELED','REJECTED','EXPIRED'].includes(state))closedWithoutFill++;
        if(state==='CANCELED'&&!filledQuantity)canceledUnfilled++;
        if(state==='EXPIRED'&&!filledQuantity)expiredUnfilled++;
        if(state!=='SETTLED'||!filledQuantity||!Number.isSafeInteger(actual?.payoutCents)||actual.payoutCents<0
          ||actual.payoutCents>100*filledQuantity||!Number.isSafeInteger(actual.netCents)
          ||!Number.isSafeInteger(actual.feeCents)||actual.feeCents<0){
          unresolvedContracts+=filledQuantity;
          continue;
        }
        if(actual.payoutCents>0)wins++;else losses++;
        net+=actual.netCents;
        fees+=actual.feeCents;
      }
      const settled=wins+losses;
      return {secondsLeft:(index+1)*30,entries:latest.length,unconfirmed,states,wins,losses,canceledUnfilled,expiredUnfilled,closedWithoutFill,unresolvedContracts,
        netCents:settled?net:null,feeCents:settled?fees:null};
    });
    return {unassigned,unassignedUnconfirmed,rows};
  }

  const api={create,restoreObservations,separateObservations,mergePredictActivity,predictActivitySummary,predictActivityReport,submissionIntervalReport,
    emptyIntervals:()=>intervalReport([],false)};
  if(typeof module!=='undefined')module.exports=api;root.OwnExecution=api;
})(globalThis);
