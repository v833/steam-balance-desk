import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { addDays, createTrade, getBeijingDateStr, getMode, getStrategy, openDatabase, saveStrategy, setMode } from '../src/db.mjs';
import { migrate } from '../src/storage.mjs';
import { createAppServer } from '../src/server.mjs';
import { buildActionQueue, evaluatePortfolio, summarizeLedger } from '../src/quant.mjs';
import { getPlan, savePlan, labReport, buyPaper, markBid, backtest, recordRound } from '../src/lab.mjs';
import { estimate, PROFIT_DEFAULTS } from '../src/profit.mjs';

const today = getBeijingDateStr();
const sample = () => ({ market_hash_name: 'sample', display_name: '测试', source: 'import',
  buff_price: 64, steam_ask_price: 100, steam_bid_price: 97, top5_ask_volume: 25,
  quote_updated_at: new Date().toISOString(), observed_at: new Date().toISOString(),
  history: Array.from({length:60}, (_,i) => ({trade_date:addDays(today,i-60),rep_price:100,volume:80})) });
const profit = { ...PROFIT_DEFAULTS, recoveryPct: 85, feePct: 2, extraPerItem: 1, slippage: 0 };
const empty = summarizeLedger([]).overall;

test('profit mode needs explicit assumptions and passes only stress ROI before allocating the shared budget', () => {
  const run = (settings, item = sample()) => evaluatePortfolio([item], [], {roundBudgetCny:129}, today, null, {profit:settings, goalGap:0});
  assert.equal(estimate(10000, 7700, profit).profit,5.3);
  assert.equal(run({...profit,recoveryPct:0}).summary.recommendedCount,0);
  assert.equal(run({...profit,minRoiPct:10}).summary.recommendedCount,0);
  assert.equal(run({...profit,feePct:100}).summary.recommendedCount,0);
  assert.equal(run(profit,{...sample(),steam_bid_price:null}).summary.recommendedCount,0);
  const ok = run(profit);
  assert.equal(ok.summary.recommendedCount,1);
  assert.equal(ok.budget.allocated,65);
  // Round proceeds down at each step: 97 / 1.15 → 84.34 → 71.68 → 70.24.
  assert.equal(buildActionQueue(ok).buyCandidates[0].profit.profit,5.24);
  assert.equal(run({...profit,slippage:5}).summary.recommendedCount,0);
  assert.equal(evaluatePortfolio([sample()],[],{},today,null,{goalGap:0}).summary.recommendedCount,0);
});

test('old trade and paper IDs, exits and settings survive migration and default to savings', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE daily_history(volume_source TEXT);
    CREATE TABLE trades(id INTEGER PRIMARY KEY);
    INSERT INTO trades VALUES(4);
    CREATE TABLE paper_entries(id INTEGER PRIMARY KEY,hash TEXT,name TEXT,bought TEXT,cost_cents INTEGER,snapshot TEXT,UNIQUE(hash,bought));
    CREATE TABLE paper_exits(entry_id INTEGER PRIMARY KEY REFERENCES paper_entries(id),sold TEXT,bid REAL,net_cents INTEGER);
    INSERT INTO paper_entries VALUES(7,'sample','sample','2026-01-01',5000,'{}');
    INSERT INTO paper_exits VALUES(7,'2026-01-09',100,8695);`);
  migrate(db);
  migrate(db);
  assert.equal(getMode(db),'savings');
  assert.equal(db.prepare('SELECT mode FROM trades WHERE id=4').get().mode,'savings');
  assert.equal(db.prepare('SELECT mode FROM paper_entries WHERE id=7').get().mode,'savings');
  assert.equal(db.prepare('SELECT net_cents FROM paper_exits WHERE entry_id=7').get().net_cents,8695);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('independent strategy, plans and paper positions, same hash same day, locked costs, mode-specific signals', t => {
  const db = openDatabase(':memory:');
  t.after(()=>db.close());
  const p = evaluatePortfolio([sample()]);
  savePlan(db,{game:'冬促',target:123,slippage:0},0);
  saveStrategy(db,{roundBudgetCny:80});
  buyPaper(db,p,'sample');
  recordRound(db,p,['sample']);
  const personal = labReport(db,today,empty);
  setMode(db,'profit');
  assert.throws(()=>setMode(db,'other'));
  assert.throws(()=>savePlan(db,{recoveryPct:101},0));
  assert.equal(backtest(db,today).pending,0);
  assert.equal(labReport(db,today,empty).orders.length,0);
  assert.throws(()=>markBid(db,personal.orders[0].id,110,addDays(today,9)));
  savePlan(db,profit,0);
  saveStrategy(db,{roundBudgetCny:160});
  const q = evaluatePortfolio([sample()],[],{},today,null,{profit});
  buyPaper(db,q,'sample');
  const order = labReport(db,today,empty).orders[0];
  assert.equal(order.cost,65);
  savePlan(db,{recoveryPct:10},0);
  markBid(db,order.id,115,addDays(today,8));
  assert.equal(labReport(db,today,empty).estimatedProfit,18.3);
  setMode(db,'savings');
  assert.equal(getPlan(db).game,'冬促');
  assert.equal(getStrategy(db).roundBudgetCny,80);
  assert.equal(labReport(db,today,empty).pending,64);
  assert.equal(backtest(db,today).pending,1);
});

test('mode API protects the other ledger and pending cash is not counted as verified income',async t => {
  const {db,server,token} = createAppServer({dbPath:':memory:',allowGlobalMcpFallback:false});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const api = async (path, method, body, status=200, mode=getMode(db)) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`,{method,
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Desk-Mode':mode},body:JSON.stringify(body)});
    const data = await r.json();
    assert.equal(r.status,status,data.error);
    return data;
  };
  const purchase = {market_hash_name:'sample',bought_at:addDays(today,-10),unit_buy_cost:77,buy_ref_steam_price:115};
  const first = createTrade(db,purchase);
  await api('plan','PUT',{game:'冬促',target:129});
  await api('mode','PUT',{mode:'other'},400);
  const switched = await api('mode','PUT',{mode:'profit'});
  assert.equal(switched.ledger.trades.length,0);
  assert.equal(switched.portfolio.budget.exposure,77);
  assert.equal(switched.actionQueue.sellReminders[0].mode,'savings');
  assert.equal(switched.lab.plan.recoveryPct,0);
  await api('plan','PUT',{target:42},409,'savings');
  await api(`trades/${first.id}`,'DELETE',undefined,404);
  const {trade} = await api('trades','POST',purchase,201);
  const route = `trades/${trade.id}`;
  const sold = {status:'sold',sold_at:today,actual_net_proceeds_cny:100};
  const pending = await api(route,'PATCH',sold);
  assert.equal(pending.overview.cash.profit,0);
  assert.equal(pending.overview.cash.pending,77);
  assert.equal(pending.overview.portfolio.budget.exposure,154);
  await api(route,'PATCH',{cashReceived:-1},400);
  await api(route,'PATCH',{cashReceived:85,is_estimated_proceeds:true},400);
  const paid = await api(route,'PATCH',{cashReceived:85,cashExpenses:2});
  assert.equal(paid.overview.cash.profit,6);
  assert.equal(paid.overview.cash.roi,7.59);
  assert.equal(paid.overview.cash.pending,0);
  assert.equal(paid.overview.portfolio.budget.exposure,77);
  const original = await api('mode','PUT',{mode:'savings'});
  assert.equal(original.lab.plan.target,129);
  assert.equal(original.lab.savings.remaining,0);
  assert.equal(original.ledger.trades.length,1);
  assert.equal(original.cash,null);
  await api(`trades/${first.id}`,'PATCH',{...sold,cashReceived:100},400);
  const again = await api('mode','PUT',{mode:'profit'});
  assert.equal(again.cash.profit,6);
  const loss = await api(route,'PATCH',{cashReceived:0,cashExpenses:0});
  assert.equal(loss.overview.cash.profit,-77);
});
