import { DEFAULT_STRATEGY, addDays, getBeijingDateStr, isDay } from './db.mjs';
import { evaluateProfit } from './profit.mjs';

export function fresh(iso, now = Date.now(), minutes = 15) {
  const age = now - Date.parse(iso);
  return Number.isFinite(age) && age >= 0 && age <= minutes * 60000;
}

const cents = value => Math.round(value * 100);
function availableBudget(cfg, trades, today) {
  let exposure = 0;
  let spentToday = 0;
  for (const t of trades) {
    const cost = cents(t.unit_buy_cost || 0) * Number(t.quantity || 1);
    if (t.status !== 'sold' || (t.mode === 'profit' && t.cash_cents == null)) exposure += cost;
    if (t.bought_at === today) spentToday += cost;
  }
  const available = Math.max(0, Math.min(cents(cfg.roundBudgetCny), cents(cfg.dailyBudgetCny) - spentToday, cents(cfg.maxExposureCny) - exposure));
  return { available, spentToday, exposure };
}

export function percentile(values, p) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function mean(values) {
  if (!values || values.length === 0) return null;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function round(val, digits = 4) {
  if (val == null || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

export function ceilToCent(val) {
  if (val == null || !Number.isFinite(val)) return null;
  return Math.ceil(val * 100 - 1e-9) / 100;
}

export function daysBetween(startDateStr, endDateStr) {
  const s = new Date(`${startDateStr}T00:00:00Z`).getTime();
  const e = new Date(`${endDateStr}T00:00:00Z`).getTime();
  return Math.floor((e - s) / 86400000);
}

export function calcDiscount(buyCost, steamPrice, feeFactor = 1.15) {
  if (!buyCost || !steamPrice || buyCost <= 0 || steamPrice <= 0 || feeFactor <= 0) return null;
  const netProceeds = steamPrice / feeFactor;
  return buyCost / netProceeds;
}

function buildHoldingIndex(trades, todayStr, stagnantHoldDays) {
  const map = new Map();
  for (const t of trades || []) {
    if (t.status === 'sold') continue;
    const key = t.market_hash_name;
    let info = map.get(key);
    if (!info) {
      info = { qty: 0, stagnantQty: 0, maxTradableDaysUnsold: 0 };
      map.set(key, info);
    }
    const q = Number(t.quantity || 1);
    info.qty += q;
    if (t.tradable_at) {
      const elapsed = daysBetween(t.tradable_at, todayStr);
      if (elapsed > info.maxTradableDaysUnsold) {
        info.maxTradableDaysUnsold = elapsed;
      }
      if (elapsed >= stagnantHoldDays) {
        info.stagnantQty += q;
      }
    }
  }
  return map;
}

export function buildMarketLinks(item, bestBuyPlatform = null) {
  const plat = String(bestBuyPlatform || item.best_buy_platform || 'BUFF').toUpperCase();
  const buffUrl = item.buff_item_id
    ? `https://buff.163.com/goods/${encodeURIComponent(item.buff_item_id)}`
    : `https://buff.163.com/market/csgo#game=csgo&page_num=1&search=${encodeURIComponent(item.market_hash_name)}`;
  const youpinUrl = item.youpin_item_id
    ? `https://www.youpin898.com/goodInfo?id=${encodeURIComponent(item.youpin_item_id)}`
    : `https://www.youpin898.com/market/goods-list?listType=10&gameId=730&keyWords=${encodeURIComponent(item.display_name || item.market_hash_name)}`;
  const c5Url = item.c5_item_id
    ? `https://www.c5game.com/csgo/${encodeURIComponent(item.c5_item_id)}/item/sell`
    : `https://www.c5game.com/csgo?keyword=${encodeURIComponent(item.display_name || item.market_hash_name)}`;
  const bestBuyUrl = plat === 'YOUPIN' ? youpinUrl : (plat === 'C5' ? c5Url : buffUrl);
  const steamUrl = `https://steamcommunity.com/market/listings/730/${encodeURIComponent(item.market_hash_name)}`;
  return { buffUrl, youpinUrl, c5Url, bestBuyUrl, steamUrl };
}

function selectBestDomesticPlatform(item, minDomesticSellCount) {
  const candidates = [];
  const pushPlat = (platform, priceVal, countVal) => {
    const p = priceVal != null ? Number(priceVal) : null;
    if (!(p > 0)) return;
    const c = countVal != null ? Number(countVal) : null;
    candidates.push({ platform, price: p, sellCount: Number.isFinite(c) ? c : null });
  };
  pushPlat('BUFF', item.buff_price, item.buff_sell_count);
  pushPlat('YOUPIN', item.youpin_price, item.youpin_sell_count);
  pushPlat('C5', item.c5_price, item.c5_sell_count);

  if (candidates.length === 0) {
    return {
      platform: item.best_buy_platform || 'BUFF',
      price: Number(item.best_buy_price || item.buff_price || 0),
      sellCount: item.buff_sell_count != null ? Number(item.buff_sell_count) : null,
    };
  }
  const hasAnyCount = candidates.some((c) => c.sellCount != null);
  const withDepth = hasAnyCount
    ? candidates.filter((c) => c.sellCount != null && c.sellCount >= minDomesticSellCount)
    : candidates;
  const pool = withDepth.length > 0 ? withDepth : candidates.filter((c) => c.sellCount == null || c.sellCount > 0);
  const chosenPool = pool.length > 0 ? pool : candidates;
  chosenPool.sort((a, b) => a.price - b.price);
  return chosenPool[0];
}

function buildBroadCircuitBreaker(broadIndex, cfg) {
  const ratio = broadIndex?.diffYesterdayRatio != null ? Number(broadIndex.diffYesterdayRatio) : null;
  const threshold = Math.abs(Number(cfg.maxBroadDropPct || 3.0));
  const active = ratio != null && Number.isFinite(ratio) && threshold > 0 && ratio <= -threshold;
  return {
    active,
    ratio,
    threshold,
    broadMarketIndex: broadIndex?.broadMarketIndex ?? null,
    message: active
      ? `CS2 大盘单日下跌 ${ratio.toFixed(2)}%（触发 ≤ -${threshold.toFixed(1)}% 熔断阈值），暂停新增买入推荐`
      : null,
  };
}

function findCalendarLookbackPrice(completeHistory, targetDateStr, maxBackDays = 3) {
  // Find latest valid price on or before targetDateStr, within [targetDateStr - maxBackDays, targetDateStr]
  const minDateStr = addDays(targetDateStr, -maxBackDays);
  for (let i = completeHistory.length - 1; i >= 0; i -= 1) {
    const h = completeHistory[i];
    if (typeof h.rep_price !== 'number' || h.rep_price <= 0) continue;
    if (h.trade_date > targetDateStr) continue;
    if (h.trade_date < minDateStr) break;
    return h.rep_price;
  }
  return null;
}

export function evaluateItem(item, trades = [], strategyInput = {}, todayStr = getBeijingDateStr(), broadIndex = null) {
  return evaluatePortfolio([item], trades, strategyInput, todayStr, broadIndex).items[0];
}

function evaluateItemWithHoldings(item, holdingIndex, cfg, circuitBreaker, today, budget, policy) {
  const since = addDays(today, -90);
  const completeHistory = (item.history || [])
    .filter(h => h.is_complete_day !== 0 && h.trade_date >= since && h.trade_date < today && isDay(h.trade_date))
    .sort((a, b) => a.trade_date.localeCompare(b.trade_date));

  const windowDays = n => {
    const start = addDays(today, -n);
    return completeHistory.filter(h => h.trade_date >= start);
  };
  const last30 = windowDays(30);
  const last14 = windowDays(14);
  const last7 = windowDays(7);
  const last90 = completeHistory;
  const quoteFresh = fresh(item.quote_updated_at, policy.now) && (!policy.updated || policy.updated.has(item.market_hash_name));
  const yesterday = addDays(today, -1);
  const historyFresh = last7.some(h => h.trade_date === yesterday && h.rep_price > 0);

  const prices14 = last14.map((h) => h.rep_price).filter((v) => typeof v === 'number' && v > 0);
  const prices30 = last30.map((h) => h.rep_price).filter((v) => typeof v === 'number' && v > 0);
  const vols30Raw = last30.map((h) => h.volume).filter((v) => typeof v === 'number' && v >= 0);
  const vols7Raw = last7.map((h) => h.volume).filter((v) => typeof v === 'number' && v >= 0);

  const buffPrice = Number(item.buff_price);
  const bestDomestic = selectBestDomesticPlatform(item, cfg.minDomesticSellCount);
  const bestBuyPrice = bestDomestic.price > 0 ? bestDomestic.price : buffPrice;
  const bestBuyPlatform = bestDomestic.platform || 'BUFF';
  const bestBuySellCount = bestDomestic.sellCount;
  const steamAsk = Number(item.steam_ask_price);
  const steamBid = item.steam_bid_price != null && Number(item.steam_bid_price) > 0
    ? Number(item.steam_bid_price)
    : null;

  // 1. 三档折扣（按多平台最优买入价计算，默认为 BUFF）
  const p14Median = percentile(prices14, 0.5);
  const p30Low25 = percentile(prices30, 0.25);
  const instantDiscount = calcDiscount(bestBuyPrice, steamAsk, cfg.steamFeeFactor);
  const normalDiscount = calcDiscount(bestBuyPrice, p14Median, cfg.steamFeeFactor);
  const conservativeDiscount = calcDiscount(bestBuyPrice, p30Low25, cfg.steamFeeFactor);

  // 2. 冷却期价格保持率 & 压力折扣（近 60~90 天）
  const priceByDate = new Map();
  for (const h of last90) {
    if (typeof h.rep_price === 'number' && h.rep_price > 0) {
      priceByDate.set(h.trade_date, h.rep_price);
    }
  }
  const retentionRatios = [];
  for (const h of last90) {
    if (typeof h.rep_price !== 'number' || h.rep_price <= 0) continue;
    const futureDate = addDays(h.trade_date, Math.round(cfg.holdDays));
    const futurePrice = priceByDate.get(futureDate);
    if (typeof futurePrice === 'number' && futurePrice > 0) {
      retentionRatios.push(futurePrice / h.rep_price);
    }
  }
  const hasEnoughRetention = retentionRatios.length >= cfg.minRetentionPairs;
  const retentionR10 = hasEnoughRetention ? percentile(retentionRatios, 0.1) : null;
  const retentionAvg = hasEnoughRetention ? mean(retentionRatios) : null;
  const dropOver5Freq = hasEnoughRetention
    ? retentionRatios.filter((r) => r < 0.95).length / retentionRatios.length
    : null;
  const dropOver10Freq = hasEnoughRetention
    ? retentionRatios.filter((r) => r < 0.90).length / retentionRatios.length
    : null;

  const baseAnchor = p14Median != null ? Math.min(steamAsk, p14Median) : steamAsk;
  const stressPrice = retentionR10 != null ? baseAnchor * Math.min(1, retentionR10) : null;
  const stressDiscount = calcDiscount(bestBuyPrice, stressPrice, cfg.steamFeeFactor);

  // 3. 30天价格分位、CV波动率、下行波动率、最大回撤、近7天/3天跌幅
  let pricePercentile30 = null;
  let cv30Pct = null;
  let maxDrawdown30Pct = null;
  let downsideVol30Pct = null;
  let drop7dPct = null;
  let drop3dPct = null;

  if (prices30.length >= 2) {
    const rank = prices30.reduce((n, p) => n + (p < steamAsk ? 1 : p === steamAsk ? 0.5 : 0), 0);
    pricePercentile30 = 100 * rank / prices30.length;

    const avg30 = mean(prices30);
    const variance = prices30.reduce((s, v) => s + (v - avg30) ** 2, 0) / prices30.length;
    cv30Pct = avg30 > 0 ? (Math.sqrt(variance) / avg30) * 100 : null;

    let peak = prices30[0];
    let maxDd = 0;
    const negReturns = [];
    for (let i = 0; i < prices30.length; i += 1) {
      const p = prices30[i];
      if (p > peak) peak = p;
      const dd = peak > 0 ? ((peak - p) / peak) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
      if (i > 0 && prices30[i - 1] > 0) {
        const ret = (p - prices30[i - 1]) / prices30[i - 1];
        if (ret < 0) negReturns.push(ret);
      }
    }
    maxDrawdown30Pct = maxDd;
    downsideVol30Pct = negReturns.length > 0
      ? Math.sqrt(negReturns.reduce((s, r) => s + r * r, 0) / negReturns.length) * 100
      : 0;

    const latestValid = [...completeHistory].reverse().find((h) => typeof h.rep_price === 'number' && h.rep_price > 0);
    if (latestValid) {
      const p7Ago = findCalendarLookbackPrice(completeHistory, addDays(latestValid.trade_date, -7), 3);
      if (p7Ago != null && p7Ago > 0) {
        drop7dPct = Math.max(0, ((p7Ago - latestValid.rep_price) / p7Ago) * 100);
      }
      const p3Ago = findCalendarLookbackPrice(completeHistory, addDays(latestValid.trade_date, -3), 2);
      if (p3Ago != null && p3Ago > 0) {
        drop3dPct = Math.max(0, ((p3Ago - latestValid.rep_price) / p3Ago) * 100);
      }
    }
  }

  // 4. 流动性双模式：真实历史成交量模式 vs SteamDT K线盘口深度模式（绝不伪造成交量）
  const hasRealVolumeData = vols30Raw.length >= 25 && vols7Raw.length >= 5;
  const steamSellCount = item.steam_sell_count != null ? Number(item.steam_sell_count) : null;
  // Strictly evaluate depth of the actual chosen domestic buy platform (never mask thin depth with another platform's stock)
  const domesticSellCount = bestBuySellCount;
  const isKlineDepthMode = !hasRealVolumeData && item.source === 'steamdt_mcp' && steamSellCount != null;

  const avgVol30 = hasRealVolumeData ? mean(vols30Raw) : null;
  const avgVol7 = hasRealVolumeData ? mean(vols7Raw) : null;
  const activeDays30 = hasRealVolumeData ? vols30Raw.filter((v) => v > 0).length : null;
  const volRatio7to30 = (avgVol7 != null && avgVol30 != null && avgVol30 > 0) ? avgVol7 / avgVol30 : null;
  const conservativeDailyVol = (avgVol7 != null && avgVol30 != null) ? Math.min(avgVol7, avgVol30) : null;

  const top5AskVol = item.top5_ask_volume != null ? Number(item.top5_ask_volume) : null;
  const sellPressureRatio = (top5AskVol != null && conservativeDailyVol != null && conservativeDailyVol > 0)
    ? top5AskVol / conservativeDailyVol
    : null;

  const spreadPct = (steamBid != null && steamAsk > 0)
    ? ((steamAsk - steamBid) / steamAsk) * 100
    : null;
  let spreadGrade = '未知';
  if (spreadPct != null) {
    if (spreadPct <= 5) spreadGrade = '优秀';
    else if (spreadPct <= 10) spreadGrade = '良好';
    else if (spreadPct <= 15) spreadGrade = '谨慎';
    else spreadGrade = '偏高';
  }
  const bidFallbackDiscount = calcDiscount(bestBuyPrice, steamBid, cfg.steamFeeFactor);

  // 5. 保护价可达性（近 30 个完整自然日）
  const minListPrice = ceilToCent(steamAsk / cfg.sellProtectionFactor);
  let reachableDays30 = null;
  let reachableRate30 = null;
  let maxBelowStreak30 = null;
  if (last30.length >= 25) {
    let reach = 0;
    let streak = 0;
    let maxStreak = 0;
    for (const h of last30) {
      const ok = typeof h.rep_price === 'number' && h.rep_price >= minListPrice && (h.volume == null || h.volume > 0);
      if (ok) {
        reach += 1;
        streak = 0;
      } else {
        streak += 1;
        if (streak > maxStreak) maxStreak = streak;
      }
    }
    reachableDays30 = reach;
    reachableRate30 = reach / last30.length;
    maxBelowStreak30 = maxStreak;
  }

  // 6. 同名持仓扣减与建议采购上限
  const holdInfo = holdingIndex.get(item.market_hash_name) || { qty: 0, stagnantQty: 0, maxTradableDaysUnsold: 0 };
  const hasStagnantHolding = holdInfo.stagnantQty > 0;
  let rawQuota = 0;
  if (conservativeDailyVol != null) {
    rawQuota = Math.min(cfg.singleItemHardCap, Math.floor(conservativeDailyVol * cfg.dailyVolShareCap));
  } else if (isKlineDepthMode) {
    // K-line depth mode (no true volume): cap single-item quota conservatively at <= 3
    rawQuota = (steamSellCount >= cfg.minSteamSellCount && (domesticSellCount || 0) >= cfg.minDomesticSellCount)
      ? Math.min(3, cfg.singleItemHardCap)
      : 0;
  }
  const remainingQuota = hasStagnantHolding ? 0 : Math.max(0, rawQuota - holdInfo.qty);
  const budgetQty = cents(bestBuyPrice) > 0 ? Math.floor(budget / cents(bestBuyPrice)) : 0;
  const suggestedQty = Math.max(0, Math.min(remainingQuota, budgetQty));

  // 7. 逐项风控审计
  const checks = [];
  const addCheck = (code, label, passed, detail, severity = 'hard') => {
    checks.push({ code, label, passed, detail, severity });
  };

  const dataInsufficientReasons = [];
  if (!quoteFresh) dataInsufficientReasons.push('本轮未更新或上游报价缺失、超出15分钟');
  if (!historyFresh || drop7dPct == null) dataInsufficientReasons.push('昨日完整价格或7日对照价缺失');
  if (policy.marketError) dataInsufficientReasons.push(policy.marketError);
  if (item.source === 'demo' && !policy.demo) dataInsufficientReasons.push('演示数据不参与个人选品');
  if (item.source === 'steamdt_mcp' && !fresh(item.kline_synced_at, policy.now, 720)) dataInsufficientReasons.push('K线缓存超时或未刷新');
  addCheck('freshness', '行情时效与来源', !dataInsufficientReasons.length, dataInsufficientReasons.join('；') || '行情在有效期内');
  if (prices30.length < 25) dataInsufficientReasons.push(`有效30日价格仅 ${prices30.length} 天（需≥25天）`);
  if (!hasRealVolumeData && !isKlineDepthMode) dataInsufficientReasons.push('缺少足够30日真实成交量数据');
  if (!hasEnoughRetention) dataInsufficientReasons.push(`冷却期保持率有效样本仅 ${retentionRatios.length} 对（需≥${cfg.minRetentionPairs}对）`);

  addCheck(
    'instant_discount',
    `即时折扣（${bestBuyPlatform}）`,
    instantDiscount != null && instantDiscount < cfg.maxInstantDiscount,
    instantDiscount != null ? `${(instantDiscount * 10).toFixed(2)}折（买入¥${bestBuyPrice.toFixed(2)}，阈值 < ${(cfg.maxInstantDiscount * 10).toFixed(2)}折）` : '无法计算'
  );
  addCheck(
    'normal_discount',
    '14日常态折扣',
    normalDiscount != null && normalDiscount <= cfg.maxNormalDiscount,
    normalDiscount != null ? `${(normalDiscount * 10).toFixed(2)}折（P14=¥${p14Median.toFixed(2)}，阈值 ≤ ${(cfg.maxNormalDiscount * 10).toFixed(2)}折）` : '数据不足'
  );
  addCheck(
    'conservative_discount',
    '30日保守折扣(25%分位)',
    conservativeDiscount != null && conservativeDiscount <= cfg.maxConservativeDiscount,
    conservativeDiscount != null ? `${(conservativeDiscount * 10).toFixed(2)}折（P25=¥${p30Low25.toFixed(2)}，阈值 ≤ ${(cfg.maxConservativeDiscount * 10).toFixed(2)}折）` : '数据不足'
  );
  addCheck(
    'stress_discount',
    `${cfg.holdDays}日冷却压力折扣`,
    stressDiscount != null && stressDiscount <= cfg.maxStressDiscount,
    stressDiscount != null
      ? `${(stressDiscount * 10).toFixed(2)}折（R10=${(retentionR10 * 100).toFixed(1)}%，样本${retentionRatios.length}对，阈值 ≤ ${(cfg.maxStressDiscount * 10).toFixed(2)}折）`
      : `样本不足（${retentionRatios.length}/${cfg.minRetentionPairs}对）`
  );

  if (hasRealVolumeData) {
    addCheck(
      'real_volume',
      '真实成交量与连续性',
      avgVol7 >= cfg.minAvgVol7 &&
        avgVol30 >= cfg.minAvgVol30 &&
        activeDays30 >= cfg.minActiveDays30 &&
        volRatio7to30 >= cfg.minVolRatio7to30,
      `7日均${avgVol7.toFixed(1)} / 30日均${avgVol30.toFixed(1)} / 活跃${activeDays30}天 / 量比${volRatio7to30?.toFixed(2) ?? '无成交'}`
    );
  } else if (isKlineDepthMode) {
    addCheck(
      'kline_depth',
      `盘口在售深度（${bestBuyPlatform} + Steam）`,
      steamSellCount >= cfg.minSteamSellCount && (domesticSellCount || 0) >= cfg.minDomesticSellCount,
      `Steam 在售 ${steamSellCount} 件（≥${cfg.minSteamSellCount}），${bestBuyPlatform} 在售 ${domesticSellCount ?? 0} 件（≥${cfg.minDomesticSellCount}）`
    );
    addCheck(
      'kline_volume_notice',
      '真实成交量边界提示',
      false,
      '仅有挂单深度，没有真实成交量，仅观察，不发买入提醒',
      'soft'
    );
  } else {
    addCheck('real_volume', '真实成交量与连续性', false, '真实成交量数据不足');
  }

  addCheck(
    'price_percentile',
    '30日价格分位（防高位接盘）',
    pricePercentile30 != null && pricePercentile30 <= cfg.maxPricePercentile30,
    pricePercentile30 != null ? `${pricePercentile30.toFixed(1)}%（阈值 ≤ ${cfg.maxPricePercentile30}%，不因低折扣放宽）` : '数据不足'
  );
  addCheck(
    'drawdown_drop',
    '回撤与短期急跌风控',
    maxDrawdown30Pct != null && maxDrawdown30Pct <= cfg.maxDrawdown30 && (drop7dPct == null || drop7dPct <= cfg.maxDrop7d),
    maxDrawdown30Pct != null
      ? `30日最大回撤 ${maxDrawdown30Pct.toFixed(1)}%（≤${cfg.maxDrawdown30}%），7日跌幅 ${(drop7dPct ?? 0).toFixed(1)}%（≤${cfg.maxDrop7d}%）`
      : '数据不足'
  );
  addCheck(
    'sell_pressure',
    '前5档卖压比',
    sellPressureRatio != null && sellPressureRatio <= cfg.maxSellPressureRatio,
    sellPressureRatio != null
      ? `${sellPressureRatio.toFixed(2)}x（前5档${top5AskVol} / 保守日销${conservativeDailyVol.toFixed(1)}，阈值 ≤ ${cfg.maxSellPressureRatio}x）`
      : '未提供前5档挂单量（标记提示）',
    sellPressureRatio == null ? 'soft' : 'hard'
  );
  addCheck(
    'bid_ask_spread',
    'Steam 买卖价差',
    spreadPct != null && spreadPct >= 0 && spreadPct <= cfg.maxSpreadPct,
    spreadPct != null
      ? `${spreadPct.toFixed(1)}%（${spreadGrade}，求购价¥${steamBid.toFixed(2)}，阈值 ≤ ${cfg.maxSpreadPct}%）`
      : '缺少 Steam 求购价（标为未知，不冒充）',
    spreadPct == null ? 'soft' : 'hard'
  );
  addCheck(
    'holding_guard',
    '同名持仓与14天积压保护',
    !hasStagnantHolding && remainingQuota >= 1,
    hasStagnantHolding
      ? `已有 ${holdInfo.stagnantQty} 件可售超 ${cfg.stagnantHoldDays} 天未售，暂停加仓`
      : `当前未售 ${holdInfo.qty} 件，剩余可买额度 ${remainingQuota} 件（上限 ${rawQuota} 件）`
  );
  addCheck(
    'protection_reach',
    `保护价可达性（÷${cfg.sellProtectionFactor} = ¥${minListPrice?.toFixed(2) ?? '-'}）`,
    reachableRate30 != null && reachableRate30 >= cfg.minProtectionReachRate,
    reachableRate30 != null
      ? `近30日有 ${reachableDays30} 天达到（${(reachableRate30 * 100).toFixed(0)}%），最长连续未达 ${maxBelowStreak30} 天`
      : '数据不足',
    'soft'
  );
  if (circuitBreaker?.active) {
    addCheck(
      'broad_market_guard',
      'CS2 大盘暴跌熔断',
      false,
      circuitBreaker.message,
      'hard'
    );
  }

  const hardFailures = checks.filter((c) => c.severity === 'hard' && !c.passed);
  const softWarnings = checks.filter((c) => c.severity === 'soft' && !c.passed);

  let decision = 'recommended';
  if (dataInsufficientReasons.length > 0) {
    decision = 'insufficient_data';
  } else if (hardFailures.length > 0) {
    decision = 'rejected';
  } else if (softWarnings.length > 0) {
    decision = 'watch';
  }

  // 8. 老策略对照
  let legacyMaxPct = cfg.maxPricePercentile30;
  if (instantDiscount != null && instantDiscount < 0.72) legacyMaxPct = 88;
  else if (instantDiscount != null && instantDiscount < 0.745) legacyMaxPct = 85;
  const candVol = item.candidate_daily_volume != null ? Number(item.candidate_daily_volume) : (avgVol30 ?? (steamSellCount ? 25 : 0));
  const legacySellPressureOk = top5AskVol == null || (candVol > 0 && top5AskVol / candVol <= cfg.maxSellPressureRatio);
  const legacyWouldBuy = Boolean(
    instantDiscount != null &&
    instantDiscount < cfg.maxInstantDiscount &&
    (pricePercentile30 == null || pricePercentile30 <= legacyMaxPct) &&
    (cv30Pct == null || cv30Pct <= cfg.maxCv30) &&
    legacySellPressureOk &&
    candVol >= 20
  );

  const worstDiscount = (conservativeDiscount != null && stressDiscount != null)
    ? Math.max(conservativeDiscount, stressDiscount)
    : (conservativeDiscount ?? instantDiscount ?? 9.99);

  // The instant threshold is strict; the other three are inclusive. Round down in cents.
  const limitCents = Math.min(
    Math.ceil(steamAsk / cfg.steamFeeFactor * cfg.maxInstantDiscount * 100 - 1e-8) - 1,
    ...[[p14Median, cfg.maxNormalDiscount], [p30Low25, cfg.maxConservativeDiscount], [stressPrice, cfg.maxStressDiscount]]
      .map(([p, d]) => Math.floor(p / cfg.steamFeeFactor * d * 100 + 1e-8))
  );
  const maxAcceptableBuyPrice = limitCents > 0 ? limitCents / 100 : null;

  return {
    id: item.id,
    market_hash_name: item.market_hash_name,
    display_name: item.display_name,
    category: item.category,
    source: item.source,
    quote_updated_at: item.quote_updated_at,
    quoteFresh, historyFresh,
    observedAt: item.observed_at,
    kline_synced_at: item.kline_synced_at || null,
    notes: item.notes,
    links: buildMarketLinks(item, bestBuyPlatform),
    prices: {
      buff: round(buffPrice, 2),
      bestBuyPlatform,
      bestBuy: round(bestBuyPrice, 2),
      youpin: round(item.youpin_price, 2),
      c5: round(item.c5_price, 2),
      steamAsk: round(steamAsk, 2),
      steamBid: round(steamBid, 2),
      p14Median: round(p14Median, 2),
      p30Low25: round(p30Low25, 2),
      stressPrice: round(stressPrice, 2),
      minListPrice: round(minListPrice, 2),
      maxAcceptableBuyPrice,
    },
    discounts: {
      instant: round(instantDiscount, 4),
      normal: round(normalDiscount, 4),
      conservative: round(conservativeDiscount, 4),
      stress: round(stressDiscount, 4),
      worst: round(worstDiscount, 4),
      bidFallback: round(bidFallbackDiscount, 4),
    },
    risk: {
      retentionPairs: retentionRatios.length,
      retentionAvg: round(retentionAvg, 4),
      retentionR10: round(retentionR10, 4),
      dropOver5Freq: round(dropOver5Freq, 4),
      dropOver10Freq: round(dropOver10Freq, 4),
      pricePercentile30: round(pricePercentile30, 1),
      cv30Pct: round(cv30Pct, 2),
      downsideVol30Pct: round(downsideVol30Pct, 2),
      maxDrawdown30Pct: round(maxDrawdown30Pct, 2),
      drop7dPct: round(drop7dPct, 2),
      drop3dPct: round(drop3dPct, 2),
      reachableDays30,
      reachableRate30: round(reachableRate30, 4),
      maxBelowStreak30,
    },
    liquidity: {
      mode: hasRealVolumeData ? 'true_volume' : (isKlineDepthMode ? 'kline_depth' : 'insufficient'),
      historyDays: completeHistory.length,
      candidateDailyVol: item.candidate_daily_volume,
      avgVol7: round(avgVol7, 1),
      avgVol30: round(avgVol30, 1),
      activeDays30,
      volRatio7to30: round(volRatio7to30, 2),
      conservativeDailyVol: round(conservativeDailyVol, 1),
      steamSellCount,
      domesticSellCount,
      buffSellCount: item.buff_sell_count ?? null,
      youpinSellCount: item.youpin_sell_count ?? null,
      c5SellCount: item.c5_sell_count ?? null,
      top5AskVol,
      sellPressureRatio: round(sellPressureRatio, 2),
      spreadPct: round(spreadPct, 2),
      spreadGrade,
    },
    position: {
      holdingQty: holdInfo.qty,
      stagnantQty: holdInfo.stagnantQty,
      rawQuota,
      remainingQuota,
      suggestedQty: decision === 'recommended' ? suggestedQty : 0,
    },
    decision,
    legacyWouldBuy,
    trapCaught: legacyWouldBuy && decision !== 'recommended' && decision !== 'watch',
    dataInsufficientReasons,
    hardFailures: hardFailures.map((c) => `${c.label}: ${c.detail}`),
    softWarnings: softWarnings.map((c) => `${c.label}: ${c.detail}`),
    checks,
    series60: completeHistory.slice(-60).map((h) => ({
      date: h.trade_date,
      price: h.rep_price,
      volume: h.volume,
    })),
  };
}

export function evaluatePortfolio(itemsWithHistory, trades = [], strategyInput = {}, todayStr = getBeijingDateStr(), broadIndex = null, policy = {}) {
  const cfg = { ...DEFAULT_STRATEGY, ...strategyInput };
  const holdingIndex = buildHoldingIndex(trades, todayStr, cfg.stagnantHoldDays);
  const marketCircuitBreaker = buildBroadCircuitBreaker(broadIndex, cfg);
  const budget = availableBudget(cfg, trades, todayStr);
  const evaluated = itemsWithHistory.map(item => evaluateItemWithHoldings(item, holdingIndex, cfg, marketCircuitBreaker, todayStr, budget.available, policy));

  if (policy.profit) for (const item of evaluated) evaluateProfit(item, cfg, policy.profit);
  const decisionRank = { recommended: 0, watch: 1, insufficient_data: 2, rejected: 3 };
  evaluated.sort((a, b) => {
    const rDiff = decisionRank[a.decision] - decisionRank[b.decision];
    if (rDiff !== 0) return rDiff;
    if (policy.profit) {
      const delta = (b.profit.stress?.roi ?? -Infinity) - (a.profit.stress?.roi ?? -Infinity);
      if (delta) return delta;
    }
    const wDiff = (a.discounts.worst ?? 9) - (b.discounts.worst ?? 9);
    if (Math.abs(wDiff) > 0.002) return wDiff;
    const reachDiff = (b.risk.reachableRate30 ?? -1) - (a.risk.reachableRate30 ?? -1);
    if (Math.abs(reachDiff) > 0.01) return reachDiff;
    return (a.position.holdingQty ?? 0) - (b.position.holdingQty ?? 0);
  });

  let left = budget.available;
  // Don't recommend buying extra wallet balance solely to hit a discount.
  let gap = policy.profit || policy.goalGap == null ? Infinity : cents(policy.goalGap);
  const qualified = [];
  for (const item of evaluated) {
    if (item.decision !== 'recommended') continue;
    const unit = cents(item.profit?.cost ?? item.prices.bestBuy);
    const net = Math.ceil(item.prices.steamAsk * 100 / cfg.steamFeeFactor - 1e-8);
    const qty = unit > 0 && net > 0 ? Math.min(item.position.suggestedQty, Math.floor(left / unit), Math.floor(gap / net)) : 0;
    item.position.suggestedQty = qty;
    if (!qty) {
      item.decision = 'watch';
      item.softWarnings.push(gap < net ? '预计余额超过购游缺口，不建议多囤' : '组合可用预算不足');
      continue;
    }
    left -= unit * qty;
    gap -= net * qty;
    qualified.push(item);
  }
  return {
    strategy: cfg,
    mode: policy.profit ? 'profit' : 'savings',
    today: todayStr,
    marketCircuitBreaker,
    marketError: policy.marketError || null,
    budget: { available: budget.available / 100, allocated: (budget.available - left) / 100, exposure: budget.exposure / 100, spentToday: budget.spentToday / 100 },
    summary: {
      totalItems: evaluated.length,
      recommendedCount: evaluated.filter((e) => e.decision === 'recommended').length,
      watchCount: evaluated.filter((e) => e.decision === 'watch').length,
      insufficientCount: evaluated.filter((e) => e.decision === 'insufficient_data').length,
      rejectedCount: evaluated.filter((e) => e.decision === 'rejected').length,
      trapsCaughtCount: evaluated.filter((e) => e.trapCaught).length,
      bestWorstDiscount: qualified.length > 0 ? qualified[0].discounts.worst : null,
      bestItemName: qualified.length > 0 ? qualified[0].display_name : null,
    },
    items: evaluated,
  };
}

/**
 * 路线 A 人机协同待办队列：
 * 1) buyCandidates: 量化通过、待人工拍板下单的候选
 * 2) sellReminders: 冷却已到期可上架、或已超14天积压需复核的持仓
 */
export function buildActionQueue(portfolio, trades = [], strategyInput = {}, todayStr = getBeijingDateStr()) {
  const cfg = { ...DEFAULT_STRATEGY, ...strategyInput };
  const itemByHash = new Map((portfolio.items || []).map((it) => [it.market_hash_name, it]));

  const buyCandidates = (portfolio.items || [])
    .filter(it => it.decision === 'recommended' && it.position.suggestedQty > 0)
    .slice(0, 8)
    .map((it) => ({
      market_hash_name: it.market_hash_name,
      display_name: it.display_name,
      decision: it.decision,
      bestBuyPlatform: it.prices.bestBuyPlatform,
      bestBuyPrice: it.prices.bestBuy,
      steamAsk: it.prices.steamAsk,
      maxAcceptableBuyPrice: it.prices.maxAcceptableBuyPrice,
      minListPrice: it.prices.minListPrice,
      instantDiscount: it.discounts.instant,
      worstDiscount: it.discounts.worst,
      profit: it.profit?.stress,
      suggestedQty: it.position.suggestedQty,
      liquidityMode: it.liquidity.mode,
      links: it.links,
    }));

  const sellReminders = [];
  for (const t of trades || []) {
    if (t.status === 'sold') continue;
    const elapsed = t.tradable_at ? daysBetween(t.tradable_at, todayStr) : -999;
    const live = itemByHash.get(t.market_hash_name);
    const curSteamAsk = live?.quoteFresh ? live.prices.steamAsk : null;
    const minListPrice = ceilToCent(Number(t.buy_ref_steam_price) / cfg.sellProtectionFactor);
    const belowProtection = curSteamAsk != null && minListPrice != null && curSteamAsk < minListPrice;
    const suggestedListPrice = curSteamAsk != null
      ? (belowProtection ? minListPrice : round(Math.max(minListPrice, curSteamAsk - 0.01), 2))
      : minListPrice;

    if ((t.status === 'cooldown' || t.status === 'ready') && elapsed >= 0) {
      sellReminders.push({
        tradeId: t.id,
        type: 'ready_to_list',
        batch_name: t.batch_name,
        market_hash_name: t.market_hash_name,
        display_name: t.display_name,
        quantity: t.quantity,
        tradable_at: t.tradable_at,
        daysSinceTradable: elapsed,
        currentSteamAsk: curSteamAsk,
        minListPrice,
        suggestedListPrice,
        belowProtection,
        steamUrl: `https://steamcommunity.com/market/listings/730/${encodeURIComponent(t.market_hash_name)}`,
        actionHint: belowProtection
          ? `当前市价 ¥${curSteamAsk.toFixed(2)} 低于保护价 ¥${minListPrice.toFixed(2)}，按规则建议暂缓上架`
          : (curSteamAsk != null
            ? `已过冷却 ${elapsed} 天，建议去 Steam 按 ¥${suggestedListPrice.toFixed(2)} 挂卖`
            : `已过冷却 ${elapsed} 天，请核对 Steam 实时价后不低于 ¥${minListPrice.toFixed(2)} 挂卖`),
      });
    } else if (t.status === 'listed' && elapsed >= cfg.stagnantHoldDays) {
      sellReminders.push({
        tradeId: t.id,
        type: 'stagnant_warning',
        batch_name: t.batch_name,
        market_hash_name: t.market_hash_name,
        display_name: t.display_name,
        quantity: t.quantity,
        tradable_at: t.tradable_at,
        daysSinceTradable: elapsed,
        currentSteamAsk: curSteamAsk,
        minListPrice,
        suggestedListPrice,
        belowProtection,
        steamUrl: `https://steamcommunity.com/market/listings/730/${encodeURIComponent(t.market_hash_name)}`,
        actionHint: `可售后已挂 ${elapsed} 天未售（已自动暂停同名加仓），请人工评估是否微调挂价`,
      });
    }
  }

  const modes = new Map(trades.map(t => [t.id, t.mode || 'savings']));
  for (const reminder of sellReminders) reminder.mode = modes.get(reminder.tradeId);
  return { buyCandidates, sellReminders };
}

export function summarizeLedger(trades = [], todayStr = getBeijingDateStr()) {
  const byBatch = new Map();

  function emptyBucket(name) {
    return {
      batchName: name,
      tradeCount: 0,
      totalQty: 0,
      totalCostCny: 0,
      soldCostCny: 0,
      estimatedCostCny: 0,
      soldVerifiedProceedsCny: 0,
      soldEstimatedProceedsCny: 0,
      cooldownCostCny: 0,
      readyOrListedCostCny: 0,
      unsoldCostCny: 0,
      eligible14dCostCny: 0,
      stagnant14dCostCny: 0,
      eligible30dCostCny: 0,
      stagnant30dCostCny: 0,
      deviations: [],
    };
  }

  const overall = emptyBucket('ALL');

  const applyTo = (bucket, t) => {
    const qty = Number(t.quantity || 1);
    const cost = Number(t.unit_buy_cost) * qty;
    bucket.tradeCount += 1;
    bucket.totalQty += qty;
    bucket.totalCostCny += cost;

    const elapsedTradable = t.tradable_at ? daysBetween(t.tradable_at, todayStr) : -1;
    if (elapsedTradable >= 14) bucket.eligible14dCostCny += cost;
    if (elapsedTradable >= 30) bucket.eligible30dCostCny += cost;

    if (t.status === 'sold') {
      const net = Number(t.actual_net_proceeds_cny || 0);
      if (t.is_estimated_proceeds || !(net > 0)) {
        bucket.soldEstimatedProceedsCny += net;
        bucket.estimatedCostCny += cost;
        return;
      }
      bucket.soldCostCny += cost;
      bucket.soldVerifiedProceedsCny += net;
      if (net > 0 && t.estimated_discount > 0) {
        bucket.deviations.push((cost / net) - Number(t.estimated_discount));
      }
    } else {
      bucket.unsoldCostCny += cost;
      if (t.status === 'cooldown') bucket.cooldownCostCny += cost;
      else bucket.readyOrListedCostCny += cost;
      if (elapsedTradable >= 14) bucket.stagnant14dCostCny += cost;
      if (elapsedTradable >= 30) bucket.stagnant30dCostCny += cost;
    }
  };

  for (const t of trades) {
    applyTo(overall, t);
    const bname = t.batch_name || '未分组';
    let b = byBatch.get(bname);
    if (!b) {
      b = emptyBucket(bname);
      byBatch.set(bname, b);
    }
    applyTo(b, t);
  }

  const finalize = (b) => {
    const totalSoldProceeds = b.soldVerifiedProceedsCny;
    const actualWeightedDiscount = totalSoldProceeds > 0 ? b.soldCostCny / totalSoldProceeds : null;
    const savedCny = totalSoldProceeds > 0 ? totalSoldProceeds - b.soldCostCny : 0;
    return {
      batchName: b.batchName,
      tradeCount: b.tradeCount,
      totalQty: b.totalQty,
      totalCostCny: round(b.totalCostCny, 2),
      soldCostCny: round(b.soldCostCny, 2),
      soldProceedsCny: round(totalSoldProceeds, 2),
      verifiedProceedsCny: round(b.soldVerifiedProceedsCny, 2),
      estimatedProceedsCny: round(b.soldEstimatedProceedsCny, 2),
      estimatedCostCny: round(b.estimatedCostCny, 2),
      actualWeightedDiscount: round(actualWeightedDiscount, 4),
      savedCny: round(savedCny, 2),
      medianDeviation: round(percentile(b.deviations, 0.5), 4),
      unsoldCostCny: round(b.unsoldCostCny, 2),
      unsoldRatioPct: b.totalCostCny > 0 ? round((b.unsoldCostCny / b.totalCostCny) * 100, 1) : 0,
      cooldownCostCny: round(b.cooldownCostCny, 2),
      readyOrListedCostCny: round(b.readyOrListedCostCny, 2),
      stagnant14dCostCny: round(b.stagnant14dCostCny, 2),
      stagnant14dRatioPct: b.eligible14dCostCny > 0 ? round((b.stagnant14dCostCny / b.eligible14dCostCny) * 100, 1) : null,
      stagnant30dCostCny: round(b.stagnant30dCostCny, 2),
      stagnant30dRatioPct: b.eligible30dCostCny > 0 ? round((b.stagnant30dCostCny / b.eligible30dCostCny) * 100, 1) : null,
    };
  };

  return {
    today: todayStr,
    overall: finalize(overall),
    batches: [...byBatch.values()].map(finalize),
  };
}
