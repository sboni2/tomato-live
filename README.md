# Tomato Live

Order dispatch and live tracking backend. Node 22.13+, no npm dependencies.

## Live deployment
- API base URL: https://automatic-rotary-phone-v6px9qwjww97fwxjq-3000.app.github.dev/
- API docs: https://automatic-rotary-phone-v6px9qwjww97fwxjq-3000.app.github.dev/docs


Load test on the live deployment: 100 riders, 300 orders in 75 s, zero double assignment or capacity violations.

## Run locally

```bash
WEBHOOK_SECRET=whsec_aiopen_r2_test ENABLE_EVAL=true npm start   # docs at /docs
npm test
BASE_URL=http://localhost:3000 npm run simulate                  # 100 riders, 200 orders
```
Settings are listed in `.env.example` (export them, or use `node --env-file=.env src/server.js`). Set `JWT_SECRET` in deployment, or tokens expire on every restart.

## Architecture
One process with separate modules: HTTP API (`app.js`), state machine (`orders.js`), queue-driven dispatch worker (`dispatch.js`), grid-based rider index (`geo.js`), SSE gateway, support (`support.js`), SQLite (`db.js`). Marking an order READY only writes a row to the `jobs` table; the worker picks it up on its next tick.

## API notes
- Status changes: `POST /api/orders/:id/status` `{"status":"ACCEPTED"}`.
- Create order: `{"restaurant_id", "items":[{"name","qty","price"}], "delivery_location":{"lat","lng"}}`. Only `restaurant_id` is required.
- Tracking: SSE at `GET /api/orders/:id/track` (Bearer header or `?token=`), events `snapshot`, `status`, `location`.
- Cancel: customer while PLACED; restaurant while PLACED or ACCEPTED; admin up to READY.
- Payment marks the order PAID; the restaurant can then ACCEPT it. Replayed event IDs get 409; signatures older than 5 minutes get 401.
- Offline riders: no ping for 60 s.

## AI support
`POST /api/support/ask` `{"question", "order_id"}` answers from real order data and returns the status and delay reasons. Without `ANTHROPIC_API_KEY`, answers come from templates. Delay reasons for ops: `GET /api/ops/delays` (admin).

## TEST 
`ENABLE_EVAL=true WEBHOOK_SECRET=whsec_aiopen_r2_test npm start`
## No double assignment
1. A partial unique index allows only one PENDING or ACCEPTED offer per order.
2. Offers are created in a transaction, and pending offers reserve rider capacity.
3. Accept re-checks expiry and capacity in one transaction, then runs `UPDATE ... WHERE rider_id IS NULL AND status='READY'`.

A late accept gets `409 OFFER_EXPIRED` even if the worker has not swept the offer yet. The expired offer is requeued to another rider.

## Location writes and scaling
Each ping is an O(1) in-memory update; history is not stored. 1,000 riders at one ping per 5 s is 200 writes/s. Positions are lost on restart and rebuild within one ping interval.

**Limit: this runs as a single instance.** To scale out: Redis GEO (`GEOADD`, `GEOSEARCH`, a last-seen sorted set) for locations, Postgres for orders with the same constraints, `FOR UPDATE SKIP LOCKED` or a Redis stream for jobs, a per-rider row lock for capacity, and Redis pub/sub for SSE fan-out.

## Bonus
- Batching: a rider already collecting from the same restaurant is preferred for a drop within 1.5 km. This is assignment preference only; there is no route sequencing, and ETAs ignore the other stop.
- Rate limiting per user (order, support) and per IP (register, login).

## Simplifications
ETA uses straight-line distance x 1.3, observed rider speed and a 15-minute default prep time. Item prices come from the client because there is no menu service; a real system must price on the server.
