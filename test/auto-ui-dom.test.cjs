const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
test('automatic session controls have unique labels, no inferred budget, and fit sidebar and settings widths',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const file of ['popup.html','sidepanel.html','settings.html'])for(const width of [350,700]){
      const page=await browser.newPage({viewport:{width,height:900}});await page.route('**/*',route=>route.abort());
      const html=fs.readFileSync(path.join(__dirname,'../extension',file),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
      await page.setContent(html);await page.addStyleTag({content:fs.readFileSync(path.join(__dirname,'../extension/popup.css'),'utf8')});
      const result=await page.evaluate(()=>{
        const settings=document.querySelector('#settingsPane');if(settings)settings.hidden=false;
        const ids=[...document.querySelectorAll('[id]')].map(node=>node.id);
        const fields=['autoSessionBudget','autoSessionContracts','autoSessionOrders','autoSessionRating','autoRunningCost'];
        return {unique:ids.length===new Set(ids).size,inputs:fields.map(id=>{const node=document.getElementById(id),rect=node.getBoundingClientRect();return {id,label:document.querySelector(`label[for="${id}"]`)?.textContent,value:node.value,left:rect.left,right:rect.right};}),
          armDisabled:document.querySelector('#armAutomatic').disabled,disarm:document.querySelector('#quickDisarmAutomatic').textContent,width:innerWidth};
      });
      assert.equal(result.unique,true,file);assert.equal(result.armDisabled,true);assert.match(result.disarm,/Disarm/);
      for(const input of result.inputs){assert.ok(input.label,input.id);assert.ok(input.left>=0&&input.right<=result.width+1,`${file} ${width} ${input.id} fits viewport`);if(input.id!=='autoSessionRating')assert.equal(input.value,'');}
      await page.close();
    }
  }finally{await browser.close();}
});
