'use strict';
/**
 * Loads or creates the 32-byte log key, protected by the OS keychain via
 * Electron safeStorage (DPAPI on Windows, Keychain on macOS, libsecret/kwallet
 * on Linux). Without OS protection the key is stored plainly and the daily
 * report flags keyProtection: "none" so IT can see it.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadOrCreateKey(dir, safeStorage) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'key.bin');
  const osProtected = !!(safeStorage && safeStorage.isEncryptionAvailable());

  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file);
    const tag = raw.subarray(0, 4).toString();
    const body = raw.subarray(4);
    if (tag === 'OSK1') {
      if (!osProtected) throw new Error('Log key is OS-protected but OS encryption is unavailable');
      return { key: Buffer.from(safeStorage.decryptString(body), 'base64'), protection: 'os' };
    }
    if (tag === 'RAW1') return { key: Buffer.from(body), protection: 'none' };
    throw new Error('Unrecognised key file');
  }

  const key = crypto.randomBytes(32);
  const out = osProtected
    ? Buffer.concat([Buffer.from('OSK1'), safeStorage.encryptString(key.toString('base64'))])
    : Buffer.concat([Buffer.from('RAW1'), key]);
  fs.writeFileSync(file, out, { mode: 0o600 });
  return { key, protection: osProtected ? 'os' : 'none' };
}

module.exports = { loadOrCreateKey };
