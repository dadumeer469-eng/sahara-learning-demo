'use strict';
// Auth helpers — Firebase migration, Phase 3 (transitional dual system).
//
// Firebase ID tokens are the new primary credential: verifyIdToken()
// checks them server-side with the Admin SDK (1 h TTL, auto-refreshed
// by the client SDK in Phase 6). The Firestore user doc stays the
// source of truth for role/blocked state — the token's claims are never
// trusted for authorisation (see server/index.js getUser).
//
// TRANSITIONAL (owner decision on auth migration Option A/B/C is still
// open, Phase 2): the old scrypt password hashes + hand-rolled HS256
// JWTs are KEPT as the login fallback (Option C shape) so the existing
// login flow and tests keep working until the owner picks a migration
// path and Phase 7 moves users. Password hashes live in Firestore only
// as migration markers and must be deleted at cutover. No user is
// migrated in Phase 3.
const crypto = require('node:crypto');
const { auth } = require('./firestore');

const JWT_SECRET = process.env.JWT_SECRET || process.env.SAHARA_JWT_SECRET || 'demo-secret-for-local-learning-only';
const JWT_SECRET_IS_DEFAULT = !process.env.JWT_SECRET && !process.env.SAHARA_JWT_SECRET;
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
  const raw = token.startsWith('Bearer ') ? token.slice(7) : token;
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

// Firebase ID token verification (Admin SDK, server only). Returns the
// decoded token { uid, email, ... } or null. A Firebase ID token stays
// valid up to 1 h after the Auth user is disabled, so callers must
// STILL check the Firestore user doc's blocked flag on every request.
async function verifyIdToken(token) {
  if (!token || typeof token !== 'string') return null;
  const raw = token.startsWith('Bearer ') ? token.slice(7) : token;
  try {
    return await auth.verifyIdToken(raw);
  } catch {
    return null;
  }
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken, verifyIdToken, JWT_SECRET_IS_DEFAULT };
