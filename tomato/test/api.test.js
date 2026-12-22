import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const secret = 'whsec_aiopen_r2_test', near = { lat: 13.05, lng: 80.25 };
let app, base;
before(async () => {
  app = createApp(loadConfig({ dbPath: ':memory:', webhookSecret: secret, enableEval: true, tickMs: 20, offerTtlMs: 400, rateLimitPerMin: 100000, anthropicKey: undefined }));
  base = `http://127.0.0.1:${await app.listen(0)}`;
});
after(() => app.close());

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(base + path, { method, body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json() };
}
const actors = async (riders, rider_capacity = 2) => (await call('POST', '/api/eval/actors', null, { riders, restaurants: 1, customers: 1, near, rider_capacity })).body;
const order = (a, key = randomUUID()) => call('POST', '/api/orders', a.customers[0].token, { restaurant_id: a.restaurants[0].id }, { 'idempotency-key': key });
function webhook(o, evt = randomUUID(), key = secret, t = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify({ id: evt, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  return call('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', key).update(`${t}.${raw}`).digest('hex')}` });
}
const status = (id, who, s) => call('POST', `/api/orders/${id}/status`, who.token, { status: s });
async function ready(a) {
  const o = (await order(a)).body;
  await webhook(o); await status(o.id, a.restaurants[0], 'ACCEPTED'); await status(o.id, a.restaurants[0], 'READY');
  return o;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ping = (r) => call('POST', `/api/riders/${r.id}/location`, r.token, near);
const offers = async (r) => (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r, f) => call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
// Rider index is shared by all tests, so each test starts with nobody online.
const offline = () => { app.riders.riders.clear(); app.riders.cells.clear(); app.db.run('DELETE FROM jobs'); app.db.run("UPDATE offers SET status='EXPIRED' WHERE status='PENDING'"); };

test('parallel creates with one key make one order', async () => {
  const a = await actors(0), key = randomUUID();
  const res = await Promise.all(Array.from({ length: 10 }, () => order(a, key)));
  assert.equal(new Set(res.map((r) => r.body.id)).size, 1);
  assert.equal(res.filter((r) => r.status === 201).length, 1);
});

test('payment gates acceptance; forged, stale and replayed webhooks fail', async () => {
  const a = await actors(0), o = (await order(a)).body;
  assert.equal((await status(o.id, a.restaurants[0], 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await webhook(o, 'e1', 'wrong')).status, 401);
  assert.equal((await webhook(o, 'e2', secret, 1000)).status, 401);
  assert.equal((await webhook(o, 'e3')).status, 200);
  assert.equal((await webhook(o, 'e3')).status, 409);
  assert.equal((await status(o.id, a.restaurants[0], 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
});

test('late accept loses and the offer moves to the next rider', async () => {
  offline();
  const a = await actors(2); await Promise.all(a.riders.map(ping));
  const o = await ready(a); await sleep(100);
  const first = (await offers(a.riders[0]))[0] ? a.riders[0] : a.riders[1];
  const second = a.riders.find((r) => r !== first);
  const [late] = await offers(first);
  await sleep(500);
  assert.equal((await accept(first, late)).body.error.code, 'OFFER_EXPIRED');
  const [next] = await offers(second);
  assert.equal(next.order_id, o.id);
  assert.equal((await accept(second, next)).status, 200);
  assert.equal((await accept(second, next)).status, 200); // retry is harmless
});

test('parallel dispatch never exceeds capacity or double assigns', async () => {
  offline();
  const a = await actors(5, 2); await Promise.all(a.riders.map(ping));
  const made = await Promise.all(Array.from({ length: 25 }, () => ready(a)));
  const won = new Map();
  for (let round = 0; round < 15; round++) {
    await sleep(40);
    const all = await Promise.all(a.riders.map(async (r) => [r, await offers(r)]));
    await Promise.all(all.flatMap(([r, list]) => list.flatMap((f) => [0, 1].map(async () => {
      if ((await accept(r, f)).status === 200) won.set(f.order_id, (won.get(f.order_id) ?? new Set()).add(r.id));
    }))));
  }
  assert.equal(won.size, 10); // 5 riders x capacity 2
  assert.ok([...won.values()].every((s) => s.size === 1));
  for (const r of a.riders) assert.ok([...won.values()].filter((s) => s.has(r.id)).length <= 2);
  assert.ok(made.length === 25);
});

test('SSE sends snapshot then location; support is grounded and scoped', async () => {
  offline();
  const a = await actors(1); await ping(a.riders[0]);
  const o = await ready(a); await sleep(100);
  await accept(a.riders[0], (await offers(a.riders[0]))[0]);
  const ac = new AbortController();
  const res = await fetch(`${base}/api/orders/${o.id}/track?token=${a.customers[0].token}`, { signal: ac.signal });
  const reader = res.body.getReader();
  let text = '';
  const until = async (s) => { while (!text.includes(s)) text += Buffer.from((await reader.read()).value).toString(); };
  await until('event: snapshot'); await ping(a.riders[0]); await until('event: location');
  assert.match(text, /eta_seconds/);
  ac.abort();
  const s = await call('POST', '/api/support/ask', a.customers[0].token, { question: 'where is my order?' });
  assert.equal(s.body.status, 'READY');
  const other = await actors(0);
  assert.equal((await call('POST', '/api/support/ask', other.customers[0].token, { question: 'status?', order_id: o.id })).status, 403);
});

test('silent riders drop out of the index', () => {
  offline();
  app.riders.ping('x', near, Date.now() - 61_000);
  assert.equal(app.riders.nearby(near, 1000).length, 0);
});
