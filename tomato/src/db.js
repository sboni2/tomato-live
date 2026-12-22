import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
  email TEXT UNIQUE, password TEXT, name TEXT, capacity INTEGER NOT NULL DEFAULT 2, lat REAL, lng REAL);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, restaurant_id TEXT NOT NULL, rider_id TEXT,
  status TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'PENDING', total REAL NOT NULL, items TEXT NOT NULL,
  pickup_lat REAL, pickup_lng REAL, drop_lat REAL, drop_lng REAL,
  idem_key TEXT NOT NULL, idem_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(customer_id, idem_key));
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id, status);
CREATE TABLE IF NOT EXISTS order_events(order_id TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS offers(
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL, rider_id TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
-- The database itself forbids two live or two accepted offers for one order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
CREATE INDEX IF NOT EXISTS offers_status ON offers(status, expires_at);
CREATE TABLE IF NOT EXISTS jobs(order_id TEXT PRIMARY KEY, run_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS webhook_events(id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

export function openDb(path) {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000;');
  raw.exec(SCHEMA);
  const cache = new Map();
  const stmt = (sql) => cache.get(sql) ?? cache.set(sql, raw.prepare(sql)).get(sql);
  return {
    run: (sql, ...p) => stmt(sql).run(...p),
    get: (sql, ...p) => stmt(sql).get(...p),
    all: (sql, ...p) => stmt(sql).all(...p),
    // fn must be synchronous: nothing else can interleave between BEGIN and COMMIT.
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try { const out = fn(); raw.exec('COMMIT'); return out; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
    close: () => raw.close(),
  };
}
