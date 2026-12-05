'use strict';
/**
 * The parent PIN is the one Ed22 already has: the signed-in parent's `profile/<uid>.pin` (a 4-digit number, 1000-9999;
 * the Ed22 site and /mobile both read it). This module only compares and rate-limits; nothing new is created.
 * A salted scrypt hash of the last-seen PIN is cached so the check also works offline. The PIN itself is never stored.
 */
const crypto = require('crypto');

const isValidPin = (p) => /^[1-9][0-9]{3}$/.test(String(p === undefined || p === null ? '' : p));

function pinMatches(entered, pin) {
  if (!isValidPin(entered) || !isValidPin(pin)) return false;
  const a = Buffer.from(String(pin));
  const b = Buffer.from(String(entered));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('base64'), hash: crypto.scryptSync(String(pin), salt, 32).toString('base64') };
}

function matchesHash(entered, rec) {
  if (!isValidPin(entered) || !rec || !rec.salt || !rec.hash) return false;
  const expected = Buffer.from(rec.hash, 'base64');
  const got = crypto.scryptSync(String(entered), Buffer.from(rec.salt, 'base64'), 32);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

const MAX_MISSES = 5;
const LOCK_MS = 60000;

/** Same rule as /mobile: 5 wrong entries lock the keypad for a minute. Pure. */
function afterAttempt(state, ok, now) {
  if (ok) return { misses: 0, lockedUntil: 0 };
  const misses = (state.misses || 0) + 1;
  return misses >= MAX_MISSES ? { misses: 0, lockedUntil: now + LOCK_MS } : { misses, lockedUntil: 0 };
}

module.exports = { isValidPin, pinMatches, hashPin, matchesHash, afterAttempt, MAX_MISSES, LOCK_MS };
