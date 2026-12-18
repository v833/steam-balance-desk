import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase,
  getBeijingDateStr,
  getStrategy,
  getMode, setMode,
  saveStrategy,
  resetStrategy,
  getSteamDTConfig,
  saveSteamDTConfig,
  getBroadIndex,
  getSchedulerConfig,
  saveSchedulerConfig,
  recordPatrolRun,
  listPatrolRuns,
  deleteItemByHash,
  loadAllItemsWithHistory,
  listTrades,
  createTrade,
  updateTrade,
  deleteTrade,
} from './db.mjs';
import { evaluatePortfolio, summarizeLedger, buildActionQueue, fresh } from './quant.mjs';
import { newAccessToken, checkRequest } from './security.mjs';
import { backupDaily, mergeStrategy, atomic } from './storage.mjs';
import { labReport, replay, backtest, getPlan, savePlan, buyPaper, markBid, recordRound } from './lab.mjs';
import { seedDemoData } from './seed.mjs';
import { cashSummary } from './profit.mjs';
import {
  importMarketData,
  parseBatchWatchlistInput,
  steamdtSearchItems,
  syncSingleItemFromSteamDT,
  syncQuotesFromSteamDT,
  sendWebhookNotification,
} from './adapters.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DEFAULT_DB_PATH = path.resolve(__dirname, '../data/steam-balance.db');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, statusCode, body) {
  const buf = Buffer.from(JSON.stringify(body), 'utf-8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('请求体超过 5MB 上限');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function serveStatic(res, reqPath) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const safePath = path.resolve(PUBLIC_DIR, rel);
  if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(safePath);
  const content = fs.readFileSync(safePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': content.length,
    'Cache-Control': 'no-cache',
  });
  res.end(content);
}

export function createAppServer({ dbPath = DEFAULT_DB_PATH, autoSeed = false, allowGlobalMcpFallback = true, token = newAccessToken(), client } = {}) {
  if (autoSeed && dbPath !== ':memory:' && path.basename(dbPath) !== 'demo.db') throw new Error('演示数据只能写入专用演示库');
  if (autoSeed) allowGlobalMcpFallback = false;
  const db = openDatabase(dbPath);
  if (autoSeed) {
    const { seeded } = seedDemoData(db, { reset: false });
    if (seeded && getMode(db) === 'savings' && !getPlan(db).target) {
      savePlan(db, { game: '冬促愿望单', target: 298, used: 600 }, summarizeLedger(listTrades(db)).overall.verifiedProceedsCny);
    }
  }

  let schedulerTimer = null;
  let syncInProgress = false;
  let updated = new Set(); // Start closed, including after a restart or a failed sync.
  const acceptRound = (result) => {
    updated = new Set(result.abortedReason ? [] : result.updatedHashes);
    recordRound(db, buildOverview().portfolio, updated);
  };

  const buildOverview = (overrideStrategy = null) => {
    const strategy = overrideStrategy
      ? mergeStrategy(getStrategy(db), overrideStrategy)
      : getStrategy(db);
    const items = loadAllItemsWithHistory(db);
    const mode = getMode(db);
    const allTrades = listTrades(db);
    const trades = allTrades.filter(t => t.mode === mode);
    const today = getBeijingDateStr();
    const broadIndex = getBroadIndex(db);
    const marketError = !autoSeed && (!fresh(broadIndex?.updateTime) || !fresh(broadIndex?.fetchedAt) || broadIndex?.diffYesterdayRatio == null || !Number.isFinite(Number(broadIndex.diffYesterdayRatio)))
      ? '大盘数据缺失或超过15分钟，已暂停买入建议' : null;
    const summary = summarizeLedger(trades, today);
    const lab = labReport(db, today, summary.overall);
    // Reserve expected proceeds for outstanding purchases, never credit them to verified savings.
    const reserved = trades.reduce((sum, t) => {
      if (t.status !== 'sold') return sum + Math.ceil(t.quantity * t.buy_ref_steam_price * 100 / strategy.steamFeeFactor);
      return sum + (t.is_estimated_proceeds ? Math.round(t.actual_net_proceeds_cny * 100) : 0);
    }, 0);
    const goalGap = lab.plan.target > 0 ? Math.max(0, Math.round(lab.savings.gap * 100) - reserved) / 100 : null;
    lab.reserved = reserved / 100;
    const portfolio = evaluatePortfolio(items, allTrades, strategy, today, broadIndex, { updated: autoSeed ? null : updated, marketError, demo: autoSeed, goalGap, profit: mode === 'profit' ? lab.plan : null });
    const sched = getSchedulerConfig(db, { redactWebhook: true });
    return {
      mode, portfolio, demo: autoSeed,
      lab,
      cash: mode === 'profit' ? cashSummary(trades) : null,
      actionQueue: buildActionQueue(portfolio, allTrades, strategy, today),
      ledger: {
        summary,
        trades,
      },
      broadIndex,
      strategy,
      steamdt: autoSeed ? { hasApiKey: false, source: 'none' } : getSteamDTConfig(db, { redact: true, allowGlobalMcpFallback }),
      scheduler: {
        ...sched,
        recentRuns: listPatrolRuns(db, 15),
      },
    };
  };

  async function runScheduledPatrol({ replaceWithLivePreset = false, preset = 'hot', forceKline = false, trigger = 'manual' } = {}) {
    if (syncInProgress) {
      throw new Error('已有一轮行情同步正在运行中，请稍候。');
    }
    syncInProgress = true;
    const startedAt = new Date().toISOString();
    try {
      updated = new Set();
      backupDaily(db, dbPath);
      const syncRes = await syncQuotesFromSteamDT(db, { replaceWithLivePreset, preset, forceKline, client, allowGlobalMcpFallback });
      acceptRound(syncRes);
      const ov = buildOverview();
      const schedRaw = getSchedulerConfig(db, { redactWebhook: false });
      const today = ov.portfolio.today;
      const sameDay = schedRaw.notifiedDate === today;
      const notifiedSet = new Set(sameDay ? (schedRaw.notifiedHashes || []) : []);
      const notifiedPrices = sameDay && schedRaw.notifiedPrices && typeof schedRaw.notifiedPrices === 'object'
        ? { ...schedRaw.notifiedPrices }
        : {};

      const buyKey = hash => ov.mode === 'profit' ? `profit:buy:${hash}` : `buy:${hash}`;
      // Re-alert same day if worstDiscount improved (dropped) by at least 0.02 (0.2折)
      const freshBuys = ov.actionQueue.buyCandidates.filter((b) => {
        if (syncRes.abortedReason || !updated.has(b.market_hash_name)) return false;
        const key = buyKey(b.market_hash_name);
        if (!notifiedSet.has(key)) return true;
        const prevWorst = Number(notifiedPrices[key]);
        return Number.isFinite(prevWorst) && b.worstDiscount != null && b.worstDiscount <= prevWorst - 0.02;
      });
      const freshSells = ov.actionQueue.sellReminders.filter((s) => !notifiedSet.has(`sell:${s.tradeId}`));

      const sentBuys = freshBuys.slice(0, 5);
      const sentSells = freshSells.slice(0, 5);
      let notifiedCount = 0;
      let notifyNote = '';

      if (schedRaw.webhookUrl && (sentBuys.length > 0 || sentSells.length > 0)) {
        const lines = [];
        if (ov.broadIndex?.broadMarketIndex != null) {
          const sign = (ov.broadIndex.diffYesterdayRatio || 0) >= 0 ? '+' : '';
          lines.push(`**CS2 大盘指数**：${ov.broadIndex.broadMarketIndex}（${sign}${ov.broadIndex.diffYesterdayRatio}%）`);
        }
        if (ov.portfolio.marketCircuitBreaker?.active) {
          lines.push(`⚠️ **大盘熔断提示**：${ov.portfolio.marketCircuitBreaker.message}`);
        }
        if (sentBuys.length > 0) {
          lines.push(ov.mode === 'profit' ? '**赚钱测算 · 假设回款，非实收**：' : '**购游省钱 · 待拍板买入机会**：');
          for (const b of sentBuys) {
            const key = buyKey(b.market_hash_name);
            const tag = (notifiedSet.has(key) ? '（降价续报）' : '') + (b.profit ? `（压力净利 ¥${b.profit.profit}/件 · ROI ${b.profit.roi}%）` : '');
            lines.push(
              `- **${b.display_name}**${tag}：${b.bestBuyPlatform} ¥${b.bestBuyPrice} / Steam ¥${b.steamAsk}，即时 ${(b.instantDiscount * 10).toFixed(2)}折 / 压力参考 ${(b.worstDiscount * 10).toFixed(2)}折，建议 ${b.suggestedQty} 件 → [去 ${b.bestBuyPlatform}](${b.links.bestBuyUrl}) | [看 Steam](${b.links.steamUrl})`
            );
          }
          if (freshBuys.length > sentBuys.length) {
            lines.push(`- （另有 ${freshBuys.length - sentBuys.length} 条买入机会未展开，请打开工作台查看）`);
          }
        }
        if (sentSells.length > 0) {
          lines.push('**冷却到期 / 积压提醒**：');
          for (const s of sentSells) {
            lines.push(`- [${s.mode === 'profit' ? '赚钱' : '省钱'}] **${s.display_name} × ${s.quantity}**：${s.actionHint} → [去 Steam 挂卖](${s.steamUrl})`);
          }
          if (freshSells.length > sentSells.length) {
            lines.push(`- （另有 ${freshSells.length - sentSells.length} 条上架提醒未展开）`);
          }
        }
        const appUrl = (process.env.APP_PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 4173}`).replace(/\/+$/, '');
        lines.push(`\n[打开 Steam Balance Desk 工作台](${appUrl}/)`);

        try {
          await sendWebhookNotification(schedRaw.webhookUrl, 'Steam Balance Desk 巡检提醒', lines.join('\n'));
          // Only mark actually delivered items as notified
          for (const b of sentBuys) {
            const key = buyKey(b.market_hash_name);
            notifiedSet.add(key);
            if (b.worstDiscount != null) notifiedPrices[key] = b.worstDiscount;
          }
          for (const s of sentSells) {
            notifiedSet.add(`sell:${s.tradeId}`);
          }
          notifiedCount = sentBuys.length + sentSells.length;
          notifyNote = `；已推送 ${sentBuys.length} 条买入 + ${sentSells.length} 条上架提醒`;
        } catch (err) {
          notifyNote = `；通知推送失败: ${err.message}`;
        }
      }

      const truncNote = syncRes.truncatedCount > 0 ? `（警告：监控池超上限，${syncRes.truncatedCount} 件未同步）` : '';
      const status = syncRes.abortedReason ? 'aborted' : syncRes.errors.length ? 'partial' : 'ok';
      const msg = syncRes.abortedReason
        ? `中止：${syncRes.abortedReason}（本轮已更新 ${syncRes.updated}/${syncRes.requested}）`
        : `同步完成：更新 ${syncRes.updated}/${syncRes.requested} 件（拉取 K 线 ${syncRes.klineFetchedCount} 件）${truncNote}${notifyNote}`;

      const finishedAt = new Date().toISOString();
      recordPatrolRun(db, {
        startedAt,
        finishedAt,
        trigger,
        status,
        updatedCount: syncRes.updated,
        requestedCount: syncRes.requested,
        buyHits: ov.actionQueue.buyCandidates.length,
        sellHits: ov.actionQueue.sellReminders.length,
        notifiedCount,
        message: msg,
      });

      saveSchedulerConfig(db, {
        lastRunAt: finishedAt,
        lastStatus: status,
        lastMessage: msg,
        notifiedDate: today,
        notifiedHashes: [...notifiedSet],
        notifiedPrices,
      });
      return { syncRes, overview: buildOverview() };
    } catch (err) {
      const finishedAt = new Date().toISOString();
      recordPatrolRun(db, {
        startedAt,
        finishedAt,
        trigger,
        status: 'error',
        message: err.message,
      });
      saveSchedulerConfig(db, {
        lastRunAt: finishedAt,
        lastStatus: 'error',
        lastMessage: err.message,
      });
      throw err;
    } finally {
      syncInProgress = false;
    }
  }

  function rescheduleTimer() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    const cfg = getSchedulerConfig(db, { redactWebhook: false });
    if (cfg.enabled && !autoSeed) {
      const ms = Math.max(15, cfg.intervalMinutes || 60) * 60 * 1000;
      schedulerTimer = setInterval(() => {
        runScheduledPatrol({ trigger: 'scheduled' }).catch((err) => {
          console.error('[scheduler] patrol failed:', err.message);
        });
      }, ms);
      schedulerTimer.unref();
    }
  }
  rescheduleTimer();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const denied = checkRequest(req, pathname, token);
      if (denied) return sendJson(res, denied[0], { error: denied[1] });
      if (autoSeed && /^\/api\/(steamdt|watchlist|scheduler)(\/|$)/.test(pathname)) return sendJson(res, 403, { error: '演示模式不连接外部服务' });
      if (syncInProgress && !['GET','HEAD'].includes(method) && pathname !== '/api/evaluate') return sendJson(res, 409, { error: '同步中，请稍后再试' });
      if (pathname.startsWith('/api/') && method !== 'GET' && pathname !== '/api/evaluate') backupDaily(db, dbPath);

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { status: 'ok', time: new Date().toISOString() });
      }

      if (method === 'GET' && pathname === '/api/overview') {
        return sendJson(res, 200, buildOverview());
      }

      if (method !== 'GET' && req.headers['x-desk-mode'] && req.headers['x-desk-mode'] !== getMode(db)) {
        return sendJson(res, 409, { error: '其他页面已切换模式，请刷新后重试' });
      }
      if (method === 'PUT' && pathname === '/api/mode') {
        const { mode } = await readJsonBody(req);
        const overview = atomic(db, () => { setMode(db, mode); return buildOverview(); });
        return sendJson(res, 200, overview);
      }
      if (method === 'GET' && pathname === '/api/backtest') {
        return sendJson(res, 200, backtest(db, getBeijingDateStr()));
      }
      if (method === 'GET' && pathname === '/api/replay') {
        return sendJson(res, 200, replay(loadAllItemsWithHistory(db), getBeijingDateStr(), getStrategy(db), url.searchParams.get('hash')));
      }
      if (method === 'PUT' && pathname === '/api/plan') {
        const body = await readJsonBody(req);
        savePlan(db, body, summarizeLedger(listTrades(db).filter(t => t.mode === getMode(db))).overall.verifiedProceedsCny);
        return sendJson(res, 200, buildOverview());
      }
      if (method === 'POST' && pathname === '/api/paper/buy') {
        const body = await readJsonBody(req);
        buyPaper(db, buildOverview().portfolio, body.hash, true, body.verifiedQuote, autoSeed);
        return sendJson(res, 201, buildOverview());
      }
      if (method === 'POST' && pathname === '/api/paper/bid') {
        const body = await readJsonBody(req);
        markBid(db, body.id, body.bid, getBeijingDateStr());
        return sendJson(res, 200, buildOverview());
      }
      if (method === 'POST' && pathname === '/api/paper/reset') {
        const body = await readJsonBody(req);
        if (body.confirm !== true) throw new Error('请确认清空模拟盘');
        db.prepare('DELETE FROM paper_entries WHERE mode=?').run(getMode(db));
        return sendJson(res, 200, buildOverview());
      }
      if (method === 'POST' && pathname === '/api/evaluate') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, buildOverview(body.strategy || body));
      }

      if (method === 'PUT' && pathname === '/api/strategy') {
        const body = await readJsonBody(req);
        saveStrategy(db, body);
        return sendJson(res, 200, buildOverview());
      }

      if (method === 'POST' && pathname === '/api/strategy/reset') {
        resetStrategy(db);
        return sendJson(res, 200, buildOverview());
      }

      if (method === 'GET' && pathname === '/api/trades') {
        const mode = getMode(db);
        const trades = listTrades(db).filter(t => t.mode === mode);
        return sendJson(res, 200, { mode, summary: summarizeLedger(trades), trades, cash: mode === 'profit' ? cashSummary(trades) : null });
      }

      if (method === 'POST' && pathname === '/api/trades') {
        const body = await readJsonBody(req);
        if (!body.market_hash_name || !(Number(body.unit_buy_cost) > 0) || !(Number(body.buy_ref_steam_price) > 0)) {
          return sendJson(res, 400, { error: '请填写完整的饰品名、单件买入成本和买入时 Steam 参考价' });
        }
        const strategy = getStrategy(db);
        if (body.status && body.status !== 'cooldown') throw new Error('请先记录买入，再核对售出');
        const created = createTrade(db, { ...body, steam_fee_factor: strategy.steamFeeFactor, estimated_discount: null,
          actual_net_proceeds_cny: null, sold_at: null, is_estimated_proceeds: false });
        return sendJson(res, 201, { trade: created, overview: buildOverview() });
      }

      const tradeMatch = pathname.match(/^\/api\/trades\/(\d+)$/);
      if (tradeMatch) {
        const tradeId = Number(tradeMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = updateTrade(db, tradeId, body);
          if (!updated) return sendJson(res, 404, { error: '记录不存在' });
          return sendJson(res, 200, { trade: updated, overview: buildOverview() });
        }
        if (method === 'DELETE') {
          const ok = deleteTrade(db, tradeId);
          if (!ok) return sendJson(res, 404, { error: '记录不存在' });
          return sendJson(res, 200, { deleted: true, overview: buildOverview() });
        }
      }

      if (method === 'POST' && pathname === '/api/import') {
        const body = await readJsonBody(req);
        const result = importMarketData(db, body);
        acceptRound(result);
        return sendJson(res, 200, { result, overview: buildOverview() });
      }

      if (method === 'GET' && pathname === '/api/steamdt') {
        return sendJson(res, 200, getSteamDTConfig(db, { redact: true, allowGlobalMcpFallback }));
      }

      if (method === 'PUT' && pathname === '/api/steamdt') {
        const body = await readJsonBody(req);
        const saved = saveSteamDTConfig(db, body, allowGlobalMcpFallback);
        return sendJson(res, 200, saved);
      }

      if (method === 'GET' && pathname === '/api/steamdt/search') {
        const q = url.searchParams.get('q') || '';
        const resSearch = await steamdtSearchItems(db, q, allowGlobalMcpFallback);
        return sendJson(res, 200, resSearch);
      }

      if (method === 'POST' && pathname === '/api/steamdt/sync') {
        const body = await readJsonBody(req);
        const out = await runScheduledPatrol({
          replaceWithLivePreset: Boolean(body.replaceWithLivePreset),
          preset: body.preset === 'arbitrage' ? 'arbitrage' : 'hot',
          forceKline: Boolean(body.forceKline),
          trigger: 'manual',
        });
        return sendJson(res, 200, out);
      }

      if (method === 'POST' && pathname === '/api/watchlist/add') {
        const body = await readJsonBody(req);
        if (!body.market_hash_name) return sendJson(res, 400, { error: '缺少 market_hash_name' });
        if (syncInProgress) return sendJson(res, 409, { error: '同步中，请稍后再试' });
        let r;
        updated = new Set();
        syncInProgress = true;
        try {
          r = await syncSingleItemFromSteamDT(db, {
            market_hash_name: String(body.market_hash_name).trim(),
            display_name: body.display_name ? String(body.display_name).trim() : undefined,
            category: body.category || 'CS2 饰品',
            forceKline: true, client, allowGlobalMcpFallback,
          });
          acceptRound({ updatedHashes: [r.item.market_hash_name] });
        } finally { syncInProgress = false; }
        return sendJson(res, 200, { added: r, overview: buildOverview() });
      }

      if (method === 'POST' && pathname === '/api/watchlist/batch') {
        const body = await readJsonBody(req);
        const parsed = parseBatchWatchlistInput(body.items ?? body.text ?? '');
        if (parsed.length === 0) {
          return sendJson(res, 400, { error: '未解析到有效的饰品 Hash Name（请每行填一个英文 market_hash_name，或粘贴 JSON 数组）' });
        }
        const batch = parsed.slice(0, 50);
        if (syncInProgress) {
          return sendJson(res, 409, { error: '已有一轮行情同步正在运行中，请稍候。' });
        }
        syncInProgress = true;
        try {
          updated = new Set();
          const syncRes = await syncQuotesFromSteamDT(db, {
            marketHashNames: batch, client, allowGlobalMcpFallback,
            forceKline: Boolean(body.forceKline),
          });
          acceptRound(syncRes);
          return sendJson(res, 200, {
            parsedCount: parsed.length,
            syncedBatchCount: batch.length,
            syncRes,
            overview: buildOverview(),
          });
        } finally {
          syncInProgress = false;
        }
      }

      if (method === 'DELETE' && pathname.startsWith('/api/watchlist/')) {
        const hash = decodeURIComponent(pathname.slice('/api/watchlist/'.length));
        const deleted = deleteItemByHash(db, hash);
        if (!deleted) return sendJson(res, 404, { error: '监控池中不存在该饰品' });
        return sendJson(res, 200, { deleted: true, overview: buildOverview() });
      }

      if (method === 'PUT' && pathname === '/api/scheduler') {
        const body = await readJsonBody(req);
        const saved = saveSchedulerConfig(db, { enabled: body.enabled, intervalMinutes: body.intervalMinutes, webhookUrl: body.webhookUrl });
        rescheduleTimer();
        return sendJson(res, 200, { scheduler: saved, overview: buildOverview() });
      }

      if (method === 'POST' && pathname === '/api/scheduler/test-webhook') {
        const body = await readJsonBody(req);
        const raw = getSchedulerConfig(db, { redactWebhook: false });
        const targetUrl = (body.webhookUrl || raw.webhookUrl || '').trim();
        if (!targetUrl) return sendJson(res, 400, { error: '请先填写钉钉或飞书 Webhook URL' });
        const r = await sendWebhookNotification(
          targetUrl,
          'Steam Balance Desk 测试通知',
          'Webhook 连通性验证成功。后续定时巡检发现低折推荐机会或冷却到期可上架持仓时将自动通知你。'
        );
        return sendJson(res, 200, r);
      }

      if (method === 'POST' && pathname === '/api/demo/reset') {
        if (!autoSeed) return sendJson(res, 403, { error: '个人库禁止重置为演示数据' });
        const body = await readJsonBody(req);
        if (body.confirm !== true) {
          return sendJson(res, 400, { error: '重置演示库请传入 confirm: true 二次确认' });
        }
        const resSeed = seedDemoData(db, { reset: true });
        return sendJson(res, 200, { seeded: resSeed, overview: buildOverview() });
      }

      if (method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStatic(res, pathname);
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '请求处理失败' });
    }
  });

  server.on('close', () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    try {
      db.close();
    } catch {
      // already closed
    }
  });

  return { server, db, token };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT || (demo ? 4174 : 4173));
  const { server, token } = createAppServer(demo ? { autoSeed: true, dbPath: path.resolve(__dirname, '../data/demo.db') } : {});
  server.listen(port, '127.0.0.1', () => {
    console.log(`Steam Balance Desk ${demo ? '离线演示' : '个人版'} · 仅本机使用，请勿转发：http://127.0.0.1:${port}/#token=${token}`);
  });
}
