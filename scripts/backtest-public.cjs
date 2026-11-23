'use strict';
const fs=require('node:fs'),path=require('node:path');
const {captureDataset,loadDataset,directory,LIMITS}=require('../companion/backtest-data.cjs');
const {evaluateBacktest,createReviewPacket}=require('../companion/backtest-evaluation.cjs');
const HELP='Public offline backtest. --once (--runtime ABS_DIR | --dataset ABS_DATASET_JSON) --out NEW_ABS_DIR [--segments 3] [--max-bytes 33554432] [--max-records 25000] [--as-of ISO]. Finite passive snapshots: --watch-seconds 1..3600 --every-seconds 1..60 --runtime ABS_DIR --out NEW_ABS_DIR. Maximum 60 snapshots. No network, model calls or execution.';
function parseArgs(args){
 const raw={};for(let i=0;i<args.length;i++){const key=args[i];
  if(!['--once','--help','--runtime','--dataset','--out','--segments','--max-bytes','--max-records','--as-of','--watch-seconds','--every-seconds'].includes(key)||Object.hasOwn(raw,key))throw Error('invalid_arguments');
  if(['--once','--help'].includes(key))raw[key]=true;else{const value=args[++i];if(!value||value.startsWith('--'))throw Error('invalid_arguments');raw[key]=value;}}
 if(raw['--help'])return {help:true};
 const number=(key,fallback)=>raw[key]===undefined?fallback:/^\d+$/.test(raw[key])?Number(raw[key]):NaN;
 const once=raw['--once']===true,watchSeconds=number('--watch-seconds',0),everySeconds=number('--every-seconds',5);
 if(once===(watchSeconds>0)||!raw['--out']||!!raw['--runtime']===!!raw['--dataset']
  ||!Number.isInteger(watchSeconds)||watchSeconds<0||watchSeconds>3600||!Number.isInteger(everySeconds)||everySeconds<1||everySeconds>60
  ||watchSeconds&&(!raw['--runtime']||raw['--as-of']||Math.ceil(watchSeconds/everySeconds)>60)
  ||!watchSeconds&&raw['--every-seconds'])throw Error('invalid_arguments');
 const options={once,watchSeconds,everySeconds,runtimeDir:raw['--runtime']||null,datasetFile:raw['--dataset']||null,out:raw['--out'],
  segments:number('--segments',LIMITS.segments),maxBytes:number('--max-bytes',LIMITS.maxBytes),maxRecords:number('--max-records',LIMITS.records),asOf:raw['--as-of']||null};
 if(options.datasetFile&&['--segments','--max-bytes','--max-records','--as-of'].some(k=>raw[k]!==undefined))throw Error('invalid_arguments');
 if(options.asOf&&!Number.isFinite(Date.parse(options.asOf)))throw Error('invalid_arguments');return options;
}
function outputDirectory(out,runtimeDir){
 if(typeof out!=='string'||!path.isAbsolute(out)||out.startsWith('\\\\'))throw Error('unsafe_output');
 const resolved=path.resolve(out);directory(path.dirname(resolved));
 if(fs.existsSync(resolved))throw Error('output_already_exists');
 if(runtimeDir){const root=directory(runtimeDir),relative=path.relative(root,resolved);
  if(relative===''||!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative))throw Error('output_inside_source');}
 return resolved;
}
function writeJson(root,name,value){
 directory(root);const target=path.join(root,name),fd=fs.openSync(target,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW||0),0o600);
 try{if(fs.fstatSync(fd).nlink!==1)throw Error('unsafe_output');fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n','utf8');}finally{fs.closeSync(fd);}
}
async function run(options,{now=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 if(options.help)return {help:HELP};
 const out=outputDirectory(options.out,options.runtimeDir),started=now(),deadline=started+options.watchSeconds*1000;
 if(options.asOf&&Date.parse(options.asOf)>now())throw Error('future_as_of');
 const outputs=[];let index=0;
 do{
  const before=now(),dataset=options.datasetFile?loadDataset(options.datasetFile):await captureDataset({runtimeDir:options.runtimeDir,
   asOf:options.asOf||new Date(before).toISOString(),segments:options.segments,maxBytes:options.maxBytes,maxRecords:options.maxRecords});
  const report=evaluateBacktest(dataset),review=createReviewPacket(dataset,report);
  if(index===0)fs.mkdirSync(out,{mode:0o700});
  const destination=options.once?out:path.join(out,'snapshot-'+String(index+1).padStart(4,'0'));
  if(!options.once)fs.mkdirSync(destination,{mode:0o700});
  writeJson(destination,'dataset.json',dataset);writeJson(destination,'report.json',report);writeJson(destination,'review-packet.json',review);
  outputs.push({snapshot:index+1,datasetFingerprint:dataset.fingerprint,status:report.sourceCoverage.status,
   forecastIssued:report.forecasts.issued,forecastScored:report.forecasts.scored,calendarCycles:report.economics.calendarCycles});index++;
  if(options.once||now()>=deadline)break;
  await wait(Math.max(0,Math.min(before+options.everySeconds*1000,deadline)-now()));
 }while(now()<deadline&&index<60);
 return {schemaVersion:'public-backtest-run/v1',mode:options.once?'once':'finite_passive_watch',snapshots:outputs,
  executionEnabled:false,modelCalls:0,networkCalls:0};
}
if(require.main===module)Promise.resolve().then(()=>run(parseArgs(process.argv.slice(2)))).then(result=>console.log(result.help||JSON.stringify(result)))
 .catch(error=>{console.error('Public backtest stopped: '+(['output_already_exists','output_inside_source','unsafe_output','invalid_arguments','future_as_of','dataset_integrity_failed'].includes(error?.message)?error.message:'input_or_output_unavailable'));process.exitCode=1;});
module.exports={parseArgs,run,outputDirectory,HELP};
