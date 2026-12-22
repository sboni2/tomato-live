import { fail } from './http.js';

export function classifyDelay(db, riders, o, now = Date.now()) {
  const at = {};
  for (const e of db.all('SELECT type, at FROM order_events WHERE order_id=?', o.id)) at[e.type] = e.at;
  const over = (from, to, min) => at[from] && (at[to] ?? now) - at[from] > min * 60_000;
  if (o.status === 'CANCELLED') return ['CANCELLED'];
  const open = o.status !== 'DELIVERED', out = [];
  if (over('PLACED', 'PAID', 3)) out.push('PAYMENT_DELAYED');
  if (over('PAID', 'ACCEPTED', 5)) out.push('RESTAURANT_SLOW_TO_ACCEPT');
  if (over('ACCEPTED', 'READY', 20)) out.push('KITCHEN_DELAY');
  if (over('READY', 'ASSIGNED', 2)) {
    const missed = db.get("SELECT COUNT(*) n FROM offers WHERE order_id=? AND status='EXPIRED'", o.id).n;
    out.push(missed ? 'RIDER_OFFERS_TIMED_OUT' : 'NO_RIDER_AVAILABLE');
  }
  if (over('ASSIGNED', 'PICKED_UP', 10)) out.push('PICKUP_DELAY');
  if (over('PICKED_UP', 'DELIVERED', 30)) out.push('TRANSIT_DELAY');
  if (open && o.rider_id && !riders.get(o.rider_id)) out.push('RIDER_SIGNAL_LOST');
  return out;
}

const STATUS_TEXT = { PLACED: 'has been placed and is waiting for the restaurant to accept it', ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant', PICKED_UP: 'has been picked up and is on the way', DELIVERED: 'has been delivered', CANCELLED: 'was cancelled' };
const REASONS = { PAYMENT_DELAYED: 'payment took a while to confirm', RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant was slow to accept',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual', NO_RIDER_AVAILABLE: 'no rider was free nearby', RIDER_OFFERS_TIMED_OUT: 'nearby riders did not respond in time',
  PICKUP_DELAY: 'pickup is taking longer than usual', TRANSIT_DELAY: 'the trip is taking longer than usual', RIDER_SIGNAL_LOST: "we have lost the rider's location signal", CANCELLED: 'the order was cancelled' };
// Claims a model might make, mapped to the only statuses in which they are true.
const CLAIMS = [[/(has been|was|is) delivered/i, ['DELIVERED']], [/on (its|the) way|picked up|out for delivery/i, ['PICKED_UP', 'DELIVERED']],
  [/cancel/i, ['CANCELLED']], [/being (prepared|cooked)/i, ['ACCEPTED']], [/is ready/i, ['READY']]];

export function createSupport({ db, riders, orders, cfg }) {
  const tools = {
    list_my_orders: (user) => db.all('SELECT id, status, created_at FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 5', user.id),
    get_order(user, { order_id }) {
      const o = orders.find(order_id);
      if (!orders.canSee(user, o)) fail(403, 'FORBIDDEN', 'Not your order');
      const v = orders.view(o);
      return { id: v.id, status: v.status, payment_status: v.payment_status, eta_seconds: v.eta_seconds,
        rider_assigned: !!v.rider_id, delay_reasons: classifyDelay(db, riders, o) };
    },
  };

  function template(f) {
    const parts = [`Your order ${f.id} ${STATUS_TEXT[f.status]}.`];
    if (f.payment_status === 'PENDING' && f.status === 'PLACED') parts.push('We have not received payment confirmation yet.');
    if (f.delay_reasons.length) parts.push(`Delay factors: ${f.delay_reasons.map((r) => REASONS[r]).join('; ')}.`);
    else if (!['DELIVERED', 'CANCELLED'].includes(f.status)) parts.push('Our records show no unusual delay.');
    if (f.eta_seconds) parts.push(`Estimated arrival in about ${Math.max(1, Math.round(f.eta_seconds / 60))} minutes.`);
    return parts.join(' ');
  }

  async function llm(user, question, orderId, facts) {
    const messages = [{ role: 'user', content: `Order in question: ${orderId}\nCustomer asks: ${question}` }];
    const defs = [{ name: 'get_order', description: 'Live status, ETA and delay reasons for an order',
      input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } }];
    for (let turn = 0; turn < 3; turn++) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 400, tools: defs, messages,
          system: 'You are food delivery support. Always call get_order before answering. State only facts from tool results. Keep it under 60 words.' }),
      });
      if (!res.ok) return null;
      const msg = await res.json();
      const calls = msg.content.filter((c) => c.type === 'tool_use');
      if (!calls.length) return turn ? msg.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : null;
      messages.push({ role: 'assistant', content: msg.content });
      messages.push({ role: 'user', content: calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id,
        content: JSON.stringify(c.input.order_id === orderId ? facts : { error: 'not permitted' }) })) });
    }
    return null;
  }

  async function ask(user, question, orderId) {
    const toolCalls = [];
    if (!orderId) {
      toolCalls.push('list_my_orders');
      const list = tools.list_my_orders(user);
      if (!list.length) return { answer: 'I could not find any orders on your account.', order_id: null, status: null, delay_reasons: [], tool_calls: toolCalls, source: 'template' };
      orderId = (list.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? list[0]).id;
    }
    toolCalls.push('get_order');
    const facts = tools.get_order(user, { order_id: orderId });
    let answer = null;
    if (cfg.anthropicKey) answer = await llm(user, question, orderId, facts).catch(() => null);
    const grounded = answer && CLAIMS.every(([re, ok]) => !re.test(answer) || ok.includes(facts.status));
    return { answer: grounded ? answer : template(facts), order_id: orderId, status: facts.status,
      delay_reasons: facts.delay_reasons, tool_calls: toolCalls, source: grounded ? 'llm' : 'template' };
  }

  const delayReport = () => db.all("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')")
    .map((o) => ({ order_id: o.id, status: o.status, reasons: classifyDelay(db, riders, o) })).filter((r) => r.reasons.length);

  return { ask, delayReport };
}
