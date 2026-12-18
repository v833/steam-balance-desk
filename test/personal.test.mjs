import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, loadAllItemsWithHistory, getBeijingDateStr, addDays, saveStrategy, listTrades, saveBroadIndex } from '../src/db.mjs';
import { createAppServer } from '../src/server.mjs';
import { seedDemoData } from '../src/seed.mjs';
import { checkWebhook, checkMcpUrl } from '../src/security.mjs';
import { importMarketData, syncQuotesFromSteamDT, syncSingleItemFromSteamDT } from '../src/adapters.mjs';
import { evaluatePortfolio, summarizeLedger, buildActionQueue } from '../src/quant.mjs';
import { savePlan, labReport, markBid, replay, buyPaper, recordRound, savings, backtest } from '../src/lab.mjs';

const today = getBeijingDateStr();
function sample(hash = 'sample') {
  return { market_hash_name: hash, display_name: hash, source: 'import', buff_price: 64, steam_ask_price: 100,
    steam_bid_price: 97, top5_ask_volume: 40, quote_updated_at: new Date().toISOString(), observed_at: new Date().toISOString(),
    history: Array.from({length:60}, (_,i) => ({trade_date:addDays(today,i-60),rep_price:100,volume:80})) };
}
function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}
const ledger = summarizeLedger([]).overall;

test('budget in cents shared by all candidates, counting daily spend and outstanding exposure', () => {
  const items = Array.from({length:8},(_,i)=>sample('item'+i));
  const run = (cfg, trades=[]) => evaluatePortfolio(items,trades,cfg,today);
  const report = run({});
  assert.equal(report.budget.allocated,448);
  assert.equal(buildActionQueue(report).buyCandidates.reduce((s,i)=>s+i.suggestedQty,0),7);
  assert.equal(run({roundBudgetCny:50}).summary.recommendedCount,0);
  assert.equal(run({dailyBudgetCny:100},[{bought_at:today,status:'sold',unit_buy_cost:37}]).budget.allocated,0);
  assert.equal(run({maxExposureCny:100},[{bought_at:addDays(today,-1),status:'listed',unit_buy_cost:37}]).budget.allocated,0);
  assert.equal(report.items[0].prices.maxAcceptableBuyPrice,66.95);
});

test('no recommendation on stale, missing, zero volume, flat-then-spike, missing bid or future history', () => {
  for (const extra of [{quote_updated_at:'2000-01-01'}, {steam_bid_price:null}, {top5_ask_volume:null},
    {history:sample().history.map(h=>({...h,volume:0}))}, {steam_ask_price:130},
    {history:sample().history.map(h=>({...h,trade_date:addDays(h.trade_date,90)}))}]) {
    const r = evaluatePortfolio([{...sample(),...extra}]);
    assert.equal(buildActionQueue(r).buyCandidates.length,0);
    assert.equal(r.items[0].position.suggestedQty,0);
    if (extra.steam_ask_price) assert.equal(r.items[0].risk.pricePercentile30,100);
  }
});

test('estimates never change the verified discount or game savings', t => {
  const db=fixture(t);
  const verified = {quantity:1,unit_buy_cost:77,status:'sold',actual_net_proceeds_cny:100};
  const est = {...verified,unit_buy_cost:5,is_estimated_proceeds:1};
  const r=summarizeLedger([verified,est]).overall;
  assert.equal(r.actualWeightedDiscount,.77);
  assert.equal(summarizeLedger([est]).overall.savedCny,0);
  assert.deepEqual(savings(savePlan(db,{target:80,used:40},100),r),{remaining:60,covered:60,gap:20,savedOnUsed:9.2,projectedSaving:13.8,reconcile:false});
  assert.throws(()=>savePlan(db,{used:101},100));
  assert.throws(()=>saveStrategy(db,{holdDays:7}));
});

test('paper orders preserve assumptions, reject duplicate or early fills, never replenish virtual cash', t => {
  const db=fixture(t);
  const p=evaluatePortfolio([sample()]);
  savePlan(db,{capital:100,slippage:2,auto:true},0);
  recordRound(db,p,['sample']);
  recordRound(db,p,['sample']);
  const r=labReport(db,today,ledger);
  assert.equal(r.observations,1);
  assert.equal(r.orders.length,1);
  assert.equal(r.cash,34.72);
  assert.equal(r.pending,65.28);
  assert.throws(()=>buyPaper(db,p,'sample'));
  assert.throws(()=>buyPaper(db,evaluatePortfolio([sample('new')]),'new'));
  const id=r.orders[0].id;
  savePlan(db,{slippage:0},0);
  assert.throws(()=>markBid(db,id,101,addDays(today,7)));
  assert.throws(()=>markBid(db,id,100,addDays(today,8)));
  assert.equal(labReport(db,addDays(today,22),ledger).stagnant,65.28);
  markBid(db,id,101,addDays(today,8));
  assert.throws(()=>markBid(db,id,101,addDays(today,8)));
  const sold=labReport(db,addDays(today,8),ledger);
  assert.equal(sold.wallet,86.06);
  assert.equal(sold.cash,34.72);
  assert.equal(sold.curve.length,2);
  assert.equal(sold.avgDays,8);
  assert.equal(sold.savings.remaining,0);
  assert.equal(listTrades(db).length,0);
});

test('game funding cap and time-ordered recorded-signal backtest', t => {
  const db = fixture(t);
  const a = sample();
  const capped = gap => evaluatePortfolio([a], [], {}, today, null, {goalGap:gap});
  assert.equal(capped(85).summary.recommendedCount,0);
  assert.equal(capped(100).items[0].position.suggestedQty,1);
  const record = (days,bid) => {
    const day = addDays(today,days);
    const item = {...sample(),steam_ask_price:Math.max(100,bid),steam_bid_price:bid,observed_at:`${day}T03:00:00Z`};
    recordRound(db,{...evaluatePortfolio([item]),today:day},['sample']);
  };
  record(-10,97);
  record(-3,105);
  record(-2,null);
  assert.equal(backtest(db,today).pending,1);
  record(-1,101);
  const r = backtest(db,today);
  assert.equal(r.sold,1);
  assert.equal(r.wallet,86.06);
  assert.equal(r.avgDays,9);
  assert.equal(labReport(db,today,ledger).orders.length,0);
});

test('historical replay uses calendar pairs, never fills from closes or includes today', () => {
  const history = [[-10,100],[-2,89],[-1,150],[0,1000]].map(([d,p])=>({trade_date:addDays(today,d),rep_price:p}));
  const result=replay([{history}],today,{holdDays:8,sellProtectionFactor:1.02});
  assert.equal(result[0].n,1);
  assert.equal(result[0].worst,-11);
  assert.equal(result[0].reachable,0);
  assert.equal(result[1].n,0);
  assert.equal(result[1].median,null);
});

test('failed preset keeps existing items, demo depth cannot be reused in live mode', async t => {
  const db=fixture(t);
  seedDemoData(db,{referenceDate:addDays(today,-1)});
  const a=sample();
  const hash=loadAllItemsWithHistory(db)[0].market_hash_name;
  const now=Math.floor(Date.now()/1000);
  const client={callTool:async name=>{
    if (name==='get_broad_index') throw new Error('offline');
    if (name==='get_item_prices') return {platforms:[{platform:'STEAM',sellPrice:100,sellCount:100,updateTime:now},{platform:'BUFF',sellPrice:64,sellCount:100,updateTime:now}]};
    return {points:a.history.map(h=>({close:100,timestamp:Date.parse(h.trade_date)/1000}))};
  }};
  await assert.rejects(syncQuotesFromSteamDT(db,{client,replaceWithLivePreset:true}),/offline/);
  assert.equal(loadAllItemsWithHistory(db).length,10);
  await syncSingleItemFromSteamDT(db,{market_hash_name:hash,client});
  const live=loadAllItemsWithHistory(db).find(i=>i.market_hash_name===hash);
  assert.equal(live.top5_ask_volume,null);
  assert.ok(live.history.every(h=>h.volume===null && h.source==='steamdt_mcp'));
  assert.equal(evaluatePortfolio([live]).items[0].decision,'watch');
});

test('a bad import rolls back all changes, remote targets are allowlisted', t => {
  const db=fixture(t);
  assert.throws(()=>importMarketData(db,{format:'json',payload:[sample(),{...sample('bad'),history:[{trade_date:'not a day'}]}]}));
  assert.equal(loadAllItemsWithHistory(db).length,0);
  assert.throws(()=>checkMcpUrl('https://example.com/mcp'));
  assert.throws(()=>checkWebhook('https://example.com/open.feishu.cn'));
  assert.throws(()=>checkWebhook('http://open.feishu.cn/open-apis/bot/v2/hook/test'));
});

test('legacy migration preserves prices, quarantines untraceable volume and does not seed trades', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'legacy.db');
  const old = openDatabase(file);
  importMarketData(old, { format: 'json', payload: [sample()] });
  old.exec(`UPDATE daily_history SET source='steamdt_mcp';
    ALTER TABLE daily_history DROP COLUMN volume_source;
    ALTER TABLE items DROP COLUMN observed_at;`);
  old.close();
  const db = openDatabase(file);
  const [item] = loadAllItemsWithHistory(db);
  assert.equal(item.history.length, 60);
  assert.ok(item.history.every(row => row.volume === null && row.rep_price === 100));
  assert.equal(listTrades(db).length, 0);
  db.close();
});

test('daily backup includes the previous committed data on disk', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desk-backup-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'fixture.db');
  const db=openDatabase(file);
  importMarketData(db,{format:'json',payload:[sample()]});
  db.close();
  openDatabase(file).close();
  const copy=new DatabaseSync(path.join(dir,'backups',`fixture.db-${today}.db`),{readOnly:true});
  assert.equal(copy.prepare('SELECT count(*) n FROM daily_history').get().n,60);
  copy.close();
});

test('personal HTTP: origin and JSON checks, plan and paper lifecycle, aborted round drops cached opportunities',async t=>{
  const client={callTool:async name=>{
    if(name==='get_broad_index') return {updateTime:Math.floor(Date.now()/1000),diffYesterdayRatio:0};
    throw Object.assign(new Error('quota'),{fatal:true});
  }};
  const {db,server,token}=createAppServer({dbPath:':memory:',allowGlobalMcpFallback:false,client});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const url=`http://127.0.0.1:${server.address().port}/api/`;
  const send=(route,data={},method='POST',headers={})=>fetch(url+route,{method,body:JSON.stringify(data),headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',...headers}});
  assert.equal((await send('paper/buy',{},'POST',{Origin:'https://example.org'})).status,403);
  assert.equal((await send('paper/buy',{},'POST',{'Content-Type':'text/plain'})).status,415);
  const iso=new Date().toISOString();
  saveBroadIndex(db,{updateTime:iso,fetchedAt:iso,diffYesterdayRatio:0});
  const initial=await (await send('import',{format:'json',payload:[sample()]})).json();
  assert.equal(initial.overview.actionQueue.buyCandidates.length,1);
  const plan=await (await send('plan',{target:200},'PUT')).json();
  assert.equal(plan.lab.savings.gap,200);
  const trade = await (await send('trades', { market_hash_name: 'other', quantity: 2, unit_buy_cost: 77, buy_ref_steam_price: 115, bought_at: addDays(today,-10) })).json();
  assert.equal(trade.overview.lab.savings.gap,200);
  assert.equal(trade.overview.actionQueue.buyCandidates.length,0);
  const sale = { status: 'sold', sold_at: today, actual_net_proceeds_cny: 200, is_estimated_proceeds: true };
  const estimate = await (await send(`trades/${trade.trade.id}`,sale,'PATCH')).json();
  assert.equal(estimate.overview.lab.savings.covered,0);
  assert.equal(estimate.overview.actionQueue.buyCandidates.length,0);
  const confirmed = await (await send(`trades/${trade.trade.id}`,{ ...sale, is_estimated_proceeds: false },'PATCH')).json();
  assert.equal(confirmed.overview.lab.savings.projectedSaving,46);
  assert.equal(confirmed.overview.lab.savings.savedOnUsed,0);
  assert.equal(confirmed.overview.actionQueue.buyCandidates.length,0);
  assert.equal((await send('paper/buy',{hash:'sample'})).status,201);
  assert.equal((await send('paper/reset',{confirm:true})).status,200);
  const sync=await (await send('steamdt/sync')).json();
  assert.equal(sync.syncRes.updated,0);
  assert.ok(sync.syncRes.abortedReason);
  assert.equal(sync.overview.actionQueue.buyCandidates.length,0);
  assert.equal(sync.overview.scheduler.recentRuns[0].notified_count,0);
  assert.equal((await send('paper/buy',{hash:'sample'})).status,400);
  const manual = await (await send('paper/buy',{hash:'sample',verifiedQuote:{cost:60,ask:100}})).json();
  assert.equal(manual.lab.pending,61.2);
  assert.equal(manual.actionQueue.buyCandidates.length,0);
});
