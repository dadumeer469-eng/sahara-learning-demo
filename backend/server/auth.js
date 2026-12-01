'use strict';
// Auth helpers — zero dependencies: scrypt password hashing + HS256 JWT
// built on node:crypto. Demo secret only; this is a local learning project.
const crypto = require('node:crypto');

const JWT_SECRET = process.env.JWT_SECRET || process.env.SAHARA_JWT_SECRET || 'demo-secret-for-local-learning-only';
// CBVS Slice 1 — fail-closed secrets: true when NO env var supplied
// the secret (i.e. the publicly-known dev fallback above is in use).
// The server logs loudly on boot in that case (server/index.js).
const JWT_SECRET_IS_DEFAULT = !process.env.JWT_SECRET && !process.env.SAHARA_JWT_SECRET;
// NOTE: Railway hosts this backend with JWT_SECRET set; SAHARA_JWT_SECRET is
// kept as a fallback so older local setups keep working. The dev fallback
// above is used only when neither is set (local learning only).
const TOKEN_TTL_SECONDS = 3 * 24 * 3600; // ~3 days, like the template expects

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signToken(user) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({
    sub: user.id, id: user.id, email: user.email, username: user.username,
    role: user.role || 'user',
    iat: now, exp: now + TOKEN_TTL_SECONDS,
  }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const raw = token.startsWith('Bearer ') ? token.slice(7) : token; // frontend sends the raw token
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch { return null; }
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken, JWT_SECRET_IS_DEFAULT };
