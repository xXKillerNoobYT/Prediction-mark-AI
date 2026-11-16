const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
test('workflow header controls and labeled run defaults fit sidebar and settings widths',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const file of ['popup.html','sidepanel.html','settings.html'])for(const width of [350,700]){
      const page=await browser.newPage({viewport:{width,height:900}});await page.route('**/*',route=>route.abort());
      const html=fs.readFileSync(path.join(__dirname,'../extension',file),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
      await page.setContent(html);await page.addStyleTag({content:fs.readFileSync(path.join(__dirname,'../extension/popup.css'),'utf8')});
      if(file!=='settings.html'){
        const meters=await page.evaluate(()=>{
          document.getElementById('positionChoices').hidden=false;document.getElementById('entryChoices').hidden=true;
          return [...document.querySelectorAll('#positionChoices .strength-gauge')].map(node=>{
            const r=node.getBoundingClientRect();return {id:node.id,left:r.left,right:r.right,height:r.height,role:node.getAttribute('role'),label:node.getAttribute('aria-label'),min:node.getAttribute('aria-valuemin'),max:node.getAttribute('aria-valuemax'),text:node.textContent};
          });
        });
        assert.equal(meters.length,3);
        for(const meter of meters){assert.ok(meter.left>=0&&meter.right<=width+1,`${file} ${width} ${meter.id} fits viewport`);assert.ok(meter.height>0&&meter.height<=110);assert.equal(meter.role,'meter');assert.match(meter.label,/action strength, heuristic/);assert.equal(meter.min,'1');assert.equal(meter.max,'10');assert.match(meter.text,/—.*1.*10/);}
        const math=await page.evaluate(()=>{
          for(const details of document.querySelectorAll('.market-math'))details.open=true;
          for(const id of ['mathRound','mathMovement','mathEconomics','mathTenRounds','shadowPolicy','shadowCosts','shadowNet','shadowResults','shadowCoverage'])document.getElementById(id).textContent=
            'Synthetic scenario: target $100.00; BTC context $101.00; 11m 00s to cutoff. Movement coverage and conditional net are uncalibrated. Costs include all ten windows, even skipped windows; actual outcomes and fill likelihood remain unknown.';
          return {width:innerWidth,nodes:[...document.querySelectorAll('.market-math, .market-math p')].map(node=>{
            const rect=node.getBoundingClientRect();return {left:rect.left,right:rect.right,width:node.clientWidth,scroll:node.scrollWidth};})};
        });
        for(const node of math.nodes){assert.ok(node.left>=0&&node.right<=math.width+1,`${file} ${width} math fits viewport`);assert.ok(node.scroll<=node.width+1,'math text wraps');}
      }
      const result=await page.evaluate(()=>{
        const settings=document.querySelector('#settingsPane');if(settings)settings.hidden=false;
        const ids=[...document.querySelectorAll('[id]')].map(node=>node.id);
        const fields=['autoSessionBudget','autoSessionContracts','autoMaxPrice','autoSessionRating','autoRunningCost','roundRunningCost','settlementFee'];
        return {controls:[...document.querySelectorAll('.header-run,.mode-toggle,.cycle-toggle,.workflow-controls')].map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:node.clientWidth,scroll:node.scrollWidth};}),unique:ids.length===new Set(ids).size,inputs:fields.map(id=>{const node=document.getElementById(id),rect=node.getBoundingClientRect();return {id,label:document.querySelector(`label[for="${id}"]`)?.textContent,value:node.value,left:rect.left,right:rect.right};}),
          armDisabled:document.querySelector('#workflowStart').disabled,disarm:document.querySelector('#workflowStop').textContent,header:document.querySelector('#workflowManual').closest('header')!==null,belowHeader:document.querySelector('header').nextElementSibling.classList.contains('workflow-controls'),width:innerWidth};
      });
      assert.equal(result.unique,true,file);assert.equal(result.armDisabled,true);assert.match(result.disarm,/Stop/);assert.equal(result.header,true);assert.equal(result.belowHeader,true);
      for(const box of result.controls){assert.ok(box.left>=0&&box.right<=result.width+1,`${file} ${width} header controls fit`);assert.ok(box.scroll<=box.width+1,'header text wraps');}
      for(const input of result.inputs){assert.ok(input.label,input.id);assert.ok(input.left>=0&&input.right<=result.width+1,`${file} ${width} ${input.id} fits viewport`);if(input.id==='autoSessionBudget')assert.equal(input.value,'3.00');if(input.id==='autoSessionContracts')assert.equal(input.value,'1');}
      await page.close();
    }
  }finally{await browser.close();}
});

test('expanded populated research tables scroll within the panel without widening cards or scenario controls',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const file of ['popup.html','sidepanel.html'])for(const width of [350,700]){
      const page=await browser.newPage({viewport:{width,height:900}});await page.route('**/*',route=>route.abort());
      const html=fs.readFileSync(path.join(__dirname,'../extension',file),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
      await page.setContent(html);await page.addStyleTag({content:fs.readFileSync(path.join(__dirname,'../extension/popup.css'),'utf8')});
      const result=await page.evaluate(()=>{
        const research=document.getElementById('shadowResearch');research.open=true;
        for(const details of research.querySelectorAll('details'))details.open=true;
        const rows=document.getElementById('researchBudgetRows');
        for(let i=1;i<=100;i++){
          const tr=document.createElement('tr');
          for(const value of ['$'+i+'.00','1–200','$23.00','$22.80','$48.50','$97.00']){const td=document.createElement('td');td.textContent=value;tr.appendChild(td);}
          rows.appendChild(tr);
        }
        const bounds=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};};
        const scroll=research.querySelector('.research-table-scroll'),table=scroll.querySelector('table');scroll.scrollLeft=100;
        return {panel:bounds(document.querySelector('main.panel')),card:bounds(research.closest('.signal-card')),research:bounds(research),
          nodes:[...research.querySelectorAll('.research-detail,.research-fields,.research-fields label,input,select,button,.research-table-scroll')]
            .map(node=>({id:node.id||node.className,...bounds(node)})),rowCount:rows.children.length,columnCount:rows.children[0].children.length,
          scroll:{...bounds(scroll),clientWidth:scroll.clientWidth,scrollWidth:scroll.scrollWidth,left:scroll.scrollLeft},tableWidth:table.getBoundingClientRect().width};
      });
      assert.equal(result.rowCount,100);assert.equal(result.columnCount,6);
      for(const [label,box]of [['card',result.card],['research',result.research],...result.nodes.map(node=>[node.id,node])]){
        assert.ok(box.width>0,`${file} ${width} ${label} is expanded`);
        assert.ok(box.left>=result.panel.left-1&&box.right<=result.panel.right+1,
          `${file} ${width} ${label} ${box.left}..${box.right} stays inside panel ${result.panel.left}..${result.panel.right}`);
      }
      assert.ok(result.scroll.scrollWidth>result.scroll.clientWidth,`${file} ${width} table overflow belongs to its scroll region`);
      assert.ok(result.scroll.left>0,`${file} ${width} table can scroll horizontally`);
      assert.ok(result.tableWidth>result.scroll.clientWidth);
      await page.close();
    }
  }finally{await browser.close();}
});
