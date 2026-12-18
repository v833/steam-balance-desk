import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../src/server.mjs';
import { seedDemoData } from '../src/seed.mjs';

async function start(t, autoSeed) {
  const { server, token, db } = createAppServer({ dbPath: ':memory:', autoSeed, allowGlobalMcpFallback: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = async (path, method = 'GET', body, status = 200) => {
    const response = await fetch(`${url}/api/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, path);
    return response.json();
  };
  return { api, db };
}

test('offline guide supports a practice order without changing the ledger or enabling external services', async t => {
  const { api } = await start(t, true);
  const before = await api('overview');
  assert.equal(before.demo, true);
  assert.equal(before.steamdt.hasApiKey, false);
  assert.equal(before.lab.plan.target, 298);
  assert.equal(before.lab.savings.remaining, 213);
  const hash = before.portfolio.items[0].market_hash_name;
  const after = await api('paper/buy', 'POST', { hash }, 201);
  assert.equal(after.lab.orders.length, 1);
  assert.equal(after.lab.orders[0].manual, true);
  assert.equal(after.lab.observations, 0);
  assert.deepEqual(after.ledger, before.ledger);
  assert.deepEqual(after.lab.savings, before.lab.savings);
  await api('steamdt/sync', 'POST', {}, 403);
  await api('scheduler/test-webhook', 'POST', {}, 403);
});

test('a personal server never accepts demo prices, including a client claiming to be in demo mode', async t => {
  const { api, db } = await start(t, false);
  seedDemoData(db);
  const before = await api('overview');
  const hash = before.portfolio.items[0].market_hash_name;
  await api('paper/buy', 'POST', { hash, demo: true }, 400);
  await api('paper/buy', 'POST', { hash, verifiedQuote: { cost: 60, ask: 100 }, demo: true }, 400);
  assert.equal((await api('overview')).lab.orders.length, 0);
});

test('clearing the stored SteamDT key restores the previous source without returning the key', async t => {
  const { api } = await start(t, false);
  const original = await api('steamdt');
  const apiKey = 'example-for-offline-test';
  const saved = await api('steamdt', 'PUT', { apiKey });
  assert.equal(saved.source, 'local_db');
  assert.ok(!JSON.stringify(saved).includes(apiKey));
  const cleared = await api('steamdt', 'PUT', { apiKey: '' });
  assert.equal(cleared.source, original.source);
  assert.equal(cleared.hasApiKey, original.hasApiKey);
});
