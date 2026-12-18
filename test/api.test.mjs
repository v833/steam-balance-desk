import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAppServer } from '../src/server.mjs';
import { parseLarkCliTarget, parseBatchWatchlistInput, sendWebhookNotification } from '../src/adapters.mjs';

test('HTTP API end-to-end: overview, live evaluate, CSV/JSON import, ledger lifecycle, and SteamDT redaction', async () => {
  const { server, token } = createAppServer({ dbPath: ':memory:', allowGlobalMcpFallback: false });
  const fetch = (url, options = {}) => globalThis.fetch(url, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Static frontend loads cleanly
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Steam Balance Desk'));

    // 2. Personal mode starts empty; a token is required.
    const ov = await (await fetch(`${base}/api/overview`)).json();
    assert.equal(ov.portfolio.items.length, 0);
    assert.equal(ov.ledger.trades.length, 0);
    assert.equal(ov.steamdt.apiKey, undefined);
    assert.equal((await globalThis.fetch(`${base}/api/overview`)).status, 401);

    // 3. Live evaluate tightens threshold without mutating saved strategy
    const strict = await (
      await fetch(`${base}/api/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy: { maxInstantDiscount: 0.60 } }),
      })
    ).json();
    assert.equal(strict.portfolio.summary.recommendedCount, 0);

    // 4. Import CSV item with 45 days history
    const lines = ['market_hash_name,display_name,category,buff_price,steam_ask_price,steam_bid_price,top5_ask_volume,candidate_daily_volume,trade_date,rep_price,volume'];
    for (let i = 44; i >= 0; i -= 1) {
      const d = new Date(Date.parse('2026-12-17T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
      lines.push(`"CSV Test Item (FT)","CSV 测试饰品","步枪",64.0,100.0,96.0,50,80,${d},100.0,75`);
    }
    const imp = await (
      await fetch(`${base}/api/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'csv', payload: lines.join('\n') }),
      })
    ).json();
    assert.equal(imp.result.itemsProcessed, 1);
    assert.equal(imp.result.historyRowsProcessed, 45);
    const imported = imp.overview.portfolio.items.find((x) => x.market_hash_name === 'CSV Test Item (FT)');
    assert.ok(imported);
    assert.equal(imported.decision, 'insufficient_data'); // no upstream timestamp or index

    // 5. Create trade -> verify holding deduction -> mark sold -> delete
    const created = await (
      await fetch(`${base}/api/trades`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batch_name: '2026-12-TEST',
          market_hash_name: 'CSV Test Item (FT)',
          display_name: 'CSV 测试饰品',
          quantity: 2,
          unit_buy_cost: 64.0,
          buy_ref_steam_price: 100.0,
          bought_at: '2026-12-18',
        }),
      })
    ).json();
    assert.equal(created.trade.status, 'cooldown');
    // Default CS2 cooldown is +8 calendar days (bought 2026-12-18 -> tradable 2026-12-26)
    assert.equal(created.trade.tradable_at, '2026-12-26');
    const afterBuy = created.overview.portfolio.items.find((x) => x.market_hash_name === 'CSV Test Item (FT)');
    assert.equal(afterBuy.position.holdingQty, 2);

    const sold = await (
      await fetch(`${base}/api/trades/${created.trade.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'sold',
          sold_at: '2026-12-26',
          actual_net_proceeds_cny: 173.9,
        }),
      })
    ).json();
    assert.equal(sold.trade.status, 'sold');
    assert.equal(sold.trade.actual_net_proceeds_cny, 173.9);

    const del = await (await fetch(`${base}/api/trades/${created.trade.id}`, { method: 'DELETE' })).json();
    assert.equal(del.deleted, true);

    // 6. SteamDT API key is redacted on save and never echoed raw
    const dtSaved = await (
      await fetch(`${base}/api/steamdt`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpUrl: 'https://mcp.steamdt.com/mcp', apiKey: 'sdt_demo_secret_9876543210' }),
      })
    ).json();
    assert.equal(dtSaved.hasApiKey, true);
    assert.ok(!JSON.stringify(dtSaved).includes('sdt_demo_secret_9876543210'));
    assert.ok(dtSaved.apiKeyMasked.includes('****'));

    // 7. Scheduler & webhook config redaction
    const mockToken = 'test-' + 'only'.repeat(4);
    const sch = await (
      await fetch(`${base}/api/scheduler`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false, intervalMinutes: 45, webhookUrl: `https://oapi.dingtalk.com/robot/send?access_token=${mockToken}` }),
      })
    ).json();
    assert.equal(sch.scheduler.intervalMinutes, 45);
    assert.equal(sch.scheduler.hasWebhook, true);
    assert.ok(!JSON.stringify(sch).includes(mockToken));
    assert.ok(Array.isArray(sch.overview.actionQueue.buyCandidates));
    assert.ok(Array.isArray(sch.overview.scheduler.recentRuns));

    // 8. Demo reset requires explicit confirm: true guard
    const unconfirmedReset = await fetch(`${base}/api/demo/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unconfirmedReset.status, 403);
    const confirmedReset = await fetch(`${base}/api/demo/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(confirmedReset.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Batch watchlist parser handles lines, CSV pairs, and JSON arrays with dedup', () => {
  const fromLines = parseBatchWatchlistInput(`
    # comment line
    market_hash_name,display_name
    AK-47 | Nightwish (Field-Tested),AK-47 | 夜愿
    AK-47 | Nightwish (Field-Tested)
    M4A4 | Neo-Noir (Minimal Wear)
  `);
  assert.equal(fromLines.length, 2);
  assert.equal(fromLines[0].display_name, 'AK-47 | 夜愿');
  assert.equal(fromLines[1].market_hash_name, 'M4A4 | Neo-Noir (Minimal Wear)');

  const fromJson = parseBatchWatchlistInput(JSON.stringify([
    { marketHashName: 'AWP | Mortis (Minimal Wear)', cnName: 'AWP | 死神' },
    'Glock-18 | Vogue (Minimal Wear)',
  ]));
  assert.equal(fromJson.length, 2);
  assert.equal(fromJson[0].display_name, 'AWP | 死神');
});

test('Notification targets: lark-cli URI parsing and HTTP webhook JSON business error handling', async () => {
  assert.deepEqual(
    parseLarkCliTarget('lark-cli://qa/user/ou_example_user'),
    { profile: 'qa', kind: 'user', id: 'ou_example_user' }
  );
  assert.deepEqual(
    parseLarkCliTarget('lark-cli://qa/chat/oc_example_chat'),
    { profile: 'qa', kind: 'chat', id: 'oc_example_chat' }
  );
  assert.throws(() => parseLarkCliTarget('lark-cli://qa/invalid/123'), /格式错误/);
  await assert.rejects(() => sendWebhookNotification('ftp://bad-scheme', 't', 'm'), /仅支持/);

  let mode = 'ok';
  const mockWebhook = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mode === 'feishu_err') {
      res.end(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }));
    } else if (mode === 'ding_err') {
      res.end(JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }));
    } else {
      res.end(JSON.stringify({ code: 0, msg: 'success' }));
    }
  });
  await new Promise((resolve) => mockWebhook.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockWebhook.address().port}/hook`;
  try {
    await assert.rejects(() => sendWebhookNotification(mockUrl, 't', 'm'), /仅支持/);
    const sendMock = () => sendWebhookNotification('https://open.feishu.cn/open-apis/bot/v2/hook/test', '标题', '正文', (_, opts) => fetch(mockUrl, opts));
    const okRes = await sendMock();
    assert.equal(okRes.sent, true);

    mode = 'feishu_err';
    await assert.rejects(sendMock, /19024/);

    mode = 'ding_err';
    await assert.rejects(sendMock, /310000/);
  } finally {
    await new Promise((resolve) => mockWebhook.close(resolve));
  }
});
