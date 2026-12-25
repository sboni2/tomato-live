import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { openDb } from './db.js';
import { RiderIndex } from './geo.js';
import { createOrders } from './orders.js';
import { createDispatch } from './dispatch.js';
import { createSupport } from './support.js';
import { spec, docsHtml } from './openapi.js';
import * as h from './http.js';

export function createApp(cfg) {
  const db = openDb(cfg.dbPath);
  const riders = new RiderIndex(cfg.riderOfflineMs);
  const emitter = new EventEmitter().setMaxListeners(0);
  const bus = { emit: (orderId, type, data) => emitter.emit(`sse:${orderId}`, type, data) };
  const orders = createOrders({ db, riders, bus, cfg });
  const dispatch = createDispatch({ db, riders, orders, cfg });
  const support = createSupport({ db, riders, orders, cfg });
  const limit = h.rateLimiter(cfg.rateLimitPerMin);
  const streams = new Set();

  if (cfg.adminEmail && cfg.adminPassword)
    db.run("INSERT OR IGNORE INTO users(id,role,email,password,name) VALUES(?,'admin',?,?,'admin')",
      h.id('adm'), cfg.adminEmail.toLowerCase(), h.hashPassword(cfg.adminPassword));

  function authed(req, url, ...roles) {
    const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? (url.pathname.endsWith('/track') ? url.searchParams.get('token') : null);
    if (!token) h.fail(401, 'UNAUTHORIZED', 'Missing bearer token');
    const user = h.verifyJwt(token, cfg.jwtSecret);
    if (roles.length && !roles.includes(user.role)) h.fail(403, 'FORBIDDEN', 'Your role cannot do this');
    return user;
  }
  const self = (user, riderId) => { if (user.id !== riderId) h.fail(403, 'FORBIDDEN', 'Not your rider account'); };
  const body = async (req) => h.parseJson(await h.readBody(req));
  const session = (user) => ({ id: user.id, token: h.signJwt(user, cfg.jwtSecret) });

  const routes = [];
  const route = (method, pattern, fn) => routes.push([method, new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`), fn]);

  route('GET', '/', (req, res) => { res.writeHead(302, { location: '/docs' }); res.end(); });
  route('GET', '/health', (req, res) => h.send(res, 200, { ok: true }));
  route('GET', '/openapi.json', (req, res) => h.send(res, 200, spec));
  route('GET', '/docs', (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(docsHtml); });

  route('POST', '/api/auth/register', async (req, res) => {
    limit(`reg:${req.socket.remoteAddress}`);
    const b = await body(req);
    if (!['customer', 'restaurant', 'rider'].includes(b.role)) h.fail(400, 'VALIDATION_ERROR', 'role must be customer, restaurant or rider');
    const email = h.str(b.email, 'email', 200).toLowerCase();
    const password = h.str(b.password, 'password', 200);
    if (password.length < 8) h.fail(400, 'VALIDATION_ERROR', 'password needs 8+ characters');
    const loc = b.location ? h.point(b.location) : {};
    if (b.role === 'restaurant' && !b.location) h.fail(400, 'VALIDATION_ERROR', 'restaurants need a location');
    if (db.get('SELECT 1 FROM users WHERE email=?', email)) h.fail(409, 'EMAIL_TAKEN', 'Email already registered');
    const user = { id: h.id(b.role.slice(0, 3)), role: b.role };
    db.run('INSERT INTO users(id,role,email,password,name,lat,lng) VALUES(?,?,?,?,?,?,?)', user.id, b.role, email,
      h.hashPassword(password), h.str(b.name ?? email, 'name', 200), loc.lat ?? null, loc.lng ?? null);
    h.send(res, 201, session(user));
  });

  route('POST', '/api/auth/login', async (req, res) => {
    limit(`login:${req.socket.remoteAddress}`);
    const b = await body(req);
    const user = db.get('SELECT * FROM users WHERE email=?', h.str(b.email, 'email', 200).toLowerCase());
    const pw = h.str(b.password, 'password', 200);
    if (!user?.password || !h.checkPassword(pw, user.password)) h.fail(401, 'UNAUTHORIZED', 'Wrong email or password');
    h.send(res, 200, session(user));
  });

  route('POST', '/api/eval/actors', async (req, res) => {
    if (!cfg.enableEval) h.fail(404, 'NOT_FOUND', 'Route not found');
    const b = await body(req);
    const near = h.point(b.near, 'near');
    const cap = h.int(b.rider_capacity ?? 2, 'rider_capacity', 1, 10);
    const counts = Object.fromEntries(['riders', 'restaurants', 'customers'].map((k) => [k, h.int(b[k] ?? 0, k, 0, 1000)]));
    const jitter = () => (Math.random() - 0.5) * 0.01;
    const make = (role, n) => Array.from({ length: n }, () => {
      const user = { id: h.id(role.slice(0, 3)), role };
      db.run('INSERT INTO users(id,role,name,capacity,lat,lng) VALUES(?,?,?,?,?,?)', user.id, role, role, cap, near.lat + jitter(), near.lng + jitter());
      return { ...session(user), ...(role === 'rider' && { capacity: cap }) };
    });
    h.send(res, 200, db.tx(() => ({ riders: make('rider', counts.riders), restaurants: make('restaurant', counts.restaurants), customers: make('customer', counts.customers) })));
  });

  route('POST', '/api/orders', async (req, res, url) => {
    const user = authed(req, url, 'customer');
    limit(`order:${user.id}`);
    const { order, replayed } = orders.create(user, req.headers['idempotency-key'], await body(req));
    h.send(res, replayed ? 200 : 201, order, replayed ? { 'idempotent-replay': 'true' } : {});
  });

  route('GET', '/api/orders/:id', (req, res, url, orderId) => {
    const user = authed(req, url);
    const o = orders.find(orderId);
    if (!orders.canSee(user, o)) h.fail(403, 'FORBIDDEN', 'Not your order');
    h.send(res, 200, orders.view(o));
  });

  route('POST', '/api/orders/:id/status', async (req, res, url, orderId) => {
    const user = authed(req, url);
    h.send(res, 200, orders.transition(user, orderId, (await body(req)).status));
  });

  route('GET', '/api/orders/:id/track', (req, res, url, orderId) => {
    const user = authed(req, url);
    const o = orders.find(orderId);
    if (!orders.canSee(user, o)) h.fail(403, 'FORBIDDEN', 'Not your order');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    const write = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    write('snapshot', orders.view(o));
    const key = `sse:${orderId}`;
    emitter.on(key, write);
    const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
    streams.add(res);
    req.on('close', () => { clearInterval(beat); emitter.off(key, write); streams.delete(res); });
  });

  route('POST', '/api/riders/:id/location', async (req, res, url, riderId) => {
    self(authed(req, url, 'rider'), riderId);
    riders.ping(riderId, h.point(await body(req), 'body'));
    for (const { id: orderId } of db.all("SELECT id FROM orders WHERE rider_id=? AND status NOT IN ('DELIVERED','CANCELLED')", riderId)) {
      if (!emitter.listenerCount(`sse:${orderId}`)) continue;
      const v = orders.view(orders.find(orderId));
      bus.emit(orderId, 'location', { order_id: orderId, status: v.status, rider_location: v.rider_location, eta_seconds: v.eta_seconds });
    }
    h.send(res, 200, { ok: true });
  });

  route('GET', '/api/riders/:id/offers', (req, res, url, riderId) => {
    self(authed(req, url, 'rider'), riderId);
    h.send(res, 200, { offers: dispatch.pending(riderId) });
  });

  route('POST', '/api/riders/:id/offers/:offerId/accept', (req, res, url, riderId, offerId) => {
    self(authed(req, url, 'rider'), riderId);
    h.send(res, 200, dispatch.accept(riderId, offerId));
  });

  route('POST', '/api/payments/webhook', async (req, res) => {
    const raw = await h.readBody(req);
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(req.headers['x-signature'] ?? '');
    const expected = m && createHmac('sha256', cfg.webhookSecret).update(`${m[1]}.${raw}`).digest('hex');
    if (!m || !h.safeEqual(expected, m[2].toLowerCase())) h.fail(401, 'BAD_SIGNATURE', 'Invalid signature');
    if (Math.abs(Date.now() / 1000 - Number(m[1])) > cfg.webhookToleranceSec) h.fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
    const event = h.parseJson(raw);
    h.str(event.id, 'id', 200);
    if (event.type !== 'payment.succeeded') return h.send(res, 200, { received: true, ignored: true });
    orders.pay(event);
    h.send(res, 200, { received: true });
  });

  route('POST', '/api/support/ask', async (req, res, url) => {
    const user = authed(req, url, 'customer', 'admin');
    limit(`support:${user.id}`);
    const b = await body(req);
    const orderId = b.order_id === undefined ? undefined : h.str(b.order_id, 'order_id', 100);
    h.send(res, 200, await support.ask(user, h.str(b.question, 'question'), orderId));
  });

  route('GET', '/api/ops/delays', (req, res, url) => { authed(req, url, 'admin'); h.send(res, 200, { delays: support.delayReport() }); });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      for (const [method, re, fn] of routes) {
        const m = req.method === method && re.exec(url.pathname);
        if (m) return await fn(req, res, url, ...m.slice(1));
      }
      h.fail(404, 'NOT_FOUND', 'Route not found');
    } catch (e) {
      const known = e instanceof h.ApiError;
      if (!known) console.error(e);
      if (res.headersSent) return res.end();
      h.send(res, known ? e.status : 500, { error: { code: known ? e.code : 'INTERNAL', message: known ? e.message : 'Internal error', ...(e.details && { details: e.details }) } });
    }
  });

  return {
    server, db, riders, orders, dispatch,
    listen: (port = cfg.port) => new Promise((r) => server.listen(port, () => { dispatch.start(); r(server.address().port); })),
    async close() { dispatch.stop(); for (const s of streams) s.end(); server.closeAllConnections(); await new Promise((r) => server.close(r)); db.close(); },
  };
}
