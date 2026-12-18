import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, loadAllItemsWithHistory, listTrades } from '../src/db.mjs';
import { seedDemoData } from '../src/seed.mjs';
import { evaluatePortfolio, summarizeLedger, buildActionQueue, calcDiscount, ceilToCent } from '../src/quant.mjs';

test('discount and protection price math match specification', () => {
  // 65 / (100 / 1.15) = 0.7475
  assert.equal(Number(calcDiscount(65, 100, 1.15).toFixed(4)), 0.7475);
  // 105 / 1.02 = 102.94117 -> ceil to cent = 102.95
  assert.equal(ceilToCent(105 / 1.02), 102.95);
  assert.equal(ceilToCent(100 / 1.02), 98.04);
});

test('seeded demo portfolio catches all 6 trap archetypes and ranks healthy items first', () => {
  const db = openDatabase(':memory:');
  seedDemoData(db, { reset: true, referenceDate: '2026-12-17' });

  const items = loadAllItemsWithHistory(db);
  const trades = listTrades(db);
  const report = evaluatePortfolio(items, trades, { roundBudgetCny: 3000, dailyBudgetCny: 3000, maxExposureCny: 3000 }, '2026-12-18', null, { demo: true, now: Date.parse('2026-12-17T16:01:00Z') });

  const byHash = new Map(report.items.map((x) => [x.market_hash_name, x]));

  // 1. Healthy items recommended
  const redline = byHash.get('AK-47 | Redline (Field-Tested)');
  assert.equal(redline.decision, 'recommended');
  assert.equal(redline.position.holdingQty, 2); // 2 in cooldown from demo ledger
  assert.equal(redline.position.remainingQuota, 5); // cap 7 - 2 = 5

  // 2. Short-term Steam spike trap: instant < 0.77, rejected by normal/conservative discount & percentile
  const wildfire = byHash.get('AWP | Wildfire (Field-Tested)');
  assert.equal(wildfire.decision, 'rejected');
  assert.ok(wildfire.discounts.instant < 0.73);
  assert.ok(wildfire.discounts.conservative > 0.80);

  // 3. Single-day wash-volume spike trap: legacy would buy on candidate_daily_volume, new engine catches it
  const deagle = byHash.get('Desert Eagle | Ocean Drive (Minimal Wear)');
  assert.equal(deagle.decision, 'rejected');
  assert.equal(deagle.legacyWouldBuy, true);
  assert.equal(deagle.trapCaught, true);
  assert.ok(deagle.liquidity.avgVol7 < 20);

  // 4. Wide spread + high sell pressure trap
  const glock = byHash.get('StatTrak™ Glock-18 | Vogue (Factory New)');
  assert.equal(glock.decision, 'rejected');
  assert.ok(glock.liquidity.spreadPct > 15);
  assert.ok(glock.liquidity.sellPressureRatio > 2.0);

  // 5. Downtrend / drawdown / retention failure trap
  const m4a1 = byHash.get('M4A1-S | Decimator (Minimal Wear)');
  assert.equal(m4a1.decision, 'rejected');
  assert.ok(m4a1.risk.maxDrawdown30Pct > 12);

  // 6. Stagnant 14d+ holding guard
  const atheris = byHash.get('AWP | Atheris (Minimal Wear)');
  assert.equal(atheris.decision, 'rejected');
  assert.equal(atheris.position.stagnantQty, 2);
  assert.equal(atheris.position.remainingQuota, 0);

  // 7. Insufficient history data honestly labeled
  const crossfade = byHash.get('AK-47 | Crossfade (Factory New)');
  assert.equal(crossfade.decision, 'insufficient_data');
  assert.equal(crossfade.discounts.stress, null);

  // 8. Missing bid price honestly labeled unknown (not faked with ask)
  const p250 = byHash.get('P250 | See Ya Later (Field-Tested)');
  assert.equal(p250.liquidity.spreadGrade, '未知');
  assert.equal(p250.liquidity.spreadPct, null);
  assert.equal(p250.decision, 'watch');

  // Ranking puts recommended items ahead of rejected
  assert.equal(report.items[0].decision, 'recommended');

  db.close();
});

test('ledger summary uses cost-weighted actual discount and exposes stagnant capital ratio', () => {
  const db = openDatabase(':memory:');
  seedDemoData(db, { reset: true, referenceDate: '2026-12-17' });
  const trades = listTrades(db);
  const summary = summarizeLedger(trades, '2026-12-18');

  // Sold cost: 3*117 + 2*73.5 + 4*25.5 = 351 + 147 + 102 = 600
  // Sold proceeds: 477.4 + 198.2 + 137.4 = 813.0
  // Weighted discount: 600 / 813 = 0.7380
  assert.equal(summary.overall.soldCostCny, 600);
  assert.equal(summary.overall.soldProceedsCny, 813);
  assert.equal(summary.overall.actualWeightedDiscount, 0.738);
  // Stagnant 14d+: AWP Atheris (2 * 30.8 = 61.6) tradable 2026-11-27 (>14d before 2026-12-18)
  assert.equal(summary.overall.stagnant14dCostCny, 61.6);
  assert.ok(summary.overall.stagnant14dRatioPct > 0);
  assert.equal(summary.batches.length, 2);

  db.close();
});

test('SteamDT kline depth mode and Route A actionQueue sell reminders work accurately', () => {
  const history = [];
  for (let i = 59; i >= 0; i -= 1) {
    const d = new Date(Date.parse('2026-12-17T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
    history.push({ trade_date: d, rep_price: 184.0, volume: null, source: 'steamdt_mcp', is_complete_day: 1 });
  }
  const klineItem = {
    id: 1,
    market_hash_name: 'AK-47 | Redline (Field-Tested)',
    display_name: 'AK-47 | 红线 (久经沙场)',
    category: '步枪',
    source: 'steamdt_mcp',
    buff_price: 120.0,
    best_buy_platform: 'YOUPIN',
    best_buy_price: 118.0,
    buff_item_id: '33960',
    youpin_item_id: '1414',
    c5_item_id: '22499',
    buff_sell_count: 5000,
    youpin_price: 118.0,
    youpin_sell_count: 8000,
    c5_price: 119.5,
    c5_sell_count: 2500,
    quote_updated_at: new Date().toISOString(), kline_synced_at: new Date().toISOString(),
    steam_ask_price: 184.0,
    steam_bid_price: null,
    steam_sell_count: 1200,
    history,
  };
  const trades = [
    {
      id: 11,
      batch_name: '2026-12-B1',
      market_hash_name: 'AK-47 | Redline (Field-Tested)',
      display_name: 'AK-47 | 红线 (久经沙场)',
      quantity: 1,
      unit_buy_cost: 118.0,
      buy_ref_steam_price: 184.0,
      estimated_discount: 0.7375,
      bought_at: '2026-12-10',
      tradable_at: '2026-12-17',
      status: 'cooldown',
    },
  ];
  const portfolio = evaluatePortfolio([klineItem], trades, {}, '2026-12-18');
  const it = portfolio.items[0];
  assert.equal(it.liquidity.mode, 'kline_depth');
  assert.equal(it.prices.bestBuyPlatform, 'YOUPIN');
  assert.equal(it.links.buffUrl, 'https://buff.163.com/goods/33960');
  assert.equal(it.links.youpinUrl, 'https://www.youpin898.com/goodInfo?id=1414');
  assert.equal(it.links.c5Url, 'https://www.c5game.com/csgo/22499/item/sell');
  assert.equal(it.links.bestBuyUrl, 'https://www.youpin898.com/goodInfo?id=1414');
  // Depth alone cannot justify a purchase.
  assert.equal(it.decision, 'watch');

  const q = buildActionQueue(portfolio, trades, {}, '2026-12-18');
  assert.equal(q.buyCandidates.length, 0);
  assert.equal(q.sellReminders.length, 1);
  assert.equal(q.sellReminders[0].type, 'ready_to_list');
  assert.equal(q.sellReminders[0].belowProtection, false);
  assert.equal(q.sellReminders[0].suggestedListPrice, 183.99);
});

test('P0/P1 regressions: per-platform depth check, broad market circuit breaker, and exact 7d calendar drop', () => {
  const history = [];
  // 60 days ending 2026-12-17: price is 100 everywhere except 2026-12-10 (exact 7 days before 12-17) is 106,
  // and 2026-12-11 (6 days before 12-17) is 100. Exact 7d drop = (106-100)/106 = 5.66% (>5%).
  for (let i = 59; i >= 0; i -= 1) {
    const d = new Date(Date.parse('2026-12-17T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
    const price = d === '2026-12-10' ? 106.0 : 100.0;
    history.push({ trade_date: d, rep_price: price, volume: null, source: 'steamdt_mcp', is_complete_day: 1 });
  }

  // 1. Exact 7-day calendar drop check (not off-by-one 6-day lookback!)
  const item7d = {
    id: 2,
    quote_updated_at: new Date().toISOString(), kline_synced_at: new Date().toISOString(),
    market_hash_name: 'Test 7d Drop (FT)',
    display_name: '测试7日跌幅',
    source: 'steamdt_mcp',
    buff_price: 63.0,
    buff_sell_count: 100,
    steam_ask_price: 100.0,
    steam_sell_count: 100,
    history,
  };
  const p7 = evaluatePortfolio([item7d], [], {}, '2026-12-18');
  assert.ok(p7.items[0].risk.drop7dPct > 5.5 && p7.items[0].risk.drop7dPct < 5.8);
  assert.equal(p7.items[0].decision, 'rejected');

  // 2. Per-platform depth: C5 is cheapest at 60 but has only 1 listing (<30); BUFF has 200 at 64 -> must pick BUFF!
  const flatHistory = history.map((h) => ({ ...h, rep_price: 100.0 }));
  const itemThinC5 = {
    id: 3,
    quote_updated_at: new Date().toISOString(), kline_synced_at: new Date().toISOString(),
    market_hash_name: 'Test Thin C5 (FT)',
    display_name: '测试薄盘口平台',
    source: 'steamdt_mcp',
    buff_price: 64.0,
    buff_sell_count: 200,
    buff_item_id: '888',
    c5_price: 60.0,
    c5_sell_count: 1,
    c5_item_id: '999',
    steam_ask_price: 100.0,
    steam_sell_count: 150,
    history: flatHistory,
  };
  const pDepth = evaluatePortfolio([itemThinC5], [], {}, '2026-12-18');
  assert.equal(pDepth.items[0].prices.bestBuyPlatform, 'BUFF');
  assert.equal(pDepth.items[0].prices.bestBuy, 64.0);
  assert.equal(pDepth.items[0].liquidity.domesticSellCount, 200);
  assert.equal(pDepth.items[0].decision, 'watch');

  // And if ALL platforms are thin (<30), must reject honestly instead of passing
  const itemAllThin = { ...itemThinC5, id: 4, buff_sell_count: 5, c5_sell_count: 2 };
  const pThin = evaluatePortfolio([itemAllThin], [], {}, '2026-12-18');
  assert.equal(pThin.items[0].decision, 'rejected');
  assert.equal(pThin.items[0].liquidity.domesticSellCount, 2);

  // 3. Broad market circuit breaker (-3.5% <= -3.0%) blocks buy recommendations while keeping sell reminders active
  const pCrash = evaluatePortfolio(
    [itemThinC5],
    [],
    { maxBroadDropPct: 3.0 },
    '2026-12-18',
    { broadMarketIndex: 635.0, diffYesterdayRatio: -3.5 }
  );
  assert.equal(pCrash.marketCircuitBreaker.active, true);
  assert.equal(pCrash.items[0].decision, 'rejected');
  assert.ok(pCrash.items[0].hardFailures.some((f) => f.includes('大盘暴跌熔断')));
});
