import { fail, id } from './http.js';
import { distanceM } from './geo.js';

const ACTIVE = "status NOT IN ('DELIVERED','CANCELLED')";

export function createDispatch({ db, riders, orders, cfg }) {
  const load = (riderId) => db.get(`SELECT COUNT(*) n FROM orders WHERE rider_id=? AND ${ACTIVE}`, riderId).n;
  const reserved = (riderId) => db.get("SELECT COUNT(*) n FROM offers WHERE rider_id=? AND status='PENDING'", riderId).n;
  const requeue = (orderId, at = Date.now()) => db.run('INSERT OR REPLACE INTO jobs VALUES(?,?)', orderId, at);

  // Batching: favour a rider already collecting from the same restaurant for a nearby drop.
  function batchBonus(riderId, o) {
    const mates = db.all("SELECT drop_lat lat, drop_lng lng FROM orders WHERE rider_id=? AND restaurant_id=? AND status='READY'", riderId, o.restaurant_id);
    return mates.some((m) => distanceM(m, { lat: o.drop_lat, lng: o.drop_lng }) < 1500) ? 1500 : 0;
  }

  function offerNext(orderId) {
    db.tx(() => {
      db.run('DELETE FROM jobs WHERE order_id=?', orderId);
      const o = db.get('SELECT * FROM orders WHERE id=?', orderId);
      if (!o || o.status !== 'READY' || o.rider_id) return;
      if (db.get("SELECT 1 FROM offers WHERE order_id=? AND status='PENDING'", orderId)) return;
      const tried = new Set(db.all('SELECT rider_id FROM offers WHERE order_id=? AND created_at>?', orderId, Date.now() - 2 * cfg.offerTtlMs).map((r) => r.rider_id));
      const best = riders.nearby({ lat: o.pickup_lat, lng: o.pickup_lng }, cfg.radiusM)
        .filter((c) => !tried.has(c.riderId))
        .filter((c) => load(c.riderId) + reserved(c.riderId) < db.get('SELECT capacity FROM users WHERE id=?', c.riderId).capacity)
        .map((c) => ({ ...c, score: c.distance - batchBonus(c.riderId, o) }))
        .sort((a, b) => a.score - b.score)[0];
      if (!best) return requeue(orderId, Date.now() + 2000);
      const now = Date.now();
      db.run("INSERT INTO offers VALUES(?,?,?,'PENDING',?,?)", id('off'), orderId, best.riderId, now, now + cfg.offerTtlMs);
    });
  }

  function close(offers, status) {
    if (!offers.length) return;
    db.tx(() => {
      for (const f of offers) {
        const { changes } = db.run("UPDATE offers SET status=? WHERE id=? AND status='PENDING'", status, f.id);
        if (changes) requeue(f.order_id);
      }
    });
  }

  function tick() {
    for (const riderId of riders.sweep())
      close(db.all("SELECT * FROM offers WHERE rider_id=? AND status='PENDING'", riderId), 'EXPIRED');
    close(db.all("SELECT * FROM offers WHERE status='PENDING' AND expires_at<=?", Date.now()), 'EXPIRED');
    for (const j of db.all('SELECT order_id FROM jobs WHERE run_at<=? ORDER BY run_at LIMIT 200', Date.now())) offerNext(j.order_id);
  }

  function accept(riderId, offerId) {
    const orderId = db.tx(() => {
      const f = db.get('SELECT * FROM offers WHERE id=? AND rider_id=?', offerId, riderId) ?? fail(404, 'NOT_FOUND', 'Offer not found');
      if (f.status === 'ACCEPTED') return f.order_id; // safe client retry
      // Checked here as well as in the worker, so a late accept loses even if the sweep has not run.
      if (f.status !== 'PENDING' || f.expires_at <= Date.now()) fail(409, 'OFFER_EXPIRED', 'Offer is no longer available');
      if (load(riderId) >= db.get('SELECT capacity FROM users WHERE id=?', riderId).capacity) fail(409, 'AT_CAPACITY', 'Rider is full');
      const { changes } = db.run("UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL AND status='READY'", riderId, f.order_id);
      if (!changes) fail(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');
      db.run("UPDATE offers SET status='ACCEPTED' WHERE id=?", offerId);
      orders.log(f.order_id, 'ASSIGNED');
      return f.order_id;
    });
    orders.publish(orderId);
    return orders.view(orders.find(orderId));
  }

  const pending = (riderId) => db.all("SELECT id offer_id, order_id, expires_at FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>?", riderId, Date.now());

  let timer;
  return {
    accept, pending, tick, offerNext,
    start() { timer = setInterval(() => { try { tick(); } catch (e) { console.error('dispatch', e); } }, cfg.tickMs); },
    stop() { clearInterval(timer); },
  };
}
