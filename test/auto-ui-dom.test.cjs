const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
test('automatic session controls have unique labels, no inferred budget, and fit sidebar and settings widths',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const file of ['popup.html','sidepanel.html','settings.html'])for(const width of [350,700]){
      const page=await browser.newPage({viewport:{width,height:900}});await page.route('**/*',route=>route.abort());
      const html=fs.readFileSync(path.join(__dirname,'../extension',file),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
      await page.setContent(html);await page.addStyleTag({content:fs.readFileSync(path.join(__dirname,'../extension/popup.css'),'utf8')});
      if(file!=='settings.html'){
        const math=await page.evaluate(()=>{
          document.querySelector('.market-math').open=true;
          for(const id of ['mathRound','mathMovement','mathEconomics','mathTenRounds'])document.getElementById(id).textContent=
            'Synthetic scenario: target $100.00; BTC context $101.00; 11m 00s to cutoff. Movement coverage and conditional net are uncalibrated. Costs include all ten windows, even skipped windows; actual outcomes and fill likelihood remain unknown.';
          return {width:innerWidth,nodes:[...document.querySelectorAll('.market-math, .market-math p')].map(node=>{
            const rect=node.getBoundingClientRect();return {left:rect.left,right:rect.right,width:node.clientWidth,scroll:node.scrollWidth};})};
        });
        for(const node of math.nodes){assert.ok(node.left>=0&&node.right<=math.width+1,`${file} ${width} math fits viewport`);assert.ok(node.scroll<=node.width+1,'math text wraps');}
      }
      const result=await page.evaluate(()=>{
        const settings=document.querySelector('#settingsPane');if(settings)settings.hidden=false;
        const ids=[...document.querySelectorAll('[id]')].map(node=>node.id);
        const fields=['autoSessionBudget','autoSessionContracts','autoSessionOrders','autoSessionRating','autoRunningCost','roundRunningCost','settlementFee'];
        return {unique:ids.length===new Set(ids).size,inputs:fields.map(id=>{const node=document.getElementById(id),rect=node.getBoundingClientRect();return {id,label:document.querySelector(`label[for="${id}"]`)?.textContent,value:node.value,left:rect.left,right:rect.right};}),
          armDisabled:document.querySelector('#armAutomatic').disabled,disarm:document.querySelector('#quickDisarmAutomatic').textContent,width:innerWidth};
      });
      assert.equal(result.unique,true,file);assert.equal(result.armDisabled,true);assert.match(result.disarm,/Disarm/);
      for(const input of result.inputs){assert.ok(input.label,input.id);assert.ok(input.left>=0&&input.right<=result.width+1,`${file} ${width} ${input.id} fits viewport`);if(input.id!=='autoSessionRating')assert.equal(input.value,'');}
      await page.close();
    }
  }finally{await browser.close();}
});
