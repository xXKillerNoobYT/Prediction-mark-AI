'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const file=require.resolve('../extension/ticket.js');
const source=fs.readFileSync(file,'utf8').replace('return {read,readAccount,','return {summaryReview,reviewQuoteMatches,read,readAccount,');
const box={module:{},require:require('node:module').createRequire(file)};
vm.runInNewContext(source,box);
const ticket=box.module.exports.create({});

function node(tag,...children){
  const leaf=typeof children[0]==='string'?children.shift():'';
  const el={tagName:tag.toUpperCase(),children,isConnected:true,
    get textContent(){return leaf||children.map(c=>c.textContent).join(' ');},
    get firstElementChild(){return children[0];},
    get nextElementSibling(){const list=this.parentElement.children;return list[list.indexOf(this)+1];},
    getClientRects:()=>[{}],getAttribute:()=>null,closest:()=>null,matches:()=>false,
    contains(n){return n===this||children.some(c=>c.contains(n));},
    querySelectorAll(selector){
      return children.flatMap(c=>[c,...c.querySelectorAll('*')]).filter(c=>selector==='*'||selector.split(',').includes(c.tagName.toLowerCase()));
    },
    querySelector(selector){return this.querySelectorAll(selector)[0];}
  };
  for(const c of children)c.parentElement=el;
  return el;
}
const span=value=>node('span',value),row=(key,value)=>node('div',span(key),span(value));
for(const label of ['Yes','No'])for(const inline of [true,false]){
  test('Review aux stays separate from '+label+' limit, inline='+inline,()=>{
    const market={terms:{threshold:'100.00'},pairs:[{side:label.toUpperCase(),condition:'or above'}]};
    const target=label+' · $100.00 or above';
    function review(quote,limit='29¢',cost='$0.31'){
      const fields=inline?[row('Limit Price',limit),span(quote)]:[node('div',row('Limit Price',quote),span(limit))];
      const form=node('form',node('div',span(target),row('Contracts','1'),...fields,
        row('Time in Force','Good till date'),row('Est. Cost',cost),span('$0.02 commissions and fees'),
        row('Order Summary',"You're placing a limit order to buy 1 contract of "+target+" that expires tomorrow at 6:45 PM. You agree"),
        node('button','Edit'),node('button','Buy')));
      return ticket.summaryReview(form,market);
    }
    const initial=review('Bid 13¢ · Ask 14¢');
    assert.equal(initial?.facts.limitCents,29);
    assert.equal(ticket.reviewQuoteMatches(initial.scope,{bid:13,ask:14}),true);
    assert.equal(ticket.reviewQuoteMatches(initial.scope,{bid:12,ask:14}),false);
    for(const quote of ['Bid — · Ask 0.1¢','Bid – · Ask 0.1¢','Bid 13¢ · Ask —','Bid — · Ask —']){
      const summary=review(quote);
      assert.equal(summary?.facts.limitCents,29,quote);
      assert.equal(summary.facts.feesCents,2);
      assert.equal(summary.facts.side,label.toUpperCase());
      assert.equal(ticket.reviewQuoteMatches(summary.scope,{bid:13,ask:14}),false);
    }
    for(const bad of ['Bid 13¢ Ask 14¢','Bid — · Ask 29','Bid — · Ask 29¢ 30¢','Bid -1¢ · Ask 14¢'])assert.equal(review(bad),null);
    assert.equal(review('Bid — · Ask 0.1¢','29¢','$0.30'),null);
    assert.equal(review('Bid — · Ask 0.1¢','Bid 13¢ · Ask 29¢'),null);
  });
}
