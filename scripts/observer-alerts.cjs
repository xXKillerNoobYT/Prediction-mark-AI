'use strict';
const {createServer}=require('node:http');
const {randomUUID}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const fs=require('node:fs'),path=require('node:path');
const {validLogWatchEvent,validLogWatchState}=require('../companion/repair-dispatcher.cjs');

function read(file){
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>16384)throw Error('invalid alert file');
  return fs.readFileSync(file,'utf8');
}

function inbox(folder){
  let events;
  try{events=JSON.parse(read(path.join(folder,'observer-inbox.json')));}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
  if(!Array.isArray(events)||events.length>32||!events.every(validLogWatchEvent))throw Error('invalid inbox');
  return events;
}

// The webhook is a wake-up signal. Only the companion's own pending event can enter the inbox.
function accept(folder,event){
  if(!validLogWatchEvent(event))return 400;
  if(read(path.join(folder,'observer-alerts.enabled'))!=='pmai-loopback-v1')return 403;
  const outbox=JSON.parse(read(path.join(folder,'observer-alerts.json')));
  if(!validLogWatchState(outbox))return 503;
  const row=outbox.recent.find(r=>r.event.id===event.id);
  if(!row||!isDeepStrictEqual(row.event,event))return 403;
  const history=inbox(folder);
  const duplicate=history.find(e=>e.id===event.id);
  if(duplicate)return isDeepStrictEqual(duplicate,event)?204:409;
  if(row.delivery!=='pending'||row.attempts<1)return 403;
  const file=path.join(folder,'observer-inbox.json'),tmp=file+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(tmp,JSON.stringify([...history.slice(-31),row.event]),{flag:'wx',mode:0o600});
    fs.renameSync(tmp,file);
  }catch(error){
    try{fs.unlinkSync(tmp);}catch{}
    throw error;
  }
  return 204;
}

function listener(folder){
  const server=createServer({maxHeaderSize:4096,headersTimeout:4000,requestTimeout:5000},(req,res)=>{
    const end=status=>{res.writeHead(status,{'Cache-Control':'no-store',Connection:'close'});res.end();};
    if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!=='127.0.0.1:'+server.address().port
      ||'origin' in req.headers||'referer' in req.headers||'sec-fetch-site' in req.headers)return end(403);
    if(req.url==='/pmai/v1/ready'&&req.method==='GET')return end(204);
    if(req.url!=='/pmai/v1/incident'||req.method!=='POST')return end(404);
    const length=Number(req.headers['content-length']);
    if(req.headers['content-type']!=='application/json'||!Number.isInteger(length)||length<1||length>4096)return end(400);
    const chunks=[];
    req.on('error',()=>res.destroy());
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
      let event;
      try{event=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return end(400);}
      try{return end(accept(folder,event));}catch{return end(503);}
    });
  });
  server.maxConnections=8;
  server.setTimeout(5000);
  return server;
}

if(require.main===module){
  const folder=path.join(process.env.LOCALAPPDATA,'PredictionMarketAI');
  if(process.argv.length===3&&process.argv[2]==='--recent'){
    console.log(JSON.stringify(inbox(folder).map(({at,code,state})=>({at,code,state}))));
  }else if(process.argv.length===2){
    const server=listener(folder);
    server.on('error',()=>{process.exitCode=1;});
    server.listen(18765,'127.0.0.1');
  }else process.exitCode=2;
}
module.exports={listener,inbox};
