(function(root){
  'use strict';
  const defaults={intervalSeconds:1,liveSyncEnabled:false,strengthThreshold:7};
  function missing(current){return Object.fromEntries(Object.entries(defaults).filter(([key])=>current[key]===undefined));}
  const api={defaults,missing};if(typeof module!=='undefined')module.exports=api;root.ObserverSettings=api;
})(globalThis);
