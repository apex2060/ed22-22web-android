'use strict';
/**
 * The saved sign-in: who the parent is (uid + refresh token), which child (studentId) is using this browser, a salted
 * hash of the parent PIN, and the PIN lockout. Encrypted with the OS keychain (Electron safeStorage / DPAPI).
 * Tokens are never logged. Records are keyed by studentId, never childId.
 */
const fs = require('fs');
const path = require('path');

class SessionStore {
  constructor(file, safeStorage) {
    this.file = file;
    this.safeStorage = safeStorage;
  }

  get protection() {
    return this.safeStorage && this.safeStorage.isEncryptionAvailable() ? 'os' : 'none';
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file);
      const tag = raw.subarray(0, 4).toString();
      const body = raw.subarray(4);
      let text;
      if (tag === 'OSS1') {
        if (this.protection !== 'os') return null;
        text = this.safeStorage.decryptString(body);
      } else if (tag === 'RAW1') text = body.toString('utf8');
      else return null;
      const s = JSON.parse(text);
      return s && s.v === 1 && s.uid && s.refreshToken ? s : null;
    } catch {
      return null;
    }
  }

  save(s) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const text = JSON.stringify({ v: 1, ...s });
    const out =
      this.protection === 'os'
        ? Buffer.concat([Buffer.from('OSS1'), this.safeStorage.encryptString(text)])
        : Buffer.concat([Buffer.from('RAW1'), Buffer.from(text, 'utf8')]);
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, out, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  clear() {
    try {
      fs.unlinkSync(this.file);
    } catch {
      /* already gone */
    }
  }
}

module.exports = { SessionStore };
