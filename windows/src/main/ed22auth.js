'use strict';
/**
 * Ed22 sign-in for the desktop browser. It reuses the same backend as the Ed22 site and the Little Explorer kiosk:
 *
 *   1. Quick Connect:  POST {action:'redeem', code}  to /project/admin/cloud/quickConnect  ->  {customToken}
 *      (the parent makes the 6-digit code on another signed-in device; it lasts 3 minutes and works once)
 *   2. Firebase Auth:  customToken -> idToken + refreshToken  (Identity Toolkit REST; same Firebase project as the site)
 *   3. Children:       Firestore  students  where  team.<uid>.roles  array-contains 'Parent'  (what /me and /mobile list)
 *   4. Parent PIN:     Firestore  profile/<uid>.pin  (the one PIN /me edits and /mobile checks)
 *
 * Nothing here is logged: codes, tokens and the PIN never reach console output.
 */

const DEFAULT_QC_URL = 'https://us.ed22.org/project/admin/cloud/quickConnect';
const DEFAULT_EXPLORER_AUTH_URL = 'https://us.ed22.org/project/mobile/cloud/explorerAuth';
const IDTK = 'https://identitytoolkit.googleapis.com/v1';
const STS = 'https://securetoken.googleapis.com/v1/token';

class AuthError extends Error {
  /** @param {string} message user-safe text  @param {'invalid'|'network'|'rejected'|'denied'} kind */
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

/** Firestore REST typed value -> plain JS. */
function fsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsValue);
  if ('mapValue' in v) return fsFields(v.mapValue.fields || {});
  return null;
}
function fsFields(fields) {
  const o = {};
  for (const [k, v] of Object.entries(fields || {})) o[k] = fsValue(v);
  return o;
}
function fsDoc(doc) {
  return { id: String(doc.name || '').split('/').pop(), ...fsFields(doc.fields) };
}

/** A child as the picker needs it. Only these fields leave this module. */
function toChild(d) {
  return {
    id: d.id,
    name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 60) : 'Student',
    img: typeof d.img === 'string' && /^https:\/\//i.test(d.img) ? d.img : '',
    color: typeof d.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(d.color) && d.color.toUpperCase() !== '#FFFFFF' ? d.color : '#2456d6',
    birthday: typeof d.birthday === 'string' ? d.birthday : '',
  };
}


/** Firestore REST field path: quote any segment that is not a simple identifier (uids often start with a digit). */
function fieldPath(parts) {
  return parts.map((raw) => {
    const p = String(raw);
    if (/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(p)) return p;
    return '`' + p.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
  }).join('.');
}

/** uid from a Firebase ID token payload (not verified; only used if sign-in already succeeded). Never logs the token. */
function uidFromIdToken(idToken) {
  try {
    const mid = String(idToken || '').split('.')[1];
    if (!mid) return null;
    const json = Buffer.from(mid.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const p = JSON.parse(json);
    return p.user_id || p.sub || null;
  } catch {
    return null;
  }
}

/** JS value -> Firestore REST Value. */
function fsEncode(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) return { integerValue: String(v) };
  if (typeof v === 'number' && Number.isFinite(v)) return { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fsEncode) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      fields[k] = fsEncode(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

class Ed22Client {
  /**
   * @param {object} o
   * @param {(url:string, init?:object)=>Promise<Response>} o.fetchImpl
   * @param {string} o.apiKey      Firebase *web* API key (public by design; it is in the site's page source)
   * @param {string} [o.projectId]
   * @param {string} [o.qcUrl]
   */
  constructor({ fetchImpl, apiKey, projectId = 'homeschool-express', qcUrl = DEFAULT_QC_URL, explorerAuthUrl = DEFAULT_EXPLORER_AUTH_URL, timeoutMs = 15000 }) {
    Object.assign(this, { fetchImpl, apiKey, projectId, qcUrl, explorerAuthUrl, timeoutMs });
  }

  async _json(url, init, what) {
    let res;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new AuthError('Could not reach Ed22. Check the internet connection and try again.', 'network');
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON */
    }
    return { res, body, what };
  }

  /** Quick Connect code -> Firebase custom token. */
  async redeem(code) {
    code = String(code || '').trim();
    if (!/^[0-9]{6}$/.test(code)) throw new AuthError('Enter the 6-digit code.', 'invalid');
    const { body } = await this._json(this.qcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'redeem', code }),
    });
    if (body && typeof body.customToken === 'string' && body.customToken) return body.customToken;
    const msg = body && typeof body.error === 'string' ? body.error : 'That code did not work. Get a new code and try again.';
    throw new AuthError(msg.slice(0, 200), 'rejected');
  }

  _tokens(o) {
    const idToken = o.idToken || o.id_token;
    // accounts:signInWithCustomToken often omits localId; the id token payload still has user_id/sub.
    return {
      idToken,
      refreshToken: o.refreshToken || o.refresh_token,
      uid: o.localId || o.user_id || uidFromIdToken(idToken),
      expiresAt: Date.now() + (Number(o.expiresIn || o.expires_in) || 3600) * 1000,
    };
  }

  async signInWithCustomToken(customToken) {
    const { res, body } = await this._json(`${IDTK}/accounts:signInWithCustomToken?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    });
    if (!res.ok || !body || !body.idToken) throw new AuthError('Ed22 could not sign you in. Get a new code and try again.', 'rejected');
    return this._tokens(body);
  }

  /** @throws AuthError kind 'network' (try again later / work offline) or 'rejected' (session is no longer valid) */
  async refresh(refreshToken) {
    const { res, body } = await this._json(`${STS}?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
    });
    if (res.ok && body && body.id_token) return this._tokens(body);
    if (res.status >= 500 || res.status === 429) throw new AuthError('Ed22 is not available right now.', 'network');
    throw new AuthError('Please sign in again.', 'rejected');
  }

  _docs() {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents`;
  }

  /** The parent's children, exactly as /me and /mobile list them:
   *   students where team.<uid>.roles array-contains 'Parent'
   * Firestore REST requires backtick-quoting when <uid> is not a simple identifier (e.g. starts with a digit). */
  async listChildren(idToken, uid) {
    uid = uidFromIdToken(idToken) || uid;
    const path = fieldPath(['team', uid, 'roles']);
    const q = {
      structuredQuery: {
        from: [{ collectionId: 'students' }],
        where: {
          fieldFilter: {
            field: { fieldPath: path },
            op: 'ARRAY_CONTAINS',
            value: { stringValue: 'Parent' },
          },
        },
      },
    };
    const { res, body } = await this._json(`${this._docs()}:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(q),
    });
    // runQuery often returns HTTP 200 with [{error:{status:'PERMISSION_DENIED'}}] — do not treat that as "no children".
    const rows = Array.isArray(body) ? body : body ? [body] : [];
    const err = rows.map((r) => r && r.error).find(Boolean);
    const docs = rows.filter((r) => r && r.document);
    const errStatus = err && (err.status || err.code || 'error');
    console.log(`[22Web] children query: students where team.<uid>.roles array-contains Parent; uidLength=${String(uid || '').length}; fieldPathQuoted=${path.includes('`')}; http=${res.status}; documents=${docs.length}${errStatus ? '; error=' + errStatus : ''}`);
    if (res.status === 401 || res.status === 403 || errStatus === 'PERMISSION_DENIED' || errStatus === 403) {
      throw new AuthError('This sign-in is not allowed to list children.', 'denied');
    }
    if (err || !res.ok) throw new AuthError('Could not load your children. Try again.', 'network');
    return docs
      .map((r) => toChild(fsDoc(r.document)))
      .sort((a, b) => (a.birthday || '9').localeCompare(b.birthday || '9') || a.name.localeCompare(b.name));
  }

  /**
   * Upsert a document (Firestore REST patch, all fields). Used for the child's activity log.
   * @returns {{ok:boolean, status:number, denied?:boolean, reason?:string}}
   */
  async upsertDoc(idToken, docPath, data) {
    const segs = String(docPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const { res, body } = await this._json(`${this._docs()}/${segs}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ fields: fsEncode(data).mapValue.fields }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const st = (body && body.error && (body.error.status || body.error.code)) || res.status;
    const denied = res.status === 401 || res.status === 403 || st === 'PERMISSION_DENIED' || st === 403;
    return { ok: false, status: res.status, denied, reason: denied ? 'PERMISSION_DENIED' : 'http_' + res.status };
  }

  /**
   * Writes only the given leaves of a document (Firestore commit with an update mask: a merge, the doc is created when
   * missing). paths = arrays of field-name segments; data holds their values. Used for the shared screen-time record.
   * @returns {{ok:boolean, status:number, denied?:boolean}}
   */
  async mergeDoc(idToken, docPath, data, paths) {
    const name = `projects/${this.projectId}/databases/(default)/documents/${String(docPath).split('/').filter(Boolean).join('/')}`;
    const { res, body } = await this._json(`${this._docs()}:commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ writes: [{ update: { name, fields: fsEncode(data).mapValue.fields }, updateMask: { fieldPaths: paths.map(fieldPath) } }] }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const st = (body && body.error && (body.error.status || body.error.code)) || res.status;
    return { ok: false, status: res.status, denied: res.status === 401 || res.status === 403 || st === 'PERMISSION_DENIED' };
  }

  /** A document as plain fields, {} when it does not exist; throws AuthError when it can't be read. */
  async getDoc(idToken, docPath) {
    const segs = String(docPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const { res, body } = await this._json(`${this._docs()}/${segs}`, { headers: { Authorization: `Bearer ${idToken}` } });
    if (res.status === 404) return {};
    if (res.status === 401 || res.status === 403) throw new AuthError('Not allowed to read that.', 'denied');
    if (!res.ok || !body) throw new AuthError('Could not load from Ed22.', 'network');
    return fsFields(body.fields || {});
  }

  /** Delete a document. 404 counts as done (already gone). Never logs the token. */
  async deleteDoc(idToken, docPath) {
    const segs = String(docPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const { res, body } = await this._json(`${this._docs()}/${segs}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (res.ok || res.status === 404) return { ok: true, status: res.status };
    const st = (body && body.error && (body.error.status || body.error.code)) || res.status;
    const denied = res.status === 401 || res.status === 403 || st === 'PERMISSION_DENIED' || st === 403;
    return { ok: false, status: res.status, denied, reason: denied ? 'PERMISSION_DENIED' : 'http_' + res.status };
  }

  /**
   * List a collection (plain documents, id from the resource name). 404 is an empty collection.
   * Follows at most 5 pages. Never logs the token.
   * @returns {{ok:boolean, status:number, denied?:boolean, docs:object[]}}
   */
  async listCollection(idToken, collectionPath) {
    const segs = String(collectionPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const docs = [];
    let pageToken = '';
    let status = 200;
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ pageSize: '100' });
      if (pageToken) q.set('pageToken', pageToken);
      const { res, body } = await this._json(`${this._docs()}/${segs}?${q}`, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      status = res.status;
      const err = body && body.error;
      const errStatus = err && (err.status || err.code);
      if (res.status === 404) return { ok: true, status: 404, docs };
      if (res.status === 401 || res.status === 403 || errStatus === 'PERMISSION_DENIED' || errStatus === 403) {
        return { ok: false, status: res.status, denied: true, docs: [] };
      }
      if (!res.ok || !body) return { ok: false, status: res.status, denied: false, docs: [] };
      for (const d of body.documents || []) docs.push(fsDoc(d));
      pageToken = body.nextPageToken || '';
      if (!pageToken) break;
    }
    return { ok: true, status, docs };
  }

  /** profile/<uid>.pin as stored (a number, or null when none is set). Never logs the PIN value. */
  async getProfilePin(idToken, uid) {
    uid = uidFromIdToken(idToken) || uid;
    if (!uid) throw new AuthError('Could not check the PIN. Try again.', 'network');
    const { res, body } = await this._json(`${this._docs()}/profile/${encodeURIComponent(uid)}?mask.fieldPaths=pin`, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    const err = body && body.error;
    const errStatus = err && (err.status || err.code || 'error');
    const raw = body && body.fields && body.fields.pin;
    const pin = fsFields((body && body.fields) || {}).pin;
    const present = pin !== undefined && pin !== null;
    const valueType = raw ? Object.keys(raw)[0] : (present ? typeof pin : 'none');
    const valid4 = /^[1-9][0-9]{3}$/.test(String(present ? pin : ''));
    console.log(`[22Web] profile pin: uidLength=${String(uid).length}; http=${res.status}; fieldPresent=${present}; valueType=${valueType}; valid4=${valid4}${errStatus ? '; error=' + errStatus : ''}`);
    if (res.status === 401 || res.status === 403 || errStatus === 'PERMISSION_DENIED' || errStatus === 403) {
      throw new AuthError('This sign-in is not allowed to read the parent PIN.', 'denied');
    }
    if (res.status === 404 || errStatus === 'NOT_FOUND') return null;
    if (err || !res.ok || !body) throw new AuthError('Could not check the PIN. Try again.', 'network');
    return pin === undefined ? null : pin;
  }


  /**
   * The child's screen-time settings, as /me saves them: students/{sid}.deviceTime and .appAccess (the 22 Web App tool's entry is
   * picked by screentime.settingsOf). Throws AuthError.
   */
  async getStudentRules(idToken, studentId) {
    const sid = String(studentId || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sid)) throw new AuthError('No child chosen.', 'invalid');
    const { res, body } = await this._json(`${this._docs()}/students/${encodeURIComponent(sid)}?mask.fieldPaths=deviceTime&mask.fieldPaths=appAccess&mask.fieldPaths=web22BookmarksOnly`, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (res.status === 401 || res.status === 403) throw new AuthError('This sign-in is not allowed to read the child.', 'denied');
    if (res.status === 404) return {};
    if (!res.ok || !body) throw new AuthError('Could not load screen time.', 'network');
    return fsFields(body.fields || {});
  }

  /**
   * The parent's Little Explorer tablets, the query /me uses (appTools.devices): share/library/myItems where
   * realBoxId == 'explorerDevices' and _readIds array-contains uid. Only status.deviceTime (minutes per child per day) is read.
   */
  async listTablets(idToken, uid) {
    uid = uidFromIdToken(idToken) || uid;
    const q = {
      structuredQuery: {
        select: { fields: [{ fieldPath: 'status.deviceTime' }, { fieldPath: 'type' }] },
        from: [{ collectionId: 'myItems' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              { fieldFilter: { field: { fieldPath: 'realBoxId' }, op: 'EQUAL', value: { stringValue: 'explorerDevices' } } },
              { fieldFilter: { field: { fieldPath: '_readIds' }, op: 'ARRAY_CONTAINS', value: { stringValue: uid } } },
            ],
          },
        },
      },
    };
    const { res, body } = await this._json(`${this._docs()}/share/library:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(q),
    });
    const rows = Array.isArray(body) ? body : body ? [body] : [];
    if (!res.ok || rows.some((r) => r && r.error)) throw new AuthError('Could not load the tablets.', res.status === 403 ? 'denied' : 'network');
    return rows.filter((r) => r && r.document).map((r) => fsDoc(r.document)).filter((d) => d.type === 'explorerDevices');
  }

  /**
   * The parent's Library Links: share/library/myItems where realBoxId == 'link' and _readIds array-contains uid, read as the
   * signed-in parent. BookmarkStore keeps the ones tagged 'bookmark' (family bookmarks). null when they can't be read.
   */
  async familyLinks(idToken) {
    const uid = uidFromIdToken(idToken);
    if (!uid) return null;
    const q = {
      structuredQuery: {
        from: [{ collectionId: 'myItems' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              { fieldFilter: { field: { fieldPath: 'realBoxId' }, op: 'EQUAL', value: { stringValue: 'link' } } },
              { fieldFilter: { field: { fieldPath: '_readIds' }, op: 'ARRAY_CONTAINS', value: { stringValue: uid } } },
            ],
          },
        },
      },
    };
    const { res, body } = await this._json(`${this._docs()}/share/library:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(q),
    });
    const rows = Array.isArray(body) ? body : [];
    if (!res.ok || !rows.length || rows.some((r) => r && r.error)) return null;
    return { uid, docs: rows.filter((r) => r && r.document).map((r) => fsDoc(r.document)) };
  }

  /** Signed-in account email (Identity Toolkit accounts:lookup). Never logs the token. */
  async lookupAccount(idToken) {
    const { res, body } = await this._json(`${IDTK}/accounts:lookup?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    if (!res.ok || !body || !Array.isArray(body.users) || !body.users[0]) {
      throw new AuthError('Could not load the account.', res.status === 401 || res.status === 403 ? 'denied' : 'network');
    }
    const u = body.users[0];
    const email = typeof u.email === 'string' ? u.email : '';
    return { email, uid: u.localId || uidFromIdToken(idToken), name: typeof u.displayName === 'string' ? u.displayName : '' };
  }

  /**
   * Same handoff /mobile uses for the kiosk: POST {jwt, deviceId} -> {token} (Firebase custom token for this parent).
   * The token is returned to the caller and is never logged.
   */
  async mintExplorerToken(idToken, deviceId) {
    deviceId = String(deviceId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (!idToken) throw new AuthError('Please sign in again.', 'rejected');
    if (!deviceId) throw new AuthError('Could not prepare the Ed22 sign-in.', 'invalid');
    const { res, body } = await this._json(this.explorerAuthUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jwt: idToken, deviceId }),
    });
    const err = body && body.error;
    const errText = typeof err === 'string' ? err : err && (err.status || err.message);
    console.log(`[22Web] explorerAuth: http=${res.status}${errText ? '; error=present' : ''}`);
    if (res.status === 401 || res.status === 403) throw new AuthError('Please sign in again.', 'rejected');
    if (!res.ok || !body || typeof body.token !== 'string' || !body.token) {
      throw new AuthError('Could not sign in to Ed22 pages.', 'network');
    }
    return body.token;
  }
}

module.exports = { Ed22Client, AuthError, fsValue, fsDoc, toChild, fieldPath, uidFromIdToken, fsEncode, DEFAULT_QC_URL, DEFAULT_EXPLORER_AUTH_URL };
