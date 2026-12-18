import { addDays, getSettingJson, saveSettingJson, isDay, getMode } from './db.mjs';
import { PROFIT_DEFAULTS, estimate } from './profit.mjs';
import { daysBetween, percentile, round, ceilToCent } from './quant.mjs';
import { atomic } from './storage.mjs';

const cents = x => Math.round(x * 100);
const money = x => x / 100;
const planKey = db => getMode(db) === 'profit' ? 'profit_plan' : 'game_plan';
const defaults = db => ({ capital: 500, slippage: 2, auto: false,
  ...(getMode(db) === 'profit' ? PROFIT_DEFAULTS : { game: '', target: 0, used: 0 }) });
export const getPlan = db => ({ ...defaults(db), ...getSettingJson(db, planKey(db), {}) });
const spentCents = db => db.prepare('SELECT coalesce(sum(cost_cents),0) n FROM paper_entries WHERE mode=?').get(getMode(db)).n;
const entryCost = (price, plan) => Math.ceil(price * (100 + plan.slippage) - 1e-8) + cents(plan.extraPerItem ?? 0);
const paperEstimate = (net, cost, plan) => estimate(net, cost, { ...plan, extraPerItem: 0 }); // already reserved on entry
function checkMoney(value, min = 0, max = 50000) {
  if (!Number.isFinite(value) || value < min || value > max || Math.abs(cents(value) - value * 100) > 1e-6) throw new Error(`金额或百分比应在 ${min} 到 ${max} 之间，最多两位小数`);
}

export function savePlan(db, patch, verified) {
  const plan = getPlan(db);
  for (const key of Object.keys(defaults(db))) if (Object.hasOwn(patch, key)) plan[key] = patch[key];
  if (typeof plan.auto !== 'boolean') throw new Error('自动模拟开关无效');
  if (getMode(db) === 'profit') {
    checkMoney(plan.recoveryPct, 0, 100);
    checkMoney(plan.feePct, 0, 100);
    checkMoney(plan.extraPerItem);
    checkMoney(plan.minRoiPct, 0, 1000);
  } else {
    if (typeof plan.game !== 'string' || plan.game.length > 80) throw new Error('游戏计划格式无效');
    checkMoney(plan.target);
    checkMoney(plan.used, 0, verified);
  }
  checkMoney(plan.capital, 1);
  checkMoney(plan.slippage, 0, 20);
  if (cents(plan.capital) < spentCents(db)) throw new Error('模拟本金不得低于已投入金额');
  return saveSettingJson(db, planKey(db), plan);
}

// The goal refers to an upcoming purchase. Only explicit consumption is counted as used.
export function savings(plan, ledger) {
  const wallet = cents(ledger.verifiedProceedsCny);
  const used = Math.min(wallet, cents(plan.used));
  const remaining = wallet - used;
  const covered = Math.min(remaining, cents(plan.target));
  const discount = wallet ? cents(ledger.soldCostCny) / wallet : 1;
  return {
    remaining: money(remaining), covered: money(covered), gap: money(cents(plan.target) - covered),
    savedOnUsed: money(used - Math.round(used * discount)),
    projectedSaving: money(covered - Math.round(covered * discount)),
    reconcile: cents(plan.used) > wallet,
  };
}

function snapshot(item, portfolio) {
  return { mode: portfolio.mode, prices: item.prices, discounts: item.discounts, liquidity: item.liquidity,
    decision: item.decision, quantity: item.position.suggestedQty, strategy: portfolio.strategy,
    market: portfolio.marketCircuitBreaker, source: item.source, quoteTime: item.quote_updated_at };
}

function openOrders(db) {
  return db.prepare(`SELECT p.* FROM paper_entries p LEFT JOIN paper_exits e ON e.entry_id=p.id WHERE e.entry_id IS NULL AND p.mode=?`).all(getMode(db));
}

export function buyPaper(db, portfolio, hash, manual = true, verifiedQuote = null, demo = false) {
  let item = portfolio.items.find(i => i.market_hash_name === hash);
  // Sample prices are usable only via an explicit manual exercise in the isolated demo server.
  if (manual && demo && item?.source === 'demo' && !verifiedQuote) {
    verifiedQuote = { cost: item.prices.bestBuy, ask: item.prices.steamAsk };
  }
  if (manual && verifiedQuote && item && (item.source !== 'demo' || demo)) {
    checkMoney(verifiedQuote.cost, 0.01);
    checkMoney(verifiedQuote.ask, 0.01, 1000000);
    item = { ...item, source: 'manual', quote_updated_at: new Date().toISOString(), decision: 'insufficient_data',
      position: { suggestedQty: 0 }, discounts: null, liquidity: null,
      prices: { bestBuy: verifiedQuote.cost, steamAsk: verifiedQuote.ask, minListPrice: ceilToCent(verifiedQuote.ask / portfolio.strategy.sellProtectionFactor) } };
  } else if (!item?.quoteFresh || !item.historyFresh || item.source === 'demo') throw new Error('请先同步有效报价和昨日行情，或手动核对价格');
  if (!manual && (item.decision !== 'recommended' || !item.position.suggestedQty)) return false;
  if (openOrders(db).some(p => p.hash === hash)) throw new Error('该饰品尚有模拟持仓');
  const plan = getPlan(db);
  const cost = entryCost(item.prices.bestBuy, plan);
  const spent = spentCents(db);
  if (!(cost > 0) || cost + spent > cents(plan.capital)) throw new Error('剩余模拟本金不足');
  const data = { ...snapshot(item, portfolio), manual, slippage: plan.slippage, profitPlan: getMode(db) === 'profit' ? plan : null,
    unlock: addDays(portfolio.today, portfolio.strategy.holdDays) };
  const res = db.prepare(`INSERT INTO paper_entries(hash,name,bought,cost_cents,snapshot,mode) VALUES(?,?,?,?,?,?) ON CONFLICT(mode,hash,bought) DO NOTHING`)
    .run(hash, item.display_name, portfolio.today, cost, JSON.stringify(data), getMode(db));
  if (!res.changes) throw new Error('同一饰品每天只能模拟一次');
  return true;
}

// One unit, crossed by a newly observed bid after cooldown. Asks and K lines never close an order.
export function markBid(db, id, bid, today, manual = true) {
  checkMoney(bid, 0.01, 1000000);
  const order = openOrders(db).find(row => row.id === id);
  if (!order) throw new Error('未找到模拟持仓');
  const entry = JSON.parse(order.snapshot);
  if (today < entry.unlock) throw new Error('模拟持仓尚未到期');
  const net = exitNet(entry, bid);
  if (!net) {
    if (manual) throw new Error('买一扣除滑点后未达保护价，仍按未售处理');
    return;
  }
  db.prepare('INSERT INTO paper_exits(entry_id,sold,bid,net_cents) VALUES(?,?,?,?)').run(id, today, bid, net);
}

function exitNet(entry, bid) {
  const executable = Math.floor(bid * (100 - entry.slippage) + 1e-8);
  return executable >= cents(entry.prices.minListPrice) ? Math.floor(executable / entry.strategy.steamFeeFactor + 1e-8) : 0;
}

// Replay only signals actually recorded at the time. No use of current quotes or future rankings.
export function backtest(db, today) {
  const plan = getPlan(db);
  const pending = new Map();
  const mode = getMode(db);
  let estimatedProfit = 0;
  let spent = 0, soldCost = 0, wallet = 0, sold = 0, skipped = 0, days = 0;
  const query = db.prepare(`SELECT day, hash, snapshot FROM observations WHERE day BETWEEN ? AND ? ORDER BY id`);
  for (const row of query.iterate(addDays(today, -89), today)) {
    const order = pending.get(row.hash);
    const snap = JSON.parse(row.snapshot);
    if (order) {
      if (row.day < order.unlock || !snap.prices.steamBid || snap.prices.steamBid > snap.prices.steamAsk) continue;
      const net = exitNet(order, snap.prices.steamBid);
      if (!net) continue;
      pending.delete(row.hash);
      wallet += net;
      estimatedProfit += cents(paperEstimate(net, order.cost, plan)?.profit ?? 0);
      soldCost += order.cost;
      days += daysBetween(order.bought, row.day);
      sold++;
    } else if ((snap.mode ?? 'savings') === mode && snap.decision === 'recommended' && snap.quantity > 0) {
      const cost = entryCost(snap.prices.bestBuy, plan);
      if (cost + spent > cents(plan.capital)) { skipped++; continue; }
      spent += cost;
      pending.set(row.hash, { ...snap, cost, bought: row.day, slippage: plan.slippage, unlock: addDays(row.day, snap.strategy.holdDays) });
    }
  }
  return { estimatedProfit: plan.recoveryPct && sold ? money(estimatedProfit) : null,
    sold, pending: pending.size, spent: money(spent), unsoldCost: money(spent - soldCost), wallet: money(wallet), skipped,
    discount: wallet ? round(soldCost / wallet) : null, avgDays: sold ? round(days / sold, 1) : null };
}

export function recordRound(db, portfolio, updatedHashes) {
  const updated = new Set(updatedHashes);
  const pending = new Map(openOrders(db).map(p => [p.hash, p]));
  const plan = getPlan(db);
  const insert = db.prepare('INSERT OR IGNORE INTO observations(observed,day,hash,snapshot) VALUES(?,?,?,?)');
  atomic(db, () => {
    for (const it of portfolio.items) {
      const hash = it.market_hash_name;
      if (!updated.has(hash) || !it.quoteFresh || !it.observedAt || it.source === 'demo') continue;
      if (!insert.run(it.observedAt, portfolio.today, hash, JSON.stringify(snapshot(it, portfolio))).changes) continue;
      const order = pending.get(hash);
      if (order) {
        const bid = it.prices.steamBid;
        if (bid && bid <= it.prices.steamAsk && portfolio.today >= JSON.parse(order.snapshot).unlock) markBid(db, order.id, bid, portfolio.today, false);
      } else if (plan.auto && it.decision === 'recommended') {
        if (spentCents(db) + entryCost(it.prices.bestBuy, plan) <= cents(plan.capital)) buyPaper(db, portfolio, hash, false);
      }
    }
    db.prepare('DELETE FROM observations WHERE day < ?').run(addDays(portfolio.today, -89));
  });
}

export function labReport(db, today, ledger) {
  const plan = getPlan(db);
  const observations = db.prepare('SELECT count(*) n FROM observations WHERE day BETWEEN ? AND ?').get(addDays(today, -89), today).n;
  const rows = db.prepare(`SELECT p.*, e.sold,e.bid,e.net_cents FROM paper_entries p LEFT JOIN paper_exits e ON e.entry_id=p.id WHERE p.mode=? ORDER BY p.id DESC`).all(getMode(db));
  let spent = 0, soldCost = 0, wallet = 0, stagnant = 0, heldDays = 0;
  const events = new Map();
  function event(day) {
    if (!events.has(day)) events.set(day, { day, cost: 0, net: 0 });
    return events.get(day);
  }
  const orders = rows.map(p => {
    const data = JSON.parse(p.snapshot);
    spent += p.cost_cents;
    event(p.bought).cost += p.cost_cents;
    if (p.sold) {
      wallet += p.net_cents;
      soldCost += p.cost_cents;
      heldDays += daysBetween(p.bought, p.sold);
      event(p.sold).net += p.net_cents;
    } else if (daysBetween(data.unlock, today) >= 14) stagnant += p.cost_cents;
    const estimatedProfit = p.sold && data.profitPlan ? paperEstimate(p.net_cents, p.cost_cents, data.profitPlan)?.profit ?? null : null;
    return { id: p.id, name: p.name, hash: p.hash, bought: p.bought, unlock: data.unlock, cost: money(p.cost_cents), estimatedProfit,
      floor: data.prices.minListPrice, slippage: data.slippage, manual: data.manual, decision: data.decision,
      sold: p.sold, bid: p.bid, net: p.sold ? money(p.net_cents) : null, days: daysBetween(p.bought, p.sold || today) };
  });
  let cash = cents(plan.capital), net = 0;
  const curve = [...events.values()].sort((a,b) => a.day.localeCompare(b.day)).map(e => {
    cash -= e.cost; net += e.net;
    return { day: e.day, cash: money(cash), wallet: money(net) };
  });
  const sold = orders.filter(o => o.sold).length;
  const estimatedProfit = sold && orders.every(o => !o.sold || o.estimatedProfit != null)
    ? money(orders.reduce((s,o) => s + cents(o.estimatedProfit ?? 0), 0)) : null;
  return { plan, savings: getMode(db) === 'savings' ? savings(plan, ledger) : null, observations, curve, orders, sold, estimatedProfit,
    cash: money(cents(plan.capital) - spent), pending: money(spent - soldCost), wallet: money(wallet),
    discount: wallet ? round(soldCost / wallet) : null, saving: money(wallet - soldCost), stagnant: money(stagnant),
    avgDays: sold ? round(heldDays / sold, 1) : null };
}

// No domestic price history exists for the period before recording began. Replay price risk, not imaginary fills.
export function replay(items, today, strategy, hash = '') {
  const selected = items.filter(x => !hash || x.market_hash_name === hash);
  const series = selected.map(item => new Map(item.history.filter(h => h.is_complete_day !== 0 && isDay(h.trade_date) && h.trade_date < today && h.rep_price > 0).map(h => [h.trade_date, h.rep_price])));
  const horizons = [...new Set([8,10,14,21,30,strategy.holdDays])].sort((a,b) => a-b);
  return horizons.map(days => {
    const changes = [];
    let hits = 0;
    for (const prices of series) for (const [start, p] of prices) {
      const end = prices.get(addDays(start, days));
      if (!end) continue;
      changes.push((end/p - 1)*100);
      if (cents(end) >= Math.ceil(p * 100 / strategy.sellProtectionFactor - 1e-8)) hits++;
    }
    changes.sort((a,b) => a-b);
    const n = changes.length;
    const tail = changes.slice(0, Math.ceil(n / 10));
    return { days, n, median: round(percentile(changes,.5),2), p10: round(percentile(changes,.1),2),
      worst: round(changes[0],2), tail: n ? round(tail.reduce((a,b)=>a+b,0)/tail.length,2) : null,
      reachable: n ? round(hits/n*100,1) : null };
  });
}
