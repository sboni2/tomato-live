const obj = (props) => ({ type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, typeof t === 'string' ? { type: t } : t])) });
const loc = obj({ lat: 'number', lng: 'number' });
const op = (summary, { body, auth = true, params = [] } = {}) => ({
  summary, security: auth ? [{ bearer: [] }] : [], parameters: params,
  ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
  responses: { 200: { description: 'OK' }, default: { description: 'Error', content: { 'application/json': {
    schema: obj({ error: obj({ code: 'string', message: 'string' }) }) } } } },
});
const p = (name, where = 'path') => ({ name, in: where, required: true, schema: { type: 'string' } });

export const spec = {
  openapi: '3.0.3', info: { title: 'Tomato Live', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths: {
    '/api/auth/register': { post: op('Register', { auth: false, body: obj({ role: 'string', email: 'string', password: 'string', name: 'string', location: loc }) }) },
    '/api/auth/login': { post: op('Login', { auth: false, body: obj({ email: 'string', password: 'string' }) }) },
    '/api/orders': { post: op('Create order (customer)', { params: [p('Idempotency-Key', 'header')], body: obj({ restaurant_id: 'string', delivery_location: loc,
      items: { type: 'array', items: obj({ name: 'string', qty: 'integer', price: 'number' }) } }) }) },
    '/api/orders/{id}': { get: op('Get order', { params: [p('id')] }) },
    '/api/orders/{id}/status': { post: op('Change status', { params: [p('id')], body: obj({ status: 'string' }) }) },
    '/api/orders/{id}/track': { get: op('SSE: snapshot, status and location events (?token= also accepted)', { params: [p('id')] }) },
    '/api/riders/{id}/location': { post: op('Location ping', { params: [p('id')], body: loc }) },
    '/api/riders/{id}/offers': { get: op('Pending offers', { params: [p('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept offer', { params: [p('id'), p('offerId')] }) },
    '/api/payments/webhook': { post: op('Signed payment webhook (X-Signature)', { auth: false, body: obj({ id: 'string', type: 'string', data: obj({ order_id: 'string', amount: 'number' }) }) }) },
    '/api/support/ask': { post: op('AI support', { body: obj({ question: 'string', order_id: 'string' }) }) },
    '/api/ops/delays': { get: op('Delay classification (admin)') },
    '/api/eval/actors': { post: op('Test actors (ENABLE_EVAL=true)', { auth: false, body: obj({ riders: 'integer', restaurants: 'integer', customers: 'integer', near: loc, rider_capacity: 'integer' }) }) },
  },
};
export const docsHtml = `<!doctype html><meta charset="utf-8"><title>Tomato Live API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"><div id="d"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#d'})</script>`;
