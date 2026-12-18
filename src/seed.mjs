import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, upsertItem, upsertHistoryRows, createTrade, addDays } from './db.mjs';

// Deterministic PRNG so offline demo data is reproducible and testable
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildDailySeries({ endDate, days, seed, generator }) {
  const rand = mulberry32(seed);
  const rows = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const trade_date = addDays(endDate, -i);
    const dayIndex = days - 1 - i; // 0 .. days-1
    const point = generator({ dayIndex, daysLeft: i, rand });
    rows.push({
      trade_date,
      rep_price: point.price == null ? null : Number(point.price.toFixed(2)),
      volume: point.volume == null ? null : Math.max(0, Math.round(point.volume)),
      source: 'demo',
      is_complete_day: 1,
    });
  }
  return rows;
}

export function seedDemoData(db, { reset = false, referenceDate = '2026-12-17' } = {}) {
  const existingCount = db.prepare('SELECT COUNT(*) AS c FROM items').get().c;
  if (existingCount > 0 && !reset) {
    return { seeded: false, items: existingCount };
  }
  if (reset) {
    db.exec('DELETE FROM daily_history; DELETE FROM items; DELETE FROM trades;');
  }

  const demoSpecs = [
    // 1. 顶级稳健主力：三档折扣极稳，高成交连续性，高保护价可达率，小价差
    {
      item: {
        market_hash_name: 'AK-47 | Redline (Field-Tested)',
        display_name: 'AK-47 | 红线 (久经沙场)',
        category: '步枪',
        source: 'demo',
        buff_price: 118.5,
        steam_ask_price: 184.0,
        steam_bid_price: 177.5,
        top5_ask_volume: 165,
        candidate_daily_volume: 420,
        notes: '【演示·优质主力】高流动性硬通货，近60日价格横盘稳健，折扣可兑现度极高。',
      },
      days: 75,
      seed: 101,
      generator: ({ dayIndex, rand }) => ({
        price: 183.5 + Math.sin(dayIndex / 6) * 2.1 + (rand() - 0.5) * 3.0,
        volume: 380 + rand() * 110,
      }),
    },
    // 2. 优质次选：比红线即时折扣稍好一点，但波动略大一点，用来展示综合排序
    {
      item: {
        market_hash_name: 'M4A4 | The Emperor (Field-Tested)',
        display_name: 'M4A4 | 皇帝 (久经沙场)',
        category: '步枪',
        source: 'demo',
        buff_price: 74.0,
        steam_ask_price: 116.0,
        steam_bid_price: 110.2,
        top5_ask_volume: 92,
        candidate_daily_volume: 110,
        notes: '【演示·稳健优选】三档折扣均优于门槛，买单承接良好，保护价可达率高。',
      },
      days: 75,
      seed: 102,
      generator: ({ dayIndex, rand }) => ({
        price: 115.2 + Math.cos(dayIndex / 8) * 2.0 + (rand() - 0.5) * 2.4,
        volume: 85 + rand() * 45,
      }),
    },
    // 3. 稳健低单价走量款
    {
      item: {
        market_hash_name: 'USP-S | Cortex (Minimal Wear)',
        display_name: 'USP 消音版 | 脑洞大开 (略有磨损)',
        category: '手枪',
        source: 'demo',
        buff_price: 25.8,
        steam_ask_price: 40.0,
        steam_bid_price: 38.2,
        top5_ask_volume: 140,
        candidate_daily_volume: 210,
        notes: '【演示·小额稳健】适合控制单件资金占用，成交连续且保护价易于达成。',
      },
      days: 75,
      seed: 103,
      generator: ({ dayIndex, rand }) => ({
        price: 39.8 + Math.sin(dayIndex / 7) * 0.7 + (rand() - 0.5) * 0.9,
        volume: 175 + rand() * 70,
      }),
    },
    // 4. 经典陷阱①：Steam 短时虚高拉升（即时 7.05 折极诱人，但常态 7.98 折、保守 8.38 折，老策略会放宽分位抢买！）
    {
      item: {
        market_hash_name: 'AWP | Wildfire (Field-Tested)',
        display_name: 'AWP | 野火 (久经沙场)',
        category: '狙击枪',
        source: 'demo',
        buff_price: 196.0,
        steam_ask_price: 320.0,
        steam_bid_price: 288.0,
        top5_ask_volume: 55,
        candidate_daily_volume: 52,
        notes: '【演示·短时拉升陷阱】Steam 刚拉到 320 元看似 7.04 折，但常态仅 ~283 元，买完极易被 1.02 保护价锁死！',
      },
      days: 75,
      seed: 104,
      generator: ({ daysLeft, rand }) => {
        const spike = daysLeft === 0 ? 33.0 : (daysLeft === 1 ? 18.0 : 0);
        return {
          price: 281.0 + spike + (rand() - 0.5) * 14.0,
          volume: 42 + rand() * 18,
        };
      },
    },
    // 5. 经典陷阱②：单日刷量爆仓（30天均量看似 95 件，实则平日仅 8 件 + 某天异常爆量 2600 件！）
    {
      item: {
        market_hash_name: 'Desert Eagle | Ocean Drive (Minimal Wear)',
        display_name: '沙漠之鹰 | 纵横波涛 (略有磨损)',
        category: '手枪',
        source: 'demo',
        buff_price: 132.0,
        steam_ask_price: 205.0,
        steam_bid_price: 192.0,
        top5_ask_volume: 42,
        candidate_daily_volume: 95,
        notes: '【演示·单日刷量陷阱】候选源日均销量虚高，真实最近 7 天日均不足 10 件，极易滞销。',
      },
      days: 75,
      seed: 105,
      generator: ({ daysLeft, rand }) => ({
        price: 204.0 + (rand() - 0.5) * 4.5,
        volume: daysLeft === 18 ? 2600 : (6 + rand() * 6),
      }),
    },
    // 6. 经典陷阱③：大买卖价差 + 高卖压堆积
    {
      item: {
        market_hash_name: 'StatTrak™ Glock-18 | Vogue (Factory New)',
        display_name: 'StatTrak™ 格洛克 18 型 | 摩登时代 (崭新出厂)',
        category: '手枪',
        source: 'demo',
        buff_price: 63.0,
        steam_ask_price: 99.0,
        steam_bid_price: 76.5,
        top5_ask_volume: 138,
        candidate_daily_volume: 40,
        notes: '【演示·高价差高卖压陷阱】卖一 99 元但求购仅 76.5 元（价差 22.7%），且前5档卖单严重堆积。',
      },
      days: 75,
      seed: 106,
      generator: ({ rand }) => ({
        price: 98.2 + (rand() - 0.5) * 3.0,
        volume: 28 + rand() * 14,
      }),
    },
    // 7. 经典陷阱④：持续阴跌 / 冷却期后价格保持率崩溃
    {
      item: {
        market_hash_name: 'M4A1-S | Decimator (Minimal Wear)',
        display_name: 'M4A1 消音型 | 毁灭者 2000 (略有磨损)',
        category: '步枪',
        source: 'demo',
        buff_price: 90.0,
        steam_ask_price: 140.0,
        steam_bid_price: 133.0,
        top5_ask_volume: 70,
        candidate_daily_volume: 65,
        notes: '【演示·阴跌回撤陷阱】近30天持续阴跌且最大回撤超标，冷却7天后大概率跌破保守折扣线。',
      },
      days: 75,
      seed: 107,
      generator: ({ dayIndex, rand }) => {
        // Gentle peak then steady decline in last 30 days
        const decline = dayIndex > 40 ? (dayIndex - 40) * 0.95 : 0;
        return {
          price: 173.0 - decline + (rand() - 0.5) * 3.5,
          volume: 55 + rand() * 20,
        };
      },
    },
    // 8. 经典陷阱⑤：同名库存已超 14 天未售（触发暂停加仓保护！）
    {
      item: {
        market_hash_name: 'AWP | Atheris (Minimal Wear)',
        display_name: 'AWP | 树蝰 (略有磨损)',
        category: '狙击枪',
        source: 'demo',
        buff_price: 30.2,
        steam_ask_price: 47.0,
        steam_bid_price: 45.1,
        top5_ask_volume: 110,
        candidate_daily_volume: 160,
        notes: '【演示·同名积压保护】本身指标合格，但台账中已有可售后超 14 天未售库存，触发暂停加仓。',
      },
      days: 75,
      seed: 108,
      generator: ({ dayIndex, rand }) => ({
        price: 46.8 + Math.sin(dayIndex / 6) * 0.8 + (rand() - 0.5) * 1.0,
        volume: 130 + rand() * 45,
      }),
    },
    // 9. 经典陷阱⑥：历史样本不足（仅 18 天数据，压力测试标为样本不足，不瞎排！）
    {
      item: {
        market_hash_name: 'AK-47 | Crossfade (Factory New)',
        display_name: 'AK-47 | 渐层交错 (崭新出厂)',
        category: '步枪',
        source: 'demo',
        buff_price: 52.0,
        steam_ask_price: 82.0,
        steam_bid_price: 78.0,
        top5_ask_volume: 45,
        candidate_daily_volume: 60,
        notes: '【演示·样本不足】新品或刚导入品种仅 18 天行情，系统拒绝硬算 60 天压力保持率，诚实标记待补数据。',
      },
      days: 18,
      seed: 109,
      generator: ({ rand }) => ({
        price: 81.5 + (rand() - 0.5) * 2.0,
        volume: 48 + rand() * 15,
      }),
    },
    // 10. 缺少求购价的合法合格品（验证缺失买单不造假，标为未知）
    {
      item: {
        market_hash_name: 'P250 | See Ya Later (Field-Tested)',
        display_name: 'P250 | 生化警示 (久经沙场)',
        category: '手枪',
        source: 'demo',
        buff_price: 21.6,
        steam_ask_price: 33.8,
        steam_bid_price: null,
        top5_ask_volume: 68,
        candidate_daily_volume: 75,
        notes: '【演示·买单缺失透明标注】未提供求购价时标为未知，不用卖一价冒充买一价。',
      },
      days: 75,
      seed: 110,
      generator: ({ dayIndex, rand }) => ({
        price: 33.7 + Math.cos(dayIndex / 9) * 0.5 + (rand() - 0.5) * 0.8,
        volume: 60 + rand() * 25,
      }),
    },
  ];

  for (const spec of demoSpecs) {
    const saved = upsertItem(db, { ...spec.item, quote_updated_at: `${referenceDate}T16:00:00Z` });
    const rows = buildDailySeries({
      endDate: referenceDate,
      days: spec.days,
      seed: spec.seed,
      generator: spec.generator,
    });
    upsertHistoryRows(db, saved.id, rows);
  }

  // Seed realistic batch ledger trades (including sold, listed, cooldown, and one 14d+ stagnant item)
  const demoTrades = [
    {
      batch_name: '2026-11-B1',
      market_hash_name: 'AK-47 | Redline (Field-Tested)',
      display_name: 'AK-47 | 红线 (久经沙场)',
      quantity: 3,
      unit_buy_cost: 117.0,
      buy_ref_steam_price: 182.0,
      bought_at: '2026-11-18',
      tradable_at: '2026-11-25',
      status: 'sold',
      listed_price_cny: 183.0,
      sold_at: '2026-11-27',
      actual_net_proceeds_cny: 477.4, // ~0.735 折
      is_estimated_proceeds: 0,
      note: '2天售完，实卖折扣优于预估',
    },
    {
      batch_name: '2026-11-B1',
      market_hash_name: 'M4A4 | The Emperor (Field-Tested)',
      display_name: 'M4A4 | 皇帝 (久经沙场)',
      quantity: 2,
      unit_buy_cost: 73.5,
      buy_ref_steam_price: 115.0,
      bought_at: '2026-11-18',
      tradable_at: '2026-11-25',
      status: 'sold',
      listed_price_cny: 114.5,
      sold_at: '2026-11-29',
      actual_net_proceeds_cny: 198.2, // ~0.742 折
      is_estimated_proceeds: 0,
      note: '正常周转售出',
    },
    {
      batch_name: '2026-11-B1',
      market_hash_name: 'AWP | Atheris (Minimal Wear)',
      display_name: 'AWP | 树蝰 (略有磨损)',
      quantity: 2,
      unit_buy_cost: 30.8,
      buy_ref_steam_price: 48.5,
      bought_at: '2026-11-20',
      tradable_at: '2026-11-27',
      status: 'listed',
      listed_price_cny: 47.6,
      sold_at: null,
      actual_net_proceeds_cny: null,
      is_estimated_proceeds: 0,
      note: '可售已超14天未成交，触发系统同名暂停加仓保护',
    },
    {
      batch_name: '2026-12-B1',
      market_hash_name: 'USP-S | Cortex (Minimal Wear)',
      display_name: 'USP 消音版 | 脑洞大开 (略有磨损)',
      quantity: 4,
      unit_buy_cost: 25.5,
      buy_ref_steam_price: 39.8,
      bought_at: '2026-12-03',
      tradable_at: '2026-12-10',
      status: 'sold',
      listed_price_cny: 39.6,
      sold_at: '2026-12-12',
      actual_net_proceeds_cny: 137.4,
      is_estimated_proceeds: 0,
      note: '走量稳定',
    },
    {
      batch_name: '2026-12-B1',
      market_hash_name: 'AK-47 | Redline (Field-Tested)',
      display_name: 'AK-47 | 红线 (久经沙场)',
      quantity: 2,
      unit_buy_cost: 118.2,
      buy_ref_steam_price: 184.0,
      bought_at: '2026-12-14',
      tradable_at: '2026-12-21',
      status: 'cooldown',
      listed_price_cny: null,
      sold_at: null,
      actual_net_proceeds_cny: null,
      is_estimated_proceeds: 0,
      note: '7天冷却中（计入同名持仓扣减）',
    },
  ];

  for (const t of demoTrades) {
    createTrade(db, t);
  }

  return { seeded: true, items: demoSpecs.length, trades: demoTrades.length };
}

// CLI execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const dbPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/demo.db');
  const reset = process.argv.includes('--reset');
  const db = openDatabase(dbPath);
  const res = seedDemoData(db, { reset });
  console.log('Seed result:', res);
  db.close();
}
