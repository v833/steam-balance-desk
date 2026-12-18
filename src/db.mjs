import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkMcpUrl, checkWebhook } from './security.mjs';
import { atomic, backupDaily, migrate, mergeStrategy } from './storage.mjs';

export function isDay(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
}

export function getBeijingDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(date);
}

export const DEFAULT_STRATEGY = {
  steamFeeFactor: 1.15,          // Steam 扣费近似系数（净到账 = 买家支付价 / 1.15）
  maxInstantDiscount: 0.77,      // 即时折扣上限
  maxNormalDiscount: 0.78,       // 14日常态中位折扣上限
  maxConservativeDiscount: 0.80, // 30日25%分位保守折扣上限
  maxStressDiscount: 0.82,       // 冷却期压力测试折扣上限（有样本时）
  holdDays: 8,                   // 模拟冷却/持有期 H（天）
  minRetentionPairs: 30,         // 计算压力保持率的最少历史样本对数
  minAvgVol7: 20,                // 近7日真实日均成交量下限（完整成交量模式）
  minAvgVol30: 20,               // 近30日真实日均成交量下限（完整成交量模式）
  minActiveDays30: 27,           // 近30天有成交的最少天数（完整成交量模式）
  minVolRatio7to30: 0.60,        // 近7日/近30日量比下限（防单日刷量）
  minSteamSellCount: 20,         // K线模式兜底：Steam 在售挂单数下限
  minDomesticSellCount: 30,      // K线模式兜底：最优国内买入平台在售数下限
  maxSellPressureRatio: 2.0,     // 前5档卖压 / 保守日销量 上限
  maxSpreadPct: 15.0,            // Steam 买卖价差上限（%）
  maxPricePercentile30: 80.0,    // 近30天价格分位上限（%，禁止高折扣放宽）
  maxCv30: 8.0,                  // 近30天 CV 波动率参考阈值（%）
  maxDrawdown30: 12.0,           // 近30天最大回撤上限（%）
  maxDrop7d: 5.0,                // 近7天累计跌幅上限（%）
  maxBroadDropPct: 3.0,          // CS2 大盘单日跌幅熔断阈值（%，超跌暂停买入推荐）
  sellProtectionFactor: 1.02,    // 拟上架保护倍数（最低上架价 = 参考价 / 1.02）
  minProtectionReachRate: 0.50,  // 30天保护价最低可达率参考（软评分/提示）
  singleItemHardCap: 7,          // 单品采购硬上限
  dailyVolShareCap: 0.05,        // 单品持仓占保守日销量比例上限（5%）
  stagnantHoldDays: 14,          // 同名库存可售后超 N 天未售暂停加仓
  roundBudgetCny: 500,
  dailyBudgetCny: 500,
  maxExposureCny: 500,
};

export const DEFAULT_SCHEDULER = {
  enabled: false,
  intervalMinutes: 60,
  webhookUrl: '',
  lastRunAt: null,
  lastStatus: 'idle',
  lastMessage: '',
  notifiedDate: '',
  notifiedHashes: [],
  notifiedPrices: {},
};

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const existing = dbPath !== ':memory:' && fs.existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  if (existing) backupDaily(db, dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  initSchema(db);
  return db;
}

function ensureItemColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
  const migrations = [
    ['best_buy_platform', "TEXT NOT NULL DEFAULT 'BUFF'"],
    ['best_buy_price', 'REAL'],
    ['buff_item_id', "TEXT NOT NULL DEFAULT ''"],
    ['youpin_item_id', "TEXT NOT NULL DEFAULT ''"],
    ['c5_item_id', "TEXT NOT NULL DEFAULT ''"],
    ['buff_sell_count', 'INTEGER'],
    ['steam_sell_count', 'INTEGER'],
    ['youpin_price', 'REAL'],
    ['youpin_sell_count', 'INTEGER'],
    ['c5_price', 'REAL'],
    ['c5_sell_count', 'INTEGER'],
    ['kline_synced_at', 'TEXT'],
    ['observed_at', 'TEXT'],
  ];
  for (const [col, def] of migrations) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE items ADD COLUMN ${col} ${def};`);
    }
  }
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_hash_name TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'CS2 饰品',
      source TEXT NOT NULL DEFAULT 'demo',
      buff_price REAL NOT NULL,
      steam_ask_price REAL NOT NULL,
      steam_bid_price REAL,
      top5_ask_volume INTEGER,
      candidate_daily_volume INTEGER,
      quote_updated_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS daily_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      trade_date TEXT NOT NULL,
      rep_price REAL,
      volume INTEGER,
      source TEXT NOT NULL DEFAULT 'demo',
      is_complete_day INTEGER NOT NULL DEFAULT 1,
      UNIQUE(item_id, trade_date)
    );

    CREATE INDEX IF NOT EXISTS idx_daily_history_item_date
      ON daily_history(item_id, trade_date);

    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_name TEXT NOT NULL,
      market_hash_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_buy_cost REAL NOT NULL,
      buy_ref_steam_price REAL NOT NULL,
      estimated_discount REAL NOT NULL,
      bought_at TEXT NOT NULL,
      tradable_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'cooldown',
      listed_price_cny REAL,
      sold_at TEXT,
      actual_net_proceeds_cny REAL,
      is_estimated_proceeds INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS patrol_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL,
      updated_count INTEGER NOT NULL DEFAULT 0,
      requested_count INTEGER NOT NULL DEFAULT 0,
      buy_hits INTEGER NOT NULL DEFAULT 0,
      sell_hits INTEGER NOT NULL DEFAULT 0,
      notified_count INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT ''
    );
  `);
  ensureItemColumns(db);
  migrate(db);
}

export function getSettingJson(db, key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function saveSettingJson(db, key, obj) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, JSON.stringify(obj));
  return obj;
}

export function getMode(db) {
  return getSettingJson(db, 'active_mode', null) === 'profit' ? 'profit' : 'savings';
}

export function setMode(db, mode) {
  if (!['savings', 'profit'].includes(mode)) throw new Error('模式无效');
  return saveSettingJson(db, 'active_mode', mode);
}

function strategyKey(db) {
  return getMode(db) === 'profit' ? 'profit_strategy' : 'strategy';
}

export function getStrategy(db) {
  return mergeStrategy(DEFAULT_STRATEGY, getSettingJson(db, strategyKey(db), {}), true);
}

export function saveStrategy(db, partial) {
  return saveSettingJson(db, strategyKey(db), mergeStrategy(getStrategy(db), partial));
}

export function resetStrategy(db) {
  return saveSettingJson(db, strategyKey(db), { ...DEFAULT_STRATEGY });
}

function readGlobalMcpSteamDT() {
  try {
    const mcpPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
    if (!fs.existsSync(mcpPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
    const srv = parsed?.mcpServers?.steamdt;
    if (!srv) return null;
    const mcpUrl = srv.url || srv.serverUrl || 'https://mcp.steamdt.com/mcp';
    const authHeader = srv.headers?.Authorization || srv.headers?.authorization || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return null;
    return { mcpUrl, apiKey: token };
  } catch {
    return null;
  }
}

export function getSteamDTConfig(db, { redact = true, allowGlobalMcpFallback = true } = {}) {
  const stored = getSettingJson(db, 'steamdt', {}) || {};
  const envKey = (process.env.STEAMDT_API_KEY || '').trim();
  const mcpFallback = allowGlobalMcpFallback ? readGlobalMcpSteamDT() : null;

  const mcpUrl = (stored.mcpUrl || mcpFallback?.mcpUrl || 'https://mcp.steamdt.com/mcp').replace(/\/+$/, '');
  const effectiveKey = stored.apiKey || envKey || mcpFallback?.apiKey || '';
  const source = stored.apiKey ? 'local_db' : (envKey ? 'env' : (mcpFallback?.apiKey ? 'global_mcp_config' : 'none'));

  if (!redact) {
    return {
      mcpUrl,
      apiKey: effectiveKey,
      hasApiKey: Boolean(effectiveKey),
      source,
      updatedAt: stored.updatedAt || null,
    };
  }
  return {
    mcpUrl,
    hasApiKey: Boolean(effectiveKey),
    apiKeyMasked: effectiveKey ? '********' : '',
    source,
    updatedAt: stored.updatedAt || null,
  };
}

export function saveSteamDTConfig(db, { mcpUrl, baseUrl, apiKey }, allowGlobalMcpFallback = true) {
  const prev = getSettingJson(db, 'steamdt', {}) || {};
  const next = {
    mcpUrl: checkMcpUrl(mcpUrl || baseUrl || prev.mcpUrl || 'https://mcp.steamdt.com/mcp'),
    apiKey: apiKey !== undefined ? String(apiKey).trim() : (prev.apiKey || ''),
    updatedAt: new Date().toISOString(),
  };
  saveSettingJson(db, 'steamdt', next);
  return getSteamDTConfig(db, { redact: true, allowGlobalMcpFallback });
}

export function getBroadIndex(db) {
  return getSettingJson(db, 'broad_index', null);
}

export function saveBroadIndex(db, payload) {
  return saveSettingJson(db, 'broad_index', payload);
}

export function getSchedulerConfig(db, { redactWebhook = true } = {}) {
  const cfg = { ...DEFAULT_SCHEDULER, ...(getSettingJson(db, 'scheduler', {}) || {}) };
  if (!redactWebhook) return cfg;
  const wh = cfg.webhookUrl || '';
  return {
    ...cfg,
    hasWebhook: Boolean(wh),
    webhookMasked: wh ? (wh.startsWith('lark-cli://') ? 'lark-cli://****' : 'https://****') : '',
    webhookUrl: undefined,
  };
}

export function saveSchedulerConfig(db, patch) {
  if (patch.webhookUrl) checkWebhook(String(patch.webhookUrl).trim());
  const prev = getSchedulerConfig(db, { redactWebhook: false });
  const next = {
    ...prev,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
    intervalMinutes: patch.intervalMinutes !== undefined
      ? Math.max(15, Math.min(1440, Math.round(Number(patch.intervalMinutes) || 60)))
      : prev.intervalMinutes,
    webhookUrl: patch.webhookUrl !== undefined ? String(patch.webhookUrl).trim() : prev.webhookUrl,
    lastRunAt: patch.lastRunAt !== undefined ? patch.lastRunAt : prev.lastRunAt,
    lastStatus: patch.lastStatus !== undefined ? patch.lastStatus : prev.lastStatus,
    lastMessage: patch.lastMessage !== undefined ? patch.lastMessage : prev.lastMessage,
    notifiedDate: patch.notifiedDate !== undefined ? patch.notifiedDate : prev.notifiedDate,
    notifiedHashes: patch.notifiedHashes !== undefined ? patch.notifiedHashes : prev.notifiedHashes,
    notifiedPrices: patch.notifiedPrices !== undefined ? patch.notifiedPrices : (prev.notifiedPrices || {}),
  };
  saveSettingJson(db, 'scheduler', next);
  return getSchedulerConfig(db, { redactWebhook: true });
}

export function recordPatrolRun(db, run) {
  db.prepare(`
    INSERT INTO patrol_runs (
      started_at, finished_at, trigger_source, status,
      updated_count, requested_count, buy_hits, sell_hits, notified_count, message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    run.startedAt || new Date().toISOString(),
    run.finishedAt || new Date().toISOString(),
    run.trigger || 'manual',
    run.status || 'ok',
    Number(run.updatedCount || 0),
    Number(run.requestedCount || 0),
    Number(run.buyHits || 0),
    Number(run.sellHits || 0),
    Number(run.notifiedCount || 0),
    String(run.message || '').slice(0, 500)
  );
  // Keep latest 100 patrol runs so DB stays tiny
  db.exec('DELETE FROM patrol_runs WHERE id NOT IN (SELECT id FROM patrol_runs ORDER BY id DESC LIMIT 100);');
}

export function listPatrolRuns(db, limit = 15) {
  return db
    .prepare('SELECT * FROM patrol_runs ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(100, Number(limit) || 15)));
}

function nullableNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function nullableInt(v) {
  const n = nullableNum(v);
  return n == null ? null : Math.round(n);
}

export function upsertItem(db, item) {
  if (typeof item.market_hash_name !== 'string' || !item.market_hash_name.trim()) throw new Error('饰品名无效');
  for (const key of ['buff_price','youpin_price','c5_price','steam_ask_price','steam_bid_price']) {
    const v = Number(item[key] ?? 0);
    if (!Number.isFinite(v) || v < 0 || v > 1e6) throw new Error(`报价无效：${key}`);
  }
  if (item.top5_ask_volume != null && Number(item.top5_ask_volume) < 0) throw new Error('卖单数量无效');
  const now = item.quote_updated_at || '';
  const buffPrice = Number(item.buff_price);
  const bestBuyPrice = nullableNum(item.best_buy_price) ?? buffPrice;
  const bestBuyPlatform = item.best_buy_platform || 'BUFF';

  db.prepare(`
    INSERT INTO items (
      market_hash_name, display_name, category, source,
      buff_price, steam_ask_price, steam_bid_price,
      top5_ask_volume, candidate_daily_volume, quote_updated_at, notes,
      best_buy_platform, best_buy_price, buff_item_id, youpin_item_id, c5_item_id,
      buff_sell_count, steam_sell_count, youpin_price, youpin_sell_count,
      c5_price, c5_sell_count, kline_synced_at, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(market_hash_name) DO UPDATE SET
      display_name = excluded.display_name,
      category = excluded.category,
      source = excluded.source,
      buff_price = excluded.buff_price,
      steam_ask_price = excluded.steam_ask_price,
      steam_bid_price = excluded.steam_bid_price,
      top5_ask_volume = excluded.top5_ask_volume,
      candidate_daily_volume = excluded.candidate_daily_volume,
      quote_updated_at = excluded.quote_updated_at,
      notes = excluded.notes,
      best_buy_platform = excluded.best_buy_platform,
      best_buy_price = excluded.best_buy_price,
      buff_item_id = CASE WHEN excluded.buff_item_id <> '' THEN excluded.buff_item_id ELSE items.buff_item_id END,
      youpin_item_id = CASE WHEN excluded.youpin_item_id <> '' THEN excluded.youpin_item_id ELSE items.youpin_item_id END,
      c5_item_id = CASE WHEN excluded.c5_item_id <> '' THEN excluded.c5_item_id ELSE items.c5_item_id END,
      buff_sell_count = excluded.buff_sell_count,
      steam_sell_count = excluded.steam_sell_count,
      youpin_price = excluded.youpin_price,
      youpin_sell_count = excluded.youpin_sell_count,
      c5_price = excluded.c5_price,
      c5_sell_count = excluded.c5_sell_count,
      kline_synced_at = excluded.kline_synced_at,
      observed_at = excluded.observed_at
  `).run(
    item.market_hash_name,
    item.display_name || item.market_hash_name,
    item.category || 'CS2 饰品',
    item.source || 'import',
    buffPrice,
    Number(item.steam_ask_price),
    nullableNum(item.steam_bid_price),
    nullableInt(item.top5_ask_volume),
    nullableInt(item.candidate_daily_volume),
    now,
    item.notes || '',
    bestBuyPlatform,
    bestBuyPrice,
    item.buff_item_id || '',
    item.youpin_item_id || '',
    item.c5_item_id || '',
    nullableInt(item.buff_sell_count),
    nullableInt(item.steam_sell_count),
    nullableNum(item.youpin_price),
    nullableInt(item.youpin_sell_count),
    nullableNum(item.c5_price),
    nullableInt(item.c5_sell_count),
    item.kline_synced_at || null,
    new Date().toISOString()
  );
  return db.prepare('SELECT * FROM items WHERE market_hash_name = ?').get(item.market_hash_name);
}

export function deleteItemByHash(db, marketHashName) {
  const res = db.prepare('DELETE FROM items WHERE market_hash_name = ?').run(marketHashName);
  return res.changes > 0;
}

export function upsertHistoryRows(db, itemId, rows) {
  const stmt = db.prepare(`
    INSERT INTO daily_history (item_id, trade_date, rep_price, volume, source, is_complete_day, volume_source)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id, trade_date) DO UPDATE SET
      rep_price = excluded.rep_price,
      volume = CASE WHEN excluded.volume IS NULL AND daily_history.volume_source='import' THEN daily_history.volume ELSE excluded.volume END,
      volume_source = CASE WHEN excluded.volume IS NULL AND daily_history.volume_source='import' THEN 'import' ELSE excluded.volume_source END,
      source = excluded.source,
      is_complete_day = excluded.is_complete_day
  `);
  let inserted = 0;
  return atomic(db, () => {
    for (const r of rows) {
      if (!isDay(r.trade_date)) throw new Error('历史行情日期无效，需 YYYY-MM-DD');
      const price = nullableNum(r.rep_price);
      const vol = nullableInt(r.volume);
      if ((price != null && price <= 0) || (vol != null && vol < 0)) throw new Error('历史价格或成交量无效');
      stmt.run(itemId, r.trade_date, price, vol, r.source || 'import', [0, '0', false].includes(r.is_complete_day) ? 0 : 1, vol == null ? null : (r.source || 'import'));
      inserted += 1;
    }
    return inserted;
  });
}

export function loadAllItemsWithHistory(db) {
  const items = db.prepare('SELECT * FROM items ORDER BY id ASC').all();
  const histRows = db.prepare(`
    SELECT item_id, trade_date, rep_price, CASE WHEN volume_source IN ('import','demo') THEN volume END AS volume, volume_source, source, is_complete_day
    FROM daily_history
    ORDER BY item_id ASC, trade_date ASC
  `).all();
  const byItem = new Map();
  for (const h of histRows) {
    let arr = byItem.get(h.item_id);
    if (!arr) {
      arr = [];
      byItem.set(h.item_id, arr);
    }
    arr.push(h);
  }
  return items.map((item) => ({
    ...item,
    history: (byItem.get(item.id) || []).filter(h => item.source === 'demo' || h.source !== 'demo'),
  }));
}

export function listTrades(db) {
  return db.prepare('SELECT * FROM trades ORDER BY bought_at DESC, id DESC').all();
}

export function createTrade(db, payload) {
  const nowIso = new Date().toISOString();
  const boughtAt = payload.bought_at || getBeijingDateStr();
  // CS2 trade hold unlocks 7 days later at 07:00 UTC (15:00 CST), so +8 calendar days avoids premature reminders
  const tradableAt = payload.tradable_at || addDays(boughtAt, 8);
  const qty = Number(payload.quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 999 || !isDay(boughtAt) || !isDay(tradableAt) || tradableAt < boughtAt) throw new Error('台账数量或日期不合法');
  const unitCost = Number(payload.unit_buy_cost);
  const refSteam = Number(payload.buy_ref_steam_price);
  if (![unitCost, refSteam].every(v => Number.isFinite(v) && v >= 0.01 && v <= 1e7 && Math.abs(Math.round(v * 100) - v * 100) < 1e-6)) throw new Error('请填写有效金额（精确到分）');
  const feeFactor = Number(payload.steam_fee_factor || DEFAULT_STRATEGY.steamFeeFactor);
  const estDisc = payload.estimated_discount != null
    ? Number(payload.estimated_discount)
    : (refSteam > 0 ? unitCost / (refSteam / feeFactor) : 0);

  const info = db.prepare(`
    INSERT INTO trades (
      batch_name, market_hash_name, display_name, quantity,
      unit_buy_cost, buy_ref_steam_price, estimated_discount,
      bought_at, tradable_at, status, listed_price_cny,
      sold_at, actual_net_proceeds_cny, is_estimated_proceeds, note, created_at, mode
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    payload.batch_name || `${boughtAt.slice(0, 7)}-B1`,
    payload.market_hash_name,
    payload.display_name || payload.market_hash_name,
    qty,
    unitCost,
    refSteam,
    estDisc,
    boughtAt,
    tradableAt,
    payload.status || 'cooldown',
    nullableNum(payload.listed_price_cny),
    payload.sold_at || null,
    nullableNum(payload.actual_net_proceeds_cny),
    payload.is_estimated_proceeds ? 1 : 0,
    payload.note || '',
    nowIso,
    getMode(db)
  );
  return db.prepare('SELECT * FROM trades WHERE id = ?').get(info.lastInsertRowid);
}

export function updateTrade(db, id, patch) {
  const cur = db.prepare('SELECT * FROM trades WHERE id = ? AND mode = ?').get(id, getMode(db));
  if (!cur) return null;
  const next = {
    status: patch.status ?? cur.status,
    listed_price_cny: patch.listed_price_cny !== undefined ? nullableNum(patch.listed_price_cny) : cur.listed_price_cny,
    sold_at: patch.sold_at !== undefined ? (patch.sold_at || null) : cur.sold_at,
    actual_net_proceeds_cny: patch.actual_net_proceeds_cny !== undefined ? nullableNum(patch.actual_net_proceeds_cny) : cur.actual_net_proceeds_cny,
    is_estimated_proceeds: patch.is_estimated_proceeds !== undefined ? (patch.is_estimated_proceeds ? 1 : 0) : cur.is_estimated_proceeds,
    note: patch.note !== undefined ? String(patch.note) : cur.note,
  };
  if (!['cooldown','ready','listed','sold'].includes(next.status)) throw new Error('台账状态无效');
  if (next.status === 'sold' && (!isDay(next.sold_at) || next.sold_at < cur.tradable_at || !(next.actual_net_proceeds_cny >= 0.01) || next.actual_net_proceeds_cny > 1e8 || Math.abs(Math.round(next.actual_net_proceeds_cny*100)-next.actual_net_proceeds_cny*100)>1e-6)) throw new Error('请核对可售日期、售出日期和净到账');
  let cash = cur.cash_cents;
  let expenses = cur.expense_cents;
  if (patch.cashReceived !== undefined || patch.cashExpenses !== undefined) {
    const valid = n => Number.isFinite(n) && n >= 0 && n <= 1e8 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
    if (cur.mode !== 'profit' || !valid(patch.cashReceived) || !valid(patch.cashExpenses ?? 0)) throw new Error('请在赚钱模式填写整批回款及额外费用（非负，精确到分）');
    cash = Math.round(patch.cashReceived * 100);
    expenses = Math.round((patch.cashExpenses ?? 0) * 100);
  }
  if (cash != null && (next.status !== 'sold' || next.is_estimated_proceeds || next.sold_at > getBeijingDateStr())) throw new Error('只有已核实售出且已收到结算结果才能登记现金');
  db.prepare(`
    UPDATE trades
    SET status = ?, listed_price_cny = ?, sold_at = ?,
        actual_net_proceeds_cny = ?, is_estimated_proceeds = ?, note = ?, cash_cents = ?, expense_cents = ?
    WHERE id = ?
  `).run(
    next.status,
    next.listed_price_cny,
    next.sold_at,
    next.actual_net_proceeds_cny,
    next.is_estimated_proceeds,
    next.note,
    cash,
    expenses,
    id
  );
  return db.prepare('SELECT * FROM trades WHERE id = ?').get(id);
}

export function deleteTrade(db, id) {
  const res = db.prepare('DELETE FROM trades WHERE id = ? AND mode = ?').run(id, getMode(db));
  return res.changes > 0;
}

export function addDays(dateStr, days) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}
