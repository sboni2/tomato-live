import { createHash } from 'node:crypto';
import { fail, id, str, point } from './http.js';
import { distanceM } from './geo.js';

const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };
const CANCEL_FROM = { customer: ['PLACED'], restaurant: ['PLACED', 'ACCEPTED'], admin: ['PLACED', 'ACCEPTED', 'READY'] };
export const STATUSES = Object.keys(NEXT);

export function createOrders({ db, riders, bus, cfg }) {
  const find = (orderId) => db.get('SELECT * FROM orders WHERE id=?', orderId) ?? fail(404, 'NOT_FOUND', 'Order not found');
  const log = (orderId, type) => db.run('INSERT INTO order_events VALUES(?,?,?)', orderId, type, Date.now());

  function eta(o) {
    if (o.status === 'CANCELLED') return null;
    if (o.status === 'DELIVERED') return 0;
    const pickup = { lat: o.pickup_lat, lng: o.pickup_lng }, drop = { lat: o.drop_lat, lng: o.drop_lng };
    const rider = o.rider_id && riders.get(o.rider_id);
    const speed = Math.min(12, Math.max(2.5, rider?.speed ?? 6));
    const travel = (a, b) => (distanceM(a, b) * 1.3) / speed; // 1.3: road detour factor
    if (o.status === 'PICKED_UP') return Math.round(travel(rider || pickup, drop));
    const accepted = db.get("SELECT at FROM order_events WHERE order_id=? AND type='ACCEPTED'", o.id)?.at;
    const prep = o.status === 'READY' ? 0 : Math.max(60, 900 - (accepted ? (Date.now() - accepted) / 1000 : 0));
    const toPickup = rider ? travel(rider, pickup) : 300;
    return Math.round(Math.max(prep, toPickup) + 60 + travel(pickup, drop));
  }

  function view(o) {
    const r = o.rider_id && riders.get(o.rider_id);
    return { id: o.id, status: o.status, total: o.total, payment_status: o.payment_status,
      customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
      items: JSON.parse(o.items), delivery_location: { lat: o.drop_lat, lng: o.drop_lng },
      rider_location: r && !['DELIVERED', 'CANCELLED'].includes(o.status) ? { lat: r.lat, lng: r.lng, at: r.at } : null,
      eta_seconds: eta(o), created_at: o.created_at };
  }

  const canSee = (user, o) => user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id);
  const publish = (orderId) => bus.emit(orderId, 'status', view(find(orderId)));

  function create(user, key, body) {
    str(key, 'Idempotency-Key header', 200);
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return db.tx(() => {
      const prior = db.get('SELECT * FROM orders WHERE customer_id=? AND idem_key=?', user.id, key);
      if (prior) {
        if (prior.idem_hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', 'Key already used with a different body');
        return { order: view(prior), replayed: true };
      }
      const restaurantId = str(body.restaurant_id ?? body.restaurantId, 'restaurant_id', 100);
      const rest = db.get("SELECT * FROM users WHERE id=? AND role='restaurant'", restaurantId) ?? fail(404, 'NOT_FOUND', 'Restaurant not found');
      const me = db.get('SELECT * FROM users WHERE id=?', user.id);
      const given = body.delivery_location ?? body.dropoff;
      const drop = point(given ?? { lat: me.lat ?? rest.lat, lng: me.lng ?? rest.lng }, 'delivery_location');
      const items = body.items ?? [{ name: 'item', qty: 1, price: 100 }];
      if (!Array.isArray(items) || !items.length || items.length > 50) fail(400, 'VALIDATION_ERROR', 'items must have 1 to 50 entries');
      let sum = 0;
      for (const i of items) {
        const qty = i?.qty ?? i?.quantity ?? 1, price = i?.price ?? 100;
        if (!Number.isInteger(qty) || qty < 1 || qty > 100 || !Number.isFinite(price) || price <= 0 || price > 100000)
          fail(400, 'VALIDATION_ERROR', 'Each item needs a positive qty and price');
        sum += qty * price;
      }
      const orderId = id('ord');
      db.run(`INSERT INTO orders(id,customer_id,restaurant_id,status,total,items,pickup_lat,pickup_lng,drop_lat,drop_lng,idem_key,idem_hash,created_at)
        VALUES(?,?,?,'PLACED',?,?,?,?,?,?,?,?,?)`, orderId, user.id, restaurantId, Math.round(sum * 100) / 100,
        JSON.stringify(items), rest.lat, rest.lng, drop.lat, drop.lng, key, hash, Date.now());
      log(orderId, 'PLACED');
      return { order: view(find(orderId)), replayed: false };
    });
  }

  function transition(user, orderId, to) {
    if (!STATUSES.includes(to)) fail(400, 'VALIDATION_ERROR', `status must be one of ${STATUSES.join(', ')}`);
    db.tx(() => {
      const o = find(orderId);
      const owns = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id }[user.role] === user.id;
      if (user.role !== 'admin' && !owns) fail(403, 'FORBIDDEN', 'Not your order');
      const allowedRole = to === 'CANCELLED' ? user.role in CANCEL_FROM
        : ['ACCEPTED', 'READY'].includes(to) ? ['restaurant', 'admin'].includes(user.role)
        : ['rider', 'admin'].includes(user.role);
      if (!allowedRole) fail(403, 'FORBIDDEN', `Role ${user.role} cannot set ${to}`);
      if (!NEXT[o.status].includes(to) || (to === 'CANCELLED' && !CANCEL_FROM[user.role].includes(o.status)))
        fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
      if (to === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Order is not paid');
      if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
      db.run('UPDATE orders SET status=? WHERE id=?', to, orderId);
      log(orderId, to);
      if (to === 'READY') db.run('INSERT OR REPLACE INTO jobs VALUES(?,?)', orderId, Date.now());
      if (to === 'CANCELLED') {
        db.run('DELETE FROM jobs WHERE order_id=?', orderId);
        db.run("UPDATE offers SET status='CANCELLED' WHERE order_id=? AND status IN ('PENDING','ACCEPTED')", orderId);
        if (o.payment_status === 'PAID') db.run("UPDATE orders SET payment_status='REFUND_REQUIRED' WHERE id=?", orderId);
      }
    });
    publish(orderId);
    return view(find(orderId));
  }

  function pay(event) {
    const orderId = str(event.data?.order_id, 'data.order_id', 100);
    db.tx(() => {
      if (db.get('SELECT 1 FROM webhook_events WHERE id=?', event.id)) fail(409, 'DUPLICATE_EVENT', 'Event already processed');
      const o = find(orderId);
      if (event.data.amount !== o.total) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
      db.run('INSERT INTO webhook_events VALUES(?,?)', event.id, Date.now());
      if (o.payment_status !== 'PENDING') return;
      db.run('UPDATE orders SET payment_status=? WHERE id=?', o.status === 'CANCELLED' ? 'REFUND_REQUIRED' : 'PAID', orderId);
      log(orderId, 'PAID');
    });
    publish(orderId);
  }

  return { find, view, canSee, create, transition, pay, log, publish };
}
