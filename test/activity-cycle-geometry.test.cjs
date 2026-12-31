
'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const {createBtcCycles,currentStats}=require('../companion/btc-cycles.cjs');
const {roundKey}=require('../extension/market.js');

const quarter=900000,start=Date.parse('2026-12-30T03:00:00Z'),iso=ms=>new Date(ms).toISOString();
function chartSnapshots(side){
  const book=createBtcCycles(':memory:');
  const opposite=side==='YES'?'NO':'YES';
  function read(cycle,elapsed,priceSide){
    const open=start+cycle*quarter,now=open+elapsed,at=iso(now);
    const sourceUrl='https://robinhood.com/events/chart-geometry-'+cycle;
    const window={start:iso(open),end:iso(open+quarter)},threshold='100.00';
    assert.equal(book.observe({window,sourceUrl,threshold,observedAt:at,roundKey:roundKey(window,threshold,sourceUrl),
      terms:{condition:'fixture'},conflicts:[],acquisition:{status:'paired',generation:1,cycleId:now,eventReadAt:at}},
      {status:'observed',usd:priceSide==='YES'?101:99},now),true);
  }

  try{
    return Array.from({length:3},(_,cycle)=>{
      read(cycle,30000,side);
      const snapshot=book.snapshot(start+cycle*quarter+30000,false);
      assert.equal(currentStats(snapshot).side,side);
      assert.equal(snapshot.points.length,169);
      const {crossHits,winHits,crossPercent,winPercent}=currentStats(snapshot);
      assert.deepEqual({crossHits,winHits},snapshot.plotPoints[0]);
      assert.equal(crossPercent,100*crossHits/672);
      assert.equal(winPercent,100*winHits/672);
      if(cycle<2){
        for(let i=0;i<169;i++){
          if(i>0)read(cycle,30000+i*5000,side);
          read(cycle,31000+i*5000,opposite);
        }
        read(cycle,899999,cycle===0?opposite:side);
        book.advance(start+(cycle+1)*quarter);
      }
      return snapshot;
    });
  }finally{book.close();}
}

for(const [surface,width] of [['popup',410],['sidepanel',320]])for(const side of ['YES','NO']){
  test(surface+' redraws every '+side+' chart checkpoint from the saved cycle counts',async()=>{
    const states=chartSnapshots(side);
    const browser=await chromium.launch({headless:true});
    try{
      const page=await browser.newPage({viewport:{width,height:760}});
      await page.clock.install({time:new Date('2026-12-30T04:00:00Z')});
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.route(/^https?:/,route=>route.abort());
      await page.addInitScript(chart=>{
        window.chart=chart;
        window.chrome??={};
        window.chrome.storage={local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}};
        window.chrome.runtime={sendMessage:async()=>({})};
        window.fetch=async url=>({ok:true,json:async()=>url.endsWith('/snapshot')?{btcCycleStats:window.chart}:{}});
      },states[0]);

      await page.goto(pathToFileURL(path.resolve(__dirname,'../extension/'+surface+'.html')).href);
      await page.locator('#activityTab').click();
      await page.waitForFunction(()=>document.getElementById('crossLine').getAttribute('d')?.startsWith('M'));
      const paths=()=>Promise.all(['cross','win'].map(line=>page.locator('#'+line+'Line').getAttribute('d')));
      const percent=await page.locator('#winPercent').textContent();
      const snapshots=[await paths()];
      const evidence=process.env.PMAI_CHART_GEOMETRY_SCREENSHOTS;
      if(evidence&&side==='YES')await page.locator('#cyclePlot').screenshot({path:path.join(evidence,surface+'-before.png')});
      async function refresh(next){
        await page.evaluate(chart=>{window.chart=chart;},next);
        await page.clock.runFor(1500);
        await page.waitForFunction(cutoff=>document.getElementById('cycleUpdatedAt').dateTime===cutoff,next.lastResultCycleEndAt,
          {timeout:2500});
        return paths();
      }

      snapshots.push(await refresh(states[1]));
      assert.equal(percent,'50.000%');
      assert.equal(await page.locator('#winPercent').textContent(),'49.851%');
      snapshots.push(await refresh(states[2]));
      if(evidence&&side==='YES')await page.locator('#cyclePlot').screenshot({path:path.join(evidence,surface+'-after.png')});
      assert.match(await page.locator('#cycleRows tr').nth(84).textContent(),/50\.149%/);
      assert.deepEqual(await refresh(states[2]),snapshots[2],'identical counts leave both paths unchanged');
      for(let step=0;step<3;step++){
        for(const [line,path] of snapshots[step].entries()){
          const coordinates=Array.from(path.matchAll(/[ML]([\d.]+) ([\d.]+)/g),match=>match.slice(1).map(Number));
          assert.equal(coordinates.length,169);
          for(const [i,[x,y]] of coordinates.entries()){
            const startRate=line===0?(168-i)/168:1-(168-i)/336;
            const additions=line===0?step:Math.max(0,step-1);
            const hits=Math.round(672*startRate)-Math.round(step*startRate)+additions;
            assert.ok(Math.abs(x-(36+5*i/3))<.001);
            assert.ok(Math.abs(y-(110-100*hits/672))<.001,'exact SVG height for line '+line+' checkpoint '+i);
          }
        }
      }
      for(let step=1;step<3;step++)for(let line=0;line<2;line++)assert.notEqual(snapshots[step][line],snapshots[step-1][line]);
      assert.deepEqual(errors,[]);
    }finally{await browser.close();}
  });
}
