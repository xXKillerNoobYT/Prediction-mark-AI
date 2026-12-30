'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');

for(const [surface,width] of [['popup',410],['sidepanel',320]]){
  test(surface+' shows the Observer chart and both account views only under Activity',async()=>{
    const browser=await chromium.launch({headless:true});
    try{
      const page=await browser.newPage({viewport:{width,height:760},locale:'en-US',timezoneId:'America/Denver'});
      await page.clock.setFixedTime(new Date('2026-12-30T04:16:00.000Z'));
      const errors=[],requests=[];
      page.setDefaultTimeout(5000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.route(/^https?:/,route=>{requests.push(route.request().url());return route.abort();});
      await page.addInitScript(()=>{
        window.messages=[];
        window.listeners=[];
        window.intervals={unassigned:1,rows:Array.from({length:30},(_,index)=>{
          const sample=[0,1,29,30,70,71,90,99,100][index]??0;
          const simulated=Math.min(30,100-sample);
          const metrics={entries:sample,wins:0,losses:sample,sample,pending:0,ambiguous:0,sales:0,coverage:'partial',
            netCents:sample?-3*sample:null,contracts:sample,averageNetCents:sample?-3:null};
          return {index,...metrics,preview:{verified:sample,simulated,payoutProbability:simulated/2/(sample+simulated)},
            groups:sample?[{...metrics,side:'NO',priceCents:2}]:[]};
        })};
        const pendingRow=intervals.rows[9];
        Object.assign(pendingRow,{entries:100,pending:100,preview:{verified:30,simulated:30,payoutProbability:.75}});
        intervals.rows[10].preview.payoutProbability=1.2;
        const states={UNKNOWN:0,PENDING:0,PARTIALLY_FILLED:0,FILLED:0,CANCELED:0,REJECTED:0,EXPIRED:0,SETTLED:0};
        window.submissionIntervals={unassigned:1,unassignedUnconfirmed:0,rows:Array.from({length:30},(_,i)=>({secondsLeft:(i+1)*30,entries:0,unconfirmed:0,states:{...states},wins:0,losses:0,unresolvedContracts:0,netCents:null,feeCents:null,canceledUnfilled:0,expiredUnfilled:0}))};
        Object.assign(submissionIntervals.rows[7],{entries:1,states:{...states,PENDING:1}});
        Object.assign(submissionIntervals.rows[8],{entries:30,unconfirmed:1,states:{...states,PENDING:26,CANCELED:2,EXPIRED:1,SETTLED:1},canceledUnfilled:1,expiredUnfilled:1,closedWithoutFill:2,wins:1,unresolvedContracts:2,netCents:59,feeCents:2});
        window.chrome??={};
        window.chrome.storage={local:{get:async()=>({enabled:false}),set:async()=>{}},onChanged:{addListener(fn){listeners.push(fn);}}};
        window.chrome.runtime={sendMessage:async({type})=>{
          messages.push(type);
          const now=Date.now();
          if(type==='OWN_POOL_STATUS')return {schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',
            state:'ready',validatedAt:now,submissionIntervals:structuredClone(submissionIntervals),
            appHistory:{wins:2,losses:1,settled:3,pending:2,actualRate:2/3,evRate:.5},evHistory:{wins:3,losses:10,settled:13,pending:0,actualRate:3/13,evRate:3/13,checkedAt:now,complete:false}};
          if(type==='PREDICT_ACTIVITY_READ'||type==='PREDICT_ACTIVITY_STATUS'){
            if(window.tempStatus)return window.tempStatus;
            const wins=type==='PREDICT_ACTIVITY_READ'?3:2;
            return {intervals:structuredClone(intervals),checkedAt:now,status:'history_range_read',wins,losses:4-wins,actualRate:wins/4,
              pairedPayouts:4,pairedSells:0,buys:4,sells:0,netCents:42};
          }
          return {};
        }};
        window.stats={recordedCycles:672,side:'NO',checkpointSeconds:450,lastResultCycleEndAt:null,
          points:Array.from({length:29},(_,i)=>({secondsLeft:870-i*30,crossPercent:Math.round(100-i*100/28),
            winPercent:Math.round(50+i*50/28),crossCount:672,winCount:672}))};
        const at=new Date().toISOString();
        const sample={count:8,correlation:0.72};
        const btcComparison={status:'observing',asOf:at,latest:{eventUsd:61002.75,spotUsd:61001,
          eventObservedAt:at,spotObservedAt:at},lags:[{minutes:1,eventLeads:sample,spotLeads:{count:2,correlation:null}}]};
        const logWatch={active:['manual_start_mismatch'],pending:0,webhookEnabled:true,persistence:'durable',
          recent:[{code:'manual_start_mismatch',state:'opened',delivery:'sent',at}]};
        window.fetch=async url=>({ok:true,json:async()=>url.endsWith('/snapshot')?
          {btcCycleStats:structuredClone(stats),btcComparison,logWatch}:url.endsWith('/shadow')?
          {version:1,mode:'shadow',status:'recording',simulatedIntervals:[
            {index:1,wins:1,losses:0,unknown:0,netCents:57},{index:29,wins:0,losses:0,unknown:1,netCents:null}]}:{}});
      });
      await page.goto(pathToFileURL(path.resolve(__dirname,'../extension/'+surface+'.html')).href);
      const chart=page.locator('#activity .cycle-chart');
      const text=id=>page.locator('#'+id).textContent();
      const updated=chart.locator('#cycleUpdated');
      assert.equal(await chart.isVisible(),false);
      await page.locator('#activityTab').click();
      assert.deepEqual(errors,[]);
      assert.equal(await chart.isVisible(),true);
      assert.equal(await text('intervalTitle'),'Entry results by submission time');
      assert.equal(await updated.count(),1,'Activity has a dedicated cycle update date');
      assert.equal(await updated.textContent(),'Last update time unavailable.');
      assert.equal(await updated.locator('time').isVisible(),false);
      assert.equal(await updated.locator('time').getAttribute('datetime'),null);
      assert.equal(await text('eventIndex'),'$61,002.75');
      assert.equal(await text('spotIndex'),'$61,001.00');
      assert.equal(await text('feedGap'),'Event chart is $1.75 above spot.');
      assert.match(await text('alertsRecent'),/Manual startup blocked.*sent/);
      await page.locator('#feedWatch details').first().locator('summary').click();
      assert.deepEqual(await page.locator('#lagRows tr').nth(1).locator('td').allTextContents(),['1 min','0.72 (8)','— (2)']);
      assert.equal(await page.locator('#feedWatch').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      assert.equal(await page.locator('#activity #readPredictActivity').isVisible(),true);
      assert.equal(await page.locator('#activity #tradeHistory').isVisible(),true);
      const rolling=page.locator('#tradeHistory');
      assert.equal(await text('tradeHistoryTitle'),'Robinhood BTC 15 min · Rolling 100');
      assert.equal(await text('evSample'),'46 wins · 54 losses');
      assert.equal(await text('rollingRate'),'Estimated win rate 46%');
      assert.match(await text('evActual'),/3 wins · 10 losses · 23.1% of 13 settled account payouts/);
      assert.equal(await text('evCap'),'Historical EV cap 46%');
      assert.match(await text('appHistoryActual'),/2 wins · 1 loss · 66.7% of 3 settled app entries/);
      const help=rolling.locator('summary');
      await help.focus();
      await help.press('Enter');
      assert.match(await rolling.innerText(),/alternating wins and losses.*replaces the oldest result.*50%/);
      await help.press('Enter');
      assert.equal(await rolling.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      assert.equal(await text('accountRate'),'50%');
      assert.match(await text('simulatedIntervals'),/0:30 – 1:00 .*simulated net \$0.57/);
      assert.match(await text('simulatedIntervals'),/14:30 – 15:00 .*1 unknown .*simulated net Unknown/);
      assert.match(await text('cycleStatus'),/^NO side · 7:30 left/);
      assert.equal(await text('cycleCoverage'),'672 results per checkpoint');
      assert.equal(await text('crossPercent'),'50%');
      assert.equal(await text('winPercent'),'75%');
      assert.equal(await text('crossCount'),'672 results');
      assert.equal(await text('winCount'),'672 results');
      assert.equal(await page.locator('#cycleRows tr').count(),29);
      assert.deepEqual(await page.locator('#cycleRows tr[aria-current] td').allTextContents(),['7:30','50% (672)','75% (672)']);
      assert.equal(await page.locator('#crossDot').getAttribute('cx'),'176');
      assert.equal(await chart.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      await page.evaluate(()=>{stats.lastResultCycleEndAt='2026-12-30T04:15:00.000Z';});
      await page.locator('#refreshSettings').click();
      await page.waitForFunction(()=>document.getElementById('cycleUpdated')?.textContent.includes('9:15 PM'));
      assert.equal(await updated.textContent(),'Last updated · Cycle closed Dec 29, 2026, 9:15 PM MST');
      assert.equal(await updated.locator('time').getAttribute('datetime'),'2026-12-30T04:15:00.000Z');
      assert.match(await text('cycleStatus'),/Read 9:16:00 PM$/);
      assert.equal(await text('winPercent'),'75%');
      const interval=page.locator('#entryPeriod');
      assert.equal(await interval.locator('option').count(),30);
      assert.match(await interval.locator('option').first().textContent(),/^0:30 left/);
      assert.match(await interval.locator('option').last().textContent(),/^15:00 left/);
      assert.match(await text('entryStatus'),/^0 of 30 verified submissions/);
      await interval.selectOption('240');
      assert.match(await text('entryStatus'),/^1 of 30 verified submissions/);
      assert.match(await text('entryActual'),/1 pending/);
      await interval.selectOption('270');
      assert.match(await text('entryStatus'),/^30 verified submissions · 30-submission milestone reached/);
      assert.ok((await text('entryActual')).includes('2 canceled or expired unfilled (1 canceled, 1 expired)'));
      assert.match(await text('entryActual'),/1 canceled after a fill/);
      assert.match(await text('entryActual'),/26 pending/);
      assert.match(await text('entryActual'),/1 unconfirmed/);
      assert.match(await text('entryUnreconciled'),/2 unreconciled filled contracts/);
      assert.match(await text('entryNet'),/59¢/);
      assert.match(await text('entrySettled'),/1 win · 0 losses/);
      assert.equal(await page.locator('#entryIntervals').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      if(process.env.PMAI_ACTIVITY_SCREENSHOTS){
        await page.locator('#activity').screenshot({path:path.join(process.env.PMAI_ACTIVITY_SCREENSHOTS,surface+'.png')});
        await chart.screenshot({path:path.join(process.env.PMAI_ACTIVITY_SCREENSHOTS,surface+'-cycle-chart.png')});
      }
      await page.clock.setFixedTime(new Date('2026-12-30T04:31:00.000Z'));
      await page.evaluate(()=>{stats.lastResultCycleEndAt='2026-12-30T04:30:00.000Z';});
      await page.locator('#refreshSettings').click();
      await page.waitForFunction(()=>document.getElementById('cycleUpdated')?.textContent.includes('9:30 PM'));
      assert.equal(await updated.textContent(),'Last updated · Cycle closed Dec 29, 2026, 9:30 PM MST');
      assert.match(await text('cycleStatus'),/Read 9:31:00 PM$/);
      assert.equal(await text('winPercent'),'75%');
      await page.evaluate(()=>{intervals.rows[3]={...intervals.rows[2],index:3};});
      await page.locator('#readPredictActivity').click();
      assert.equal(await interval.inputValue(),'270');
      assert.match(await text('entryActual'),/1 canceled/);
      assert.equal(await text('accountRate'),'75%');
      assert.equal(await text('winPercent'),'75%');
      assert.deepEqual(await page.evaluate(()=>messages.filter(t=>t==='PREDICT_ACTIVITY_READ'||t==='WORKFLOW_START'||t==='AUTO_ARM')),['PREDICT_ACTIVITY_READ']);
      await page.evaluate(()=>{
        Object.assign(stats.points[14],{crossPercent:54,winPercent:46});
      });
      await page.locator('#refreshSettings').click();
      await page.waitForFunction(()=>document.getElementById('winPercent').textContent==='46%');
      assert.equal(await text('crossPercent'),'54%');
      assert.equal(await text('cycleCoverage'),'672 results per checkpoint');
      assert.equal((await page.locator('#crossLine').getAttribute('d')).split('M').length,2);
      assert.equal(await page.locator('#crossDot').getAttribute('r'),'4');
      await page.evaluate(()=>{stats.side=null;stats.checkpointSeconds=null;});
      await page.locator('#refreshSettings').click();
      assert.match(await text('cycleStatus'),/^YES preview · 7:30 left · No active checkpoint/);
      assert.equal(await updated.textContent(),'Last updated · Cycle closed Dec 29, 2026, 9:30 PM MST');
      assert.equal(await text('winPercent'),'46%');
      assert.equal(await text('crossPercent'),'54%');
      assert.equal(await page.locator('#cycleMarker').getAttribute('d'),'');
      assert.equal(await page.locator('#cycleRows tr[aria-current]').count(),0);
      assert.doesNotMatch(await text('cyclePlot'),/observed|estimated|simulated|markets recorded/i);
      assert.doesNotMatch(await page.locator('#cyclePlot svg').getAttribute('aria-label'),/official wins/i);
      await page.evaluate(()=>{stats.checkpointSeconds=870;});
      await page.locator('#refreshSettings').click();
      await page.waitForFunction(()=>document.getElementById('winPercent').textContent==='50%');
      assert.match(await text('cycleStatus'),/^YES preview · 14:30 left/);
      assert.equal(await text('crossPercent'),'100%');
      await page.evaluate(()=>{stats.points[0].crossCount=671;});
      await page.locator('#refreshSettings').click();
      assert.equal(await page.locator('#cyclePlot').isVisible(),false);
      await page.evaluate(()=>{window.stats=null;});
      await page.locator('#refreshSettings').click();
      assert.equal(await page.locator('#cyclePlot').isVisible(),false);
      assert.equal(await text('cycleStatus'),'Observer chart unavailable.');
      const update=async value=>page.evaluate(data=>{
        window.tempStatus=data;
        for(const fn of listeners)fn({verifiedPredictActivity:{newValue:{}}},'local');
      },value);
      await update({status:'history_not_read',intervals:require('../extension/own-execution.js').emptyIntervals()});
      await page.waitForFunction(()=>document.getElementById('accountRate').textContent==='—');
      assert.match(await text('entryActual'),/1 canceled/);
      assert.equal(await text('accountRate'),'—');
      await update({status:'history_unverified'});
      assert.equal(await page.locator('#entryResults').isVisible(),true);
      assert.equal(await page.locator('#entryEstimate').count(),0);
      assert.deepEqual(requests,[]);
      assert.deepEqual(errors,[]);
    }finally{await browser.close();}
  });
}
