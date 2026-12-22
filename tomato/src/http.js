import { createHmac, randomUUID, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); Object.assign(this, { status, code, details }); }
}
export const fail = (status, code, message, details) => { throw new ApiError(status, code, message, details); };
export const id = (prefix) => `${prefix}_${randomUUID()}`;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = (data, secret) => createHmac('sha256', secret).update(data).digest('base64url');
export const safeEqual = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
export function signJwt(user, secret, ttlSec = 86400) {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + ttlSec })}`;
  return `${body}.${mac(body, secret)}`;
}
export function verifyJwt(token, secret) {
  const [h, p, s, extra] = String(token).split('.');
  if (!s || extra !== undefined || !safeEqual(s, mac(`${h}.${p}`, secret))) fail(401, 'UNAUTHORIZED', 'Invalid token');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  if (claims.exp < Date.now() / 1000) fail(401, 'UNAUTHORIZED', 'Token expired');
  return { id: claims.sub, role: claims.role };
}
export function hashPassword(pw, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
}
export const checkPassword = (pw, stored) => safeEqual(hashPassword(pw, stored.split(':')[0]), stored);

export function str(v, field, max = 500) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(400, 'VALIDATION_ERROR', `${field} must be a non-empty string (max ${max})`);
  return v.trim();
}
export function point(v, field = 'location') {
  const lat = v?.lat, lng = v?.lng;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    fail(400, 'VALIDATION_ERROR', `${field} needs numeric lat and lng in range`);
  return { lat, lng };
}
export function int(v, field, min, max) {
  if (!Number.isInteger(v) || v < min || v > max) fail(400, 'VALIDATION_ERROR', `${field} must be an integer from ${min} to ${max}`);
  return v;
}

export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Body too large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
export function parseJson(raw) {
  if (!raw) return {};
  let v;
  try { v = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON', 'Body is not valid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'VALIDATION_ERROR', 'Body must be a JSON object');
  return v;
}
export function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
export function rateLimiter(perMin) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start >= 60_000) hits.set(key, (h = { start: now, n: 0 }));
    if (++h.n > perMin) fail(429, 'RATE_LIMITED', 'Too many requests, retry in a minute');
  };
}
