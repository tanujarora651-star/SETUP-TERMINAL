'use strict';
/* Loads the trading engines straight out of ../index.html, so the bot always uses exactly the same rules as the app. No browser needed. */
const fs=require('fs'),vm=require('vm'),path=require('path');
function load(){
 const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
 const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]).sort((a,b)=>b.length-a.length);
 const code=scripts[0];
 const noop=()=>{};
 const mk=()=>{const f=function(){};return new Proxy(f,{get:(t,k)=>k===Symbol.toPrimitive?()=>0:k===Symbol.iterator?function*(){}:k==='length'?0:mk(),set:()=>true,apply:()=>mk(),construct:()=>mk(),has:()=>false})};
 const store={};
 const sandbox={document:mk(),navigator:mk(),location:{href:'http://bot/',hostname:'bot',search:'',hash:''},history:mk(),screen:mk(),
  localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v)},removeItem:k=>{delete store[k]}},sessionStorage:{getItem:()=>null,setItem:noop,removeItem:noop},
  setInterval:()=>0,setTimeout:()=>0,clearInterval:noop,clearTimeout:noop,requestAnimationFrame:noop,addEventListener:noop,removeEventListener:noop,
  fetch:()=>Promise.reject(new Error('no network in engine sandbox')),WebSocket:function(){return mk()},ResizeObserver:function(){return {observe:noop,disconnect:noop}},
  AudioContext:function(){return mk()},Notification:mk(),URLSearchParams,URL,console:{log:noop,error:noop,warn:noop},performance,Math,Date,JSON,Promise,Map,Set,Array,Object,Number,String,Symbol,Error,RegExp,isNaN,isFinite,parseInt,parseFloat,Intl,Uint8Array,Float64Array};
 sandbox.LightweightCharts=mk();sandbox.IntersectionObserver=function(){return{observe:noop,disconnect:noop}};sandbox.MutationObserver=sandbox.IntersectionObserver;sandbox.matchMedia=()=>({matches:false,addEventListener:noop});sandbox.getComputedStyle=()=>mk();sandbox.window=sandbox;sandbox.self=sandbox;sandbox.globalThis=sandbox;
 const ctx=vm.createContext(sandbox);
 // the app refuses to start without a few DOM things; run it and ignore start-up errors after the functions exist
 try{vm.runInContext(code,ctx,{filename:'app.js'})}catch(e){if(!/^(TypeError|ReferenceError)/.test(e.name+'')&&0)throw e;ctx.__startupError=String(e&&e.message)}
 return{run:src=>vm.runInContext(src,ctx),ctx};
}
module.exports=load;
