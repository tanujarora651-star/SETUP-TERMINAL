'use strict';
/* Great Terminal auto-trader. Runs 24/7 on any machine with Node 18+. No dependencies.
   Keys come ONLY from environment variables. Default = Binance TESTNET (fake money). */
const crypto=require('crypto'),fs=require('fs'),path=require('path'),loadEngines=require('./engines.js');
const E=process.env,num=(k,d)=>E[k]!==undefined&&E[k]!==''?Number(E[k]):d;
const CFG={
 live:E.LIVE==='1',                                   // 1 = REAL MONEY. anything else = testnet
 key:E.BINANCE_KEY||'',secret:E.BINANCE_SECRET||'',
 base:E.BASE_URL||(E.LIVE==='1'?'https://fapi.binance.com':'https://testnet.binancefuture.com'),
 lev:num('LEVERAGE',50),                              // wanted leverage (50x default)
 riskPct:num('RISK_PCT',1),                           // % of account lost if a stop is hit
 maxOpen:num('MAX_OPEN',3),
 dayLossPct:num('DAILY_LOSS_PCT',6),                  // pause new trades after this % loss in a day (0 = off)
 coins:(E.COINS||'BTC,ETH,SOL,DOGE').split(',').map(s=>s.trim()).filter(Boolean),
 tfs:(E.TIMEFRAMES||'15m,30m,1h').split(',').map(s=>s.trim()),
 strats:(E.STRATS||'Claude').split(',').map(s=>s.trim()),
 pollMs:num('POLL_SEC',15)*1000,
 forcePoll:E.FORCE_POLL==='1',                        // tests only
 tgToken:E.TELEGRAM_TOKEN||'',tgChat:E.TELEGRAM_CHAT||'',
 stateFile:E.STATE_FILE||path.join(__dirname,'state.json'),
 liqSafety:num('LIQ_SAFETY',0.8)                      // stop must be inside 80% of the way to liquidation
};
const SYM={BTC:'BTCUSDT',XAU:'XAUUSDT',ETH:'ETHUSDT',SOL:'SOLUSDT',DOGE:'DOGEUSDT'};
const TFMS={'5m':3e5,'15m':9e5,'30m':18e5,'1h':36e5};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const log=(...a)=>console.log(new Date().toISOString(),...a);
let state={seen:{},open:{},day:'',dayStart:0,paused:false};
try{state={...state,...JSON.parse(fs.readFileSync(CFG.stateFile,'utf8'))}}catch{}
const save=()=>{try{fs.writeFileSync(CFG.stateFile,JSON.stringify(state))}catch(e){log('state save failed',e.message)}};

async function tell(msg){
 log('NOTE',msg.replace(/\n/g,' | '));
 if(!CFG.tgToken||!CFG.tgChat)return;
 try{await fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:CFG.tgChat,text:(CFG.live?'🔴 LIVE\n':'🧪 TESTNET\n')+msg})})}catch{}
}

/* ---------- Binance REST ---------- */
async function api(method,p,params={},signed=false){
 const q=new URLSearchParams();for(const[k,v]of Object.entries(params))if(v!==undefined&&v!==null)q.set(k,String(v));
 if(signed){q.set('recvWindow','10000');q.set('timestamp',String(Date.now()));q.set('signature',crypto.createHmac('sha256',CFG.secret).update(q.toString()).digest('hex'))}
 const url=CFG.base+p+(method==='GET'||method==='DELETE'?'?'+q:'');
 const r=await fetch(url,{method,headers:{'X-MBX-APIKEY':CFG.key,...(method==='POST'?{'content-type':'application/x-www-form-urlencoded'}:{})},body:method==='POST'?q.toString():undefined});
 const t=await r.text();let j;try{j=JSON.parse(t)}catch{j={msg:t}}
 if(!r.ok||(j&&j.code&&j.code<0)){const e=new Error(`${method} ${p} -> ${r.status} ${j.code||''} ${j.msg||t}`);e.code=j.code;e.status=r.status;throw e}
 return j;
}
const pub=(p,q)=>api('GET',p,q,false), sig=(m,p,q)=>api(m,p,q,true);
const klines=async(sym,tf)=>(await pub('/fapi/v1/klines',{symbol:sym,interval:tf,limit:1000})).map(k=>[k[0],+k[1],+k[2],+k[3],+k[4],+k[5]]);

/* ---------- symbol rules ---------- */
const rules={};
async function loadRules(){
 const ex=await pub('/fapi/v1/exchangeInfo');
 for(const s of ex.symbols){const f=Object.fromEntries(s.filters.map(x=>[x.filterType,x]));
  rules[s.symbol]={step:+(f.MARKET_LOT_SIZE||f.LOT_SIZE).stepSize,minQty:+(f.MARKET_LOT_SIZE||f.LOT_SIZE).minQty,maxQty:+(f.MARKET_LOT_SIZE||f.LOT_SIZE).maxQty,tick:+f.PRICE_FILTER.tickSize,minNotional:+((f.MIN_NOTIONAL||{}).notional||5),status:s.status}}
}
const dec=x=>{const s=String(x);return s.includes('e-')?+s.split('e-')[1]:(s.split('.')[1]||'').length};
const floorTo=(v,st)=>+(Math.floor(v/st+1e-9)*st).toFixed(dec(st));
const roundTo=(v,st)=>+(Math.round(v/st)*st).toFixed(dec(st));

/* ---------- account ---------- */
async function equity(){const b=await sig('GET','/fapi/v2/balance');const u=b.find(x=>x.asset==='USDT');return{wallet:+u.balance,avail:+u.availableBalance,cross:+(u.crossWalletBalance||u.balance)}}
async function positions(){return (await sig('GET','/fapi/v2/positionRisk')).filter(p=>+p.positionAmt!==0)}

/* ---------- orders ---------- */
const algo=(sym,side,type,trigger,extra)=>sig('POST','/fapi/v1/algoOrder',{algoType:'CONDITIONAL',symbol:sym,side,type,triggerPrice:trigger,workingType:'MARK_PRICE',priceProtect:'false',...extra});
const cancelAlgo=async id=>{try{await sig('DELETE','/fapi/v1/algoOrder',{algoId:id})}catch(e){log('cancel algo',id,e.message)}};
async function flatten(sym,side,qty){return sig('POST','/fapi/v1/order',{symbol:sym,side:side==='BUY'?'SELL':'BUY',type:'MARKET',quantity:qty,reduceOnly:'true'})}

async function openTrade(coin,tf,q){
 const sym=SYM[coin],R=rules[sym];if(!R||R.status!=='TRADING')return tell(`${coin} ${tf}: symbol not tradable, skipped`);
 const side=q.d>0?'BUY':'SELL',exit=q.d>0?'SELL':'BUY';
 const eq=await equity();
 const dist=Math.abs(q.entry-q.stop);
 if(CFG.dayLossPct&&eq.wallet<=state.dayStart*(1-CFG.dayLossPct/100)){if(!state.paused){state.paused=true;save();await tell(`⏸ Daily loss limit ${CFG.dayLossPct}% reached. No new trades until tomorrow.`)}return}
 if(dist/q.entry>CFG.liqSafety/CFG.lev)return tell(`${coin} ${tf} ${side}: SKIPPED. Stop is ${(dist/q.entry*100).toFixed(2)}% away, liquidation at ${CFG.lev}x is only about ${(100/CFG.lev).toFixed(2)}% away.`);
 let qty=floorTo(eq.wallet*CFG.riskPct/100/dist,R.step);
 const maxByMargin=floorTo(eq.avail*CFG.lev*0.9/q.entry,R.step);          // keep 10% margin spare
 if(qty>maxByMargin)qty=maxByMargin;
 qty=Math.min(qty,R.maxQty);
 if(qty<R.minQty||qty*q.entry<R.minNotional)return tell(`${coin} ${tf} ${side}: SKIPPED. Account too small for this stop distance (size ${qty}).`);
 const half=floorTo(qty/2,R.step);const useHalf=q.t1!=null&&half>=R.minQty&&half*q.entry>=R.minNotional;
 // leverage + isolated margin
 try{await sig('POST','/fapi/v1/marginType',{symbol:sym,marginType:'ISOLATED'})}catch(e){if(e.code!==-4046)log('marginType',e.message)}
 let lev=CFG.lev;
 for(;;){try{const r=await sig('POST','/fapi/v1/leverage',{symbol:sym,leverage:lev});lev=r.leverage||lev;break}catch(e){if(lev>1&&/leverage|-4028|-2027/i.test(e.message)){lev=Math.max(1,Math.floor(lev*0.8));continue}throw e}}
 if(dist/q.entry>CFG.liqSafety/lev)return tell(`${coin} ${tf} ${side}: SKIPPED. Exchange allows only ${lev}x here, stop too far for that.`);
 // entry
 const o=await sig('POST','/fapi/v1/order',{symbol:sym,side,type:'MARKET',quantity:qty,newOrderRespType:'RESULT'});
 let fill=+o.avgPrice||q.entry,filled=+o.executedQty||qty;
 if(!(+o.avgPrice>0)){try{const ps=await positions();const p=ps.find(x=>x.symbol===sym);if(p){fill=+p.entryPrice;filled=Math.abs(+p.positionAmt)}}catch{}}
 const tr={coin,tf,sym,side,exit,qty:filled,entry:fill,stop:roundTo(q.stop,R.tick),t1:q.t1==null?null:roundTo(q.t1,R.tick),t2:roundTo(q.t2,R.tick),half:useHalf?floorTo(filled/2,R.step):0,key:[q.name,coin,tf,q.time].join(),at:Date.now(),moved:false};
 state.open[sym]=tr;save();
 // protection: stop first. If it fails, close immediately.
 try{tr.stopId=(await algo(sym,exit,'STOP_MARKET',tr.stop,{closePosition:'true'})).algoId}
 catch(e){try{await flatten(sym,side,filled)}catch(e2){await tell(`🚨 ${coin}: entry filled but STOP FAILED and closing failed too (${e2.message}). CLOSE IT BY HAND NOW.`)}delete state.open[sym];save();return tell(`🚨 ${coin} ${side}: stop order failed (${e.message}). Position closed at market.`)}
 try{
  if(tr.half&&tr.t1!=null){tr.tp1Id=(await algo(sym,exit,'TAKE_PROFIT_MARKET',tr.t1,{quantity:tr.half,reduceOnly:'true'})).algoId;tr.tp2Id=(await algo(sym,exit,'TAKE_PROFIT_MARKET',tr.t2,{closePosition:'true'})).algoId}
  else tr.tp2Id=(await algo(sym,exit,'TAKE_PROFIT_MARKET',tr.t2,{closePosition:'true'})).algoId;
 }catch(e){await tell(`⚠️ ${coin}: stop is set but a take-profit order failed (${e.message}). Stop still protects you. Set the target by hand.`)}
 save();
 await tell(`${side==='BUY'?'🟢 BUY':'🔴 SELL'} ${coin} ${tf} (${q.name})\nSize ${filled} @ ${fill}, ${lev}x isolated\nStop ${tr.stop}\n${tr.t1!=null?'TP1 '+tr.t1+' (half), ':''}TP2 ${tr.t2}\nRisk ${CFG.riskPct}% of account if stopped.`);
}

/* ---------- manage open trades ---------- */
async function manage(){
 const syms=Object.keys(state.open);if(!syms.length)return;
 const ps=await positions();
 for(const sym of syms){
  const tr=state.open[sym],p=ps.find(x=>x.symbol===sym),amt=p?Math.abs(+p.positionAmt):0;
  if(amt===0){ // closed by stop or target
   for(const id of [tr.stopId,tr.tp1Id,tr.tp2Id])if(id)await cancelAlgo(id);
   const eq=await equity().catch(()=>null);
   delete state.open[sym];save();
   await tell(`✅ ${tr.coin} ${tr.tf} closed.${eq?` Account now ${eq.wallet.toFixed(2)} USDT.`:''}`);continue}
  if(tr.half&&!tr.moved&&amt<=tr.qty*0.75){ // TP1 hit: stop to entry
   try{const n=await algo(sym,tr.exit,'STOP_MARKET',roundTo(tr.entry,rules[sym].tick),{closePosition:'true'});await cancelAlgo(tr.stopId);tr.stopId=n.algoId;tr.moved=true;save();await tell(`🎯 ${tr.coin} TP1 hit. Half closed, stop moved to entry ${tr.entry}.`)}
   catch(e){await tell(`⚠️ ${tr.coin} TP1 hit but moving the stop failed (${e.message}). Old stop still in place.`)}
  }
 }
}

/* ---------- main loop ---------- */
let eng;const lastBar={};
async function cycle(){
 const today=new Date().toISOString().slice(0,10);
 if(state.day!==today){const e=await equity();state.day=today;state.dayStart=e.wallet;state.paused=false;save()}
 await manage();
 if(Object.keys(state.open).length>=CFG.maxOpen)return;
 for(const coin of CFG.coins)for(const tf of CFG.tfs){
  const sym=SYM[coin];if(!sym||!TFMS[tf])continue;
  const lb=lastBar[sym+tf];
  if(!CFG.forcePoll&&lb&&Date.now()<lb+2*TFMS[tf]-0)continue;   // only look again once a new candle has closed
  let c;try{c=await klines(sym,tf)}catch(e){log('klines',sym,tf,e.message);if(e.status===418||e.status===429){await tell(`Binance rate-limited me (${e.status}). Backing off 5 min.`);await sleep(3e5)}continue}
  if(c.length<260)continue;
  lastBar[sym+tf]=c.at(-1)[0];
  if(state.open[sym])continue;
  eng.ctx.__c=c;let sigs=[];try{sigs=eng.run('scanSetups(__c)')}catch(e){log('engine',e.message)}
  for(const q of sigs){
   if(!CFG.strats.includes(q.name))continue;
   const key=[q.name,coin,tf,q.time].join();if(state.seen[key])continue;state.seen[key]=Date.now();save();
   if(Object.keys(state.open).length>=CFG.maxOpen)break;
   try{await openTrade(coin,tf,q)}catch(e){await tell(`❌ ${coin} ${tf}: order problem: ${e.message}`)}
  }
 }
 const cut=Date.now()-7*864e5;for(const k of Object.keys(state.seen))if(state.seen[k]<cut)delete state.seen[k];
}
async function main(){
 if(!CFG.key||!CFG.secret){console.error('Set BINANCE_KEY and BINANCE_SECRET environment variables first. See README.md.');process.exit(1)}
 if(CFG.live)log('*** LIVE MODE: REAL MONEY ***');else log('Testnet mode (fake money). Set LIVE=1 for real money.');
 eng=loadEngines();await loadRules();
 try{const d=await sig('GET','/fapi/v1/positionSide/dual');if(d.dualSidePosition)throw new Error('Account is in Hedge Mode. Switch Binance Futures to One-way Mode, then restart.')}catch(e){if(/Hedge/.test(e.message)){console.error(e.message);process.exit(1)}log('positionSide check',e.message)}
 const e0=await equity();await tell(`🤖 Bot started. ${CFG.live?'REAL MONEY':'Testnet'}. Account ${e0.wallet.toFixed(2)} USDT. ${CFG.lev}x isolated, risk ${CFG.riskPct}%/trade, coins ${CFG.coins.join(',')}, timeframes ${CFG.tfs.join(',')}, strategies ${CFG.strats.join(',')}.`);
 for(;;){try{await cycle()}catch(e){log('cycle error',e.message);if(e.status===418||e.status===429)await sleep(3e5)}await sleep(CFG.pollMs)}
}
if(require.main===module)main();
module.exports={CFG};
