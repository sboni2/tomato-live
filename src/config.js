import { randomBytes } from 'node:crypto';
const num = (k, d) => (process.env[k] ? Number(process.env[k]) : d);

export function loadConfig(overrides = {}) {
  const enableEval = process.env.ENABLE_EVAL === 'true';
  const cfg = {
    port: num('PORT', 3000),
    dbPath: process.env.DB_PATH || 'tomato.db',
    jwtSecret: process.env.JWT_SECRET || randomBytes(32).toString('hex'),
    webhookSecret: process.env.WEBHOOK_SECRET || '',
    webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
    enableEval,
    adminEmail: process.env.ADMIN_EMAIL,
    adminPassword: process.env.ADMIN_PASSWORD,
    offerTtlMs: num('OFFER_TTL_MS', 30_000),
    riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
    radiusM: num('DISPATCH_RADIUS_M', 5000),
    tickMs: num('WORKER_TICK_MS', 100),
    rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 600),
    anthropicKey: process.env.ANTHROPIC_API_KEY,
    anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
    ...overrides,
  };
  if (!cfg.webhookSecret) throw new Error('WEBHOOK_SECRET is required');
  return cfg;
}
