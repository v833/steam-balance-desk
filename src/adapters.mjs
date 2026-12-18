import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { atomic } from './storage.mjs';
import { checkMcpUrl, checkWebhook, parseLarkCliTarget } from './security.mjs';
export { parseLarkCliTarget };
import {
  upsertItem,
  upsertHistoryRows,
  getSteamDTConfig,
  saveBroadIndex,
  getBroadIndex,
  getBeijingDateStr,
} from './db.mjs';

export const MAX_WATCHLIST_SYNC = 100;

export const LIVE_HOT_WATCHLIST = [
  { market_hash_name: 'AK-47 | Redline (Field-Tested)', display_name: 'AK-47 | 红线 (久经沙场)', category: '步枪' },
  { market_hash_name: 'AK-47 | Slate (Field-Tested)', display_name: 'AK-47 | 可燃冰 / 板岩 (久经沙场)', category: '步枪' },
  { market_hash_name: 'AK-47 | Ice Coaled (Field-Tested)', display_name: 'AK-47 | 冰川网格 / 冰镇 (久经沙场)', category: '步枪' },
  { market_hash_name: 'M4A4 | The Emperor (Field-Tested)', display_name: 'M4A4 | 皇帝 (久经沙场)', category: '步枪' },
  { market_hash_name: 'M4A1-S | Printstream (Field-Tested)', display_name: 'M4A1 消音型 | 印花集 (久经沙场)', category: '步枪' },
  { market_hash_name: 'M4A1-S | Decimator (Minimal Wear)', display_name: 'M4A1 消音型 | 毁灭者 2000 (略有磨损)', category: '步枪' },
  { market_hash_name: 'AWP | Atheris (Field-Tested)', display_name: 'AWP | 树蝰 (久经沙场)', category: '狙击枪' },
  { market_hash_name: 'AWP | Fever Dream (Minimal Wear)', display_name: 'AWP | 浮生如梦 (略有磨损)', category: '狙击枪' },
  { market_hash_name: 'USP-S | Cortex (Minimal Wear)', display_name: 'USP 消音版 | 脑洞大开 (略有磨损)', category: '手枪' },
  { market_hash_name: 'Desert Eagle | Printstream (Field-Tested)', display_name: '沙漠之鹰 | 印花集 (久经沙场)', category: '手枪' },
];

export const LIVE_ARBITRAGE_WATCHLIST = [
  { market_hash_name: 'AK-47 | Phantom Disruptor (Minimal Wear)', display_name: 'AK-47 | 幻影破坏者 (略有磨损)', category: '步枪' },
  { market_hash_name: 'AK-47 | Nightwish (Field-Tested)', display_name: 'AK-47 | 夜愿 (久经沙场)', category: '步枪' },
  { market_hash_name: 'AK-47 | Legion of Anubis (Field-Tested)', display_name: 'AK-47 | 阿努比斯军团 (久经沙场)', category: '步枪' },
  { market_hash_name: 'M4A4 | Neo-Noir (Minimal Wear)', display_name: 'M4A4 | 黑色魅影 (略有磨损)', category: '步枪' },
  { market_hash_name: 'M4A4 | Desolate Space (Minimal Wear)', display_name: 'M4A4 | 死寂空间 (略有磨损)', category: '步枪' },
  { market_hash_name: 'M4A1-S | Nightmare (Minimal Wear)', display_name: 'M4A1 消音型 | 梦魇 (略有磨损)', category: '步枪' },
  { market_hash_name: 'M4A1-S | Leaded Glass (Minimal Wear)', display_name: 'M4A1 消音型 | 铅玻璃 (略有磨损)', category: '步枪' },
  { market_hash_name: 'AWP | Chromatic Aberration (Minimal Wear)', display_name: 'AWP | 色差 (略有磨损)', category: '狙击枪' },
  { market_hash_name: 'AWP | Neo-Noir (Minimal Wear)', display_name: 'AWP | 黑色魅影 (略有磨损)', category: '狙击枪' },
  { market_hash_name: 'AWP | Mortis (Minimal Wear)', display_name: 'AWP | 死神 (略有磨损)', category: '狙击枪' },
  { market_hash_name: 'USP-S | Neo-Noir (Field-Tested)', display_name: 'USP 消音版 | 黑色魅影 (久经沙场)', category: '手枪' },
  { market_hash_name: 'USP-S | Monster Mashup (Field-Tested)', display_name: 'USP 消音版 | 怪物混搭 (久经沙场)', category: '手枪' },
  { market_hash_name: 'Glock-18 | Vogue (Minimal Wear)', display_name: '格洛克 18 型 | 摩登时代 (略有磨损)', category: '手枪' },
  { market_hash_name: 'Glock-18 | Water Elemental (Minimal Wear)', display_name: '格洛克 18 型 | 水灵 (略有磨损)', category: '手枪' },
  { market_hash_name: 'Desert Eagle | Mecha Industries (Minimal Wear)', display_name: '沙漠之鹰 | 机械工业 (略有磨损)', category: '手枪' },
  { market_hash_name: 'MAC-10 | Neon Rider (Minimal Wear)', display_name: 'MAC-10 | 霓虹骑士 (略有磨损)', category: '冲锋枪' },
];

export function parseBatchWatchlistInput(rawInput) {
  const seen = new Set();
  const out = [];
  const pushItem = (hash, displayName, category) => {
    const h = String(hash || '').trim();
    if (!h || h.length < 3 || seen.has(h)) return;
    seen.add(h);
    out.push({
      market_hash_name: h,
      display_name: String(displayName || '').trim() || h,
      category: String(category || '').trim() || 'CS2 饰品',
    });
  };

  if (Array.isArray(rawInput)) {
    for (const entry of rawInput) {
      if (typeof entry === 'string') {
        pushItem(entry);
      } else if (entry && typeof entry === 'object') {
        pushItem(
          entry.market_hash_name || entry.marketHashName || entry.hash_name || entry.enName,
          entry.display_name || entry.displayName || entry.name || entry.cnName,
          entry.category
        );
      }
    }
    return out;
  }

  const text = String(rawInput || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];

  // Try JSON array or object with items/list/data
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed.items || parsed.list || parsed.data || [parsed]);
      return parseBatchWatchlistInput(list);
    } catch {
      // Fall through to line-based parsing
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = splitCsvLine(line);
    const first = cols[0];
    if (/^market_hash_name$/i.test(first) || /^marketHashName$/i.test(first)) continue;
    pushItem(first, cols[1], cols[2]);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseCsvText(csvText) {
  const cleaned = String(csvText || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV 至少需要 1 行表头和 1 行数据');
  }
  const headers = splitCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i]);
    const obj = {};
    for (let j = 0; j < headers.length; j += 1) {
      obj[headers[j]] = cols[j] ?? '';
    }
    rows.push(obj);
  }
  return rows;
}

export function importMarketData(db, input) {
  return atomic(db, () => doImport(db, input));
}

function doImport(db, { format, payload }) {
  if (!payload || !String(payload).trim()) {
    throw new Error('导入内容不能为空');
  }

  let itemsProcessed = 0;
  let historyRowsProcessed = 0;
  const updatedHashes = [];

  if (format === 'json') {
    let parsed;
    try {
      parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    } catch (err) {
      throw new Error(`JSON 解析失败: ${err.message}`);
    }
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : [parsed]);
    if (list.length === 0) throw new Error('JSON 中没有可导入的饰品记录');

    for (const raw of list) {
      if (!raw.market_hash_name) throw new Error('每条饰品记录必须包含 market_hash_name');
      if (!(Number(raw.buff_price) > 0) || !(Number(raw.steam_ask_price) > 0)) {
        throw new Error(`饰品 ${raw.market_hash_name} 缺少合法的 buff_price 或 steam_ask_price`);
      }
      if (raw.source === 'demo' || raw.history?.some?.(h => h.source === 'demo')) throw new Error('禁止将演示数据导入个人库');
      const saved = upsertItem(db, { ...raw, source: 'import', kline_synced_at: null });
      updatedHashes.push(saved.market_hash_name);
      itemsProcessed += 1;
      if (Array.isArray(raw.history) && raw.history.length > 0) {
        historyRowsProcessed += upsertHistoryRows(
          db,
          saved.id,
          raw.history.map((h) => ({ ...h, source: 'import' }))
        );
      }
    }
    return { format: 'json', itemsProcessed, historyRowsProcessed, updatedHashes };
  }

  if (format === 'csv') {
    const rows = parseCsvText(payload);
    const grouped = new Map();
    for (const r of rows) {
      if (r.source === 'demo') throw new Error('禁止将演示数据导入个人库');
      const hash = r.market_hash_name;
      if (!hash) throw new Error('CSV 缺少必填列 market_hash_name');
      let entry = grouped.get(hash);
      if (!entry) {
        entry = {
          meta: {
            market_hash_name: hash,
            display_name: r.display_name || hash,
            category: r.category || 'CS2 饰品',
            source: 'import',
            quote_updated_at: r.quote_updated_at,
            buff_price: r.buff_price,
            steam_ask_price: r.steam_ask_price,
            steam_bid_price: r.steam_bid_price,
            top5_ask_volume: r.top5_ask_volume,
            candidate_daily_volume: r.candidate_daily_volume,
            notes: r.notes || '',
          },
          history: [],
        };
        grouped.set(hash, entry);
      } else {
        if (r.quote_updated_at) entry.meta.quote_updated_at = r.quote_updated_at;
        if (r.buff_price) entry.meta.buff_price = r.buff_price;
        if (r.steam_ask_price) entry.meta.steam_ask_price = r.steam_ask_price;
        if (r.steam_bid_price) entry.meta.steam_bid_price = r.steam_bid_price;
        if (r.top5_ask_volume) entry.meta.top5_ask_volume = r.top5_ask_volume;
        if (r.candidate_daily_volume) entry.meta.candidate_daily_volume = r.candidate_daily_volume;
      }
      if (r.trade_date) {
        entry.history.push({
          trade_date: r.trade_date,
          rep_price: r.rep_price === '' ? null : r.rep_price,
          volume: r.volume === '' ? null : r.volume,
          source: 'import',
          is_complete_day: r.is_complete_day === '0' ? 0 : 1,
        });
      }
    }

    for (const entry of grouped.values()) {
      if (!(Number(entry.meta.buff_price) > 0) || !(Number(entry.meta.steam_ask_price) > 0)) {
        throw new Error(`饰品 ${entry.meta.market_hash_name} 缺少合法的 buff_price 或 steam_ask_price`);
      }
      const saved = upsertItem(db, entry.meta);
      updatedHashes.push(saved.market_hash_name);
      itemsProcessed += 1;
      if (entry.history.length > 0) {
        historyRowsProcessed += upsertHistoryRows(db, saved.id, entry.history);
      }
    }
    return { format: 'csv', itemsProcessed, historyRowsProcessed, updatedHashes };
  }

  throw new Error(`不支持的导入格式: ${format}（仅支持 json 或 csv）`);
}

// =========================================================================
// SteamDT Remote MCP Client (Streamable HTTP, strict TLS, zero retries)
// =========================================================================

class SteamDTMcpError extends Error {
  constructor(message, { fatal = false, code = 'MCP_ERROR' } = {}) {
    super(message);
    this.fatal = fatal;
    this.code = code;
  }
}

function createMcpClient(db, allowGlobalMcpFallback = true) {
  const cfg = getSteamDTConfig(db, { redact: false, allowGlobalMcpFallback });
  if (!cfg.apiKey) {
    throw new SteamDTMcpError(
      '未检测到 SteamDT API Key（可配置于本机全局 ~/.gemini/config/mcp_config.json、环境变量 STEAMDT_API_KEY 或页面设置）。',
      { fatal: true, code: 'NO_API_KEY' }
    );
  }
  const url = checkMcpUrl(cfg.mcpUrl);
  let seq = 0;
  let initialized = false;
  let sessionId = null;

  async function rpc(method, params, expectResponse = true) {
    seq += 1;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${cfg.apiKey}`,
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const resp = await fetch(url, {
      method: 'POST', redirect: 'error',
      headers,
      body: JSON.stringify(expectResponse ? { jsonrpc: '2.0', id: seq, method, params } : { jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(20000),
    });

    const sid = resp.headers.get('mcp-session-id');
    if (sid) sessionId = sid;

    const text = await resp.text();
    if (resp.ok && !expectResponse && (resp.status === 202 || resp.status === 204 || !text.trim())) {
      return null;
    }

    if (resp.status === 401 || resp.status === 403) {
      throw new SteamDTMcpError('开放平台拒绝了凭证，请核对 SteamDT API Key。', { fatal: true, code: 'AUTH_REJECTED' });
    }
    if (resp.status === 429) {
      throw new SteamDTMcpError('该接口已达到配额上限，请等待下一个配额窗口再试。', { fatal: true, code: 'QUOTA_LIMIT' });
    }
    if (!resp.ok) {
      throw new SteamDTMcpError(`SteamDT MCP 返回 HTTP ${resp.status}: ${text.slice(0, 180)}`, { fatal: false });
    }

    const ct = resp.headers.get('content-type') || '';
    let payload = null;
    if (ct.includes('text/event-stream')) {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        if (dataLines.length > 0) {
          payload = JSON.parse(dataLines.join('\n'));
          break;
        }
      }
    } else {
      payload = JSON.parse(text);
    }

    if (payload?.error) {
      const msg = payload.error.message || JSON.stringify(payload.error);
      const isFatal = msg.includes('拒绝了凭证') || msg.includes('配额上限');
      throw new SteamDTMcpError(msg, { fatal: isFatal });
    }
    return payload?.result;
  }

  async function ensureInit() {
    if (initialized) return;
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'steam-balance-desk', version: '1.1.0' },
    });
    await rpc('notifications/initialized', {}, false);
    initialized = true;
  }

  async function callTool(name, args = {}) {
    await ensureInit();
    const res = await rpc('tools/call', { name, arguments: args });
    const rawText = res?.content?.map((c) => c.text || '').join('\n').trim() || '';
    if (res?.isError || rawText.includes('开放平台拒绝了凭证') || rawText.includes('该接口已达到配额上限')) {
      const isQuota = rawText.includes('配额上限');
      const isAuth = rawText.includes('拒绝了凭证');
      throw new SteamDTMcpError(rawText || `工具 ${name} 调用失败`, {
        fatal: isQuota || isAuth,
        code: isQuota ? 'QUOTA_LIMIT' : (isAuth ? 'AUTH_REJECTED' : 'TOOL_ERROR'),
      });
    }
    try {
      return JSON.parse(rawText);
    } catch {
      return { rawText };
    }
  }

  return { callTool };
}

export async function steamdtSearchItems(db, content, allowGlobalMcpFallback = true) {
  const q = String(content || '').trim();
  if (!q) throw new Error('请输入搜索关键词');
  const client = createMcpClient(db, allowGlobalMcpFallback);
  const data = await client.callTool('search_items', { content: q });
  const list = Array.isArray(data) ? data : (data.items || data.list || data.data || []);
  return { query: q, results: list, raw: Array.isArray(list) && list.length ? undefined : data };
}

export async function steamdtRefreshBroadIndex(db, { client = null, force = false } = {}) {
  const prev = getBroadIndex(db);
  if (!force && prev?.fetchedAt && (Date.now() - Date.parse(prev.fetchedAt)) < 15 * 60 * 1000) {
    return prev;
  }
  const mcp = client || createMcpClient(db);
  const raw = await mcp.callTool('get_broad_index', {});
  const record = {
    broadMarketIndex: raw.broadMarketIndex ?? null,
    diffYesterday: raw.diffYesterday ?? null,
    diffYesterdayRatio: raw.diffYesterdayRatio ?? null,
    updateTime: upstreamTime(raw.updateTime),
    fetchedAt: new Date().toISOString(),
  };
  saveBroadIndex(db, record);
  return record;
}

function upstreamTime(value) {
  const n = Number(value);
  const ms = n > 0 ? (n < 1e12 ? n * 1000 : n) : Date.parse(value || '');
  return Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : null;
}

function parseSteamDTPlatforms(priceResp) {
  const list = Array.isArray(priceResp?.platforms) ? priceResp.platforms : [];
  const byPlat = new Map();
  for (const p of list) {
    byPlat.set(String(p.platform || '').toUpperCase(), p);
  }
  const buff = byPlat.get('BUFF');
  const youpin = byPlat.get('YOUPIN');
  const c5 = byPlat.get('C5');
  const steam = byPlat.get('STEAM');

  const buffPrice = Number(buff?.sellPrice) > 0 ? Number(buff.sellPrice) : null;
  const youpinPrice = Number(youpin?.sellPrice) > 0 ? Number(youpin.sellPrice) : null;
  const c5Price = Number(c5?.sellPrice) > 0 ? Number(c5.sellPrice) : null;
  const steamAsk = Number(steam?.sellPrice) > 0 ? Number(steam.sellPrice) : null;
  // SteamDT currently returns 0 for STEAM biddingPrice; never treat 0 as a valid bid!
  const steamBid = Number(steam?.biddingPrice) > 0 ? Number(steam.biddingPrice) : null;

  const domesticCandidates = [
    { platform: 'BUFF', price: buffPrice, count: Number(buff?.sellCount) || 0 },
    { platform: 'YOUPIN', price: youpinPrice, count: Number(youpin?.sellCount) || 0 },
    { platform: 'C5', price: c5Price, count: Number(c5?.sellCount) || 0 },
  ].filter((c) => c.price != null && c.price > 0 && c.count > 0);
  domesticCandidates.sort((a, b) => a.price - b.price);
  const best = domesticCandidates[0] || { platform: 'BUFF', price: buffPrice };

  return {
    buffPrice: buffPrice ?? best.price,
    bestBuyPlatform: best.platform,
    bestBuyPrice: best.price,
    buffItemId: buff?.platformItemId ? String(buff.platformItemId) : '',
    youpinItemId: youpin?.platformItemId ? String(youpin.platformItemId) : '',
    c5ItemId: c5?.platformItemId ? String(c5.platformItemId) : '',
    buffSellCount: Number(buff?.sellCount) > 0 ? Math.round(Number(buff.sellCount)) : null,
    youpinPrice,
    youpinSellCount: Number(youpin?.sellCount) > 0 ? Math.round(Number(youpin.sellCount)) : null,
    c5Price,
    c5SellCount: Number(c5?.sellCount) > 0 ? Math.round(Number(c5.sellCount)) : null,
    steamAsk,
    steamBid,
    steamSellCount: Number(steam?.sellCount) > 0 ? Math.round(Number(steam.sellCount)) : null,
    updateTime: [steam, ...[buff, youpin, c5].filter(p => p?.sellPrice > 0)]
      .map(p => upstreamTime(p?.updateTime) || '').sort()[0],
  };
}

export async function syncSingleItemFromSteamDT(db, { market_hash_name, display_name, category, forceKline = false, client = null, allowGlobalMcpFallback = true, stage = false }) {
  const mcp = client || createMcpClient(db, allowGlobalMcpFallback);
  const existing = db.prepare('SELECT * FROM items WHERE market_hash_name = ?').get(market_hash_name);
  const priceResp = await mcp.callTool('get_item_prices', { marketHashName: market_hash_name });
  const parsed = parseSteamDTPlatforms(priceResp);

  if (!parsed.buffPrice || !parsed.steamAsk) {
    throw new SteamDTMcpError(`${market_hash_name} 缺少有效的国内在售价或 Steam 在售价`, { fatal: false });
  }

  const nowIso = new Date().toISOString();
  const lastSync = Date.parse(existing?.kline_synced_at);
  const klineStale = !Number.isFinite(lastSync) || lastSync > Date.now() || Date.now() - lastSync >= 12 * 3600 * 1000 || getBeijingDateStr(new Date(lastSync)) !== getBeijingDateStr();
  let rows = [];
  let klineSyncedAt = existing?.kline_synced_at || null;

  if (forceKline || klineStale) {
    await sleep(350);
    const klineResp = await mcp.callTool('get_item_kline', {
      marketHashName: market_hash_name,
      granularity: 'day',
      platform: 'STEAM',
      recentPoints: 60,
    });
    const points = Array.isArray(klineResp?.points) ? klineResp.points : [];
    const todayCst = getBeijingDateStr();
    rows = points
      .filter((pt) => pt.timestamp && Number(pt.close) > 0)
      .map((pt) => {
        const tradeDate = getBeijingDateStr(new Date(Number(pt.timestamp) * 1000));
        return {
          trade_date: tradeDate,
          rep_price: Number(pt.close),
          volume: null, // SteamDT K线不含真实成交量，绝不伪造
          source: 'steamdt_mcp',
          is_complete_day: tradeDate < todayCst ? 1 : 0,
        };
      });
    if (!rows.some(r => r.is_complete_day)) throw new SteamDTMcpError(`${market_hash_name} 缺少有效 K 线`);
    klineSyncedAt = nowIso;
  }

  const quote = {
    market_hash_name,
    display_name: display_name || existing?.display_name || market_hash_name,
    category: category || existing?.category || 'CS2 饰品',
    source: 'steamdt_mcp',
    buff_price: parsed.buffPrice,
    best_buy_platform: parsed.bestBuyPlatform,
    best_buy_price: parsed.bestBuyPrice,
    buff_item_id: parsed.buffItemId,
    youpin_item_id: parsed.youpinItemId,
    c5_item_id: parsed.c5ItemId,
    buff_sell_count: parsed.buffSellCount,
    steam_ask_price: parsed.steamAsk,
    steam_bid_price: parsed.steamBid,
    steam_sell_count: parsed.steamSellCount,
    youpin_price: parsed.youpinPrice,
    youpin_sell_count: parsed.youpinSellCount,
    c5_price: parsed.c5Price,
    c5_sell_count: parsed.c5SellCount,
    quote_updated_at: parsed.updateTime,
    kline_synced_at: klineSyncedAt,
    notes: existing?.source === 'demo' ? '' : (existing?.notes || '通过 SteamDT MCP 只读同步实时多平台报价与 60 日 Steam K 线'),
  };
  const commit = () => atomic(db, () => {
    if (existing?.source === 'demo') db.prepare('DELETE FROM daily_history WHERE item_id=?').run(existing.id);
    const item = upsertItem(db, quote);
    const klineRowsInserted = rows.length ? upsertHistoryRows(db, item.id, rows) : 0;
    return { item, klineRowsInserted, klineFetched: rows.length > 0 };
  });
  return stage ? commit : commit();
}

export async function syncQuotesFromSteamDT(
  db,
  { marketHashNames, forceKline = false, replaceWithLivePreset = false, preset = 'hot', allowGlobalMcpFallback = true, client = createMcpClient(db, allowGlobalMcpFallback) } = {}
) {
  const staged = [];
  const updatedHashes = [];

  const broadIndex = await steamdtRefreshBroadIndex(db, { client, force: true });

  let targets = [];
  let totalInPool = 0;
  if (replaceWithLivePreset) {
    targets = preset === 'arbitrage' ? LIVE_ARBITRAGE_WATCHLIST : LIVE_HOT_WATCHLIST;
    totalInPool = targets.length;
  } else if (Array.isArray(marketHashNames) && marketHashNames.length > 0) {
    targets = marketHashNames.map((h) => (typeof h === 'string' ? { market_hash_name: h } : h));
    totalInPool = targets.length;
  } else {
    totalInPool = db.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    targets = db
      .prepare('SELECT market_hash_name, display_name, category FROM items ORDER BY observed_at ASC, id ASC LIMIT ?')
      .all(MAX_WATCHLIST_SYNC);
  }

  if (targets.length === 0) {
    targets = LIVE_HOT_WATCHLIST;
    totalInPool = targets.length;
  }
  const truncatedCount = Math.max(0, totalInPool - targets.length);

  let updated = 0;
  let klineFetchedCount = 0;
  const errors = [];
  let abortedReason = null;

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    if (i > 0) await sleep(450);
    try {
      const r = await syncSingleItemFromSteamDT(db, {
        market_hash_name: t.market_hash_name,
        display_name: t.display_name,
        category: t.category,
        forceKline,
        client,
        stage: replaceWithLivePreset,
      });
      if (replaceWithLivePreset) {
        staged.push(r);
        continue;
      }
      updatedHashes.push(t.market_hash_name);
      updated += 1;
      if (r.klineFetched) klineFetchedCount += 1;
    } catch (err) {
      errors.push(`${t.market_hash_name}: ${err.message}`);
      if (err.fatal) {
        // Strict rule: NEVER retry on auth rejection or quota limit!
        abortedReason = err.message;
        break;
      }
    }
  }

  if (replaceWithLivePreset && errors.length) abortedReason ||= '切换失败，已保留原监控池';
  if (replaceWithLivePreset && !abortedReason) {
    atomic(db, () => {
      for (const commit of staged) {
        const result = commit();
        updatedHashes.push(result.item.market_hash_name);
        if (result.klineFetched) klineFetchedCount++;
      }
      if (updatedHashes.length !== targets.length) throw new Error('监控池不完整');
      db.prepare(`DELETE FROM items WHERE market_hash_name NOT IN (${updatedHashes.map(() => '?').join(',')})`).run(...updatedHashes);
      updated = updatedHashes.length;
    });
  }
  return {
    broadIndex, updatedHashes,
    requested: targets.length,
    totalInPool,
    truncatedCount,
    updated,
    klineFetchedCount,
    abortedReason,
    errors,
    note: truncatedCount > 0
      ? `单轮最多同步 ${MAX_WATCHLIST_SYNC} 件，当前监控池共 ${totalInPool} 件，有 ${truncatedCount} 件未同步，请精简监控池。`
      : '已通过 SteamDT MCP 同步实时多平台报价（BUFF/悠悠有品/C5/Steam）与 60 日 Steam K 线；12 小时内已拉过 K 线的饰品自动复用本地缓存以节约配额。',
  };
}

function resolveLarkCliCommand() {
  if (process.env.LARK_CLI_BIN) {
    return { cmd: process.env.LARK_CLI_BIN, baseArgs: [] };
  }
  const npmGlobalRunJs = path.join(path.dirname(process.execPath), 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
  if (fs.existsSync(npmGlobalRunJs)) {
    return { cmd: process.execPath, baseArgs: [npmGlobalRunJs] };
  }
  return { cmd: 'lark-cli', baseArgs: [] };
}

async function sendViaLarkCli(targetUrl, title, markdownText) {
  const { profile, kind, id } = parseLarkCliTarget(targetUrl);
  const { cmd, baseArgs } = resolveLarkCliCommand();
  const targetFlag = kind === 'user' ? '--user-id' : '--chat-id';
  const args = [
    ...baseArgs,
    'im',
    '+messages-send',
    '--profile',
    profile,
    '--as',
    'bot',
    targetFlag,
    id,
    '--markdown',
    '-',
    '--json',
  ];
  const content = `**${title}**\n\n${markdownText}`;

  const { code, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('lark-cli 发送飞书消息超时（20s）'));
    }, 20000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (spawnErr) => {
      clearTimeout(timer);
      reject(new Error(`调用 lark-cli 失败: ${spawnErr.message}`));
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ code: exitCode, stdout: out, stderr: err });
    });
    child.stdin.end(content, 'utf8');
  });

  let parsed = null;
  const raw = (stdout || stderr || '').trim();
  try {
    parsed = JSON.parse(raw);
  } catch {
    // non-JSON output handled below
  }

  // Per lark-cli output contract: check ok === true && exit code === 0 (never check top-level code === 0)
  if (code !== 0 || parsed?.ok !== true) {
    const detail = parsed?.error?.message || stderr.trim() || stdout.trim() || `exit code ${code}`;
    throw new Error(`飞书机器人 (${profile}) 发送失败: ${detail.slice(0, 240)}`);
  }

  return {
    sent: true,
    channel: 'lark-cli',
    profile,
    kind,
    messageId: parsed?.data?.message_id || null,
  };
}

export async function sendWebhookNotification(webhookUrl, title, markdownText, request = fetch) {
  const target = String(webhookUrl || '').trim();
  if (!target) return { sent: false, reason: 'no_webhook' };

  if (target.startsWith('lark-cli://')) {
    return sendViaLarkCli(target, title, markdownText);
  }

  const isFeishu = checkWebhook(target) === 'feishu';
  const payload = isFeishu
    ? { msg_type: 'text', content: { text: `${title}\n\n${markdownText}` } }
    : { msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${markdownText}` } };

  const resp = await request(target, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  const respText = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw new Error(`Webhook 返回 HTTP ${resp.status}: ${respText.slice(0, 160)}`);
  }

  if (respText.trim()) {
    try {
      const json = JSON.parse(respText);
      const bizCode = json?.code ?? json?.StatusCode ?? json?.errcode;
      if (bizCode !== undefined && bizCode !== 0) {
        const bizMsg = json?.msg || json?.StatusMessage || json?.errmsg || respText.slice(0, 160);
        throw new Error(`Webhook 业务返回失败 (${bizCode}): ${bizMsg}`);
      }
    } catch (err) {
      if (err.message.startsWith('Webhook 业务返回失败')) throw err;
    }
  }

  return { sent: true, channel: isFeishu ? 'feishu-webhook' : 'webhook', status: resp.status };
}
