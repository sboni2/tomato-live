// 100 moving riders, 200 orders. Usage: BASE_URL=... WEBHOOK_SECRET=... npm run simulate
import { createHmac, randomUUID } from 'node:crypto';
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS || 100), ORDERS = Number(process.env.ORDERS || 200), CAP = 2;
const near = { lat: 13.05, lng: 80.25 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, { method, body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json() };
}
const a = (await call('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: CAP })).body;
const owner = new Map(), carrying = new Map(a.riders.map((r) => [r.id, new Set()]));
let delivered = 0, violations = 0, done = false;
const status = (id, token, s) => call('POST', `/api/orders/${id}/status`, token, { status: s });

async function rider(r) {
  const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  let lastPing = 0;
  await sleep(Math.random() * 1000);
  while (!done) {
    if (Date.now() - lastPing >= 5000) {
      pos.lat += (Math.random() - 0.5) * 0.001; pos.lng += (Math.random() - 0.5) * 0.001;
      await call('POST', `/api/riders/${r.id}/location`, r.token, pos); lastPing = Date.now();
    }
    const mine = carrying.get(r.id);
    for (const f of (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers) {
      if ((await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token)).status !== 200) continue;
      if (owner.has(f.order_id) && owner.get(f.order_id) !== r.id) violations++;
      owner.set(f.order_id, r.id); mine.add(f.order_id);
      if (mine.size > CAP) violations++;
      sleep(4000 + Math.random() * 6000).then(async () => {
        await status(f.order_id, r.token, 'PICKED_UP');
        await sleep(3000);
        mine.delete(f.order_id);
        if ((await status(f.order_id, r.token, 'DELIVERED')).status === 200) delivered++;
      });
    }
    await sleep(1000);
  }
}

async function order(i) {
  await sleep((i / ORDERS) * 60_000);
  const c = a.customers[i % a.customers.length], rest = a.restaurants[i % a.restaurants.length];
  const o = (await call('POST', '/api/orders', c.token, { restaurant_id: rest.id }, { 'idempotency-key': randomUUID() })).body;
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await call('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await status(o.id, rest.token, 'ACCEPTED');
  await status(o.id, rest.token, 'READY');
}

const loops = a.riders.map(rider);
const started = Date.now();
await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
while (delivered < ORDERS && Date.now() - started < 240_000) await sleep(1000);
done = true; await Promise.all(loops);
console.log({ orders: ORDERS, assigned: owner.size, delivered, violations, seconds: Math.round((Date.now() - started) / 1000) });
process.exit(violations || delivered < ORDERS ? 1 : 0);
