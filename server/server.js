const express = require('express');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');
require('dotenv').config();

const {
  signToken, hashPin, verifyPin, findAdmin, legacyAdmins,
  requireAuth, requireRole, requirePage,
  devConfigured, verifyDevCredentials, devLoginAllowed, recordDevFailure, clearDevFailures, devClientKey,
} = require('./auth');
const accessApi = require('./access');   // Sprint 28.10: staff-portal pages + Views (server/access.js)

// Sprint 17 — Front Desk forecast (Agilysys rGuest Stay).
const { runScrape: runForecastScrape } = require('./forecast/runScrape');
// Sprint 20.2 — background deep-fetch of every reservation's full detail;
// the Reservations UI reads stored detail (never live) → no more
// "detail changed since the list scrape" errors.
const { startDetailJob, getLatestJob, refreshOne, withinDetailWindow } = require('./forecast/detailJob');
// Sprint 18.7 — per-reservation detail (on-demand). Used by the
// Reservations rail panel to surface email / phone / address /
// folio balance / stay history that bulk scrape doesn't carry.
const { createAgilysysClient } = require('./agilysys/client');

// Sprint 19.4: Express 4 does not catch rejected promises from async
// handlers, so one DB error in a handler without its own try/catch
// (dashboard, handoff-notes, …) became an unhandled rejection that
// KILLED the whole Node process (found while testing with the DB down).
// Same trick as the `express-async-errors` package: forward a rejected
// handler promise to next(err); the error middleware below answers 500.
{
  const Layer = require('express/lib/router/layer');
  Layer.prototype.handle_request = function (req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    try {
      const out = fn(req, res, next);
      if (out && typeof out.catch === 'function') out.catch(next);
    } catch (err) {
      next(err);
    }
  };
}

const app = express();

// CORS only needed for local dev (frontend and API are same-origin on Koyeb)
app.use(cors({
  origin: ['http://localhost:3000', 'http://localhost:3001'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json());

// Sprint 15.10: explicit pool config for Koyeb/Neon Postgres cost
// optimization. Neon bills compute-seconds while the instance is
// awake, and resets a ~5 min idle timer on any query. A single
// long-lived idle pg connection keeps the instance warm 24/7.
//   - max: 5            — cap concurrent connections. The server's
//                          load profile is light enough (one hotel,
//                          a handful of admins) that 5 is plenty.
//   - idleTimeoutMillis  — 10 s. Already the pg default, but
//                          explicit so it's obvious why it's there.
//                          Once a connection is idle 10 s, close it
//                          → Neon's idle timer can start counting.
const pool = new Pool({
  connectionString:   process.env.DATABASE_URL,
  ssl:                { rejectUnauthorized: false },
  max:                5,
  idleTimeoutMillis:  10_000,
});

// Sprint 29.1: admin + dev sign-in accounts (database, migration 036; falls back to admins.json / DEV_PASSWORD_HASH until a person has a row) — server/accounts.js
const _vault = require('./pinvault');
const accounts = require('./accounts').createAccounts({
  pool, legacyAdmins,
  vault: { configured: _vault.configured, encrypt: _vault.encryptPin, decrypt: _vault.decryptPin },
  verifyEnvDev: verifyDevCredentials, envDevConfigured: devConfigured,
});

pool.query('SELECT NOW()').then(() => {
  console.log('Database connected');
}).catch(err => {
  console.error('Database connection error:', err);
  if (!process.env.DATABASE_URL) console.error('DATABASE_URL env var is not set');
});

// ── Health ────────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ── Sprint 19.1: request-driven hard-shift-cap (replaces 18.13's timer) ──────
// Runs enforceHardShiftCap() at most once per CAP_THROTTLE_MS, on the back
// of real API traffic (the DB is already awake serving that request). Never
// touches the DB when nobody is using the app, so Neon can suspend. Stale
// open entries are closed backdated to clock_in + 12h, so payroll is the
// same whether the close happens at hour 12 or hour 20. /api/health is
// registered above and deliberately skips this (Koyeb probes it constantly).
const CAP_THROTTLE_MS = 5 * 60 * 1000;
let capLastRunAt = 0;
let capInFlight  = null;
app.use('/api', async (req, res, next) => {
  // Sprint 21.3: the Room Forecast polls /admin/forecast/live every ~2 min while someone watches it. That route is
  // DB-free (JWT + rGuest only), so it must NOT trigger this DB query either — otherwise a Forecast page left open on
  // a front-desk monitor would keep Neon awake all day (the 19.1 bug in a new form).
  if (req.path === '/admin/forecast/live' || req.path === '/frontdesk/forecast/live') return next();   // Sprint 24: the front-desk Home polls the same DB-free live board
  // Sprint 22: the external scheduler pings /sync/tick every ~5 min. A tick with nothing due must stay DB-free too.
  if (req.path === '/sync/tick') return next();
  const now = Date.now();
  if (now - capLastRunAt < CAP_THROTTLE_MS) return next();
  if (!capInFlight) {
    capInFlight = enforceHardShiftCap()
      .then(result => {
        capLastRunAt = Date.now(); // only advance on success → retry after a failure
        if (result.closed > 0) {
          console.info('[hard-shift-cap] auto-closed', result.closed, 'entries at 12h ceiling');
        }
      })
      .catch(err => console.error('[hard-shift-cap] failed:', err.message))
      .finally(() => { capInFlight = null; });
  }
  await capInFlight; // share one in-flight run across concurrent requests
  next();
});

// ── Login identifier helpers (Sprint 7 / Sprint 9) ───────────────────────────
// Staff log in via any of {phone_number, username, employee_code, birthday}.
// The login endpoint accepts a single `identifier` and auto-detects the type:
//   - all digits, length 8   → birthday (MMDDYYYY → real date)        [Sprint 9]
//   - all digits, length 10  → phone_number
//   - all digits, length 4-6 → employee_code
//   - has a letter           → username (case-insensitive lookup)
//   - anything else          → invalid
// Username must contain at least one letter (enforced at signup + DB CHECK)
// so an all-digit username cannot shadow an employee_code or birthday.
// Length boundaries are tight (4-6 / 8 / 10) so the three digit ranges
// don't collide.

const PHONE_RE    = /^[0-9]{10}$/;
const CODE_RE     = /^[0-9]{4,6}$/;
const BDAY_RE     = /^[0-9]{8}$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{3,16}$/;
const HAS_LETTER  = /[A-Za-z]/;

// Parse an 8-digit MMDDYYYY into a real Date and back into YYYY-MM-DD.
// Returns null if the digits don't form a valid calendar date (e.g. Feb 30).
function birthdayToIso(s) {
  if (!BDAY_RE.test(s)) return null;
  const mm = parseInt(s.slice(0, 2), 10);
  const dd = parseInt(s.slice(2, 4), 10);
  const yyyy = parseInt(s.slice(4, 8), 10);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yyyy < 1900 || yyyy > 2100) return null;
  const d = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (d.getUTCFullYear() !== yyyy || d.getUTCMonth() !== mm - 1 || d.getUTCDate() !== dd) return null;
  return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function classifyIdentifier(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v) return null;
  if (BDAY_RE.test(v)) {
    const iso = birthdayToIso(v);
    if (iso) return { kind: 'birthday', value: iso };
    return null; // 8 digits but not a valid date
  }
  if (PHONE_RE.test(v))                                    return { kind: 'phone',    value: v };
  if (CODE_RE.test(v))                                     return { kind: 'code',     value: v };
  if (USERNAME_RE.test(v) && HAS_LETTER.test(v))           return { kind: 'username', value: v };
  return null;
}

function validatePhone(raw) {
  const v = String(raw || '').replace(/\D/g, '');
  if (!PHONE_RE.test(v)) return { ok: false, message: 'Phone must be 10 digits' };
  return { ok: true, value: v };
}
function validateUsername(raw) {
  const v = String(raw || '').trim();
  if (!USERNAME_RE.test(v) || !HAS_LETTER.test(v)) {
    return { ok: false, message: 'Username must be 3–16 chars from letters/numbers/._- and contain a letter' };
  }
  return { ok: true, value: v };
}
function validateEmployeeCode(raw) {
  const v = String(raw || '').trim();
  if (!CODE_RE.test(v)) return { ok: false, message: 'Employee ID must be 4–6 digits' };
  return { ok: true, value: v };
}

// Sprint 9: birthday accepts YYYY-MM-DD (from <input type="date">) and is
// stored as a real DATE in Postgres. Range-limited to a plausible person.
// Not unique — collisions handled at login time.
function validateBirthday(raw) {
  const v = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return { ok: false, message: 'Birthday must be a valid date (YYYY-MM-DD)' };
  }
  const [yyyy, mm, dd] = v.split('-').map(Number);
  if (yyyy < 1900 || yyyy > 2100) return { ok: false, message: 'Birthday year out of range' };
  const d = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (d.getUTCFullYear() !== yyyy || d.getUTCMonth() !== mm - 1 || d.getUTCDate() !== dd) {
    return { ok: false, message: 'Birthday is not a valid date' };
  }
  return { ok: true, value: v };
}

// Validates the three identifier fields for create/update. Returns
// { ok, normalized: { phoneNumber, username, employeeCode } } or
// { ok: false, message }. requireAtLeastOne guards create-time inserts;
// updates may pass false if the caller wants to allow clearing all three
// (we don't, but the option exists).
function validateIdentifiers({ phoneNumber, username, employeeCode, birthday }, { requireAtLeastOne = true } = {}) {
  const out = { phoneNumber: null, username: null, employeeCode: null, birthday: null };
  const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
  if (has(phoneNumber))  { const r = validatePhone(phoneNumber);         if (!r.ok) return { ok: false, message: r.message }; out.phoneNumber  = r.value; }
  if (has(username))     { const r = validateUsername(username);         if (!r.ok) return { ok: false, message: r.message }; out.username     = r.value; }
  if (has(employeeCode)) { const r = validateEmployeeCode(employeeCode); if (!r.ok) return { ok: false, message: r.message }; out.employeeCode = r.value; }
  if (has(birthday))     { const r = validateBirthday(birthday);         if (!r.ok) return { ok: false, message: r.message }; out.birthday     = r.value; }
  // Sprint 9.1: birthday is now a first-class identifier and counts toward
  // the at-least-one requirement (per GM feedback — equal weight across
  // all four methods).
  if (requireAtLeastOne && !out.phoneNumber && !out.username && !out.employeeCode && !out.birthday) {
    return { ok: false, message: 'At least one of phone, username, employee ID, or birthday is required' };
  }
  return { ok: true, normalized: out };
}

// Maps a unique-constraint error from a write to a user-friendly message.
function uniqueViolationMessage(err) {
  const detail = err && err.detail ? String(err.detail) : '';
  if (detail.includes('phone_number'))   return 'Phone number already exists';
  if (detail.includes('username'))       return 'Username already taken';
  if (detail.includes('employee_code'))  return 'Employee ID already taken';
  return 'Identifier already exists';
}

// ── Auth (new — JWT-based) ───────────────────────────────────────────────────

// Sprint 24.4 — keep the encrypted PIN copy (dev-only reveal) in step with the hash. `enc` is null when no PIN_VIEW_KEY is configured (then any
// old copy is cleared too). If migration 031 hasn't been applied yet (column missing) the plain hash update still goes through — PIN changes must never fail.
async function savePinHash(userId, hash, pin) {
  const enc = pinVault.encryptPin(pin);
  try {
    return await pool.query('UPDATE users SET pin_hash = $1, pin_enc = $2, pin_must_set = false WHERE user_id = $3 RETURNING user_id', [hash, enc, userId]);
  } catch (err) {
    if (err && err.code === '42703') return pool.query('UPDATE users SET pin_hash = $1, pin_must_set = false WHERE user_id = $2 RETURNING user_id', [hash, userId]);
    throw err;
  }
}
app.post('/api/auth/staff/login', async (req, res) => {
  // Accept `identifier` (Sprint 7) or `phone` (legacy clients pre-Sprint 7).
  const raw = (req.body?.identifier ?? req.body?.phone ?? '').toString();
  const { pin } = req.body || {};
  const id = classifyIdentifier(raw);
  if (!id) return res.status(400).json({ success: false, message: 'Enter your phone, employee ID, birthday, or username' });

  // Sprint 9: enforce the admin's enabled-login-methods toggle. If the
  // identifier kind is currently disabled, reject before hitting the DB.
  try {
    const cfg = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'enabled_login_methods'`
    );
    if (cfg.rows.length) {
      const enabled = new Set(String(cfg.rows[0].value || '').split(',').map(s => s.trim()).filter(Boolean));
      // map classifier kind → setting name
      const settingByKind = { phone: 'phone', code: 'employee_code', username: 'username', birthday: 'birthday' };
      const needed = settingByKind[id.kind];
      if (needed && enabled.size > 0 && !enabled.has(needed)) {
        return res.status(400).json({ success: false, message: 'That login method is disabled for this property' });
      }
    }
  } catch (_e) { /* if settings table is unavailable, fall through to legacy behavior */ }

  try {
    const where = id.kind === 'phone'    ? 'u.phone_number = $1'
                : id.kind === 'code'     ? 'u.employee_code = $1'
                : id.kind === 'birthday' ? 'u.birthday = $1'
                :                          'LOWER(u.username) = LOWER($1)';
    const { rows } = await pool.query(
      `SELECT u.user_id, u.name, u.phone_number, u.username, u.employee_code, u.birthday, u.role, u.department_id,
              u.pin_hash, u.pin_required, u.pin_must_set, u.preferred_language, d.name AS department, COALESCE(av.pages, '{}') AS pages
       FROM users u LEFT JOIN departments d ON d.department_id = u.department_id LEFT JOIN access_views av ON av.view_id = d.view_id
       WHERE ${where} AND u.active = true`,
      [id.value]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });

    // Sprint 9: birthdays aren't unique. If we got >1 match, ask the user
    // to disambiguate with a phone number or employee ID instead.
    if (rows.length > 1 && id.kind === 'birthday') {
      return res.status(409).json({
        success: false,
        message: 'More than one employee shares that birthday — sign in with your phone number or employee ID instead.',
      });
    }
    const user = rows[0];

    // PIN required: must verify. Skip during the post-reset window (pin_must_set).
    if (user.pin_required && !user.pin_must_set && user.pin_hash) {
      if (!pin) return res.status(400).json({ success: false, message: 'PIN required', pin_required: true });
      const ok = await verifyPin(pin, user.pin_hash);
      if (!ok) return res.status(401).json({ success: false, message: 'Invalid PIN' });
      // Sprint 24.4: PINs set before the vault existed become viewable (to dev) the next time their owner signs in with them.
      // Best effort and off the response path; a no-op when a copy exists, no key is configured, or migration 031 isn't applied.
      if (pinVault.configured()) pool.query('UPDATE users SET pin_enc = $1 WHERE user_id = $2 AND pin_enc IS NULL', [pinVault.encryptPin(pin), user.user_id]).catch(() => {});
    }

    const token = signToken({
      sub:  user.user_id,
      role: user.role,
      name: user.name,
      type: 'staff',
      dept: user.department || null,
      // Sprint 28.10: the staff-portal pages the department's View switches on ride in the token, so the portal routes can check them without a DB lookup per request.
      pages: accessApi.cleanPages(user.pages),
    });

    return res.json({
      success: true,
      token,
      user: {
        user_id:            user.user_id,
        department:         user.department || null,
        pages:              accessApi.cleanPages(user.pages),
        name:               user.name,
        phone_number:       user.phone_number,
        username:           user.username,
        employee_code:      user.employee_code,
        role:               user.role,
        department_id:      user.department_id,
        pin_required:       user.pin_required,
        pin_must_set:       user.pin_must_set,
        // Sprint 16.2: staff UI language. The client uses this to
        // drive the i18n t() lookup once the user is identified.
        preferred_language: user.preferred_language || 'en',
        type:               'staff',
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/admin/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ success: false, message: 'Username and password required' });
  }
  let admin = null;
  try { admin = await accounts.verifyAdmin(username, password); }
  catch (err) { console.error('[auth] admin sign-in:', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
  if (!admin) return res.status(401).json({ success: false, message: 'Invalid credentials' });

  const token = signToken({
    sub:  admin.username,
    role: 'admin',
    name: admin.name || admin.username,
    type: 'admin',
  });

  return res.json({
    success: true,
    token,
    user: {
      username: admin.username,
      name:     admin.name || admin.username,
      role:     'admin',
      type:     'admin',
    },
  });
});

// POST /api/auth/dev/login — Sprint 22.4: server-verified dev sign-in (replaces the client-side dev/dev gate).
// 503 until DEV_PASSWORD_HASH is set; 5 failures per client / 30 overall per 15 minutes → 429; a failure never says which field was wrong.
app.post('/api/auth/dev/login', async (req, res) => {
  if (!(await accounts.devAvailable().catch(() => devConfigured()))) return res.status(503).json({ success: false, message: 'Dev sign-in is not configured on the server.' });
  const key = devClientKey(req), gate = devLoginAllowed(key);
  if (!gate.allowed) { res.set('Retry-After', String(gate.retryAfterSec)); return res.status(429).json({ success: false, message: 'Too many attempts. Try again later.' }); }
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return res.status(400).json({ success: false, message: 'Username and password required' });
  const dev = await accounts.verifyDev(username, password).catch((err) => { console.error('[auth] dev sign-in:', err && err.message); return null; });
  if (!dev) { recordDevFailure(key); console.warn('[auth] dev sign-in failed'); return res.status(401).json({ success: false, message: 'Invalid credentials' }); }
  clearDevFailures(key); console.info('[auth] dev sign-in ok');
  const token = signToken({ sub: dev.username, role: 'dev', name: 'Dev', type: 'dev' });
  return res.json({ success: true, token, user: { username: dev.username, name: 'Dev', role: 'dev', type: 'dev' } });
});

// ── Sprint 29.1: passwords for manager (admin) and dev sign-in ───────────────────────────────────────────────────────────────────────────────
// Change YOUR OWN password (manager or dev session; staff sign in with a PIN, not here). Needs the current password; failures are rate-limited per account. Errors use 400/403/429/503
// — never 401, because the client treats a 401 as "session expired" and signs the person out. Other sessions of the same account stay valid until their token expires (8 h).
const pwAudit = (action, recordId, data) => pool.query(
  `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data) VALUES (NULL, $1, 'login_accounts', $2, NULL, $3)`, [action, recordId || null, JSON.stringify(data)]).catch(() => { /* the audit row must never block the change */ });
const accountsFail = (res, tag, err) => {
  if (err && err.code === '42P01') return res.status(503).json({ success: false, code: 'unavailable', message: 'Not available yet — apply migration 036 first.' });
  console.error(`[${tag}]`, err && err.message); return res.status(500).json({ success: false, message: 'Server error' });
};
const ACCOUNT_STATUS = { invalid: 400, same: 400, wrong_current: 400, rate: 429, unavailable: 503, taken: 409, not_found: 404 };
const sendResult = (res, r, okBody) => {
  if (r.ok) return res.json({ success: true, ...(okBody ? okBody(r) : {}) });
  if (r.error === 'rate' && r.retryAfterSec) res.set('Retry-After', String(r.retryAfterSec));
  return res.status(ACCOUNT_STATUS[r.error] || 400).json({ success: false, code: r.error, message: r.message });
};
// Sprint 29.2 — the same change from the SIGN-IN screens (no session yet): username + current password + new password. Per-address limit (10 wrong guesses / 15 min; dev
// also shares the dev sign-in limiter) on top of the per-account one; every wrong answer is the same generic message, so it never says whether a username exists; it does NOT
// sign anyone in — the screen sends them back to sign in with the new password.
const pwIpLimiter = require('./accounts').createLimiter(10, 15 * 60 * 1000);
const changeFromSignIn = (kind) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { username, currentPassword, newPassword } = req.body || {};
  if (typeof username !== 'string' || typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !username.trim() || !currentPassword) {
    return res.status(400).json({ success: false, code: 'invalid', message: 'Enter your username, your current password and a new one.' });
  }
  const ip = devClientKey(req), ipKey = `${kind}:${ip}`;
  const gate = pwIpLimiter.check(ipKey);
  const devGate = kind === 'dev' ? devLoginAllowed(ip) : { allowed: true };
  if (!gate.allowed || !devGate.allowed) { res.set('Retry-After', String(gate.retryAfterSec || devGate.retryAfterSec || 900)); return res.status(429).json({ success: false, code: 'rate', message: 'Too many attempts. Wait a few minutes and try again.' }); }
  try {
    let r = await accounts.changePassword({ kind, username: username.trim(), current: currentPassword, next: newPassword });
    if (r.error === 'wrong_current') { pwIpLimiter.fail(ipKey); if (kind === 'dev') recordDevFailure(ip); r = { ...r, message: 'The username or current password is not right.' }; }
    if (r.ok) { if (kind === 'dev') clearDevFailures(ip); pwAudit('password_changed', null, { kind, username: username.trim(), via: 'sign_in_screen' }); }
    return sendResult(res, r);
  } catch (err) { return accountsFail(res, `auth:${kind}:change-password`, err); }
};
app.post('/api/auth/admin/change-password', changeFromSignIn('admin'));
app.post('/api/auth/dev/change-password', changeFromSignIn('dev'));

app.post('/api/account/password', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const kind = req.auth.type === 'dev' ? 'dev' : req.auth.type === 'admin' ? 'admin' : null;
  if (!kind) return res.status(403).json({ success: false, message: 'Only manager and dev accounts have a password here — staff sign in with their PIN.' });
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword) return res.status(400).json({ success: false, code: 'invalid', message: 'Enter your current password and a new one.' });
  try {
    const r = await accounts.changePassword({ kind, username: req.auth.sub, current: currentPassword, next: newPassword });
    if (r.ok) pwAudit('password_changed', null, { kind, username: req.auth.sub });
    return sendResult(res, r);
  } catch (err) { return accountsFail(res, 'account:password', err); }
});

// DEV ONLY — manager accounts. List (+ the admins.json admin(s) are copied into the table the first time), add, rename / switch off, reset a password, and REVEAL one
// (decrypted from the vault copy — see server/pinvault.js; POST so it is never cached; every reveal / reset / add is written to audit_logs, never the password itself).
const devOnlyJson = (res) => res.set('Cache-Control', 'no-store');
app.get('/api/dev/admin-accounts', requireAuth, requireRole('dev'), async (req, res) => {
  devOnlyJson(res);
  try { return res.json({ success: true, accounts: await accounts.listAdmins(), vaultConfigured: _vault.configured() }); } catch (err) { return accountsFail(res, 'admins:list', err); }
});
app.post('/api/dev/admin-accounts', requireAuth, requireRole('dev'), async (req, res) => {
  devOnlyJson(res); const b = req.body || {};
  try {
    const r = await accounts.createAdmin({ username: b.username, name: b.name, password: b.password, by: req.auth.sub });
    if (r.ok) pwAudit('dev_admin_created', r.account.account_id, { dev: req.auth.sub, username: r.account.username });
    return sendResult(res, r, (x) => ({ account: x.account }));
  } catch (err) { return accountsFail(res, 'admins:create', err); }
});
app.patch('/api/dev/admin-accounts/:id', requireAuth, requireRole('dev'), async (req, res) => {
  devOnlyJson(res); const b = req.body || {};
  try {
    const r = await accounts.updateAdmin(req.params.id, { name: b.name, active: b.active });
    if (r.ok) pwAudit(b.active === undefined ? 'dev_admin_renamed' : (b.active ? 'dev_admin_enabled' : 'dev_admin_disabled'), r.account.account_id, { dev: req.auth.sub, username: r.account.username });
    return sendResult(res, r, (x) => ({ account: x.account }));
  } catch (err) { return accountsFail(res, 'admins:update', err); }
});
app.post('/api/dev/admin-accounts/:id/password', requireAuth, requireRole('dev'), async (req, res) => {
  devOnlyJson(res);
  try {
    const r = await accounts.resetAdminPassword(req.params.id, (req.body || {}).password);
    if (r.ok) pwAudit('dev_admin_password_reset', r.account.account_id, { dev: req.auth.sub, username: r.account.username });
    return sendResult(res, r, (x) => ({ account: x.account }));
  } catch (err) { return accountsFail(res, 'admins:reset', err); }
});
app.post('/api/dev/admin-accounts/:id/reveal', requireAuth, requireRole('dev'), async (req, res) => {
  devOnlyJson(res);
  try {
    const r = await accounts.revealAdmin(req.params.id);
    if (r.error) return sendResult(res, r);
    if (r.password) pwAudit('dev_admin_password_reveal', req.params.id, { dev: req.auth.sub, username: r.username });
    return res.json({ success: true, password: r.password, reason: r.reason || null });
  } catch (err) { return accountsFail(res, 'admins:reveal', err); }
});

app.post('/api/auth/staff/set-pin', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  const { pin } = req.body || {};
  if (!pin || !/^\d{4}$/.test(String(pin))) {
    return res.status(400).json({ success: false, message: 'PIN must be 4 digits' });
  }
  try {
    const hash = await hashPin(pin);
    const { rows } = await savePinHash(req.auth.sub, hash, pin);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/me', requireAuth, async (req, res) => {
  if (req.auth.type === 'dev') {
    return res.json({ success: true, user: { username: req.auth.sub, name: 'Dev', role: 'dev', type: 'dev' } });
  }
  if ((req.auth.type === 'admin' || req.auth.type === 'dev')) {
    return res.json({
      success: true,
      user: {
        username: req.auth.sub,
        name:     req.auth.name,
        role:     'admin',
        type:     'admin',
      },
    });
  }
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.name, u.phone_number, u.username, u.employee_code,
              u.role, u.department_id,
              u.pin_required, u.pin_must_set,
              u.preferred_language,
              (u.pin_hash IS NOT NULL) AS has_pin,
              d.name AS department, COALESCE(av.pages, '{}') AS pages
       FROM users u
       LEFT JOIN departments d ON u.department_id = d.department_id
       LEFT JOIN access_views av ON av.view_id = d.view_id
       WHERE u.user_id = $1 AND u.active = true`,
      [req.auth.sub]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    // Sprint 16.7: include the staff-idle-logout setting on /me so
    // the StaffShell can wire a shell-level idle timer without
    // calling /me/hours (which is heavy). Default 15 s when unset.
    const cfg = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'staff_idle_logout_seconds'`
    );
    const n = parseInt(cfg.rows[0]?.value, 10);
    const idleLogoutSeconds = Number.isInteger(n) && n >= 5 && n <= 120 ? n : 15;
    return res.json({
      success: true,
      user: { ...rows[0], pages: accessApi.cleanPages(rows[0].pages), type: 'staff' },
      idleLogoutSeconds,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/staff/change-pin', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  const { currentPin, newPin } = req.body || {};
  if (!newPin || !/^\d{4}$/.test(String(newPin))) {
    return res.status(400).json({ success: false, message: 'New PIN must be 4 digits' });
  }
  try {
    const { rows } = await pool.query(
      'SELECT pin_hash FROM users WHERE user_id = $1 AND active = true',
      [req.auth.sub]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    const u = rows[0];

    // If they already have a PIN, require the current one to change it.
    if (u.pin_hash) {
      if (!currentPin) {
        return res.status(400).json({ success: false, message: 'Current PIN required' });
      }
      const ok = await verifyPin(currentPin, u.pin_hash);
      if (!ok) return res.status(401).json({ success: false, message: 'Current PIN is incorrect' });
    }

    const hash = await hashPin(newPin);
    await savePinHash(req.auth.sub, hash, newPin);
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  // Stateless JWT — client just discards token. Endpoint exists for symmetry
  // and a future server-side denylist if we add one.
  return res.json({ success: true });
});

// ── Departments + Views ───────────────────────────────────────────────────────
// Sprint 28.10: a department carries a VIEW (departments.view_id → access_views): the staff-portal pages its people can open (server/access.js lists the pages).
// No view = Home only. Admins and dev add / rename / recolour / delete departments; who may CHOOSE a department's view: dev always, admins only while the dev switch
// `access_admin_sets_view` is on (Dev → Platform; off by default). Views themselves (their names and pages) are created and edited by dev only.
const adminMaySetView = async () => {
  try { const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [accessApi.ADMIN_SETS_VIEW_KEY]); return !!rows.length && rows[0].value === 'true'; } catch (_e) { return false; }
};
const mayChooseView = async (req) => req.auth.role === 'dev' || (req.auth.role === 'admin' && await adminMaySetView());
const viewIdOf = (v) => (v === undefined ? undefined : (v === null || v === '' ? null : (/^\d+$/.test(String(v)) ? parseInt(v, 10) : NaN)));   // undefined = not sent, null = Home only, NaN = invalid
const VIEW_LOCKED_MSG = 'Only dev can choose a department’s view right now (admin access is switched off in Dev → Platform).';

app.get('/api/admin/departments', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT d.*, av.name AS view_name, COALESCE(av.pages, \'{}\') AS view_pages FROM departments d LEFT JOIN access_views av ON av.view_id = d.view_id ORDER BY d.name');
    const isManager = req.auth.role === 'admin' || req.auth.role === 'dev';
    return res.json({ success: true, departments: rows, canSetView: isManager && await mayChooseView(req), canManageViews: req.auth.role === 'dev' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 11: dept management. Admin can add / rename / recolor /
// delete departments. Color is `#RRGGBB` or NULL (use frontend
// fallback). Name uniqueness handled by the DB UNIQUE constraint.
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

app.post('/api/admin/departments', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, color } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ success: false, message: 'name required' });
  }
  if (color != null && color !== '' && !HEX_COLOR_RE.test(color)) {
    return res.status(400).json({ success: false, message: 'color must be #RRGGBB or null' });
  }
  const vid = viewIdOf((req.body || {}).viewId);
  if (Number.isNaN(vid)) return res.status(400).json({ success: false, message: 'viewId must be a view id or null' });
  try {
    if (vid !== undefined && vid !== null && !(await mayChooseView(req))) return res.status(403).json({ success: false, message: VIEW_LOCKED_MSG });
    const { rows } = await pool.query(
      `INSERT INTO departments (name, color, view_id) VALUES ($1, $2, $3)
       RETURNING department_id, name, color, view_id`,
      [String(name).trim(), color || null, vid === undefined ? null : vid]
    );
    return res.json({ success: true, department: rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, message: 'department name already exists' });
    }
    if (err.code === '23503') return res.status(400).json({ success: false, message: 'unknown view' });
    console.error('[departments:POST]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.patch('/api/admin/departments/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  const { name, color } = req.body || {};
  const sets = [];
  const params = [];
  if (name !== undefined) {
    if (!String(name).trim()) {
      return res.status(400).json({ success: false, message: 'name cannot be empty' });
    }
    params.push(String(name).trim());
    sets.push(`name = $${params.length}`);
  }
  if (color !== undefined) {
    if (color === null || color === '') {
      sets.push(`color = NULL`);
    } else if (HEX_COLOR_RE.test(color)) {
      params.push(color);
      sets.push(`color = $${params.length}`);
    } else {
      return res.status(400).json({ success: false, message: 'color must be #RRGGBB or null' });
    }
  }
  const vid = viewIdOf((req.body || {}).viewId);
  if (Number.isNaN(vid)) return res.status(400).json({ success: false, message: 'viewId must be a view id or null' });
  if (vid !== undefined) { params.push(vid); sets.push(`view_id = $${params.length}`); }
  if (sets.length === 0) {
    return res.status(400).json({ success: false, message: 'nothing to update' });
  }
  params.push(parseInt(id, 10));
  try {
    if (vid !== undefined && !(await mayChooseView(req))) return res.status(403).json({ success: false, message: VIEW_LOCKED_MSG });
    const { rows } = await pool.query(
      `UPDATE departments SET ${sets.join(', ')} WHERE department_id = $${params.length}
       RETURNING department_id, name, color, view_id`,
      params
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'department not found' });
    }
    return res.json({ success: true, department: rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, message: 'department name already exists' });
    }
    if (err.code === '23503') return res.status(400).json({ success: false, message: 'unknown view' });
    console.error('[departments:PATCH]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.delete('/api/admin/departments/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    // Refuse to delete if staff or shifts reference this dept — would orphan FKs. Admin should reassign first.
    const { rows: refs } = await pool.query(
      // Sprint 11.1.2: don't count soft-deleted staff against dept deletion — they're gone from every other surface, so they shouldn't block dept cleanup either.
      `SELECT COUNT(*)::int AS n FROM users
       WHERE department_id = $1 AND deleted_at IS NULL`,
      [parseInt(id, 10)]
    );
    if (refs[0]?.n > 0) {
      return res.status(409).json({
        success: false,
        message: `${refs[0].n} staff still in this department — reassign them first.`,
      });
    }
    // Sprint 28.9: former (deleted) staff records and shift templates also point at a department, which used to surface as a raw foreign-key error — now a clear message.
    const { rows: used } = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM users WHERE department_id = $1) AS people, (SELECT COUNT(*)::int FROM shifts WHERE department_id = $1) AS shifts`, [parseInt(id, 10)]);
    if ((used[0]?.people || 0) > 0 || (used[0]?.shifts || 0) > 0) {
      return res.status(409).json({ success: false, message: `Still used by ${used[0].shifts} shift template(s) and ${used[0].people} former staff record(s), so it can’t be deleted.` });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM departments WHERE department_id = $1`,
      [parseInt(id, 10)]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'department not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error('[departments:DELETE]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Views (Sprint 28.10) ──────────────────────────────────────────────────────
// A view = a name + the staff-portal pages it switches on (the pages are hardcoded in server/access.js). Anyone who manages the app can READ them (the Departments
// screen shows each department's view); only DEV creates, edits and deletes them.
app.get('/api/admin/access-views', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT av.view_id, av.name, av.pages, COALESCE(json_agg(json_build_object('department_id', d.department_id, 'name', d.name) ORDER BY d.name) FILTER (WHERE d.department_id IS NOT NULL), '[]') AS departments
         FROM access_views av LEFT JOIN departments d ON d.view_id = av.view_id GROUP BY av.view_id ORDER BY av.name`);
    let adminMaySet = false; if (req.auth.role === 'dev') adminMaySet = await adminMaySetView();
    return res.json({ success: true, views: rows, pages: accessApi.catalog(), canManageViews: req.auth.role === 'dev', adminMaySetView: adminMaySet });
  } catch (err) { console.error('[views:GET]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
app.post('/api/admin/access-views', requireAuth, requireRole('dev'), async (req, res) => {
  const name = accessApi.cleanViewName((req.body || {}).name); if (!name) return res.status(400).json({ success: false, message: 'A view needs a name (up to 60 characters).' });
  try {
    const { rows } = await pool.query('INSERT INTO access_views (name, pages) VALUES ($1, $2) RETURNING view_id, name, pages', [name, accessApi.cleanPages((req.body || {}).pages)]);
    return res.json({ success: true, view: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'A view with that name already exists.' });
    console.error('[views:POST]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' });
  }
});
app.patch('/api/admin/access-views/:id', requireAuth, requireRole('dev'), async (req, res) => {
  const body = req.body || {}; const sets = [], params = [];
  if (body.name !== undefined) { const name = accessApi.cleanViewName(body.name); if (!name) return res.status(400).json({ success: false, message: 'A view needs a name (up to 60 characters).' }); params.push(name); sets.push(`name = $${params.length}`); }
  if (body.pages !== undefined) { params.push(accessApi.cleanPages(body.pages)); sets.push(`pages = $${params.length}`); }
  if (!sets.length) return res.status(400).json({ success: false, message: 'nothing to update' });
  params.push(parseInt(req.params.id, 10));
  try {
    const { rows } = await pool.query(`UPDATE access_views SET ${sets.join(', ')}, updated_at = NOW() WHERE view_id = $${params.length} RETURNING view_id, name, pages`, params);
    if (!rows.length) return res.status(404).json({ success: false, message: 'view not found' });
    return res.json({ success: true, view: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'A view with that name already exists.' });
    console.error('[views:PATCH]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' });
  }
});
app.delete('/api/admin/access-views/:id', requireAuth, requireRole('dev'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const { rows: used } = await pool.query('SELECT name FROM departments WHERE view_id = $1 ORDER BY name', [id]);
    if (used.length) return res.status(409).json({ success: false, message: `Still used by ${used.map(u => u.name).join(', ')} — move ${used.length === 1 ? 'that department' : 'those departments'} to another view first.` });
    const { rowCount } = await pool.query('DELETE FROM access_views WHERE view_id = $1', [id]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'view not found' });
    return res.json({ success: true });
  } catch (err) { console.error('[views:DELETE]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// ── Status Codes (Sprint 15.0) ────────────────────────────────────────────────
// Admin-defined codes the Shift Sheet renders as colored pills.
// CRUD lives under /api/admin/status-codes. is_system rows are
// renamable / re-colorable but not deletable (preserved across
// fresh installs via the seed in migration 019).

const isValidHexColor = (v) =>
  typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);

app.get('/api/admin/status-codes', requireAuth, requireRole('admin'), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT code_id, label, abbreviation, color, is_system, sort_order, updated_at
         FROM status_codes
        ORDER BY sort_order, label`
    );
    return res.json({ success: true, codes: rows });
  } catch (err) {
    console.error('[status-codes:GET]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.post('/api/admin/status-codes', requireAuth, requireRole('admin'), async (req, res) => {
  const { label, abbreviation, color, sort_order } = req.body || {};
  if (!label || !abbreviation || !color) {
    return res.status(400).json({ success: false, message: 'label, abbreviation, color required' });
  }
  if (!isValidHexColor(color)) {
    return res.status(400).json({ success: false, message: 'color must be #RRGGBB hex' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO status_codes (label, abbreviation, color, sort_order, is_system, updated_at)
       VALUES ($1, $2, $3, COALESCE($4, 100), FALSE, NOW())
       RETURNING code_id, label, abbreviation, color, is_system, sort_order, updated_at`,
      [label.trim(), abbreviation.trim().toUpperCase(), color.toLowerCase(),
       Number.isInteger(sort_order) ? sort_order : null]
    );
    return res.json({ success: true, code: rows[0] });
  } catch (err) {
    // Unique-violation on abbreviation → 409.
    if (err && err.code === '23505') {
      return res.status(409).json({ success: false, message: 'A status code with that abbreviation already exists.' });
    }
    console.error('[status-codes:POST]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.patch('/api/admin/status-codes/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  const { label, abbreviation, color, sort_order } = req.body || {};
  if (color !== undefined && !isValidHexColor(color)) {
    return res.status(400).json({ success: false, message: 'color must be #RRGGBB hex' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE status_codes
          SET label        = COALESCE($1, label),
              abbreviation = COALESCE($2, abbreviation),
              color        = COALESCE($3, color),
              sort_order   = COALESCE($4, sort_order),
              updated_at   = NOW()
        WHERE code_id = $5::uuid
        RETURNING code_id, label, abbreviation, color, is_system, sort_order, updated_at`,
      [
        label ? label.trim() : null,
        abbreviation ? abbreviation.trim().toUpperCase() : null,
        color ? color.toLowerCase() : null,
        Number.isInteger(sort_order) ? sort_order : null,
        id,
      ]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'status code not found' });
    }
    return res.json({ success: true, code: rows[0] });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({ success: false, message: 'A status code with that abbreviation already exists.' });
    }
    console.error('[status-codes:PATCH]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.delete('/api/admin/status-codes/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    // System codes are protected — admin can rename / recolor them
    // but not remove them entirely. Guard at the DB level via the
    // WHERE clause so a stale client can't bypass it.
    const { rowCount } = await pool.query(
      `DELETE FROM status_codes WHERE code_id = $1::uuid AND is_system = FALSE`,
      [id]
    );
    if (!rowCount) {
      // Distinguish "not found" from "is_system protected" for a
      // friendlier 409.
      const { rows } = await pool.query(
        `SELECT is_system FROM status_codes WHERE code_id = $1::uuid`,
        [id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'status code not found' });
      }
      return res.status(409).json({ success: false, message: 'System codes can be renamed but not deleted.' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[status-codes:DELETE]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Sprint 19.4: the legacy phone-number-only /clock-in, /clock-out,
// /authenticate and /user/:phone/history routes were removed — they let
// anyone with a phone number punch someone in/out or read their history.
// Staff clock via /clock-in-self / /clock-out-self (token identity).

// ── Me (auth-based clock + dashboard data) ──────────────────────────────────

app.post('/api/clock-in-self', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  try {
    const userId = req.auth.sub;
    const { rows: open } = await pool.query(
      'SELECT entry_id FROM time_entries WHERE user_id = $1 AND clock_out_time IS NULL',
      [userId]
    );
    if (open.length) return res.status(400).json({ success: false, message: 'Already clocked in' });

    const { rows } = await pool.query(
      'INSERT INTO time_entries (user_id, clock_in_time) VALUES ($1, NOW()) RETURNING *',
      [userId]
    );
    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/clock-out-self', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  try {
    const userId = req.auth.sub;
    const { rows: open } = await pool.query(
      `SELECT entry_id FROM time_entries
       WHERE user_id = $1 AND clock_out_time IS NULL
       ORDER BY clock_in_time DESC LIMIT 1`,
      [userId]
    );
    if (!open.length) return res.status(400).json({ success: false, message: 'Not currently clocked in' });

    const { rows } = await pool.query(
      'UPDATE time_entries SET clock_out_time = NOW() WHERE entry_id = $1 RETURNING *',
      [open[0].entry_id]
    );
    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Dashboard data for the authed staff user. weekStart=YYYY-MM-DD (Monday).
// Sprint 13.6: split a clock-in/clock-out entry into per-local-day
// hour chunks, honoring the caller's local timezone (passed in as
// `tz_offset_minutes`, matching `new Date().getTimezoneOffset()` —
// positive for west-of-UTC, negative for east). Mirrors the
// client-side adapter Sprint 13.5 added for the admin calendar —
// keeps the per-day breakdown honest when a single shift spans
// midnight (Monday 10pm → Tuesday 7am should put ~2h on Mon and
// ~7h on Tue, not 9h pinned to Monday).
const splitEntryByLocalDay = (entry, tzOffsetMinutes) => {
  const tzMs   = tzOffsetMinutes * 60_000;
  const inUtc  = new Date(entry.clock_in_time).getTime();
  const outUtc = entry.clock_out_time
    ? new Date(entry.clock_out_time).getTime()
    : Date.now();
  if (outUtc <= inUtc) return [];

  const out = [];
  let cursor = inUtc;
  let safety = 32;  // a clock-in left open for > a month is a data anomaly
  while (cursor < outUtc && safety-- > 0) {
    // Treat (cursor - tzMs) as "this UTC instant rendered in local
    // time" — its UTC-accessor fields are the local components.
    const local = new Date(cursor - tzMs);
    // Next local midnight: start of (local Y, M, D + 1) re-expressed
    // as the original UTC instant by re-adding the offset.
    const nextLocalMidnightAsLocalMs = Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() + 1,
      0, 0, 0
    );
    const nextLocalMidnightUtc = nextLocalMidnightAsLocalMs + tzMs;
    const segEnd = Math.min(outUtc, nextLocalMidnightUtc);
    const segHours = (segEnd - cursor) / 3_600_000;
    const dateKey = `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}-${String(local.getUTCDate()).padStart(2, '0')}`;
    out.push({ dateKey, hours: segHours });
    cursor = segEnd;
  }
  return out;
};

// String-based day arithmetic — avoids the Date-object timezone trap
// the old `new Date(weekStart + 'T00:00:00')` had (server-local
// midnight, which is UTC on Koyeb).
const addDaysToYmd = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
};

app.get('/api/me/hours', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  const userId    = req.auth.sub;
  const weekStart = req.query.weekStart;
  if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return res.status(400).json({ success: false, message: 'weekStart=YYYY-MM-DD required' });
  }
  // Sprint 13.6: caller's local timezone offset (mins, signed like
  // `new Date().getTimezoneOffset()`). Defaults to 0 (UTC) to keep
  // unauth'd / legacy callers behaving as before; the staff client
  // passes its real offset.
  const tzOffsetMinutes = parseInt(req.query.tz_offset_minutes, 10);
  const tzOffset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;

  try {
    // Sprint 18.13: run the 12h hard cap before reading entries so
    // this user's own forgotten-clockout gets closed *before* we
    // compute their hours + previous-shift-auto-closed flag. Fast:
    // single UPDATE, no-op when nothing is over the cap.
    await enforceHardShiftCap().catch(err => {
      console.error('[hard-shift-cap:me/hours]', err.message);
    });

    // Entries that INTERSECT the week. An entry counts if any portion of it
    // falls inside [weekStart, weekStart + 7 days). This catches shifts that
    // started before this week but extend into it, and shifts that start in
    // this week but extend into next week.
    const { rows: entries } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time,
              EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0 AS hours
       FROM time_entries
       WHERE user_id = $1
         AND clock_in_time <  ($2::date + INTERVAL '7 days')
         AND COALESCE(clock_out_time, NOW()) >= $2::date
       ORDER BY clock_in_time DESC`,
      [userId, weekStart]
    );

    // Sprint 13.6: build per-local-day hour totals by splitting each
    // entry across the local days it touches. `weekStart` is a
    // YYYY-MM-DD string interpreted in the *caller's* local TZ; days
    // are derived via plain string arithmetic so server TZ doesn't
    // contaminate the bucket boundaries.
    const dayNames = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
    const dayHours = new Map();
    for (const e of entries) {
      for (const { dateKey, hours } of splitEntryByLocalDay(e, tzOffset)) {
        dayHours.set(dateKey, (dayHours.get(dateKey) || 0) + hours);
      }
    }
    const days = [];
    for (let i = 0; i < 7; i++) {
      const isoDate = addDaysToYmd(weekStart, i);
      days.push({
        date:    isoDate,
        dayName: dayNames[i],
        hours:   Math.round((dayHours.get(isoDate) || 0) * 10) / 10,
      });
    }
    const totalHours = Math.round(days.reduce((s, d) => s + d.hours, 0) * 10) / 10;

    // Scheduled hours this week (handles overnight shifts in JS)
    const { rows: scheds } = await pool.query(
      `SELECT
         COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
         COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time
       FROM schedules sc
       LEFT JOIN shifts sh ON sc.shift_id = sh.shift_id
       WHERE sc.user_id = $1
         AND sc.scheduled_date >= $2::date
         AND sc.scheduled_date <  ($2::date + INTERVAL '7 days')`,
      [userId, weekStart]
    );
    const minsBetween = (start, end) => {
      if (!start || !end) return 0;
      const [sh, sm] = start.split(':').map(Number);
      const [eh, em] = end.split(':').map(Number);
      let mins = (eh * 60 + em) - (sh * 60 + sm);
      if (mins < 0) mins += 24 * 60;
      return mins;
    };
    const scheduledHours = Math.round(
      scheds.reduce((s, r) => s + minsBetween(r.start_time, r.end_time), 0) / 60 * 10
    ) / 10;

    // Last 5 entries (any time)
    const { rows: recent } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time,
              EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0 AS hours
       FROM time_entries
       WHERE user_id = $1
       ORDER BY clock_in_time DESC
       LIMIT 5`,
      [userId]
    );
    const recentShifts = recent.map(r => ({
      entry_id:       r.entry_id,
      clock_in_time:  r.clock_in_time,
      clock_out_time: r.clock_out_time,
      hours:          Math.round(parseFloat(r.hours) * 10) / 10,
    }));

    // Current open entry (still clocked in)?
    const open = entries.find(e => !e.clock_out_time)
              || recent.find(e => !e.clock_out_time);

    // Raw entries for this week — Timesheet groups these by day for the
    // breakdown view. Home doesn't read this, so the cost is just payload.
    const weekEntries = entries.map(e => ({
      entry_id:       e.entry_id,
      clock_in_time:  e.clock_in_time,
      clock_out_time: e.clock_out_time,
      hours:          Math.round(parseFloat(e.hours) * 10) / 10,
    }));

    // Sprint 8.6: auto-signout timer (seconds) — staff Home reads this from
    // every /me/hours response so the banner timeout reflects the latest
    // admin setting without an extra fetch. 0 means the feature is off.
    // Sprint 16.1: also surface the idle-logout setting alongside
    // auto_signout_seconds. Single SQL trip pulls both. Default 15.
    const cfgRow = await pool.query(
      `SELECT key, value FROM app_settings
        WHERE key IN ('auto_signout_seconds', 'staff_idle_logout_seconds')`
    );
    const cfgMap = Object.fromEntries(cfgRow.rows.map(r => [r.key, r.value]));
    const autoSignoutSeconds = cfgMap.auto_signout_seconds !== undefined
      ? parseInt(cfgMap.auto_signout_seconds, 10)
      : 3;
    const idleLogoutSeconds = cfgMap.staff_idle_logout_seconds !== undefined
      ? parseInt(cfgMap.staff_idle_logout_seconds, 10)
      : 15;

    // Sprint 18.13: surface the staff's most recent auto-closed
    // shift (within 48h) so the Home page can show a one-time
    // warning banner. Dismissal is tracked client-side via
    // localStorage keyed on entry_id — no DB writes needed.
    const { rows: autoClosed } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time,
              EXTRACT(EPOCH FROM (clock_out_time - clock_in_time)) / 3600.0 AS hours
         FROM time_entries
        WHERE user_id = $1
          AND system_generated = TRUE
          AND clock_out_time IS NOT NULL
          AND clock_out_time > NOW() - INTERVAL '48 hours'
        ORDER BY clock_out_time DESC
        LIMIT 1`,
      [userId]
    );
    const previousShiftAutoClosed = autoClosed.length
      ? {
          entry_id:       autoClosed[0].entry_id,
          clock_in_time:  autoClosed[0].clock_in_time,
          clock_out_time: autoClosed[0].clock_out_time,
          hours:          Math.round(parseFloat(autoClosed[0].hours) * 10) / 10,
        }
      : null;

    return res.json({
      success:             true,
      weekStart,
      days,
      totalHours,
      scheduledHours,
      recentShifts,
      entries:             weekEntries,
      currentlyClockedIn:  !!open,
      openClockInTime:     open ? open.clock_in_time : null,
      autoSignoutSeconds,
      idleLogoutSeconds,
      previousShiftAutoClosed,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Entries for the authed user in an arbitrary date range. Used by Timesheet
// CSV export (month/year range options). `from` is inclusive, `to` is inclusive.
app.get('/api/me/entries', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  const { from, to } = req.query;
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ success: false, message: 'from and to dates required (YYYY-MM-DD)' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time,
              EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0 AS hours
       FROM time_entries
       WHERE user_id = $1
         AND clock_in_time >= $2::date
         AND clock_in_time <  ($3::date + INTERVAL '1 day')
       ORDER BY clock_in_time DESC`,
      [req.auth.sub, from, to]
    );
    return res.json({
      success: true,
      from, to,
      entries: rows.map(e => ({
        entry_id:       e.entry_id,
        clock_in_time:  e.clock_in_time,
        clock_out_time: e.clock_out_time,
        hours:          Math.round(parseFloat(e.hours) * 10) / 10,
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// History for the authed user (last 4 weeks). Used by TimeClock week strip.
app.get('/api/me/history', requireAuth, async (req, res) => {
  if (req.auth.type !== 'staff') {
    return res.status(403).json({ success: false, message: 'Staff only' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time, system_generated,
         CASE WHEN clock_out_time IS NOT NULL
           THEN ROUND(EXTRACT(EPOCH FROM (clock_out_time - clock_in_time)) / 60)
           ELSE NULL
         END AS total_minutes
       FROM time_entries
       WHERE user_id = $1 AND clock_in_time >= NOW() - INTERVAL '4 weeks'
       ORDER BY clock_in_time DESC`,
      [req.auth.sub]
    );
    return res.json({ success: true, entries: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── User: shift history (legacy — phone-based, kept for old clients) ────────


// ── Admin: employees ──────────────────────────────────────────────────────────

app.get('/api/admin/employees', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    // Read OT threshold so per-row pending_ot_hours stays consistent with the
    // performance dashboard's definition. Falls back to 40h if missing.
    const { rows: cfg } = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'overtime_threshold_hours'`
    );
    const threshold = cfg[0]?.value ? parseFloat(cfg[0].value) : 40;

    // CTE: per-user week aggregates. is_on_clock = any open entry; all_approved
    // = every entry's ot_approved is true (NULL if no entries → COALESCE later).
    const { rows } = await pool.query(
      `WITH week_agg AS (
         SELECT
           user_id,
           SUM(EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0)::float AS hours,
           BOOL_OR(clock_out_time IS NULL) AS is_on_clock,
           BOOL_AND(ot_approved)            AS all_approved
         FROM time_entries
         WHERE clock_in_time >= date_trunc('week', CURRENT_DATE)
         GROUP BY user_id
       )
       SELECT
         u.user_id, u.name, u.phone_number, u.username, u.employee_code, u.birthday,
         u.role, u.hire_date,
         u.base_hourly_rate, u.active, u.department_id, d.name AS department,
         u.pin_required, u.pin_must_set,
         u.preferred_language,
         (u.pin_hash IS NOT NULL) AS has_pin,
         COALESCE(wa.hours, 0)::float                AS hours_this_week,
         COALESCE(wa.is_on_clock, false)             AS is_on_clock,
         CASE
           WHEN COALESCE(wa.hours, 0) > $1 AND NOT COALESCE(wa.all_approved, true)
           THEN COALESCE(wa.hours, 0) - $1
           ELSE 0
         END::float                                  AS pending_ot_hours
       FROM users u
       LEFT JOIN departments d ON u.department_id = d.department_id
       LEFT JOIN week_agg wa   ON wa.user_id      = u.user_id
       WHERE u.deleted_at IS NULL  -- Sprint 11.1.2: hide soft-deleted users
       ORDER BY u.name`,
      [threshold]
    );

    return res.json({
      success:   true,
      employees: rows.map(r => ({
        ...r,
        hours_this_week:  Math.round(r.hours_this_week  * 10) / 10,
        pending_ot_hours: Math.round(r.pending_ot_hours * 10) / 10,
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Sprint 23: housekeeping plans (who cleans / services which rooms, per day) ───────────────────────────────────────────────────────────
// Read on page open, written only on Save/Print — no timers (Neon bills awake time). Managers and dev.
const { sanitizePlan, sanitizePrefs, parsePrefs, detectNoteFlags } = require('./housekeeping');
const pinVault = require('./pinvault');   // Sprint 24.4: encrypted PIN copy, revealed by dev only
const { redactCurrentResponse, pickSettings, SETTINGS_ALLOWED, validFdCards } = require('./frontdesk');   // Sprint 24: what the front-desk portal may read
const hkProperty = () => process.env.SYNC_PROPERTY_KEY || 'default';
const hkGetPlan = async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
  try {
    const { rows } = await pool.query(
      `SELECT to_char(plan_date,'YYYY-MM-DD') AS date, settings, assignments, updated_at FROM hk_plans WHERE property_id = $1 AND plan_date = $2`, [hkProperty(), date]);
    return res.json({ success: true, plan: rows[0] ? { date: rows[0].date, settings: rows[0].settings, assignments: rows[0].assignments, updatedAt: rows[0].updated_at } : null });
  } catch (err) { console.error('[hk:get]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
// Sprint 23.1 — which days have a saved plan (the day strip + history). One cheap query over at most 60 days.
const hkListPlans = async (req, res) => {
  const from = String(req.query.from || ''), to = String(req.query.to || '');
  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!ok(from) || !ok(to) || Date.parse(to) < Date.parse(from) || Date.parse(to) - Date.parse(from) > 60 * 86400000) return res.status(400).json({ success: false, message: 'from/to must be YYYY-MM-DD, at most 60 days apart' });
  try {
    const { rows } = await pool.query(
      `SELECT to_char(plan_date,'YYYY-MM-DD') AS date, jsonb_array_length(assignments)::int AS hks,
              (SELECT COALESCE(SUM(jsonb_array_length(a->'rooms')), 0) FROM jsonb_array_elements(assignments) a)::int AS rooms, updated_at
         FROM hk_plans WHERE property_id = $1 AND plan_date BETWEEN $2 AND $3 ORDER BY plan_date`, [hkProperty(), from, to]);
    return res.json({ success: true, plans: rows.map(r => ({ date: r.date, hks: r.hks, rooms: r.rooms, updatedAt: r.updated_at })) });
  } catch (err) { console.error('[hk:list]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
// Sprint 23.2 — rooms a guest asked NOT to be moved out of (rGuest "Do not move" on an arriving reservation that already has a room): those rooms are
// cleaned first. Reads only what the guest-detail job already stored (no rGuest call). Returns room numbers — no guest data.
const hkLockedRooms = async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT h.room_number
         FROM reservation_history h JOIN reservation_detail d ON d.reservation_id = h.reservation_id
        WHERE h.property_id = $1 AND h.gone_at IS NULL AND h.status = 'RES' AND h.room_number IS NOT NULL AND h.room_number <> ''
          AND h.arrival_date <= $2 AND h.departure_date > $2 AND (d.summary->'stay'->>'doNotMoveRoom') = 'true'
        ORDER BY h.room_number`, [hkProperty(), date]);
    return res.json({ success: true, rooms: rows.map(r => String(r.room_number)) });
  } catch (err) { console.error('[hk:locked]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
// Sprint 29.8 — rooms whose reservation NOTES mention a late check-out or a back-to-back ("late check out", "LCO", "b2b" …): { flags: { '212': ['late'], '305': ['b2b'] } }. Read-only, from the
// stored guest details (no rGuest call); the note text is not returned. 'late' only counts on the day the guest departs; 'b2b' on any day of the stay.
const hkNoteFlags = async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
  try {
    const { rows } = await pool.query(
      `SELECT h.room_number, to_char(h.departure_date, 'YYYY-MM-DD') AS dep, d.summary->'comments' AS comments
         FROM reservation_history h JOIN reservation_detail d ON d.reservation_id = h.reservation_id
        WHERE h.property_id = $1 AND h.gone_at IS NULL AND h.status IN ('INH', 'RES') AND h.room_number IS NOT NULL AND h.room_number <> ''
          AND h.arrival_date <= $2 AND h.departure_date >= $2 AND jsonb_array_length(COALESCE(d.summary->'comments', '[]'::jsonb)) > 0`, [hkProperty(), date]);
    const flags = {};
    for (const r of rows) {
      const found = detectNoteFlags(r.comments).filter(f => f !== 'late' || r.dep === date);
      if (found.length) { const k = String(r.room_number); flags[k] = [...new Set([...(flags[k] || []), ...found])].sort((a, b) => (a === 'late' ? -1 : 1) - (b === 'late' ? -1 : 1)); }
    }
    return res.json({ success: true, flags });
  } catch (err) { console.error('[hk:noteflags]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
const hkPutPlan = async (req, res) => {
  const plan = sanitizePlan(req.body);
  if (plan.error) return res.status(400).json({ success: false, message: plan.error });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hk_plans (property_id, plan_date, settings, assignments, saved_by, updated_at) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, NOW())
       ON CONFLICT (property_id, plan_date) DO UPDATE SET settings = EXCLUDED.settings, assignments = EXCLUDED.assignments, saved_by = EXCLUDED.saved_by, updated_at = NOW()
       RETURNING updated_at`, [hkProperty(), plan.date, JSON.stringify(plan.settings), JSON.stringify(plan.assignments), String(req.auth.sub || req.auth.userId || '')]);
    return res.json({ success: true, updatedAt: rows[0].updated_at });
  } catch (err) { console.error('[hk:put]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
// Sprint 25 — property-wide preferences (preferred floors per housekeeper, priority room types), kept in app_settings.hk_prefs. Front desk and managers may both change them.
const hkGetPrefs = async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'hk_prefs'`);
    return res.json({ success: true, prefs: rows[0] ? parsePrefs(rows[0].value) : parsePrefs(null) });
  } catch (err) { console.error('[hk:prefs:get]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
const hkPutPrefs = async (req, res) => {
  const r = sanitizePrefs(req.body && req.body.prefs);
  if (r.error) return res.status(400).json({ success: false, message: r.error });
  try {
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('hk_prefs', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(r.prefs)]);
    return res.json({ success: true, prefs: r.prefs });
  } catch (err) { console.error('[hk:prefs:put]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
// Managers/dev use /api/admin/housekeeping/*; staff whose department's View switches Housekeeping on use the same handlers under /api/frontdesk/housekeeping/*.
for (const [base, gate] of [['/api/admin', requireRole('admin')], ['/api/frontdesk', requirePage('housekeeping')]]) {
  app.get(`${base}/housekeeping/plan`,         requireAuth, gate, hkGetPlan);
  app.get(`${base}/housekeeping/plans`,        requireAuth, gate, hkListPlans);
  app.get(`${base}/housekeeping/locked-rooms`, requireAuth, gate, hkLockedRooms);
  app.get(`${base}/housekeeping/note-flags`,   requireAuth, gate, hkNoteFlags);
  app.put(`${base}/housekeeping/plan`,         requireAuth, gate, hkPutPlan);
  app.get(`${base}/housekeeping/prefs`,        requireAuth, gate, hkGetPrefs);
  app.put(`${base}/housekeeping/prefs`,        requireAuth, gate, hkPutPrefs);
}

// ── Sprint 26 / 26.1: the Log Book (dated notes: priority, time span, audience, draft / published / archived) ───────────────────────────
// Managers and dev use /api/admin/logbook/*; front-desk staff use the same handlers under /api/frontdesk/logbook/*. WHAT each person may do depends on who
// they are, not on the URL (server/logbook.js `permissions`):  edit / pin — dev and managers on any note, front desk only on their own ·  delete — dev on
// any, front desk on their own, managers never ·  archive / restore — dev only.  Read on page open and written on Save / Publish / etc. — no timers.
// Scoped to the property; every query is parameterized.
const { sanitizeNote, toApi: lbToApi, viewerOf: lbViewerOf, permissions: lbPermissions } = require('./logbook');
const LB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LB_COLS = `note_id, title, body, body_rich, priority, start_date::text AS start_date, to_char(start_time, 'HH24:MI') AS start_time, end_date::text AS end_date, to_char(end_time, 'HH24:MI') AS end_time,
  audience_all, audience_departments, audience_staff, recipients, show_on_calendar, require_ack, pinned, status, author_user_id, author_label, created_at, updated_at, published_at, modified_at, modified_by`;
const lbFail = (res, tag, err) => { console.error(`[logbook:${tag}]`, err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); };
const lbNoteParams = (n) => [n.title, n.body, n.priority, n.startDate, n.startTime, n.endDate, n.endTime, n.audience.all, n.audience.departments, n.audience.staff, n.showOnCalendar, n.requireAck, n.pinned, n.status, n.bodyRich ? JSON.stringify(n.bodyRich) : null, n.recipients];
// rows → what the page gets, for THIS viewer (which notes they have already looked at, what they may do)
const lbMap = async (req, rows) => {
  const viewer = lbViewerOf(req.auth); let read = new Set();
  if (viewer.id && rows.length) { const r = await pool.query('SELECT note_id FROM logbook_reads WHERE user_id = $1::uuid AND note_id = ANY($2::uuid[])', [viewer.id, rows.map(x => x.note_id)]); read = new Set(r.rows.map(x => x.note_id)); }
  return rows.map(r => lbToApi(r, viewer, read));
};
const lbOne = async (id) => (await pool.query(`SELECT ${LB_COLS} FROM logbook_notes WHERE note_id = $1::uuid AND property_id = $2`, [id, hkProperty()])).rows[0];
// "send to" may only name staff who can open the Logbook (their department's View switches it on — 28.10), people who still work here
const lbRecipientsOk = async (ids) => {
  if (!ids.length) return true;
  const { rows } = await pool.query(`SELECT u.user_id FROM users u JOIN departments d ON d.department_id = u.department_id JOIN access_views av ON av.view_id = d.view_id WHERE u.user_id = ANY($1::uuid[]) AND u.deleted_at IS NULL AND u.active IS NOT FALSE AND 'logbook' = ANY(av.pages)`, [ids]);
  return rows.length === ids.length;
};
const lbList = async (req, res) => {
  const from = String(req.query.from || ''), to = String(req.query.to || ''), ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v + 'T12:00:00Z'));
  if (!ok(from) || !ok(to) || Date.parse(to) < Date.parse(from) || Date.parse(to) - Date.parse(from) > 100 * 86400000) return res.status(400).json({ success: false, message: 'from / to must be YYYY-MM-DD, at most 100 days apart' });
  try {
    const viewer = lbViewerOf(req.auth);
    if (req.query.archived === '1' && !lbPermissions(viewer, {}).archive) return res.json({ success: true, notes: [], viewer: { role: viewer.role, id: viewer.id } });   // only dev sees the archive
    const { rows } = await pool.query(
      `SELECT ${LB_COLS} FROM logbook_notes WHERE property_id = $1 AND start_date <= $3::date AND end_date >= $2::date AND status = ANY($4::text[])
        ORDER BY pinned DESC, start_date, start_time NULLS FIRST, created_at LIMIT 1000`, [hkProperty(), from, to, req.query.archived === '1' ? ['archived'] : ['draft', 'published']]);
    return res.json({ success: true, notes: await lbMap(req, rows), viewer: { role: viewer.role, id: viewer.id } });
  } catch (err) { return lbFail(res, 'list', err); }
};
const lbCreate = async (req, res) => {
  const r = sanitizeNote(req.body); if (r.error) return res.status(400).json({ success: false, message: r.error });
  const v = lbViewerOf(req.auth);
  try {
    if (!(await lbRecipientsOk(r.note.recipients))) return res.status(400).json({ success: false, message: 'You can only send a note to front-desk staff' });
    const { rows } = await pool.query(
      `INSERT INTO logbook_notes (property_id, title, body, priority, start_date, start_time, end_date, end_time, audience_all, audience_departments, audience_staff, show_on_calendar, require_ack, pinned, status, body_rich, recipients, author_user_id, author_label, published_at)
       VALUES ($1, $2, $3, $4, $5::date, $6::time, $7::date, $8::time, $9, $10::int[], $11::uuid[], $12, $13, $14, $15::text, $16::jsonb, $17::uuid[], $18::uuid, $19, CASE WHEN $15::text = 'published' THEN NOW() END)
       RETURNING ${LB_COLS}`, [hkProperty(), ...lbNoteParams(r.note), v.id, v.name]);
    return res.status(201).json({ success: true, note: (await lbMap(req, rows))[0] });
  } catch (err) { return lbFail(res, 'create', err); }
};
const lbUpdate = async (req, res) => {
  if (!LB_UUID_RE.test(String(req.params.id))) return res.status(400).json({ success: false, message: 'bad note id' });
  const r = sanitizeNote(req.body); if (r.error) return res.status(400).json({ success: false, message: r.error });
  const v = lbViewerOf(req.auth);
  try {
    const cur = await lbOne(req.params.id);
    if (!cur || cur.status === 'archived') return res.status(404).json({ success: false, message: 'That note was not found (or it is archived — restore it first)' });
    if (!lbPermissions(v, cur).edit) return res.status(403).json({ success: false, message: 'You can only change notes you posted' });
    if (!(await lbRecipientsOk(r.note.recipients))) return res.status(400).json({ success: false, message: 'You can only send a note to front-desk staff' });
    // "Edited by … at …" is stamped when anyone EXCEPT dev changes a note that was already published
    const { rows } = await pool.query(
      `UPDATE logbook_notes SET title = $3, body = $4, priority = $5, start_date = $6::date, start_time = $7::time, end_date = $8::date, end_time = $9::time, audience_all = $10, audience_departments = $11::int[], audience_staff = $12::uuid[],
              show_on_calendar = $13, require_ack = $14, pinned = $15, status = $16::text, body_rich = $17::jsonb, recipients = $18::uuid[], updated_at = NOW(),
              published_at = CASE WHEN $16::text = 'published' AND published_at IS NULL THEN NOW() ELSE published_at END,
              modified_at = CASE WHEN $19::boolean AND published_at IS NOT NULL THEN NOW() ELSE modified_at END,
              modified_by = CASE WHEN $19::boolean AND published_at IS NOT NULL THEN $20 ELSE modified_by END
        WHERE note_id = $1::uuid AND property_id = $2 AND status <> 'archived' RETURNING ${LB_COLS}`, [req.params.id, hkProperty(), ...lbNoteParams(r.note), v.role !== 'dev', v.name]);
    if (!rows[0]) return res.status(404).json({ success: false, message: 'That note was not found (or it is archived — restore it first)' });
    return res.json({ success: true, note: (await lbMap(req, rows))[0] });
  } catch (err) { return lbFail(res, 'update', err); }
};
// pin / archive / restore / duplicate / delete: look the note up, check the person may, then do one statement
const lbAct = (tag, need, sql, extra = () => []) => async (req, res) => {
  if (!LB_UUID_RE.test(String(req.params.id))) return res.status(400).json({ success: false, message: 'bad note id' });
  const more = extra(req); if (more === null) return res.status(400).json({ success: false, message: 'bad request' });
  try {
    const cur = await lbOne(req.params.id); if (!cur) return res.status(404).json({ success: false, message: 'That note was not found' });
    if (need && !lbPermissions(lbViewerOf(req.auth), cur)[need]) return res.status(403).json({ success: false, message: need === 'archive' ? 'Only the dev account can archive or restore notes' : need === 'delete' ? 'You can only delete notes you posted' : 'You can only change notes you posted' });
    const { rows } = await pool.query(sql, [req.params.id, hkProperty(), ...more]);
    if (!rows[0]) return res.status(404).json({ success: false, message: 'That note was not found' });
    if (tag === 'delete') return res.json({ success: true });
    return res.status(tag === 'duplicate' ? 201 : 200).json({ success: true, note: (await lbMap(req, rows))[0] });
  } catch (err) { return lbFail(res, tag, err); }
};
const lbArchive = lbAct('archive', 'archive', `UPDATE logbook_notes SET status = 'archived', archived_at = NOW(), updated_at = NOW() WHERE note_id = $1::uuid AND property_id = $2 AND status <> 'archived' RETURNING ${LB_COLS}`);
const lbRestore = lbAct('restore', 'archive', `UPDATE logbook_notes SET status = CASE WHEN published_at IS NULL THEN 'draft' ELSE 'published' END, archived_at = NULL, updated_at = NOW() WHERE note_id = $1::uuid AND property_id = $2 AND status = 'archived' RETURNING ${LB_COLS}`);
const lbPin = lbAct('pin', 'edit', `UPDATE logbook_notes SET pinned = $3, updated_at = NOW() WHERE note_id = $1::uuid AND property_id = $2 AND status <> 'archived' RETURNING ${LB_COLS}`, (req) => (typeof (req.body || {}).pinned === 'boolean' ? [req.body.pinned] : null));
const lbDelete = lbAct('delete', 'delete', `DELETE FROM logbook_notes WHERE note_id = $1::uuid AND property_id = $2 RETURNING note_id`);
// a copy is the duplicator's own draft (no recipients, so nobody is notified twice)
const lbDuplicate = lbAct('duplicate', null,
  `INSERT INTO logbook_notes (property_id, title, body, body_rich, priority, start_date, start_time, end_date, end_time, audience_all, audience_departments, audience_staff, show_on_calendar, require_ack, pinned, status, author_user_id, author_label)
   SELECT property_id, LEFT(title, 112) || ' (copy)', body, body_rich, priority, start_date, start_time, end_date, end_time, audience_all, audience_departments, audience_staff, show_on_calendar, require_ack, FALSE, 'draft', $3::uuid, $4
     FROM logbook_notes WHERE note_id = $1::uuid AND property_id = $2 AND status <> 'archived' RETURNING ${LB_COLS}`, (req) => { const v = lbViewerOf(req.auth); return [v.id, v.name]; });
// "I have looked at it": clears the notification for a note sent to me (a no-op for managers / dev, who are never recipients)
const lbRead = async (req, res) => {
  if (!LB_UUID_RE.test(String(req.params.id))) return res.status(400).json({ success: false, message: 'bad note id' });
  try {
    const v = lbViewerOf(req.auth);
    if (v.id) await pool.query(`INSERT INTO logbook_reads (note_id, user_id) SELECT note_id, $3::uuid FROM logbook_notes WHERE note_id = $1::uuid AND property_id = $2 ON CONFLICT DO NOTHING`, [req.params.id, hkProperty(), v.id]);
    return res.json({ success: true });
  } catch (err) { return lbFail(res, 'read', err); }
};
// notes sent to me that I have not looked at yet (the badge on the Logbook tab + the "for you" strip)
const lbUnread = async (req, res) => {
  try {
    const v = lbViewerOf(req.auth); if (!v.id) return res.json({ success: true, count: 0, notes: [] });
    const { rows } = await pool.query(
      `SELECT ${LB_COLS} FROM logbook_notes n WHERE property_id = $1 AND status = 'published' AND recipients @> ARRAY[$2::uuid]
          AND NOT EXISTS (SELECT 1 FROM logbook_reads r WHERE r.note_id = n.note_id AND r.user_id = $2::uuid) ORDER BY published_at DESC LIMIT 50`, [hkProperty(), v.id]);
    const notes = await lbMap(req, rows); return res.json({ success: true, count: notes.length, notes });
  } catch (err) { return lbFail(res, 'unread', err); }
};
// who a note can be for: departments + people (names only — the same view the Housekeeping staff picker gets)
const lbAudience = async (req, res) => {
  try {
    const [d, u] = await Promise.all([
      pool.query('SELECT department_id, name, color FROM departments ORDER BY name'),
      pool.query(`SELECT u.user_id, u.name, u.role, u.department_id, d.name AS department, COALESCE(av.pages, '{}') AS pages FROM users u LEFT JOIN departments d ON d.department_id = u.department_id LEFT JOIN access_views av ON av.view_id = d.view_id WHERE u.deleted_at IS NULL AND u.active IS NOT FALSE ORDER BY u.name`),
    ]);
    return res.json({ success: true, departments: d.rows, staff: u.rows });
  } catch (err) { return lbFail(res, 'audience', err); }
};
for (const [base, gate] of [['/api/admin', requireRole('admin')], ['/api/frontdesk', requirePage('logbook')]]) {
  app.get(`${base}/logbook/notes`,                    requireAuth, gate, lbList);
  app.post(`${base}/logbook/notes`,                   requireAuth, gate, lbCreate);
  app.put(`${base}/logbook/notes/:id`,                requireAuth, gate, lbUpdate);
  app.delete(`${base}/logbook/notes/:id`,             requireAuth, gate, lbDelete);
  app.post(`${base}/logbook/notes/:id/archive`,       requireAuth, gate, lbArchive);
  app.post(`${base}/logbook/notes/:id/restore`,       requireAuth, gate, lbRestore);
  app.post(`${base}/logbook/notes/:id/duplicate`,     requireAuth, gate, lbDuplicate);
  app.post(`${base}/logbook/notes/:id/pin`,           requireAuth, gate, lbPin);
  app.post(`${base}/logbook/notes/:id/read`,          requireAuth, gate, lbRead);
  app.get(`${base}/logbook/unread`,                   requireAuth, gate, lbUnread);
  app.get(`${base}/logbook/audience`,                 requireAuth, gate, lbAudience);
}

app.get('/api/admin/employees/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.name, u.phone_number, u.username, u.employee_code, u.birthday,
              u.role, u.hire_date,
              u.base_hourly_rate, u.active, u.department_id, d.name AS department,
              u.pin_required, u.pin_must_set,
              u.preferred_language,
              (u.pin_hash IS NOT NULL) AS has_pin
       FROM users u
       LEFT JOIN departments d ON u.department_id = d.department_id
       WHERE u.user_id = $1 AND u.deleted_at IS NULL`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 28.9: a person's role is only ever 'employee' or 'admin' (admin = manager access). What a staff member can open beyond Home comes from their
// DEPARTMENT (Front Desk → Reservations, Housekeeping, Logbook). The enum still carries the retired 'front_desk' label (Postgres can't drop one) — it is refused here.
const STAFF_ROLES = ['employee', 'admin'];
const staffRoleOf = (role) => { const r = role === undefined || role === null || role === '' ? 'employee' : String(role); return STAFF_ROLES.includes(r) ? { ok: true, role: r } : { ok: false, message: 'role must be employee or admin' }; };

app.post('/api/admin/employees', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, role, hireDate, departmentId, baseHourlyRate,
          phoneNumber, username, employeeCode, birthday,
          preferredLanguage } = req.body;
  if (!name || !hireDate) {
    return res.status(400).json({ success: false, message: 'name and hireDate required' });
  }
  const rl = staffRoleOf(role); if (!rl.ok) return res.status(400).json({ success: false, message: rl.message });
  const v = validateIdentifiers({ phoneNumber, username, employeeCode, birthday });
  if (!v.ok) return res.status(400).json({ success: false, message: v.message });
  // Sprint 16.2: preferred_language. Default to 'en' when omitted
  // or invalid so the column's CHECK constraint stays satisfied.
  const lang = (preferredLanguage && ['en', 'es', 'zh'].includes(preferredLanguage))
    ? preferredLanguage : 'en';
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (name, phone_number, username, employee_code, birthday,
                          role, hire_date, department_id, base_hourly_rate,
                          preferred_language)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [name, v.normalized.phoneNumber, v.normalized.username, v.normalized.employeeCode, v.normalized.birthday,
       rl.role, hireDate, departmentId || null, baseHourlyRate || null, lang]
    );
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ success: false, message: uniqueViolationMessage(err) });
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.patch('/api/admin/employees/:id/status', requireAuth, requireRole('admin'), async (req, res) => {
  const { active } = req.body;
  try {
    const { rows } = await pool.query(
      'UPDATE users SET active = $1 WHERE user_id = $2 RETURNING *',
      [!!active, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.put('/api/admin/employees/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, role, hireDate, departmentId, baseHourlyRate,
          phoneNumber, username, employeeCode, birthday,
          preferredLanguage } = req.body;
  if (!name || !hireDate) {
    return res.status(400).json({ success: false, message: 'name and hireDate required' });
  }
  const rl = staffRoleOf(role); if (!rl.ok) return res.status(400).json({ success: false, message: rl.message });
  const v = validateIdentifiers({ phoneNumber, username, employeeCode, birthday });
  if (!v.ok) return res.status(400).json({ success: false, message: v.message });
  // Sprint 16.2: preferred_language gates the staff i18n layer.
  // Default-preserve via COALESCE so a partial PUT from an older
  // client doesn't wipe the admin's language choice.
  const lang = (preferredLanguage && ['en', 'es', 'zh'].includes(preferredLanguage))
    ? preferredLanguage : null;
  try {
    const { rows } = await pool.query(
      `UPDATE users SET name=$1, phone_number=$2, username=$3, employee_code=$4, birthday=$5,
                        role=$6, hire_date=$7, department_id=$8, base_hourly_rate=$9,
                        preferred_language=COALESCE($10, preferred_language)
       WHERE user_id=$11 RETURNING *`,
      [name, v.normalized.phoneNumber, v.normalized.username, v.normalized.employeeCode, v.normalized.birthday,
       rl.role, hireDate, departmentId || null, baseHourlyRate || null, lang, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ success: false, message: uniqueViolationMessage(err) });
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.delete('/api/admin/employees/:id', requireAuth, requireRole('admin'), async (req, res) => {
  // Sprint 11.1.2: soft delete. Hard DELETE explodes on the
  // time_entries.user_id FK (payroll/audit history we can't drop).
  // Setting `deleted_at = NOW()` hides the user from every UI
  // surface (list queries filter `deleted_at IS NULL`) while
  // preserving FK references for the historical record.
  try {
    const { rows: check } = await pool.query(
      'SELECT active, deleted_at FROM users WHERE user_id = $1',
      [req.params.id]
    );
    if (!check.length) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }
    if (check[0].deleted_at) {
      // Idempotent — re-DELETE of an already-soft-deleted user is a no-op success.
      return res.json({ success: true });
    }
    if (check[0].active) {
      return res.status(400).json({ success: false, message: 'Deactivate employee before deleting' });
    }
    await pool.query(
      `UPDATE users SET deleted_at = NOW(), active = false, updated_at = NOW()
       WHERE user_id = $1`,
      [req.params.id]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Admin: dashboard (home page aggregation) ─────────────────────────────────
//
// Single endpoint that powers the admin home: who's currently working, who's
// scheduled today (with derived status), pending approval queue, and a few
// counters. Called once on AdminHome mount; refreshes can re-call as needed.

app.get('/api/admin/dashboard', requireAuth, requireRole('admin'), async (req, res) => {
  // Use allSettled so one broken query doesn't 500 the whole dashboard. We
  // log per-query failures and surface them on the response so the client
  // can show a warning banner without losing access to the data that DID
  // load. (Earlier behavior returned a generic 500 with no detail, which
  // hid the real error in production.)
  const labels = [
    'activeStaff', 'currentlyWorking', 'todaySchedule',
    'todayEntries', 'pendingApprovals', 'weekHours', 'staffHours',
    'otThreshold',
  ];
  const settled = await Promise.allSettled([
    pool.query('SELECT COUNT(*)::int AS n FROM users WHERE active = true'),
    pool.query(`
      SELECT u.user_id, u.name, u.phone_number, u.role, u.department_id,
             d.name AS department, te.entry_id, te.clock_in_time
      FROM time_entries te
      JOIN users u        ON te.user_id        = u.user_id
      LEFT JOIN departments d ON u.department_id = d.department_id
      WHERE te.clock_out_time IS NULL
        AND u.active = true
      ORDER BY u.name
    `),
    pool.query(`
      SELECT sc.schedule_id, sc.user_id,
             COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
             COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time,
             u.name, u.role, d.name AS department
      FROM schedules sc
      LEFT JOIN shifts sh ON sc.shift_id = sh.shift_id
      JOIN users u        ON sc.user_id  = u.user_id
      LEFT JOIN departments d ON u.department_id = d.department_id
      WHERE sc.scheduled_date = CURRENT_DATE
        AND u.active = true
      ORDER BY start_time, u.name
    `),
    pool.query(`
      SELECT user_id, clock_in_time, clock_out_time
      FROM time_entries
      WHERE clock_in_time >= CURRENT_DATE - INTERVAL '1 day'
    `),
    pool.query(`
      SELECT ar.request_id, ar.entry_id, ar.requested_by, ar.reason,
             ar.created_at, u.name AS requested_by_name
      FROM approval_requests ar
      JOIN users u ON ar.requested_by = u.user_id
      WHERE ar.status = 'pending'
      ORDER BY ar.created_at DESC
      LIMIT 10
    `),
    pool.query(`
      SELECT COALESCE(SUM(
        EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0
      ), 0)::float AS hours
      FROM time_entries
      WHERE clock_in_time >= date_trunc('week', CURRENT_DATE)
    `),
    // Per-employee hours this week + whether all entries are OT-approved
    // (drives both the Hours-detail view and the new Pending-OT view).
    pool.query(`
      SELECT u.user_id, u.name, d.name AS department,
             SUM(
               EXTRACT(EPOCH FROM (COALESCE(te.clock_out_time, NOW()) - te.clock_in_time)) / 3600.0
             )::float                       AS hours,
             BOOL_AND(te.ot_approved)        AS all_approved
      FROM users u
      JOIN time_entries te
        ON te.user_id = u.user_id
       AND te.clock_in_time >= date_trunc('week', CURRENT_DATE)
      LEFT JOIN departments d ON u.department_id = d.department_id
      WHERE u.active = true
      GROUP BY u.user_id, u.name, d.name
      ORDER BY hours DESC, u.name
    `),
    // OT threshold for pending-OT computation
    pool.query(
      `SELECT value FROM app_settings WHERE key = 'overtime_threshold_hours'`
    ),
  ]);

  const errors = [];
  const out = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      out[labels[i]] = r.value;
    } else {
      const msg = r.reason?.message || String(r.reason);
      errors.push(`${labels[i]}: ${msg}`);
      console.error(`[dashboard] ${labels[i]} failed:`, r.reason);
    }
  });

  // Defaults for any failed query so the response shape is still safe.
  const activeStaff      = out.activeStaff      || { rows: [{ n: 0 }] };
  const currentlyWorking = out.currentlyWorking || { rows: [] };
  const todaySchedule    = out.todaySchedule    || { rows: [] };
  const todayEntries     = out.todayEntries     || { rows: [] };
  const pendingApprovals = out.pendingApprovals || { rows: [] };
  const weekHours        = out.weekHours        || { rows: [{ hours: 0 }] };
  const staffHours       = out.staffHours       || { rows: [] };
  const otThreshold      = out.otThreshold      || { rows: [] };

  // Pending-OT aggregation: a staff has pending OT when their weekly hours
  // exceed the threshold AND any of their entries this week is unapproved.
  const threshold      = parseFloat(otThreshold.rows[0]?.value || '40') || 40;
  const staffWithPendingOT = [];
  let   weekOTTotal    = 0;
  staffHours.rows.forEach(r => {
    const hrs = parseFloat(r.hours) || 0;
    if (hrs > threshold && r.all_approved !== true) {
      const pending = hrs - threshold;
      weekOTTotal += pending;
      staffWithPendingOT.push({
        user_id:          r.user_id,
        name:             r.name,
        department:       r.department,
        pending_ot_hours: Math.round(pending * 10) / 10,
        hours:            Math.round(hrs * 10) / 10,
      });
    }
  });
  weekOTTotal = Math.round(weekOTTotal * 10) / 10;

  // Derive per-schedule status (clocked-in / late / yet-to-start / finished).
  const now     = new Date();
  const userMap = {};
  todayEntries.rows.forEach(e => {
    (userMap[e.user_id] = userMap[e.user_id] || []).push(e);
  });

  const scheduleWithStatus = todaySchedule.rows.map(s => {
    const entries   = userMap[s.user_id] || [];
    const openEntry = entries.find(e => !e.clock_out_time);
    const finished  = entries.find(e => e.clock_out_time);

    const [sh, sm] = (s.start_time || '00:00').split(':').map(Number);
    const start    = new Date(now);
    start.setHours(sh, sm, 0, 0);

    let status;
    if (openEntry)        status = 'clocked-in';
    else if (finished)    status = 'finished';
    else if (now > start) status = 'late';
    else                  status = 'yet-to-start';

    return { ...s, status, open_clock_in_time: openEntry?.clock_in_time || null };
  });

  return res.json({
    success:               true,
    activeStaffCount:      activeStaff.rows[0]?.n ?? 0,
    currentlyWorking:      currentlyWorking.rows,
    todaySchedule:         scheduleWithStatus,
    pendingApprovals:      pendingApprovals.rows,
    pendingApprovalsCount: pendingApprovals.rows.length,
    weekHoursTotal:        Math.round((weekHours.rows[0]?.hours ?? 0) * 10) / 10,
    weekOTTotal,                                          // Sprint 6.5.1
    staffWithPendingOT,                                   // Sprint 6.5.1
    staffHoursThisWeek:    staffHours.rows.map(r => ({
                             user_id:    r.user_id,
                             name:       r.name,
                             department: r.department,
                             hours:      Math.round(r.hours * 10) / 10,
                           })),
    onTheClockCount:       currentlyWorking.rows.length,
    errors:                errors.length ? errors : undefined,
  });
});

// ── Sprint 16.5: scheduled-end baseline helper ───────────────────────────────
//
// Replaces the Sprint-16.3/16.4 sheet/schedules lookup with a
// flat `clock_in + regular_shift_hours` baseline. Simpler model
// the GM can reason about ("9-to-5 shift, alert at 9+10=7pm")
// and decoupled from whether the sheet is populated or which
// table holds the schedule. The cost: a staff doing a planned
// 12-hour shift will get flagged at hour 10 instead of hour 14.
// Acceptable trade-off because (a) most shifts here are 8h and
// (b) the alert is a passive surface — admin can ignore it.
const getRegularShiftHours = async () => {
  const { rows } = await pool.query(
    `SELECT value FROM app_settings WHERE key = 'regular_shift_hours'`
  );
  const n = parseInt(rows[0]?.value, 10);
  return Number.isInteger(n) && n >= 1 && n <= 24 ? n : 8;
};

// ── Sprint 16.4 / 16.5: auto clock-out helper ────────────────────────────────
//
// Closes any open `time_entries` where (NOW - clock_in) >
// (regular_shift_hours + grace_hours). Clock-out time is set to
// clock_in + regular_shift_hours so payroll hours equal the
// planned shift. system_generated flag surfaces the row in the
// UI so the admin can adjust upward if the staff actually worked
// past their scheduled end.
//
// No-op when `auto_clock_out_enabled` is false. Pure read
// otherwise (one SELECT, one UPDATE per closure).
//
// Called lazily from /admin/still-clocked-in (no background
// cron — preserves the Sprint-15.10 compute-hour optimization).
// If an admin doesn't check the dashboard for >24h, auto-close
// fires late but still backdates correctly to clock_in + regular
// shift.
const runAutoClockOut = async () => {
  const cfg = await pool.query(
    `SELECT key, value FROM app_settings
      WHERE key IN ('auto_clock_out_enabled', 'auto_clock_out_grace_hours',
                    'regular_shift_hours')`
  );
  const cfgMap = Object.fromEntries(cfg.rows.map(r => [r.key, r.value]));
  if (cfgMap.auto_clock_out_enabled !== 'true') return { closed: 0, enabled: false };
  const graceHours = (() => {
    const n = parseInt(cfgMap.auto_clock_out_grace_hours, 10);
    return Number.isInteger(n) && n >= 1 && n <= 24 ? n : 4;
  })();
  const shiftHours = (() => {
    const n = parseInt(cfgMap.regular_shift_hours, 10);
    return Number.isInteger(n) && n >= 1 && n <= 24 ? n : 8;
  })();
  // Find every open entry where now - clock_in > shift + grace.
  // The threshold is identical for everyone — no per-user
  // schedule lookup. Single SQL trip.
  const { rows } = await pool.query(
    `SELECT te.entry_id, te.user_id, te.clock_in_time
       FROM time_entries te
       JOIN users u ON te.user_id = u.user_id
      WHERE te.clock_out_time IS NULL
        AND u.active = true
        AND u.deleted_at IS NULL
        AND te.clock_in_time + ($1 * INTERVAL '1 hour') < NOW()`,
    [shiftHours + graceHours]
  );
  let closed = 0;
  for (const r of rows) {
    // Backdate clock_out to clock_in + shift (NOT + shift + grace)
    // so payroll reflects the planned shift, not however long it
    // took the system to fire.
    const upd = await pool.query(
      `UPDATE time_entries
          SET clock_out_time   = clock_in_time + ($1 * INTERVAL '1 hour'),
              system_generated = TRUE
        WHERE entry_id = $2::uuid
          AND clock_out_time IS NULL
        RETURNING entry_id`,
      [shiftHours, r.entry_id]
    );
    if (upd.rowCount > 0) closed += 1;
  }
  return { closed, enabled: true, grace_hours: graceHours, regular_shift_hours: shiftHours };
};

// ── Sprint 18.13: hard shift-duration cap ────────────────────────────────────
//
// Fixed-ceiling companion to runAutoClockOut. Any open time_entries whose
// clock_in is > 12h ago get closed at clock_in + 12h exactly, with
// system_generated=true so the row surfaces in the admin dashboard as
// "review this". This is the policy safety net — even if the shift+grace
// mechanism above is disabled or misconfigured, no shift is ever left
// open beyond 12h.
//
// Root cause of Sprint 18.13: runAutoClockOut is lazy — it only fires
// when an admin visits /admin/still-clocked-in. If nobody opens the
// dashboard for 12+ hours, entries accumulate. In production a staff
// member ended up at ~13h on the clock and had to be manually closed.
// Sprint 19.1: callers are the throttled request-driven middleware (after
// /api/health), /api/me/hours and /api/admin/still-clocked-in — NOT a
// background timer (that kept Neon awake 24/7; see part5.md §19.1).
//
// Single round-trip UPDATE: avoids the per-row loop pattern in
// runAutoClockOut. Returns closed rows for logging + follow-up UX.
const enforceHardShiftCap = async (maxHours = 12) => {
  const { rows } = await pool.query(
    `UPDATE time_entries
        SET clock_out_time   = clock_in_time + ($1 * INTERVAL '1 hour'),
            system_generated = TRUE
      WHERE clock_out_time IS NULL
        AND clock_in_time + ($1 * INTERVAL '1 hour') < NOW()
      RETURNING entry_id, user_id, clock_in_time, clock_out_time`,
    [maxHours]
  );
  return { closed: rows.length, rows, max_hours: maxHours };
};

// ── Sprint 16.3 / 16.5: "still clocked in past scheduled end" alert ──────────
//
// Surfaces staff who are currently on the clock past
// `clock_in + regular_shift_hours + still_clocked_in_threshold_minutes`.
// 16.5 simplified the scheduled-end source from sheet/schedules
// lookup to this flat baseline — easier mental model + decoupled
// from whether the sheet is populated.
//
// Threshold defaults: regular_shift_hours = 8, threshold_minutes
// = 120, so a staff who clocked in at 9 AM flags at 7 PM
// (9 + 8 + 2). Both tunable in AdminSettings.
//
// tz_offset_minutes query param is still accepted for symmetry
// with other endpoints, but isn't needed under the new logic —
// timestamps are pure intervals from the entry's clock_in, no
// wall-clock buckets involved.
app.get('/api/admin/still-clocked-in', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    // Sprint 16.4: lazy auto-close pass before computing the
    // alert list. Any entries whose user's scheduled end was >
    // grace_hours ago get closed at the scheduled end + flagged
    // system_generated. Then the still-clocked-in list below
    // naturally excludes them (they no longer have clock_out_time
    // NULL). The `auto_closed` count goes back to the client so
    // the admin sees "5 just auto-closed" feedback.
    const autoCloseResult = await runAutoClockOut().catch(err => {
      console.error('[auto-clock-out]', err);
      return { closed: 0, enabled: false };
    });
    // Sprint 18.13: also run the hard 12h cap. Belt-and-suspenders
    // against the background scheduler — if an admin opens the panel
    // between ticks, we want the freshest view.
    await enforceHardShiftCap().catch(err => {
      console.error('[hard-shift-cap:lazy]', err.message);
    });

    const { rows: cfg } = await pool.query(
      `SELECT key, value FROM app_settings
        WHERE key IN ('still_clocked_in_threshold_minutes', 'regular_shift_hours')`
    );
    const cfgMap = Object.fromEntries(cfg.map(r => [r.key, r.value]));
    const setN = parseInt(cfgMap.still_clocked_in_threshold_minutes, 10);
    const thresholdMin = Number.isInteger(setN) && setN >= 0 && setN <= 360 ? setN : 120;
    const setH = parseInt(cfgMap.regular_shift_hours, 10);
    const shiftHours = Number.isInteger(setH) && setH >= 1 && setH <= 24 ? setH : 8;

    // Sprint 16.5: simplified. "Past scheduled end" now means the
    // staff is past clock_in + regular_shift_hours + threshold.
    // No per-user schedule lookup — flat baseline for everyone.
    // Trade-off + rationale in the helper comment above.
    const { rows } = await pool.query(
      `SELECT te.entry_id, te.user_id, te.clock_in_time,
              u.name, u.phone_number, u.preferred_language,
              d.name AS department, d.department_id
         FROM time_entries te
         JOIN users u ON te.user_id = u.user_id
         LEFT JOIN departments d ON u.department_id = d.department_id
        WHERE te.clock_out_time IS NULL
          AND u.active = true
          AND u.deleted_at IS NULL`
    );

    const nowMs = Date.now();
    const shiftMs    = shiftHours * 60 * 60 * 1000;
    const thresholdMs = thresholdMin * 60 * 1000;
    const overdue = [];
    for (const r of rows) {
      const clockInMs = new Date(r.clock_in_time).getTime();
      const scheduledEndMs = clockInMs + shiftMs;
      const minutesOver = Math.floor((nowMs - scheduledEndMs) / 60_000);
      if (nowMs - scheduledEndMs < thresholdMs) continue;
      overdue.push({
        entry_id:        r.entry_id,
        user_id:         r.user_id,
        name:            r.name,
        phone_number:    r.phone_number,
        department:      r.department,
        department_id:   r.department_id,
        clock_in_time:   r.clock_in_time,
        scheduled_end:   new Date(scheduledEndMs).toISOString(),
        scheduled_source: 'regular_shift',
        minutes_over:    minutesOver,
      });
    }
    overdue.sort((a, b) => b.minutes_over - a.minutes_over);

    // Sprint 18.13: also surface recently auto-closed shifts (last
    // 24h) so admin sees the full "needs attention" set — both
    // still-on-the-clock AND already-closed-by-cap. Hours computed
    // in SQL so the panel can show "12.0h" per row without extra math.
    const { rows: closedRecent } = await pool.query(
      `SELECT te.entry_id, te.user_id, te.clock_in_time, te.clock_out_time,
              u.name, u.phone_number, u.preferred_language,
              d.name AS department, d.department_id,
              EXTRACT(EPOCH FROM (te.clock_out_time - te.clock_in_time)) / 3600.0 AS hours
         FROM time_entries te
         JOIN users u ON te.user_id = u.user_id
         LEFT JOIN departments d ON u.department_id = d.department_id
        WHERE te.system_generated = TRUE
          AND te.clock_out_time IS NOT NULL
          AND te.clock_out_time > NOW() - INTERVAL '24 hours'
          AND u.active = true
          AND u.deleted_at IS NULL
        ORDER BY te.clock_out_time DESC`
    );
    const recentlyAutoClosed = closedRecent.map(r => ({
      entry_id:       r.entry_id,
      user_id:        r.user_id,
      name:           r.name,
      phone_number:   r.phone_number,
      department:     r.department,
      department_id:  r.department_id,
      clock_in_time:  r.clock_in_time,
      clock_out_time: r.clock_out_time,
      hours:          Math.round(parseFloat(r.hours) * 10) / 10,
    }));

    return res.json({
      success: true,
      threshold_minutes:    thresholdMin,
      regular_shift_hours:  shiftHours,
      overdue,
      recentlyAutoClosed,
      // Sprint 16.4: feedback when the lazy auto-close pass
      // closed any rows on this call. UI flashes a toast so the
      // admin sees the system handled them.
      auto_close: autoCloseResult,
    });
  } catch (err) {
    console.error('[still-clocked-in]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Sprint 16.9: admin-initiated clock-IN. Mirrors the /clock-out
// endpoint below — used by the AdminHome "On the clock" panel
// when the GM wants to clock someone in directly (e.g. staff
// forgot the app or the kiosk is down). Refuses if the staff
// is already on the clock; defensively re-checks `active` +
// `deleted_at IS NULL` before inserting so soft-deleted users
// can't be re-activated via this back door.
app.post('/api/admin/staff/:id/clock-in', requireAuth, requireRole('admin'), async (req, res) => {
  const userId = req.params.id;
  try {
    const { rows: u } = await pool.query(
      `SELECT user_id FROM users
        WHERE user_id = $1::uuid AND active = true AND deleted_at IS NULL`,
      [userId]
    );
    if (u.length === 0) {
      return res.status(404).json({ success: false, message: 'Staff not found.' });
    }
    const { rows: open } = await pool.query(
      `SELECT entry_id FROM time_entries
        WHERE user_id = $1::uuid AND clock_out_time IS NULL
        LIMIT 1`,
      [userId]
    );
    if (open.length > 0) {
      return res.status(400).json({ success: false, message: 'Staff is already on the clock.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO time_entries (user_id, clock_in_time)
       VALUES ($1::uuid, NOW())
       RETURNING entry_id, user_id, clock_in_time, clock_out_time`,
      [userId]
    );
    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error('[admin clock-in]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Sprint 16.3: admin-initiated clock-out. Closes the most recent
// open entry for the given staff user_id. Distinct from the
// pre-existing /api/clock-out which takes a phone number for the
// shared-kiosk legacy flow and lives outside the admin auth chain.
app.post('/api/admin/staff/:id/clock-out', requireAuth, requireRole('admin'), async (req, res) => {
  const userId = req.params.id;
  try {
    const { rows: open } = await pool.query(
      `SELECT entry_id FROM time_entries
        WHERE user_id = $1::uuid AND clock_out_time IS NULL
        ORDER BY clock_in_time DESC LIMIT 1`,
      [userId]
    );
    if (open.length === 0) {
      return res.status(400).json({ success: false, message: 'Staff is not currently clocked in.' });
    }
    const { rows } = await pool.query(
      `UPDATE time_entries
          SET clock_out_time = NOW()
        WHERE entry_id = $1
        RETURNING entry_id, user_id, clock_in_time, clock_out_time`,
      [open[0].entry_id]
    );
    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error('[admin clock-out]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Period range helper used by both the performance endpoint and the bulk-OT
// approval endpoint so they always agree on what "this week / month / year"
// means.
function periodRange(period) {
  const now = new Date();
  let from, to, prevFrom, prevTo, label;

  if (period === 'week') {
    const dow    = now.getDay() || 7;
    const monday = new Date(now);
    monday.setDate(now.getDate() - (dow - 1));
    monday.setHours(0, 0, 0, 0);
    from     = monday;
    to       = new Date(monday); to.setDate(to.getDate() + 7);
    prevFrom = new Date(from);   prevFrom.setDate(prevFrom.getDate() - 7);
    prevTo   = new Date(to);     prevTo.setDate(prevTo.getDate() - 7);
    label    = 'vs last week';
  } else if (period === 'month') {
    from     = new Date(now.getFullYear(), now.getMonth(),     1);
    to       = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    prevFrom = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    prevTo   = new Date(now.getFullYear(), now.getMonth(),     1);
    label    = 'vs last month';
  } else {
    from     = new Date(now.getFullYear(),     0, 1);
    to       = new Date(now.getFullYear() + 1, 0, 1);
    prevFrom = new Date(now.getFullYear() - 1, 0, 1);
    prevTo   = new Date(now.getFullYear(),     0, 1);
    label    = 'vs last year';
  }
  return { from, to, prevFrom, prevTo, label };
}

// ── Admin: per-staff performance ─────────────────────────────────────────────
//
// One round-trip computes every metric the StaffDetail performance dashboard
// needs: hours worked + overtime against a configurable threshold, on-time
// rate (clock-in within tolerance of scheduled start), shifts worked / missed,
// 8-week trend, recent shifts, and a self-comparison vs the previous period.

app.get('/api/admin/staff/:userId/performance', requireAuth, requireRole('admin'), async (req, res) => {
  const { userId } = req.params;
  const period = ['week', 'month', 'year'].includes(req.query.period) ? req.query.period : 'week';

  // Sprint 13.6: caller's local TZ offset so the week / month / year
  // window aligns to the operator's day boundaries (not the server's).
  const tzOffsetMinutes = parseInt(req.query.tz_offset_minutes, 10);
  const tzOffset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;

  try {
    const now = new Date();
    const { from, to, prevFrom, prevTo, label } = periodRange(period, tzOffset);

    // 8 weeks back (this Monday) for the trend chart
    const trendStart = new Date(now);
    const tDow       = trendStart.getDay() || 7;
    trendStart.setDate(trendStart.getDate() - (tDow - 1) - 7 * 7);
    trendStart.setHours(0, 0, 0, 0);

    // Earliest cutoff: trend start or prev-period start, whichever is older
    const fetchFrom = trendStart < prevFrom ? trendStart : prevFrom;

    const settled = await Promise.allSettled([
      pool.query(
        `SELECT u.user_id, u.name, u.phone_number, u.role, u.hire_date, u.active,
                u.department_id, d.name AS department
         FROM users u LEFT JOIN departments d ON u.department_id = d.department_id
         WHERE u.user_id = $1`,
        [userId]
      ),
      pool.query(
        `SELECT key, value FROM app_settings
         WHERE key IN ('overtime_threshold_hours','on_time_tolerance_minutes','compare_baseline')`
      ),
      pool.query(
        `SELECT entry_id, clock_in_time, clock_out_time, manual_entry, ot_approved,
                system_generated,
                EXTRACT(EPOCH FROM (COALESCE(clock_out_time, NOW()) - clock_in_time)) / 3600.0 AS hours
         FROM time_entries
         WHERE user_id = $1 AND clock_in_time >= $2
         ORDER BY clock_in_time DESC`,
        [userId, fetchFrom]
      ),
      pool.query(
        `SELECT sc.schedule_id, sc.scheduled_date::text,
                COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
                COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time
         FROM schedules sc LEFT JOIN shifts sh ON sc.shift_id = sh.shift_id
         WHERE sc.user_id = $1
           AND sc.scheduled_date >= $2::date
           AND sc.scheduled_date <  $3::date`,
        [userId, from.toISOString().split('T')[0], to.toISOString().split('T')[0]]
      ),
    ]);

    // User must exist; everything else can degrade gracefully.
    if (settled[0].status === 'rejected' || !settled[0].value.rows.length) {
      return res.status(404).json({ success: false, message: 'Staff not found' });
    }

    const user      = settled[0].value.rows[0];
    const config    = { overtime_threshold_hours: 40, on_time_tolerance_minutes: 10, compare_baseline: 'self' };
    if (settled[1].status === 'fulfilled') {
      settled[1].value.rows.forEach(r => { if (r.key in config) config[r.key] = r.value; });
    }
    config.overtime_threshold_hours  = parseFloat(config.overtime_threshold_hours);
    config.on_time_tolerance_minutes = parseInt(config.on_time_tolerance_minutes, 10);

    const entries   = settled[2].status === 'fulfilled' ? settled[2].value.rows : [];
    const schedules = settled[3].status === 'fulfilled' ? settled[3].value.rows : [];

    // Hours of an entry that overlap [a, b)
    const hoursIn = (e, a, b) => {
      const start = new Date(e.clock_in_time);
      const end   = e.clock_out_time ? new Date(e.clock_out_time) : new Date();
      const oa    = start > a ? start : a;
      const ob    = end   < b ? end   : b;
      const ms    = ob - oa;
      return ms > 0 ? ms / 3600000 : 0;
    };

    const hoursWorked = entries.reduce((s, e) => s + hoursIn(e, from, to), 0);
    const prevHours   = entries.reduce((s, e) => s + hoursIn(e, prevFrom, prevTo), 0);

    // Weekly-bucketed overtime within the period. A week's OT counts as
    // "approved" only when EVERY entry that falls in that week has
    // ot_approved=true (admin sign-off). Otherwise it's pending.
    const weekMs = 7 * 24 * 3600 * 1000;
    let hoursOvertime = 0, hoursOvertimeApproved = 0, hoursOvertimePending = 0;
    let cursor = new Date(from);
    while (cursor < to) {
      const wEnd  = new Date(cursor.getTime() + weekMs);
      const clip  = wEnd < to ? wEnd : to;
      const wHrs  = entries.reduce((s, e) => s + hoursIn(e, cursor, clip), 0);
      if (wHrs > config.overtime_threshold_hours) {
        const ot = wHrs - config.overtime_threshold_hours;
        hoursOvertime += ot;
        // Entries whose clock-in falls in this week range
        const inWeek = entries.filter(e => {
          const start = new Date(e.clock_in_time);
          return start >= cursor && start < clip;
        });
        const allApproved = inWeek.length > 0 && inWeek.every(e => e.ot_approved);
        if (allApproved) hoursOvertimeApproved += ot;
        else             hoursOvertimePending  += ot;
      }
      cursor = wEnd;
    }

    // Shifts: pair each schedule with an entry within ±4h of scheduled start
    const tolMs   = config.on_time_tolerance_minutes * 60 * 1000;
    const matchMs = 4 * 3600 * 1000;
    let shiftsWorked = 0, shiftsMissed = 0, shiftsLate = 0, shiftsOnTime = 0;
    schedules.forEach(s => {
      const schedStart = new Date(`${s.scheduled_date}T${s.start_time}`);
      const match = entries.find(e =>
        Math.abs(new Date(e.clock_in_time).getTime() - schedStart.getTime()) <= matchMs
      );
      if (match) {
        shiftsWorked += 1;
        const lateBy = new Date(match.clock_in_time).getTime() - schedStart.getTime();
        if (lateBy <= tolMs) shiftsOnTime += 1;
        else                 shiftsLate   += 1;
      } else {
        shiftsMissed += 1;
      }
    });
    const onTimeRate = shiftsWorked > 0 ? shiftsOnTime / shiftsWorked : null;

    // Trend: last 8 weeks of weekly hours (oldest → newest)
    const trend = [];
    for (let i = 7; i >= 0; i--) {
      const dow    = now.getDay() || 7;
      const wStart = new Date(now);
      wStart.setDate(now.getDate() - (dow - 1) - i * 7);
      wStart.setHours(0, 0, 0, 0);
      const wEnd = new Date(wStart);
      wEnd.setDate(wStart.getDate() + 7);
      const h = entries.reduce((s, e) => s + hoursIn(e, wStart, wEnd), 0);
      trend.push({
        weekStart: wStart.toISOString().split('T')[0],
        hours:     Math.round(h * 10) / 10,
      });
    }

    const recentShifts = entries.slice(0, 10).map(e => ({
      entry_id:       e.entry_id,
      clock_in_time:  e.clock_in_time,
      clock_out_time: e.clock_out_time,
      hours:          e.clock_out_time ? Math.round(parseFloat(e.hours) * 10) / 10 : null,
      manual_entry:   e.manual_entry,
    }));

    const comparison = {
      baseline:      config.compare_baseline,
      label,
      previousValue: Math.round(prevHours * 10) / 10,
      deltaPct:      prevHours > 0 ? (hoursWorked - prevHours) / prevHours : null,
      note:          config.compare_baseline === 'self'
                       ? null
                       : 'Other baselines (department / all-staff) not yet implemented — showing self comparison.',
    };

    return res.json({
      success: true,
      user: {
        user_id:       user.user_id,
        name:          user.name,
        phone_number:  user.phone_number,
        role:          user.role,
        department:    user.department,
        department_id: user.department_id,
        hire_date:     user.hire_date,
        active:        user.active,
      },
      config,
      period,
      range: {
        from: from.toISOString().split('T')[0],
        to:   new Date(to.getTime() - 86400000).toISOString().split('T')[0],   // inclusive end
      },
      hoursWorked:     Math.round(hoursWorked * 10) / 10,
      hoursOvertime:         Math.round(hoursOvertime * 10) / 10,
      hoursOvertimeApproved: Math.round(hoursOvertimeApproved * 10) / 10,
      hoursOvertimePending:  Math.round(hoursOvertimePending  * 10) / 10,
      shiftsScheduled: schedules.length,
      shiftsWorked,
      shiftsMissed,
      shiftsOnTime,
      shiftsLate,
      onTimeRate:      onTimeRate != null ? Math.round(onTimeRate * 100) / 100 : null,
      comparison,
      trend,
      recentShifts,
    });
  } catch (err) {
    console.error('[performance]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Admin: bulk entries (powers Staff list CSV export) ──────────────────────
//
// GET /api/admin/entries?from=YYYY-MM-DD&to=YYYY-MM-DD[&user_ids=a,b][&dept_id=N]
// Returns time_entries in [from, to] joined with the user's name and
// department. Optional filters narrow to specific users or a department.
// Date filter is inclusive on both ends.

app.get('/api/admin/entries', requireAuth, requireRole('admin'), async (req, res) => {
  const { from, to, user_ids, dept_id } = req.query;
  // Sprint 13.4: accept either YYYY-MM-DD (legacy, treated as server-
  // local date) OR a full ISO timestamp (preferred — encodes the
  // caller's local midnight in UTC so the range maps correctly
  // across timezones). The 11 PM clock-in bug was the server casting
  // 'YYYY-MM-DD' to ::date in UTC; an entry at 11 PM PT lives in the
  // next UTC day and fell outside the day's date range, so today's
  // calendar rendered empty while tomorrow's showed the entry.
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const ISO_RE  = /^\d{4}-\d{2}-\d{2}T/;
  const fromIsISO = ISO_RE.test(String(from || ''));
  const toIsISO   = ISO_RE.test(String(to   || ''));
  const fromIsDate = DATE_RE.test(String(from || ''));
  const toIsDate   = DATE_RE.test(String(to   || ''));
  if (!from || !to || (!fromIsISO && !fromIsDate) || (!toIsISO && !toIsDate)) {
    return res.status(400).json({
      success: false,
      message: 'from and to required (YYYY-MM-DD or ISO timestamp)',
    });
  }

  // Sprint 13.7: predicate switches from "clock_in_time in [from, to)"
  // to "entry OVERLAPS [from, to)". An overnight shift that started
  // yesterday at 10pm and clocked out today at 7am has its Tuesday
  // segment (via Sprint 13.5's adapter) only if today's fetch returns
  // the entry — and the old predicate dropped it because
  // clock_in_time was yesterday. The overlap predicate is
  //   clock_in_time < to AND (clock_out_time IS NULL OR clock_out_time > from)
  // The COALESCE collapses null clock_out_time to NOW(), so a staff
  // still on the clock has their open entry surface on every day
  // the segment touches.
  const conditions = fromIsISO && toIsISO
    ? [
        `te.clock_in_time              <  $2::timestamptz`,
        `COALESCE(te.clock_out_time, NOW()) > $1::timestamptz`,
      ]
    : [
        // Legacy date format — interpreted in the server's timezone.
        `te.clock_in_time              <  ($2::date + INTERVAL '1 day')`,
        `COALESCE(te.clock_out_time, NOW()) > $1::date`,
      ];
  const params = [from, to];

  if (user_ids) {
    const ids = String(user_ids).split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length) {
      params.push(ids);
      conditions.push(`te.user_id = ANY($${params.length}::uuid[])`);
    }
  }
  if (dept_id) {
    params.push(parseInt(dept_id, 10));
    conditions.push(`u.department_id = $${params.length}::int`);
  }

  try {
    const { rows } = await pool.query(
      `SELECT te.entry_id, te.clock_in_time, te.clock_out_time, te.manual_entry, te.ot_approved,
              te.system_generated,
              EXTRACT(EPOCH FROM (COALESCE(te.clock_out_time, NOW()) - te.clock_in_time)) / 3600.0 AS hours,
              u.user_id, u.name, u.phone_number, u.role, u.base_hourly_rate,
              u.department_id, d.name AS department
       FROM time_entries te
       JOIN users u ON te.user_id = u.user_id
       LEFT JOIN departments d ON u.department_id = d.department_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY u.name, te.clock_in_time`,
      params
    );
    return res.json({
      success: true,
      from, to,
      entries: rows.map(e => ({
        entry_id:       e.entry_id,
        user_id:        e.user_id,
        name:           e.name,
        phone_number:   e.phone_number,
        role:           e.role,
        // Sprint 9.4: surface base_hourly_rate so the XLSX export can
        // compute Total Pay per employee. Null when not set; client
        // shows the pay cell as blank in that case.
        base_hourly_rate: e.base_hourly_rate != null ? parseFloat(e.base_hourly_rate) : null,
        department_id:  e.department_id,
        department:     e.department,
        clock_in_time:  e.clock_in_time,
        clock_out_time: e.clock_out_time,
        manual_entry:   e.manual_entry,
        ot_approved:    e.ot_approved,
        // Sprint 16.4: surface auto-closed entries so the admin
        // can spot them in StaffDetail and adjust if the staff
        // actually worked past their scheduled end.
        system_generated: !!e.system_generated,
        hours:          Math.round(parseFloat(e.hours) * 10) / 10,
      })),
    });
  } catch (err) {
    console.error('[admin/entries]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Admin: bulk OT approve ───────────────────────────────────────────────────
//
// Sets ot_approved=true on every unapproved time_entry for the given staff
// within the requested period. Audit-logged (single row per bulk action).

app.post('/api/admin/staff/:userId/approve-ot', requireAuth, requireRole('admin'), async (req, res) => {
  const { userId } = req.params;
  const period = ['week', 'month', 'year'].includes(req.query.period) ? req.query.period : 'week';
  // Sprint 13.6: align the bulk-approve window with the operator's
  // local week/month/year boundaries — mirrors the performance
  // endpoint so "approve OT for this week" approves the same set
  // of entries the performance dashboard counts.
  const tzOffsetMinutes = parseInt(req.query.tz_offset_minutes, 10);
  const tzOffset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  const { from, to } = periodRange(period, tzOffset);

  try {
    const { rows: before } = await pool.query(
      `SELECT entry_id, ot_approved
       FROM time_entries
       WHERE user_id = $1 AND clock_in_time >= $2 AND clock_in_time < $3 AND ot_approved = false`,
      [userId, from, to]
    );
    if (before.length === 0) {
      return res.json({ success: true, approvedCount: 0 });
    }

    const { rowCount } = await pool.query(
      `UPDATE time_entries SET ot_approved = true
       WHERE user_id = $1 AND clock_in_time >= $2 AND clock_in_time < $3 AND ot_approved = false`,
      [userId, from, to]
    );

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data)
       VALUES (NULL, 'admin_bulk_ot_approve', 'time_entries', NULL, $1, $2)`,
      [
        JSON.stringify({ entry_ids: before.map(b => b.entry_id) }),
        JSON.stringify({
          user_id: userId,
          period,
          from: from.toISOString(),
          to:   to.toISOString(),
          approved_count: rowCount,
          admin_username: req.auth.sub,
        }),
      ]
    );

    return res.json({ success: true, approvedCount: rowCount });
  } catch (err) {
    console.error('[approve-ot]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Admin: time entry override ───────────────────────────────────────────────
//
// Direct write to time_entries. Admins are approvers, not requesters, so we
// don't go through the approval_requests table. Old/new values are captured
// in audit_logs for traceability.

app.patch('/api/admin/time-entries/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { clock_in_time, clock_out_time } = req.body || {};
  if (!clock_in_time) {
    return res.status(400).json({ success: false, message: 'clock_in_time required' });
  }
  if (isNaN(new Date(clock_in_time).getTime())) {
    return res.status(400).json({ success: false, message: 'Invalid clock_in_time' });
  }
  const cleanOut = (clock_out_time === '' || clock_out_time == null) ? null : clock_out_time;
  if (cleanOut && isNaN(new Date(cleanOut).getTime())) {
    return res.status(400).json({ success: false, message: 'Invalid clock_out_time' });
  }
  if (cleanOut && new Date(cleanOut) <= new Date(clock_in_time)) {
    return res.status(400).json({ success: false, message: 'clock_out_time must be after clock_in_time' });
  }

  try {
    const { rows: orig } = await pool.query(
      'SELECT entry_id, user_id, clock_in_time, clock_out_time, manual_entry FROM time_entries WHERE entry_id = $1',
      [req.params.id]
    );
    if (!orig.length) return res.status(404).json({ success: false, message: 'Entry not found' });

    const { rows } = await pool.query(
      `UPDATE time_entries
       SET clock_in_time = $1, clock_out_time = $2, manual_entry = true
       WHERE entry_id = $3
       RETURNING *`,
      [clock_in_time, cleanOut, req.params.id]
    );

    // Audit (actor_id NULL because admins aren't users; admin username goes in new_data).
    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data)
       VALUES (NULL, 'admin_time_entry_edit', 'time_entries', $1, $2, $3)`,
      [
        req.params.id,
        JSON.stringify(orig[0]),
        JSON.stringify({ ...rows[0], admin_username: req.auth.sub }),
      ]
    );

    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 19.3 — admin deletes a whole time entry (e.g. a duplicate or
// mistaken punch; edit can only change the times). Hard delete, but the
// full original row goes into audit_logs.old_data in the SAME transaction
// so payroll can always reconstruct what was removed and by whom. Any
// approval_requests pointing at the entry are removed first (NOT NULL FK
// would otherwise block the delete; the table has no writers today).
app.delete('/api/admin/time-entries/:id', requireAuth, requireRole('admin'), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Invalid entry id' });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM time_entries WHERE entry_id = $1 FOR UPDATE',
      [req.params.id]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Entry not found' });
    }
    await client.query('DELETE FROM approval_requests WHERE entry_id = $1', [req.params.id]);
    await client.query('DELETE FROM time_entries WHERE entry_id = $1', [req.params.id]);
    await client.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data)
       VALUES (NULL, 'admin_time_entry_delete', 'time_entries', $1, $2, $3)`,
      [
        req.params.id,
        JSON.stringify(rows[0]),
        JSON.stringify({ deleted: true, admin_username: req.auth.sub }),
      ]
    );
    await client.query('COMMIT');
    return res.json({ success: true, deleted: req.params.id });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[time-entry:delete]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    if (client) client.release();
  }
});

// Sprint 19.4: minimal staff directory for any logged-in user (the staff
// Calendar needs names + departments to render the week matrix). Replaces
// that page's use of GET /api/admin/employees, which is admin-only now and
// carries phone / pay rate / birthday. Only non-sensitive columns here.
app.get('/api/directory', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT user_id, name, role, department_id, active
         FROM users
        WHERE deleted_at IS NULL
        ORDER BY name`
    );
    return res.json({ success: true, employees: rows });
  } catch (err) {
    console.error('[directory]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Admin: PIN management ────────────────────────────────────────────────────

// Toggle whether an employee must enter a PIN at login.
app.patch('/api/admin/employees/:id/pin', requireAuth, requireRole('admin'), async (req, res) => {
  const { pin_required } = req.body || {};
  if (typeof pin_required !== 'boolean') {
    return res.status(400).json({ success: false, message: 'pin_required (boolean) required' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE users SET pin_required = $1
       WHERE user_id = $2
       RETURNING user_id, pin_required, pin_must_set, (pin_hash IS NOT NULL) AS has_pin`,
      [pin_required, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Reset an employee's PIN — clears pin_hash, sets pin_must_set=true.
// Admin never sees the PIN; employee picks a new one on next login.
app.post('/api/admin/employees/:id/pin/reset', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE users SET pin_hash = NULL, pin_must_set = true
       WHERE user_id = $1
       RETURNING user_id, pin_required, pin_must_set, (pin_hash IS NOT NULL) AS has_pin`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    await pool.query('UPDATE users SET pin_enc = NULL WHERE user_id = $1', [req.params.id]).catch(() => { /* column not migrated yet */ });
    return res.json({ success: true, employee: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 24.4 — DEV ONLY: reveal a staff member's PIN (decrypted from the vault copy; see server/pinvault.js). Managers get 403.
// POST so it is never cached or prefetched; each successful reveal is written to audit_logs. The PIN is only ever in this response.
app.post('/api/dev/employees/:id/pin/reveal', requireAuth, requireRole('dev'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id))) return res.status(400).json({ success: false, message: 'Bad employee id' });
  if (!pinVault.configured()) return res.json({ success: true, pin: null, reason: 'not_configured' });
  try {
    const { rows } = await pool.query('SELECT name, pin_hash, pin_enc FROM users WHERE user_id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found' });
    if (!rows[0].pin_hash) return res.json({ success: true, pin: null, reason: 'no_pin' });
    const pin = pinVault.decryptPin(rows[0].pin_enc);
    if (!pin) return res.json({ success: true, pin: null, reason: 'not_stored' });
    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data) VALUES (NULL, 'dev_pin_reveal', 'users', $1, NULL, $2)`,
      [req.params.id, JSON.stringify({ dev: req.auth.sub, employee: rows[0].name })]);
    return res.json({ success: true, pin });
  } catch (err) {
    if (err && err.code === '42703') return res.json({ success: true, pin: null, reason: 'not_stored' });   // migration 031 not applied yet
    console.error('[pin:reveal]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Admin: time entries ───────────────────────────────────────────────────────

app.get('/api/admin/employees/:id/time-entries', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM time_entries WHERE user_id = $1 ORDER BY clock_in_time DESC',
      [req.params.id]
    );
    return res.json({ success: true, timeEntries: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 18.11 — admin manually creates a time entry for a staff
// member who completely missed clocking in/out. Mirrors the PATCH
// override flow (manual_entry=true, audit-logged) but inserts a new
// row. Guards against overlaps with existing entries for the same
// user — payroll integrity depends on never double-counting hours
// for the same wall-clock window. We use Postgres's OVERLAPS
// operator which handles the open-ended (in-progress) case via
// COALESCE → 'infinity'.
app.post('/api/admin/employees/:id/time-entries', requireAuth, requireRole('admin'), async (req, res) => {
  const userId = req.params.id;
  const { clock_in_time, clock_out_time } = req.body || {};
  if (!clock_in_time) {
    return res.status(400).json({ success: false, message: 'clock_in_time required' });
  }
  if (isNaN(new Date(clock_in_time).getTime())) {
    return res.status(400).json({ success: false, message: 'Invalid clock_in_time' });
  }
  const cleanOut = (clock_out_time === '' || clock_out_time == null) ? null : clock_out_time;
  if (cleanOut && isNaN(new Date(cleanOut).getTime())) {
    return res.status(400).json({ success: false, message: 'Invalid clock_out_time' });
  }
  if (cleanOut && new Date(cleanOut) <= new Date(clock_in_time)) {
    return res.status(400).json({ success: false, message: 'clock_out_time must be after clock_in_time' });
  }

  try {
    // Confirm the staff exists before touching time_entries — clearer
    // 404 message than a foreign-key violation.
    const { rows: u } = await pool.query('SELECT user_id FROM users WHERE user_id = $1', [userId]);
    if (!u.length) return res.status(404).json({ success: false, message: 'Employee not found' });

    // Overlap check. Open-ended entries (clock_out_time IS NULL) are
    // treated as ending at 'infinity' for the purpose of the test;
    // a new entry that starts before such an in-progress shift ends
    // will be flagged. Same for the new entry: when cleanOut is null
    // we test it as ending at 'infinity'.
    const newOutSql = cleanOut ? '$3::timestamptz' : "'infinity'::timestamptz";
    const params = cleanOut
      ? [userId, clock_in_time, cleanOut]
      : [userId, clock_in_time];
    const { rows: overlaps } = await pool.query(
      `SELECT entry_id, clock_in_time, clock_out_time
       FROM time_entries
       WHERE user_id = $1
         AND (clock_in_time, COALESCE(clock_out_time, 'infinity'::timestamptz))
             OVERLAPS ($2::timestamptz, ${newOutSql})
       ORDER BY clock_in_time
       LIMIT 1`,
      params
    );
    if (overlaps.length) {
      const c = overlaps[0];
      return res.status(409).json({
        success: false,
        code: 'overlap',
        message: 'This entry overlaps with an existing punch on the same shift window.',
        conflict: {
          entry_id:       c.entry_id,
          clock_in_time:  c.clock_in_time,
          clock_out_time: c.clock_out_time,
        },
      });
    }

    const { rows } = await pool.query(
      `INSERT INTO time_entries (user_id, clock_in_time, clock_out_time, manual_entry)
       VALUES ($1, $2, $3, true)
       RETURNING *`,
      [userId, clock_in_time, cleanOut]
    );

    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data)
       VALUES (NULL, 'admin_time_entry_create', 'time_entries', $1, NULL, $2)`,
      [rows[0].entry_id, JSON.stringify({ ...rows[0], admin_username: req.auth.sub })]
    );

    return res.json({ success: true, entry: rows[0] });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Admin: scheduling ─────────────────────────────────────────────────────────

app.get('/api/admin/shift-templates', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.*, d.name AS department_name
       FROM shifts s
       JOIN departments d ON s.department_id = d.department_id
       ORDER BY d.name, s.start_time`
    );
    return res.json({ success: true, templates: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 15.5: shift-template CRUD. The GET above predates 15.x;
// the Shift Sheet's Templates modal needs create/edit/delete so
// the GM can keep the dept-scoped quick-picks current without
// touching SQL directly.
const isValidTimeStr = (v) => typeof v === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(v);

app.post('/api/admin/shift-templates', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, department_id, start_time, end_time } = req.body || {};
  if (!name || !department_id || !isValidTimeStr(start_time) || !isValidTimeStr(end_time)) {
    return res.status(400).json({ success: false, message: 'name, department_id, start_time, end_time required (HH:MM)' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO shifts (name, department_id, start_time, end_time)
       VALUES ($1, $2, $3::time, $4::time)
       RETURNING shift_id, name, department_id, start_time::text, end_time::text`,
      [String(name).trim(), department_id, start_time, end_time]
    );
    return res.json({ success: true, template: rows[0] });
  } catch (err) {
    console.error('[shift-templates:POST]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.patch('/api/admin/shift-templates/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  const { name, department_id, start_time, end_time } = req.body || {};
  if (start_time !== undefined && !isValidTimeStr(start_time)) {
    return res.status(400).json({ success: false, message: 'start_time must be HH:MM' });
  }
  if (end_time !== undefined && !isValidTimeStr(end_time)) {
    return res.status(400).json({ success: false, message: 'end_time must be HH:MM' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE shifts
          SET name          = COALESCE($1, name),
              department_id = COALESCE($2, department_id),
              start_time    = COALESCE($3::time, start_time),
              end_time      = COALESCE($4::time, end_time)
        WHERE shift_id = $5::uuid
        RETURNING shift_id, name, department_id, start_time::text, end_time::text`,
      [name ? String(name).trim() : null, department_id || null, start_time || null, end_time || null, id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'template not found' });
    }
    return res.json({ success: true, template: rows[0] });
  } catch (err) {
    console.error('[shift-templates:PATCH]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.delete('/api/admin/shift-templates/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    // Refuse if any schedule rows reference this shift; admin should
    // reassign / clear first (mirrors the dept-delete guard).
    const { rows: refs } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM schedules WHERE shift_id = $1::uuid`,
      [id]
    );
    if (refs[0]?.n > 0) {
      return res.status(409).json({
        success: false,
        message: `${refs[0].n} scheduled shifts still reference this template — clear them first.`,
      });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM shifts WHERE shift_id = $1::uuid`,
      [id]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'template not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error('[shift-templates:DELETE]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.get('/api/admin/schedule', requireAuth, requireRole('admin'), async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ success: false, message: 'start and end dates required' });
  try {
    const { rows } = await pool.query(
      `SELECT
         sc.schedule_id,
         sc.user_id,
         sc.scheduled_date::text,
         sc.notes,
         sc.shift_id,
         COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
         COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time,
         CASE WHEN sc.shift_id IS NOT NULL THEN sh.name ELSE 'Custom' END AS shift_name,
         u.name           AS employee_name,
         u.department_id,
         d.name           AS department_name
       FROM schedules sc
       JOIN users u        ON sc.user_id        = u.user_id
       JOIN departments d  ON u.department_id   = d.department_id
       LEFT JOIN shifts sh ON sc.shift_id       = sh.shift_id
       WHERE sc.scheduled_date BETWEEN $1 AND $2
         AND u.active = true
       ORDER BY d.name, u.name, sc.scheduled_date`,
      [start, end]
    );
    return res.json({ success: true, schedules: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/admin/schedule', requireAuth, requireRole('admin'), async (req, res) => {
  const { user_id, scheduled_date, start_time, end_time, shift_id, notes } = req.body;
  if (!user_id || !scheduled_date) {
    return res.status(400).json({ success: false, message: 'user_id and scheduled_date required' });
  }
  if (!shift_id && (!start_time || !end_time)) {
    return res.status(400).json({ success: false, message: 'Either shift_id or start_time + end_time required' });
  }
  try {
    const { rows: dup } = await pool.query(
      'SELECT schedule_id FROM schedules WHERE user_id = $1 AND scheduled_date = $2',
      [user_id, scheduled_date]
    );
    if (dup.length) {
      return res.status(409).json({ success: false, message: 'Employee already has a shift on this date' });
    }
    const { rows } = await pool.query(
      `INSERT INTO schedules (user_id, shift_id, custom_start_time, custom_end_time, scheduled_date, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING schedule_id`,
      [user_id, shift_id || null, shift_id ? null : start_time, shift_id ? null : end_time, scheduled_date, notes || null]
    );
    return res.json({ success: true, schedule_id: rows[0].schedule_id });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.put('/api/admin/schedule/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { user_id, scheduled_date, start_time, end_time, shift_id, notes } = req.body;
  if (!user_id || !scheduled_date || (!shift_id && (!start_time || !end_time))) {
    return res.status(400).json({ success: false, message: 'Missing required fields' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE schedules
       SET user_id           = $1,
           scheduled_date    = $2,
           shift_id          = $3,
           custom_start_time = $4,
           custom_end_time   = $5,
           notes             = $6
       WHERE schedule_id = $7
       RETURNING schedule_id`,
      [user_id, scheduled_date, shift_id || null, shift_id ? null : start_time, shift_id ? null : end_time, notes || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Schedule not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.delete('/api/admin/schedule/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM schedules WHERE schedule_id = $1',
      [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'Schedule not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Sprint 14.1 / 14.3: free-form text → structured start/end-time
// parser. Recognises the GM's common shorthands ("3p-11p", "11p-7a",
// "9a-5p", "9-5") and Sprint-14.3 split shifts
// ("9-12 / 4-8" → two segments). Free-form notes like "OFF", "BRK",
// "Deep clea" don't match and return null. Pure function.
//
// Return shape:
//   null  → unparseable (no valid range found)
//   {
//     parsed_start: 'HH:MM:SS',  // first segment's start
//     parsed_end:   'HH:MM:SS',  // last segment's end
//     parsed_segments: [{start, end}, ...]  // every parsed range
//   }
//
// parsed_start/end are kept around because the calendar overlay's
// bar-position math and most stat-card aggregates only want the
// outer envelope. Multi-segment-aware surfaces (the planned strip,
// the inline ghost bars) read parsed_segments instead.
const parseSingleRange = (s) => {
  // Format: "<h>[:<mm>][a|p|am|pm] [-–to] <h>[:<mm>][a|p|am|pm]"
  const re = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?\s*[-–—to]+\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?\b/;
  const m = s.match(re);
  if (!m) return null;
  let [, h1s, mm1s, p1, h2s, mm2s, p2] = m;
  let h1 = parseInt(h1s, 10);
  let h2 = parseInt(h2s, 10);
  const mm1 = mm1s ? parseInt(mm1s, 10) : 0;
  const mm2 = mm2s ? parseInt(mm2s, 10) : 0;
  if (h1 > 23 || h2 > 23 || mm1 > 59 || mm2 > 59) return null;
  const isPm = (p) => p === 'p' || p === 'pm';
  const isAm = (p) => p === 'a' || p === 'am';
  const apply12 = (h, p) => {
    if (isPm(p)) return h === 12 ? 12 : h + 12;
    if (isAm(p)) return h === 12 ? 0  : h;
    return h;
  };
  h1 = apply12(h1, p1);
  h2 = apply12(h2, p2);
  // Heuristic when periods are omitted: "9-5" reads as 9 AM → 5 PM
  // (most hotel shifts cross noon, not midnight). If the explicit
  // start period is PM and end has no period, leave end alone — the
  // caller probably means an overnight (e.g., "11p-7" → 11 PM-7 AM).
  if (!p1 && !p2 && h2 < h1 && h2 < 12) h2 += 12;
  const pad = (n) => String(n).padStart(2, '0');
  return {
    start: `${pad(h1)}:${pad(mm1)}:00`,
    end:   `${pad(h2)}:${pad(mm2)}:00`,
  };
};

const parseShiftTimes = (text) => {
  if (!text || typeof text !== 'string') return null;
  const s = text.trim().toLowerCase();
  if (s.length < 3) return null;
  // Sprint 14.3: split on inter-segment separators before trying the
  // single-range parser on each piece. "/" used to live inside the
  // single-range regex (treated as "to"), but the GM's split-shift
  // syntax "9-12 / 4-8" wants "/" as a segment delimiter — and the
  // unlikely "9/5" can still parse via the dash on its way through
  // the lone "9" piece's eventual rejection + fallback below.
  const SEP = /\s*(?:\/|,|\+|&|\sand\s)\s*/i;
  const pieces = s.split(SEP).map(p => p.trim()).filter(Boolean);
  const segments = [];
  for (const p of pieces) {
    const r = parseSingleRange(p);
    if (r) segments.push(r);
  }
  if (segments.length === 0) {
    // Fall back to whole-string parse in case the separator split
    // hurt us (e.g. an exotic punctuation pattern inside one range).
    const r = parseSingleRange(s);
    if (!r) return null;
    segments.push(r);
  }
  return {
    parsed_start:    segments[0].start,
    parsed_end:      segments[segments.length - 1].end,
    parsed_segments: segments,
  };
};

// ── Shift Sheet (Sprint 14) ──────────────────────────────────────────────────
//
// Excel-style weekly planning grid. One row per (week_start, user_id,
// day_of_week). Stores the GM's raw text per cell. Sprint 14 ships
// draft-only CRUD; the publish-to-calendar workflow + parsed time
// derivation lands in 14.x along with the calendar overlay.

// GET /api/admin/sheet/week?week_start=YYYY-MM-DD
// Returns all cells for that Monday-anchored week with user/dept
// joins for the grid's row grouping.
app.get('/api/admin/sheet/week', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start } = req.query;
  if (!week_start || !/^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    return res.status(400).json({ success: false, message: 'week_start required (YYYY-MM-DD)' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT c.cell_id, c.week_start::text, c.user_id, c.day_of_week,
              c.display_text, c.parsed_start::text, c.parsed_end::text,
              c.parsed_segments, c.notes,
              c.is_published, c.highlight, c.updated_at,
              u.name AS user_name, u.department_id, d.name AS department_name
       FROM schedule_sheet_cells c
       JOIN users u        ON c.user_id = u.user_id
       LEFT JOIN departments d ON u.department_id = d.department_id
       WHERE c.week_start = $1::date
       ORDER BY d.name NULLS LAST, u.name, c.day_of_week`,
      [week_start]
    );
    return res.json({ success: true, week_start, cells: rows });
  } catch (err) {
    console.error('[sheet/week]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Sprint 14.2: published-cells overlay for the calendar.
// GET /api/admin/sheet/published?from=YYYY-MM-DD&to=YYYY-MM-DD
// Returns one row per published cell intersecting [from, to], with
// the cell's *actual* scheduled date computed from week_start +
// day_of_week. parsed_start/parsed_end are returned as 'HH:MM'
// strings (or null when the cell text was unparseable). The
// calendar uses these as a "planned" overlay alongside the
// existing clock-entry visualization.
app.get('/api/admin/sheet/published', requireAuth, requireRole('admin'), async (req, res) => {
  const { from, to } = req.query;
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ success: false, message: 'from + to required (YYYY-MM-DD)' });
  }
  try {
    // day_of_week column is 0..6 with 0 = Monday (matches the sheet's
    // Mon-first column layout). Add it to week_start to get the
    // calendar date the cell represents.
    const { rows } = await pool.query(
      `SELECT c.cell_id,
              c.week_start::text,
              c.user_id,
              c.day_of_week,
              c.display_text,
              c.parsed_start::text,
              c.parsed_end::text,
              c.parsed_segments,
              c.notes,
              c.is_published,
              c.highlight,
              (c.week_start + (c.day_of_week || ' day')::interval)::date::text AS scheduled_date,
              u.name AS user_name,
              u.department_id,
              d.name AS department_name
         FROM schedule_sheet_cells c
         JOIN users u            ON c.user_id = u.user_id
         LEFT JOIN departments d ON u.department_id = d.department_id
        WHERE c.is_published = TRUE
          AND (c.week_start + (c.day_of_week || ' day')::interval)::date BETWEEN $1::date AND $2::date
        ORDER BY scheduled_date, d.name NULLS LAST, u.name`,
      [from, to]
    );
    return res.json({ success: true, planned: rows });
  } catch (err) {
    console.error('[sheet/published]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// PUT /api/admin/sheet/cell
// Upsert one cell. Body: { week_start, user_id, day_of_week, display_text, highlight?, notes? }
// Empty display_text deletes the cell (so backspacing-to-blank
// clears the cell instead of leaving a phantom row).
app.put('/api/admin/sheet/cell', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start, user_id, day_of_week, display_text, highlight, notes } = req.body || {};
  if (!week_start || !user_id || day_of_week === undefined ||
      !/^\d{4}-\d{2}-\d{2}$/.test(week_start) ||
      !(Number.isInteger(day_of_week) && day_of_week >= 0 && day_of_week <= 6)) {
    return res.status(400).json({ success: false, message: 'week_start, user_id, day_of_week (0-6) required' });
  }
  try {
    // Verify the user_id is an existing active employee — strict
    // typeahead means we never get a string Jun that doesn't map
    // to a real users row, but defensively check anyway.
    const { rows: u } = await pool.query(
      'SELECT user_id FROM users WHERE user_id = $1 AND deleted_at IS NULL',
      [user_id]
    );
    if (u.length === 0) {
      return res.status(404).json({ success: false, message: 'user_id not found' });
    }
    const text = String(display_text || '').trim();
    if (!text) {
      // Blank cell → delete the row if present.
      await pool.query(
        `DELETE FROM schedule_sheet_cells
         WHERE week_start = $1::date AND user_id = $2 AND day_of_week = $3`,
        [week_start, user_id, day_of_week]
      );
      return res.json({ success: true, cell: null });
    }
    // Sprint 14.1 / 14.3: derive structured times on every write.
    // parsed_start/end stay = outer envelope (first segment start,
    // last segment end); parsed_segments stores the full array for
    // split-shift consumers.
    const parsed = parseShiftTimes(text) || {
      parsed_start:    null,
      parsed_end:      null,
      parsed_segments: null,
    };
    const segmentsJson = parsed.parsed_segments
      ? JSON.stringify(parsed.parsed_segments)
      : null;
    // Sprint 15.3: notes is opt-in. `null` clears any existing
    // note; `undefined` (key missing from body) preserves it via
    // the COALESCE in the conflict branch.
    const notesParam = (notes === undefined) ? null : (notes === null ? null : String(notes));
    const notesProvided = (notes !== undefined);
    const { rows } = await pool.query(
      `INSERT INTO schedule_sheet_cells
         (week_start, user_id, day_of_week, display_text,
          parsed_start, parsed_end, parsed_segments, highlight, notes, updated_at)
       VALUES ($1::date, $2, $3, $4, $5::time, $6::time,
               $7::jsonb, COALESCE($8, FALSE), $9, NOW())
       ON CONFLICT (week_start, user_id, day_of_week) DO UPDATE
         SET display_text    = EXCLUDED.display_text,
             parsed_start    = EXCLUDED.parsed_start,
             parsed_end      = EXCLUDED.parsed_end,
             parsed_segments = EXCLUDED.parsed_segments,
             highlight       = COALESCE($8, schedule_sheet_cells.highlight),
             notes           = CASE WHEN $10::boolean THEN $9 ELSE schedule_sheet_cells.notes END,
             updated_at      = NOW()
       RETURNING cell_id, week_start::text, user_id, day_of_week,
                 display_text, parsed_start::text, parsed_end::text,
                 parsed_segments, notes,
                 is_published, highlight, updated_at`,
      [week_start, user_id, day_of_week, text,
       parsed.parsed_start, parsed.parsed_end, segmentsJson, highlight, notesParam, notesProvided]
    );
    return res.json({ success: true, cell: rows[0] });
  } catch (err) {
    console.error('[sheet/cell PUT]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// Sprint 14.1: bulk publish / unpublish. Body accepts either a
// list of cell_ids (most precise) or a (week_start, user_ids?)
// shape that scopes by row/week. Returns the rows that changed.
const setPublishedFlag = async (req, res, isPublished) => {
  const { cell_ids, week_start, user_ids } = req.body || {};
  if (Array.isArray(cell_ids) && cell_ids.length > 0) {
    try {
      const { rows } = await pool.query(
        `UPDATE schedule_sheet_cells
           SET is_published      = $1,
               last_published_at = CASE WHEN $1 THEN NOW() ELSE last_published_at END,
               updated_at        = NOW()
         WHERE cell_id = ANY($2::uuid[])
         RETURNING cell_id, week_start::text, user_id, day_of_week,
                   display_text, parsed_start::text, parsed_end::text,
                   parsed_segments, notes,
                   is_published, highlight, updated_at`,
        [isPublished, cell_ids]
      );
      return res.json({ success: true, cells: rows });
    } catch (err) {
      console.error('[sheet/publish ids]', err);
      return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
    }
  }
  if (week_start && /^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    try {
      const params = [isPublished, week_start];
      let extra = '';
      if (Array.isArray(user_ids) && user_ids.length > 0) {
        params.push(user_ids);
        extra = ` AND user_id = ANY($${params.length}::uuid[])`;
      }
      const { rows } = await pool.query(
        `UPDATE schedule_sheet_cells
           SET is_published      = $1,
               last_published_at = CASE WHEN $1 THEN NOW() ELSE last_published_at END,
               updated_at        = NOW()
         WHERE week_start = $2::date${extra}
         RETURNING cell_id, week_start::text, user_id, day_of_week,
                   display_text, parsed_start::text, parsed_end::text,
                   parsed_segments, notes,
                   is_published, highlight, updated_at`,
        params
      );
      return res.json({ success: true, cells: rows });
    } catch (err) {
      console.error('[sheet/publish week]', err);
      return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
    }
  }
  return res.status(400).json({ success: false, message: 'cell_ids[] or week_start required' });
};

app.post('/api/admin/sheet/publish',   requireAuth, requireRole('admin'), (req, res) => setPublishedFlag(req, res, true));
app.post('/api/admin/sheet/unpublish', requireAuth, requireRole('admin'), (req, res) => setPublishedFlag(req, res, false));

// ── Sprint 15.4: history-derived coverage algorithm ─────────────────────────
//
// For each (department_id, day_of_week), compute the average hours
// per day worked from `time_entries` over the last N weeks (default
// 8, set via the `coverage_history_weeks` app setting). The
// algorithm is *intelligent*:
//   - < 2 weeks of data → return the mean of whatever is available
//     with dataset_warning = 'low_sample'
//   - ≥ 3 weeks but the most recent 2 deviate from earlier weeks by
//     > 25% → trim to just the recent 2 and flag
//     dataset_warning = 'regime_change' (assume scheduling pattern
//     changed and the baseline should adapt)
//   - Otherwise → mean of all weeks, no warning
//
// All bucketing respects the caller's local TZ via tz_offset_minutes
// (matches the pattern used by /me/hours and /admin/entries).
const computeCoverageBaseline = async (anchorWeekStart, weeks, tzOffsetMinutes) => {
  const { rows } = await pool.query(
    `WITH local_entries AS (
       SELECT
         u.department_id,
         (te.clock_in_time - (INTERVAL '1 minute' * $3::int))::date AS local_in_date,
         EXTRACT(ISODOW FROM (te.clock_in_time - INTERVAL '1 minute' * $3::int))::int - 1 AS day_of_week,
         EXTRACT(EPOCH FROM (te.clock_out_time - te.clock_in_time)) / 3600.0 AS hours
       FROM time_entries te
       JOIN users u ON te.user_id = u.user_id
       WHERE te.clock_in_time   IS NOT NULL
         AND te.clock_out_time  IS NOT NULL
         AND te.clock_in_time >= ($1::date - (INTERVAL '7 days' * $2::int))::timestamptz
         AND te.clock_in_time <  $1::date::timestamptz
         AND u.deleted_at      IS NULL
         AND u.department_id   IS NOT NULL
     )
     SELECT
       department_id,
       day_of_week,
       (local_in_date - ((EXTRACT(ISODOW FROM local_in_date)::int - 1) * INTERVAL '1 day'))::date::text AS week_start,
       SUM(hours)::float8 AS hours
     FROM local_entries
     GROUP BY department_id, day_of_week, week_start
     ORDER BY department_id, day_of_week, week_start DESC`,
    [anchorWeekStart, weeks, tzOffsetMinutes]
  );

  // dept_id|dow → [{week_start, hours}] sorted by week_start DESC.
  const byDeptDow = new Map();
  for (const r of rows) {
    const key = `${r.department_id}|${r.day_of_week}`;
    if (!byDeptDow.has(key)) byDeptDow.set(key, []);
    byDeptDow.get(key).push({ week_start: r.week_start, hours: r.hours });
  }

  // Apply intelligent trimming per (dept × DOW).
  const baseline = new Map();
  for (const [key, weekly] of byDeptDow) {
    const sorted = weekly; // already DESC
    let trimmed = sorted;
    let warning = null;
    if (sorted.length === 0) continue;
    if (sorted.length < 2) {
      warning = 'low_sample';
    } else if (sorted.length >= 3) {
      const recent2 = sorted.slice(0, 2);
      const earlier = sorted.slice(2);
      const recentAvg  = recent2.reduce((s, w) => s + w.hours, 0) / recent2.length;
      const earlierAvg = earlier.reduce((s, w) => s + w.hours, 0) / earlier.length;
      const denom = Math.max(earlierAvg, 0.001);
      const deviation = Math.abs(recentAvg - earlierAvg) / denom;
      if (deviation > 0.25) {
        trimmed = recent2;
        warning = 'regime_change';
      }
    }
    const targetHours = trimmed.reduce((s, w) => s + w.hours, 0) / trimmed.length;
    baseline.set(key, {
      target_hours: targetHours,
      warning,
      sample_size: weekly.length,
      used_sample: trimmed.length,
    });
  }
  return baseline;
};

// Helper: minutes between two HH:MM:SS strings, with overnight wrap.
const minutesBetween = (startStr, endStr) => {
  const [h1, m1] = startStr.split(':').map(Number);
  const [h2, m2] = endStr.split(':').map(Number);
  let mins = (h2 * 60 + m2) - (h1 * 60 + m1);
  if (mins < 0) mins += 24 * 60;
  return mins;
};

// Helper: detect self-overlap inside a multi-segment cell. Returns
// true if any two segments inside the cell overlap. Treats overnight
// wraps as fixed [start, start+duration) intervals.
const cellHasSelfOverlap = (segments) => {
  if (!Array.isArray(segments) || segments.length < 2) return false;
  const intervals = segments.map(s => {
    const [h1, m1] = String(s.start).split(':').map(Number);
    const [h2, m2] = String(s.end).split(':').map(Number);
    const start = h1 * 60 + m1;
    let end = h2 * 60 + m2;
    if (end < start) end += 24 * 60;
    return { start, end };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].start < intervals[i - 1].end) return true;
  }
  return false;
};

// GET /api/admin/sheet/week-overview?week_start=YYYY-MM-DD&tz_offset_minutes=
// Right-rail aggregates for the Shift Sheet.
app.get('/api/admin/sheet/week-overview', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start } = req.query;
  if (!week_start || !/^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    return res.status(400).json({ success: false, message: 'week_start required (YYYY-MM-DD)' });
  }
  const tzOffsetMinutes = parseInt(req.query.tz_offset_minutes, 10);
  const tzOffset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;

  try {
    // 1. Pull coverage_history_weeks setting (default 8).
    const { rows: settingRows } = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'coverage_history_weeks'`
    );
    const setN = settingRows.length > 0 ? parseInt(settingRows[0].value, 10) : NaN;
    const weeks = Number.isInteger(setN) && setN >= 2 && setN <= 52 ? setN : 8;

    // 2. Compute the history baseline.
    const baseline = await computeCoverageBaseline(week_start, weeks, tzOffset);

    // 3. Pull current week's cells.
    const { rows: cells } = await pool.query(
      `SELECT c.cell_id, c.user_id, c.day_of_week, c.display_text,
              c.parsed_start::text, c.parsed_end::text, c.parsed_segments,
              c.is_published, c.last_published_at, c.updated_at,
              u.department_id, u.name AS user_name,
              d.name AS department_name
         FROM schedule_sheet_cells c
         JOIN users u ON c.user_id = u.user_id
         LEFT JOIN departments d ON u.department_id = d.department_id
        WHERE c.week_start = $1::date`,
      [week_start]
    );

    // 4. Planned hours per (dept × DOW) from published cells.
    const plannedByDeptDow = new Map();
    for (const cell of cells) {
      if (!cell.is_published || !cell.department_id) continue;
      const segs = Array.isArray(cell.parsed_segments) && cell.parsed_segments.length > 0
        ? cell.parsed_segments
        : (cell.parsed_start && cell.parsed_end
            ? [{ start: cell.parsed_start, end: cell.parsed_end }]
            : []);
      let hours = 0;
      for (const s of segs) hours += minutesBetween(s.start, s.end) / 60;
      const key = `${cell.department_id}|${cell.day_of_week}`;
      plannedByDeptDow.set(key, (plannedByDeptDow.get(key) || 0) + hours);
    }

    // 5. Build dept_coverage list + overall coverage_score.
    const { rows: depts } = await pool.query(
      `SELECT department_id, name, color FROM departments ORDER BY name`
    );
    const dept_coverage = [];
    let totalPlanned = 0;
    let totalTarget  = 0;
    let anyLowSample    = false;
    let anyRegimeChange = false;
    for (const d of depts) {
      let dPlanned = 0;
      let dTarget  = 0;
      let dHasBaseline = false;
      for (let dow = 0; dow < 7; dow++) {
        const key = `${d.department_id}|${dow}`;
        const planned = plannedByDeptDow.get(key) || 0;
        const base = baseline.get(key);
        dPlanned += planned;
        if (base && base.target_hours > 0) {
          dTarget += base.target_hours;
          dHasBaseline = true;
          if (base.warning === 'low_sample')    anyLowSample    = true;
          if (base.warning === 'regime_change') anyRegimeChange = true;
        }
      }
      const pct = dTarget > 0 ? Math.round((dPlanned / dTarget) * 100) : null;
      dept_coverage.push({
        department_id: d.department_id,
        name:          d.name,
        color:         d.color,
        planned_hours: Math.round(dPlanned * 10) / 10,
        target_hours:  Math.round(dTarget  * 10) / 10,
        pct,
        has_baseline:  dHasBaseline,
      });
      totalPlanned += dPlanned;
      totalTarget  += dTarget;
    }
    const coverage_score = totalTarget > 0 ? Math.round((totalPlanned / totalTarget) * 100) : null;

    // 6. Open shifts — (dept × DOW) slots the baseline says need
    // coverage but no published cell does. "no one is filling the
    // time in" per GM Sprint-15.4 round-2 decision.
    const open_shifts = [];
    for (const d of depts) {
      for (let dow = 0; dow < 7; dow++) {
        const key = `${d.department_id}|${dow}`;
        const base = baseline.get(key);
        if (!base || base.target_hours <= 0) continue;
        const planned = plannedByDeptDow.get(key) || 0;
        if (planned === 0) {
          open_shifts.push({
            department_id:   d.department_id,
            department_name: d.name,
            day_of_week:     dow,
            target_hours:    Math.round(base.target_hours * 10) / 10,
          });
        }
      }
    }

    // 7. Conflicts — for v1 we surface multi-segment cells whose
    // own segments overlap each other (a GM-typo guard: "9-12 /
    // 11-3"). The unique (week_start, user_id, day_of_week)
    // constraint makes cross-cell same-user same-DOW overlap
    // structurally impossible, so other conflict rules are
    // deferred to a future sprint when the schema supports them.
    const conflicts = [];
    for (const cell of cells) {
      if (!cell.is_published) continue;
      if (cellHasSelfOverlap(cell.parsed_segments)) {
        conflicts.push({
          cell_id:         cell.cell_id,
          user_id:         cell.user_id,
          user_name:       cell.user_name,
          day_of_week:     cell.day_of_week,
          display_text:    cell.display_text,
          department_name: cell.department_name,
          kind:            'self_overlap',
        });
      }
    }

    // 8. Unpublished changes — cells whose latest edit happened
    // after the last publish. Brand-new cells (last_published_at
    // NULL) count too; cells freshly published count zero because
    // the publish handler sets last_published_at = NOW() and
    // updated_at = NOW() in the same UPDATE.
    const unpublished_changes_count = cells.filter(c => {
      if (!c.last_published_at) return true;
      return new Date(c.updated_at).getTime() > new Date(c.last_published_at).getTime();
    }).length;

    return res.json({
      success: true,
      week_start,
      coverage_score,
      dept_coverage,
      open_shifts,
      conflicts,
      unpublished_changes_count,
      dataset_warning: anyRegimeChange ? 'regime_change' : (anyLowSample ? 'low_sample' : null),
      meta: { history_weeks: weeks },
    });
  } catch (err) {
    console.error('[week-overview]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Sprint 15.5: Copy Previous Week ──────────────────────────────────────────
// POST /api/admin/sheet/copy-from-previous
// Body: { week_start, overwrite?: boolean }
// Bulk-inserts cells from (week_start - 7 days) into week_start as
// fresh drafts (is_published = FALSE). By default fills empty slots
// only; overwrite=true also stomps existing target cells.
app.post('/api/admin/sheet/copy-from-previous', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start, overwrite } = req.body || {};
  if (!week_start || !/^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    return res.status(400).json({ success: false, message: 'week_start required (YYYY-MM-DD)' });
  }
  const shouldOverwrite = overwrite === true;
  try {
    const { rows } = await pool.query(
      `WITH src AS (
         SELECT user_id, day_of_week, display_text,
                parsed_start, parsed_end, parsed_segments, highlight, notes
           FROM schedule_sheet_cells
          WHERE week_start = ($1::date - INTERVAL '7 days')::date
       ),
       ins AS (
         INSERT INTO schedule_sheet_cells
           (week_start, user_id, day_of_week, display_text,
            parsed_start, parsed_end, parsed_segments,
            highlight, notes, is_published, updated_at)
         SELECT $1::date, user_id, day_of_week, display_text,
                parsed_start, parsed_end, parsed_segments,
                highlight, notes, FALSE, NOW()
           FROM src
         ON CONFLICT (week_start, user_id, day_of_week) DO UPDATE
           SET display_text    = CASE WHEN $2::boolean THEN EXCLUDED.display_text    ELSE schedule_sheet_cells.display_text    END,
               parsed_start    = CASE WHEN $2::boolean THEN EXCLUDED.parsed_start    ELSE schedule_sheet_cells.parsed_start    END,
               parsed_end      = CASE WHEN $2::boolean THEN EXCLUDED.parsed_end      ELSE schedule_sheet_cells.parsed_end      END,
               parsed_segments = CASE WHEN $2::boolean THEN EXCLUDED.parsed_segments ELSE schedule_sheet_cells.parsed_segments END,
               highlight       = CASE WHEN $2::boolean THEN EXCLUDED.highlight       ELSE schedule_sheet_cells.highlight       END,
               notes           = CASE WHEN $2::boolean THEN EXCLUDED.notes           ELSE schedule_sheet_cells.notes           END,
               is_published    = CASE WHEN $2::boolean THEN FALSE                    ELSE schedule_sheet_cells.is_published    END,
               updated_at      = CASE WHEN $2::boolean THEN NOW()                    ELSE schedule_sheet_cells.updated_at      END
         RETURNING cell_id
       )
       SELECT COUNT(*)::int AS n FROM ins`,
      [week_start, shouldOverwrite]
    );
    return res.json({ success: true, copied: rows[0]?.n || 0, overwrite: shouldOverwrite });
  } catch (err) {
    console.error('[copy-from-previous]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Sprint 15.5: Auto-Fill ───────────────────────────────────────────────────
// For each (user_id × day_of_week), find the most-recent completed
// clock entry from the last N weeks (the coverage_history_weeks
// setting) and propose it as a shift suggestion. Returns suggestions
// as plain `display_text` strings — the same free-form syntax the
// parser already understands (e.g. "9a-5p").
//
// Preview (no DB writes):
//   POST /api/admin/sheet/auto-fill-preview?tz_offset_minutes=
//   Body: { week_start }
//   Returns: { suggestions: [{ user_id, day_of_week, display_text }] }
//
// Apply (bulk insert):
//   POST /api/admin/sheet/auto-fill-apply
//   Body: { week_start, suggestions: [...], overwrite?: boolean }
//   Returns: { applied: N }
const fmtTimeShort = (timeStr) => {
  // "07:00:00" → "7a"; "15:30:00" → "3:30p"
  const [hStr, mStr] = String(timeStr).split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  const period = h >= 12 ? 'p' : 'a';
  const h12 = h % 12 || 12;
  return m ? `${h12}:${String(m).padStart(2, '0')}${period}` : `${h12}${period}`;
};

app.post('/api/admin/sheet/auto-fill-preview', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start } = req.body || {};
  if (!week_start || !/^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    return res.status(400).json({ success: false, message: 'week_start required' });
  }
  const tzOffsetMinutes = parseInt(req.query.tz_offset_minutes, 10);
  const tzOffset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  try {
    const { rows: settingRows } = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'coverage_history_weeks'`
    );
    const setN = settingRows.length > 0 ? parseInt(settingRows[0].value, 10) : NaN;
    const weeks = Number.isInteger(setN) && setN >= 2 && setN <= 52 ? setN : 8;

    // Sprint 15.8: smarter algorithm. Pull *every* completed entry
    // in the lookback window, then per (user × DOW):
    //   1. Round each entry's start + end to the nearest 15 min.
    //   2. Tally the rounded (start, end) pairs.
    //   3. Pick the pair with the most occurrences (the *mode*).
    //   4. Ties broken by most recent.
    // This catches "she usually works 9-5 even though last week was
    // a one-off 11-7" — the most-common pattern dominates the
    // suggestion instead of the most-recent anomaly.
    const { rows } = await pool.query(
      `SELECT te.user_id,
              EXTRACT(ISODOW FROM (te.clock_in_time - INTERVAL '1 minute' * $3::int))::int - 1 AS day_of_week,
              (te.clock_in_time  - INTERVAL '1 minute' * $3::int)::time::text AS start_local,
              (te.clock_out_time - INTERVAL '1 minute' * $3::int)::time::text AS end_local,
              te.clock_in_time
         FROM time_entries te
         JOIN users u ON te.user_id = u.user_id
        WHERE te.clock_in_time   IS NOT NULL
          AND te.clock_out_time  IS NOT NULL
          AND te.clock_in_time >= ($1::date - (INTERVAL '7 days' * $2::int))::timestamptz
          AND te.clock_in_time <  $1::date::timestamptz
          AND u.deleted_at IS NULL
        ORDER BY te.user_id, day_of_week, te.clock_in_time DESC`,
      [week_start, weeks, tzOffset]
    );

    // Round HH:MM:SS to the nearest 15 minutes; returns "HH:MM".
    const roundTo15 = (timeStr) => {
      const [h, m] = String(timeStr).split(':').map(Number);
      const total = h * 60 + m;
      const rounded = Math.round(total / 15) * 15;
      const wrap = ((rounded % 1440) + 1440) % 1440;
      const rh = Math.floor(wrap / 60);
      const rm = wrap % 60;
      return `${String(rh).padStart(2, '0')}:${String(rm).padStart(2, '0')}`;
    };

    // Group: user|dow → Map(pairKey → { count, latest_in })
    const byUserDow = new Map();
    for (const r of rows) {
      const key = `${r.user_id}|${r.day_of_week}`;
      const startR = roundTo15(r.start_local);
      const endR   = roundTo15(r.end_local);
      const pairKey = `${startR}-${endR}`;
      let bucket = byUserDow.get(key);
      if (!bucket) { bucket = new Map(); byUserDow.set(key, bucket); }
      const entry = bucket.get(pairKey);
      if (!entry) {
        bucket.set(pairKey, { count: 1, start: startR, end: endR, latest_in: r.clock_in_time });
      } else {
        entry.count += 1;
        // SQL ORDER BY clock_in_time DESC means the first row we
        // see for a pair is already the most recent — leave it.
      }
    }

    // Pick the winning pair per (user × DOW): highest count, tie
    // broken by latest_in.
    const suggestions = [];
    for (const [key, bucket] of byUserDow) {
      const [user_id, dowStr] = key.split('|');
      let best = null;
      for (const v of bucket.values()) {
        if (!best
          || v.count > best.count
          || (v.count === best.count && v.latest_in > best.latest_in)) {
          best = v;
        }
      }
      if (best) {
        suggestions.push({
          user_id,
          day_of_week:  parseInt(dowStr, 10),
          display_text: `${fmtTimeShort(best.start + ':00')}-${fmtTimeShort(best.end + ':00')}`,
          confidence:   bucket.size === 1 ? 'high' : (best.count >= 3 ? 'high' : 'low'),
        });
      }
    }
    return res.json({ success: true, suggestions, meta: { history_weeks: weeks } });
  } catch (err) {
    console.error('[auto-fill-preview]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

app.post('/api/admin/sheet/auto-fill-apply', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start, suggestions, overwrite } = req.body || {};
  if (!week_start || !/^\d{4}-\d{2}-\d{2}$/.test(week_start)) {
    return res.status(400).json({ success: false, message: 'week_start required' });
  }
  if (!Array.isArray(suggestions) || suggestions.length === 0) {
    return res.json({ success: true, applied: 0 });
  }
  const shouldOverwrite = overwrite === true;
  try {
    let applied = 0;
    for (const s of suggestions) {
      if (!s.user_id || !Number.isInteger(s.day_of_week) || !s.display_text) continue;
      const parsed = parseShiftTimes(s.display_text) || {
        parsed_start: null, parsed_end: null, parsed_segments: null,
      };
      const segmentsJson = parsed.parsed_segments ? JSON.stringify(parsed.parsed_segments) : null;
      const { rowCount } = await pool.query(
        shouldOverwrite
          ? `INSERT INTO schedule_sheet_cells
               (week_start, user_id, day_of_week, display_text,
                parsed_start, parsed_end, parsed_segments, updated_at)
             VALUES ($1::date, $2, $3, $4, $5::time, $6::time, $7::jsonb, NOW())
             ON CONFLICT (week_start, user_id, day_of_week) DO UPDATE
               SET display_text    = EXCLUDED.display_text,
                   parsed_start    = EXCLUDED.parsed_start,
                   parsed_end      = EXCLUDED.parsed_end,
                   parsed_segments = EXCLUDED.parsed_segments,
                   updated_at      = NOW()`
          : `INSERT INTO schedule_sheet_cells
               (week_start, user_id, day_of_week, display_text,
                parsed_start, parsed_end, parsed_segments, updated_at)
             VALUES ($1::date, $2, $3, $4, $5::time, $6::time, $7::jsonb, NOW())
             ON CONFLICT (week_start, user_id, day_of_week) DO NOTHING`,
        [week_start, s.user_id, s.day_of_week, s.display_text,
         parsed.parsed_start, parsed.parsed_end, segmentsJson]
      );
      if (rowCount > 0) applied += 1;
    }
    return res.json({ success: true, applied });
  } catch (err) {
    console.error('[auto-fill-apply]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// PUT /api/admin/sheet/cell/highlight — toggle/set the highlight flag
// on a single cell. Body: { cell_id, highlight: boolean }.
app.put('/api/admin/sheet/cell/highlight', requireAuth, requireRole('admin'), async (req, res) => {
  const { cell_id, highlight } = req.body || {};
  if (!cell_id || typeof highlight !== 'boolean') {
    return res.status(400).json({ success: false, message: 'cell_id + highlight (bool) required' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE schedule_sheet_cells
         SET highlight = $1, updated_at = NOW()
       WHERE cell_id = $2::uuid
       RETURNING cell_id, week_start::text, user_id, day_of_week,
                 display_text, parsed_start::text, parsed_end::text,
                 parsed_segments, notes,
                 is_published, highlight, updated_at`,
      [highlight, cell_id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'cell not found' });
    }
    return res.json({ success: true, cell: rows[0] });
  } catch (err) {
    console.error('[sheet/highlight]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// DELETE /api/admin/sheet/cell?week_start=&user_id=&day_of_week=
app.delete('/api/admin/sheet/cell', requireAuth, requireRole('admin'), async (req, res) => {
  const { week_start, user_id, day_of_week } = req.query;
  if (!week_start || !user_id || day_of_week === undefined) {
    return res.status(400).json({ success: false, message: 'week_start, user_id, day_of_week required' });
  }
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM schedule_sheet_cells
       WHERE week_start = $1::date AND user_id = $2 AND day_of_week = $3::int`,
      [week_start, user_id, day_of_week]
    );
    return res.json({ success: true, deleted: rowCount });
  } catch (err) {
    console.error('[sheet/cell DELETE]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// ── Shifts board (employee-facing) ───────────────────────────────────────────

// Sprint 19.4: whose department scopes the schedule visibility rules?
// Staff are ALWAYS pinned to their own token identity — the old client-
// supplied ?userId= let any caller pick (or omit) the identity, and
// omitting it under 'department' visibility returned everyone's
// schedule. Admins may still pass ?userId= to preview another user's view.
const scopeUserId = (req) => ((req.auth.role === 'admin' || req.auth.role === 'dev') ? (req.query.userId || null) : req.auth.sub);

// GET /api/shifts/range?from=YYYY-MM-DD&to=YYYY-MM-DD[&userId=UUID]
// Sprint 10.1: range version of /api/shifts/daily for the staff
// Calendar's week view. Same visibility model — `schedule_visibility`
// = 'all' shows everyone's schedules, 'department' restricts to the
// requester's dept (when userId provided), 'none' returns empty.
app.get('/api/shifts/range', requireAuth, async (req, res) => {
  const { from, to } = req.query;
  const userId = scopeUserId(req);
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ success: false, message: 'from and to required (YYYY-MM-DD)' });
  }
  try {
    const { rows: sv } = await pool.query(
      "SELECT value FROM app_settings WHERE key = 'schedule_visibility'"
    );
    const visibility = sv[0]?.value || 'all';

    if (visibility === 'none') {
      return res.json({ success: true, schedules: [], visibility });
    }

    let query = `
      SELECT
        sc.schedule_id,
        sc.user_id,
        sc.scheduled_date::text,
        COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
        COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time,
        u.name           AS employee_name,
        u.department_id,
        d.name           AS department_name
      FROM schedules sc
      JOIN users u        ON sc.user_id       = u.user_id
      JOIN departments d  ON u.department_id  = d.department_id
      LEFT JOIN shifts sh ON sc.shift_id      = sh.shift_id
      WHERE sc.scheduled_date BETWEEN $1::date AND $2::date AND u.active = true`;
    const params = [from, to];

    if (visibility === 'department' && userId) {
      const { rows: ur } = await pool.query(
        'SELECT department_id FROM users WHERE user_id = $1', [userId]
      );
      if (ur.length && ur[0].department_id) {
        query += ' AND u.department_id = $3';
        params.push(ur[0].department_id);
      }
    }

    query += ' ORDER BY sc.scheduled_date, d.name, start_time';
    const { rows } = await pool.query(query, params);
    return res.json({ success: true, schedules: rows, visibility });
  } catch (err) {
    console.error('[shifts/range]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/shifts/daily', requireAuth, async (req, res) => {
  const { date } = req.query;
  const userId = scopeUserId(req);
  if (!date) return res.status(400).json({ success: false, message: 'date required' });
  try {
    const { rows: sv } = await pool.query(
      "SELECT value FROM app_settings WHERE key = 'schedule_visibility'"
    );
    const visibility = sv[0]?.value || 'all';

    if (visibility === 'none') {
      return res.json({ success: true, schedules: [], visibility });
    }

    let query = `
      SELECT
        sc.schedule_id,
        sc.user_id,
        sc.scheduled_date::text,
        COALESCE(sc.custom_start_time, sh.start_time)::text AS start_time,
        COALESCE(sc.custom_end_time,   sh.end_time)::text   AS end_time,
        u.name           AS employee_name,
        u.department_id,
        d.name           AS department_name
      FROM schedules sc
      JOIN users u        ON sc.user_id       = u.user_id
      JOIN departments d  ON u.department_id  = d.department_id
      LEFT JOIN shifts sh ON sc.shift_id      = sh.shift_id
      WHERE sc.scheduled_date = $1 AND u.active = true`;
    const params = [date];

    if (visibility === 'department' && userId) {
      const { rows: ur } = await pool.query(
        'SELECT department_id FROM users WHERE user_id = $1', [userId]
      );
      if (ur.length && ur[0].department_id) {
        query += ' AND u.department_id = $2';
        params.push(ur[0].department_id);
      }
    }

    query += ' ORDER BY d.name, start_time';
    const { rows } = await pool.query(query, params);
    return res.json({ success: true, schedules: rows, visibility });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── App settings ──────────────────────────────────────────────────────────────

// Sprint 8.7: unauthenticated config the login page needs to render
// itself correctly. Limited to UX-only flags — never anything that could
// help an attacker map the system. Add new keys explicitly here, don't
// dump the whole app_settings table.
app.get('/api/public-config', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('hide_abc_keyboard','enabled_login_methods','staff_login_layout','tenant_logo_dark_strategy','login_theme_mode','login_dark_from','login_dark_to')`
    );
    const out = {
      hide_abc_keyboard: false,
      // Sprint 9: default to all four methods enabled if the setting hasn't
      // been written yet. New tenants get the full menu out of the box.
      enabled_login_methods: ['phone', 'username', 'employee_code', 'birthday'],
      // Sprint 9.1.3: default to 'hardcode' so behavior matches prior
      // sprints. Admin can opt into 'fluid' for clamp()-based continuous
      // sizing if breakpoint behavior doesn't fit their hardware.
      staff_login_layout: 'hardcode',
      // Sprint 9.2: default to white-card backdrop — safest for colored
      // tenant logos. Dev can switch to invert or force-light per tenant
      // in the Dev Panel.
      tenant_logo_dark_strategy: 'card',
      // Sprint 27.6: the Inntrio login's light / dark. 'auto' = dark from `login_dark_from` until `login_dark_to` (device local time), light otherwise;
      // 'dark' / 'light' pin it. Dev sets it (Dev → Platform).
      login_theme_mode: 'auto',
      login_dark_from: '18:00',
      login_dark_to: '06:00',
    };
    rows.forEach(r => {
      if (r.key === 'hide_abc_keyboard') out.hide_abc_keyboard = r.value === 'true';
      if (r.key === 'enabled_login_methods') {
        out.enabled_login_methods = String(r.value || '').split(',').map(s => s.trim()).filter(Boolean);
      }
      if (r.key === 'staff_login_layout' && (r.value === 'fluid' || r.value === 'hardcode')) {
        out.staff_login_layout = r.value;
      }
      if (r.key === 'tenant_logo_dark_strategy' && ['card', 'invert', 'force-light'].includes(r.value)) {
        out.tenant_logo_dark_strategy = r.value;
      }
      if (r.key === 'login_theme_mode' && ['auto', 'dark', 'light'].includes(r.value)) out.login_theme_mode = r.value;
      if ((r.key === 'login_dark_from' || r.key === 'login_dark_to') && /^([01]\d|2[0-3]):[0-5]\d$/.test(String(r.value))) out[r.key] = r.value;
    });
    return res.json({ success: true, config: out });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/admin/settings', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT key, value FROM app_settings ORDER BY key');
    const settings = {};
    rows.forEach(r => { settings[r.key] = r.value; });
    return res.json({ success: true, settings });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Generic settings update — accepts any of the known keys with validation.
// Body shape is { key1: value1, key2: value2, ... } — single-key or batch
// updates both work.
app.put('/api/admin/settings', requireAuth, requireRole('admin'), async (req, res) => {
  const ALLOWED = {
    schedule_visibility:        v => ['all', 'department', 'none'].includes(v),
    overtime_threshold_hours:   v => /^\d+(\.\d+)?$/.test(String(v)) && parseFloat(v) > 0 && parseFloat(v) <= 168,
    on_time_tolerance_minutes:  v => /^\d+$/.test(String(v)) && parseInt(v, 10) >= 0 && parseInt(v, 10) <= 240,
    compare_baseline:           v => ['self', 'department', 'all'].includes(v),
    // Sprint 8.6: seconds before auto sign-out after a successful clock-in
    // or clock-out. 0 disables the feature; max 60 to avoid stale-session
    // territory. Read by /api/me/hours so staff Home page can pick it up
    // without an admin endpoint.
    auto_signout_seconds:       v => /^\d+$/.test(String(v)) && parseInt(v, 10) >= 0 && parseInt(v, 10) <= 60,
    // Sprint 9.1: replaces Sprint 8.7's block_system_keyboard (which
    // browsers ignored via password autofill). When 'true', the on-screen
    // ABC switcher + letters keyboard are hidden on the staff login page —
    // numeric keypad fills the available area with bigger buttons. The
    // system keyboard is unaffected (we can't reliably block it); admins
    // who want to fully ditch letters should *also* disable the username
    // login method in the staff_login_methods toggles so a system keyboard
    // can't reach a useful login.
    hide_abc_keyboard:          v => v === 'true' || v === 'false',
    // Sprint 9.1.3: choose how the staff login page handles sizing.
    //   'hardcode' — fixed breakpoints (current behavior), buttons step
    //                at each width threshold.
    //   'fluid'    — continuous via clamp() keyed off vh/vw, scales
    //                smoothly with both viewport dimensions at once.
    // 'hardcode' is default for predictability; admins on big monitors
    // or with weird aspect ratios can opt into 'fluid' from settings.
    staff_login_layout:         v => v === 'fluid' || v === 'hardcode',
    // Sprint 9.2: how tenant logos render in dark mode when the tenant
    // only provides a light-mode asset (e.g. a colored PNG).
    //   'card'        — wrap the logo in a white rounded backdrop (default)
    //   'invert'      — apply CSS filter: invert(1) hue-rotate(180deg)
    //                   (only safe for monochrome logos)
    //   'force-light' — keep the page in light theme for this tenant
    // Set via the Dev Panel; reachable from the bare /login/dev URL.
    tenant_logo_dark_strategy:  v => ['card', 'invert', 'force-light'].includes(v),
    // Sprint 27.6: the Inntrio login's light / dark (dev-only: the `login_` prefix is in the dev-write list below). mode 'auto' | 'dark' | 'light';
    // dark window 'HH:MM' (24 h, device local time) — dark from `login_dark_from` until `login_dark_to` (default 18:00 → 06:00, wraps midnight).
    login_theme_mode:           v => ['auto', 'dark', 'light'].includes(v),
    login_dark_from:            v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)),
    login_dark_to:              v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)),
    // Sprint 9.4: day of the week (0=Sun, 6=Sat) on which biweekly
    // pay periods reset. Used by the payroll-CSV/XLSX export to align
    // the "biweekly" range to the most recently completed 14-day pay
    // period, and by the OT computation to define the 7-day workweek
    // boundary.
    pay_period_start_day:       v => /^[0-6]$/.test(String(v)),
    // Sprint 9: which staff login methods are enabled for this tenant.
    // CSV of {phone,username,employee_code,birthday}. At least one must be
    // present. Used at login time to gate the identifier classifier and at
    // the staff login UI to hide irrelevant keypads.
    enabled_login_methods:      v => {
      const allowed = ['phone', 'username', 'employee_code', 'birthday'];
      const parts = String(v || '').split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length === 0) return false;
      return parts.every(p => allowed.includes(p));
    },
    // Sprint 14.1: hidden by default. When 'true', the Calendar
    // surface re-exposes a small "Legacy panel" button next to the
    // primary "Assign" pill so the admin can fall back to the
    // pre-Sprint-14 AssignPanel + AssignModal flow if the new
    // sheet doesn't fit their workflow.
    enable_legacy_assign_panel: v => v === 'true' || v === 'false',
    // Sprint 20.5: days to keep stored guest detail (contact, folio, masked card)
    // after the stay ends. 0 = keep forever; otherwise 7..3650. Default 90.
    guest_detail_retention_days: v => {
      if (!/^\d+$/.test(String(v))) return false;
      const n = parseInt(v, 10);
      return n === 0 || (n >= 7 && n <= 3650);
    },
    // Sprint 23.4: colours of the printed housekeeping sheets — JSON { dirty, departure, priority, inhouse }, each '#RRGGBB' or '' (no colour).
    // Written from the Dev view only; managers read it (GET) so their prints use it.
    hk_print_colors: v => {
      try {
        const o = JSON.parse(String(v)); const keys = ['dirty', 'departure', 'priority', 'progress', 'inhouse'];
        return !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k)) && keys.every(k => o[k] === undefined || o[k] === '' || /^#[0-9A-Fa-f]{6}$/.test(o[k]));
      } catch { return false; }
    },
    // Sprint 24.11: dev option — print a return-slips page (Cleaned / Serviced / DND) after each housekeeper's sheet. 'true' | 'false'.
    // Written from the Dev view only (the hk_ prefix is dev-write-only); everyone's prints read it.
    hk_print_slips: v => v === 'true' || v === 'false',
    // Sprint 28.4 / 28.6: dev option — also show the stay dates (check-in → check-out) on the printed sheets for rooms whose guest checks out TODAY ('true'); unset / 'false'
    // (the default since 28.6) = dates for staying (in-house) guests only. Written from the Dev view only (hk_ prefix); everyone's prints read it.
    hk_print_checkout_dates: v => v === 'true' || v === 'false',
    // Sprint 29.7: dev option — colour the WHOLE ROW of a room on the housekeepers' printed sheets ('true'); unset / 'false' (the default) = only the room-number cell is coloured.
    hk_print_row_colors: v => v === 'true' || v === 'false',
    // Sprint 29.7: dev option — list the housekeeper's rooms (pre-printed, with tick boxes) in the Cleaned column of the return slips. Unset / 'true' (the default, as before) = listed;
    // 'false' = the column has blank write-in lines instead. Only matters while hk_print_slips is on.
    hk_print_slip_rooms: v => v === 'true' || v === 'false',
    // Sprint 25.3: dev option — may managers / the front desk plan BY NAME (staff list)? Off (default) = they only plan with "No name". Dev always can. 'true' | 'false'.
    hk_plan_by_name: v => v === 'true' || v === 'false',
    // Sprint 28.10: may admins choose which View a department uses? Dev-only switch (access_ prefix is dev-write-only), off by default; read by the Departments routes.
    access_admin_sets_view: v => v === 'true' || v === 'false',
    // Sprint 29.4: which cards the front desk's Forecast page shows — a JSON list of card keys (server/frontdesk.js). Dev-only (forecast_ prefix).
    forecast_fd_cards: v => typeof v === 'string' && validFdCards(v),
    // Sprint 21.4: late-booking allowance for the Room Forecast's cleaning priority (days 2–14).
    // enabled: 'true'|'false'; scale: percent of the calibrated table (25..300, 100 = as calibrated);
    // min: minimum extra rooms for a room-type group with 4+ booked arrivals (0..10).
    forecast_allowance_enabled: v => v === 'true' || v === 'false',
    forecast_allowance_scale_pct: v => /^\d+$/.test(String(v)) && parseInt(v, 10) >= 25 && parseInt(v, 10) <= 300,
    forecast_allowance_min_extra: v => /^\d+$/.test(String(v)) && parseInt(v, 10) >= 0 && parseInt(v, 10) <= 10,
    // Sprint 15.0: weeks of historical data the coverage algorithm
    // (Sprint 15.4) considers when computing the per-(dept × DOW)
    // target hours. Stored as a string for app_settings compat;
    // validated as an integer in [2, 52]. Default 8 — set by the
    // client when missing rather than seeded here.
    coverage_history_weeks: v => {
      if (typeof v !== 'string') return false;
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 2 && n <= 52 && String(n) === v.trim();
    },
    // Sprint 16.1: idle-logout timer for the staff focused-action
    // screen. After login, if the staff member doesn't tap a clock
    // action within N seconds, they're auto-logged-out so the next
    // staff at a shared kiosk doesn't inherit their session.
    // Stored as a string per app_settings convention; validated as
    // an integer in [5, 120]. Default 15.
    staff_idle_logout_seconds: v => {
      if (typeof v !== 'string') return false;
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 5 && n <= 120 && String(n) === v.trim();
    },
    // Sprint 16.3 / 16.5: minutes past a "regular shift end"
    // before flagging on the AdminHome alert list. 16.5 simplified
    // the scheduled-end source from sheet/schedules lookup to a
    // flat `clock_in + regular_shift_hours` baseline, so this
    // threshold now means "minutes past clock_in + regular shift".
    // Default 120 (so a staff who clocked in at 9am on an 8h
    // shift flags at 7pm: 9 + 8 + 2 = 19:00).
    still_clocked_in_threshold_minutes: v => {
      if (typeof v !== 'string') return false;
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 0 && n <= 360 && String(n) === v.trim();
    },
    // Sprint 16.4: opt-in auto clock-out. When enabled, any open
    // entry whose user's scheduled_end was > grace_hours ago gets
    // auto-closed at the scheduled end time (not NOW — payroll
    // hours reflect the planned shift) with
    // system_generated = TRUE so the admin can spot + adjust.
    // Sprint 16.5: what a "regular shift" looks like in hours.
    // Drives both the still-clocked-in alert (clock_in + N hours
    // + threshold) and the auto-clock-out helper (clock_in + N +
    // grace). 8 by default matches the GM's typical shift.
    regular_shift_hours: v => {
      if (typeof v !== 'string') return false;
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 1 && n <= 24 && String(n) === v.trim();
    },
    auto_clock_out_enabled:    v => v === 'true' || v === 'false',
    auto_clock_out_grace_hours: v => {
      if (typeof v !== 'string') return false;
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 1 && n <= 24 && String(n) === v.trim();
    },
  };
  const updates = req.body || {};
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ success: false, message: 'No settings provided' });
  }
  // Sprint 9.1.1: be lenient on *unknown* keys — silently skip them rather
  // than bailing out of the whole batch. Without this, a client/server
  // version mismatch (e.g. browser still shipping the old
  // `block_system_keyboard` key from a stale build) makes every save fail
  // with "Unknown setting" and the user sees "settings won't save." Still
  // strict on known keys with invalid values — those reject the batch as
  // before because that signals a real bug or attack, not version drift.
  const writes = [];
  // Sprint 22.4: forecast / sync / guest-data settings live in the Dev area only.
  if (req.auth.role !== 'dev' && Object.keys(updates).some(k => /^(forecast_|sync_|hk_|login_|access_)/.test(k) || k === 'guest_detail_retention_days')) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  if (updates.login_dark_from !== undefined && updates.login_dark_from === updates.login_dark_to) {
    return res.status(400).json({ success: false, message: 'The dark window needs different start and end times' });
  }
  for (const [k, v] of Object.entries(updates)) {
    if (!(k in ALLOWED)) {
      console.warn(`[settings PUT] ignoring unknown key: ${k}`);
      continue;
    }
    if (!ALLOWED[k](v)) return res.status(400).json({ success: false, message: `Invalid value for ${k}` });
    writes.push([k, v]);
  }
  if (writes.length === 0) {
    return res.status(400).json({ success: false, message: 'No recognized settings in request' });
  }
  try {
    for (const [k, v] of writes) {
      await pool.query(
        `INSERT INTO app_settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [k, String(v)]
      );
    }
    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── HANDOFF NOTES (Sprint 10) ─────────────────────────────────────────────────
//
// One endpoint family backs the Calendar handoffs drawer's three
// views (per-shift threads, general department/all-staff handoffs,
// cross-day carryovers — 10.1+ surfaces the third). The data model is
// in database/migrations/011_handoff_notes.sql; this is the read/
// write layer over it.
//
// Visibility model: all authed users can read all notes (Snoqualmie
// is single-tenant; multi-tenant scoping would happen at the
// `tenant_id` column or DB level if we add it). Mutations are
// author-or-admin gated. Pin / resolve / read state arrive in 10.2;
// 10 only exposes body + carry_until on PATCH.

// GET /api/handoff-notes?from=YYYY-MM-DD&to=YYYY-MM-DD
//   [&scope=shift|department|all] [&schedule_id=UUID] [&department_id=INT]
//   [&carry=true]
//
// Returns notes whose for_date falls in [from, to] OR whose
// carry_until extends into that range. is_read is computed per
// requester via LEFT JOIN handoff_note_reads. Sorted with pinned
// notes first (NULLs last), then newest. Sprint 10.1 added the
// `carry=true` filter — restricts results to notes that are
// actively carrying (carry_until >= today). Drives the Cross-day
// tab in the HandoffsDrawer.
app.get('/api/handoff-notes', requireAuth, async (req, res) => {
  const { from, to, scope, schedule_id, department_id, carry } = req.query;
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ success: false, message: 'from and to required (YYYY-MM-DD)' });
  }

  // Visibility window: for_date in [from, to] OR (carrying AND
  // carry_until reaches into [from, to]). The second clause is what
  // makes 10.1's cross-day view work later — same query, no new
  // endpoint.
  // Sprint 10.4: admin tokens carry the username in req.auth.sub
  // (not a UUID — admin creds live in server/config/admins.json),
  // so we can't bind `sub` directly to a UUID-typed read-state
  // join. For admin: skip the read-state join (admin doesn't track
  // unread state) and emit is_read=TRUE for every row instead.
  // For staff: bind their UUID and compute is_read normally.
  const isAdminReader = (req.auth.type === 'admin' || req.auth.type === 'dev');
  const conditions = [
    `( (n.for_date BETWEEN $1::date AND $2::date)
      OR (n.carry_until IS NOT NULL AND n.carry_until >= $1::date AND n.for_date <= $2::date) )`,
  ];
  const params = [from, to];
  if (!isAdminReader) params.push(req.auth.sub);

  if (scope) {
    if (!['shift', 'department', 'all'].includes(scope)) {
      return res.status(400).json({ success: false, message: 'scope must be shift|department|all' });
    }
    params.push(scope);
    conditions.push(`n.scope = $${params.length}`);
  }
  if (schedule_id) {
    params.push(schedule_id);
    conditions.push(`n.schedule_id = $${params.length}::uuid`);
  }
  if (department_id) {
    params.push(parseInt(department_id, 10));
    conditions.push(`n.department_id = $${params.length}::int`);
  }
  if (carry === 'true') {
    // Sprint 10.1: "actively carrying right now." Note must have a
    // carry_until that hasn't passed yet. for_date can be earlier
    // than today (the note originated earlier and is rolling forward).
    conditions.push(`n.carry_until IS NOT NULL AND n.carry_until >= CURRENT_DATE`);
  }

  // Sprint 10.4: LEFT JOIN users (not JOIN) — admin-authored notes
  // have author_user_id IS NULL; the LEFT JOIN preserves the row
  // and we fall back to `author_label` (and a final "Unknown"
  // safety net) for the displayed name. The read-state join is
  // skipped for admin and `is_read` short-circuits to TRUE.
  const readJoinSql = isAdminReader
    ? ''
    : `LEFT JOIN handoff_note_reads r ON r.note_id = n.note_id AND r.user_id = $3::uuid`;
  const isReadExpr = isAdminReader
    ? `TRUE AS is_read`
    : `(r.note_id IS NOT NULL) AS is_read`;

  try {
    const { rows } = await pool.query(
      `SELECT
         n.note_id, n.body, n.scope,
         n.schedule_id, n.department_id,
         -- Sprint 11.1: explicit ::text casts so the client gets
         -- YYYY-MM-DD strings, not the JS-Date round-trip that
         -- bakes a timezone into the JSON (e.g. 2026-05-20T07:00:00Z).
         -- Without this, n.for_date === forDate comparisons in the
         -- drawer general/all filters silently miss every row.
         -- (Note: no backticks in this comment — they would close the
         -- enclosing JS template literal early. Fixed in Sprint 11.1.1.)
         n.for_date::text   AS for_date,
         n.carry_until::text AS carry_until,
         n.pinned_at, n.resolved_at,
         n.created_at, n.updated_at,
         n.author_user_id,
         COALESCE(u.name, n.author_label, 'Unknown') AS author_name,
         d.name AS department_name,
         s.scheduled_date::text  AS schedule_date,
         sh.start_time     AS shift_start,
         sh.end_time       AS shift_end,
         su.name           AS schedule_user_name,
         ${isReadExpr}
       FROM handoff_notes n
       LEFT JOIN users u ON n.author_user_id = u.user_id
       LEFT JOIN departments d ON n.department_id = d.department_id
       LEFT JOIN schedules s   ON n.schedule_id = s.schedule_id
       LEFT JOIN shifts sh     ON s.shift_id = sh.shift_id
       LEFT JOIN users su      ON s.user_id = su.user_id
       ${readJoinSql}
       WHERE ${conditions.join(' AND ')}
       ORDER BY n.pinned_at DESC NULLS LAST, n.created_at DESC`,
      params
    );
    return res.json({ success: true, notes: rows });
  } catch (err) {
    console.error('[handoff-notes:GET]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// POST /api/handoff-notes
//   body: { body, scope, schedule_id?, department_id?, for_date?, carry_until? }
// For scope='shift', for_date is denormalized from the schedule on
// insert; for the other two scopes it's required from the caller.
app.post('/api/handoff-notes', requireAuth, async (req, res) => {
  const { body, scope, schedule_id, department_id, for_date, carry_until } = req.body || {};

  if (!body || !String(body).trim()) {
    return res.status(400).json({ success: false, message: 'body required' });
  }
  if (!['shift', 'department', 'all'].includes(scope)) {
    return res.status(400).json({ success: false, message: 'scope must be shift|department|all' });
  }

  let resolvedDate = for_date;
  if (scope === 'shift') {
    if (!schedule_id) {
      return res.status(400).json({ success: false, message: 'shift scope requires schedule_id' });
    }
    const { rows: srows } = await pool.query(
      `SELECT scheduled_date FROM schedules WHERE schedule_id = $1`,
      [schedule_id]
    );
    if (!srows.length) {
      return res.status(404).json({ success: false, message: 'schedule not found' });
    }
    // ISO-format the date so the CHECK doesn't get tripped by timezone drift.
    resolvedDate = srows[0].scheduled_date.toISOString().split('T')[0];
  } else if (scope === 'department') {
    if (!department_id) {
      return res.status(400).json({ success: false, message: 'department scope requires department_id' });
    }
    if (!for_date || !/^\d{4}-\d{2}-\d{2}$/.test(for_date)) {
      return res.status(400).json({ success: false, message: 'for_date required (YYYY-MM-DD)' });
    }
  } else { // 'all'
    if (!for_date || !/^\d{4}-\d{2}-\d{2}$/.test(for_date)) {
      return res.status(400).json({ success: false, message: 'for_date required (YYYY-MM-DD)' });
    }
  }

  if (carry_until && !/^\d{4}-\d{2}-\d{2}$/.test(carry_until)) {
    return res.status(400).json({ success: false, message: 'carry_until must be YYYY-MM-DD' });
  }

  // Sprint 10.4: admin author has no row in `users` (creds live in
  // server/config/admins.json), so we can't FK to user_id. Store
  // author_user_id=NULL + author_label = the admin's display name,
  // matching the audit_logs pattern from Sprint 5.
  const isAdmin = (req.auth.type === 'admin' || req.auth.type === 'dev');
  const authorUserId = isAdmin ? null : req.auth.sub;
  const authorLabel  = isAdmin ? (req.auth.name || req.auth.sub || 'Admin') : null;

  try {
    const { rows } = await pool.query(
      `INSERT INTO handoff_notes
         (author_user_id, author_label, body, scope, schedule_id, department_id, for_date, carry_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING note_id`,
      [
        authorUserId,
        authorLabel,
        String(body).trim(),
        scope,
        scope === 'shift'      ? schedule_id   : null,
        scope === 'department' ? parseInt(department_id, 10) : null,
        resolvedDate,
        carry_until || null,
      ]
    );
    return res.json({ success: true, note_id: rows[0].note_id });
  } catch (err) {
    console.error('[handoff-notes:POST]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// PATCH /api/handoff-notes/:id  (author or admin only)
//   body: { body?, carry_until?, pinned?, resolved? }
//
// 10 exposed body + carry_until. 10.2 added pinned + resolved. Both
// new fields are *admin-only* even when the requester is the author —
// pinning your own note to the top defeats the moderation purpose, and
// staff resolving their own note before an admin reviews it would let
// problems disappear from the queue.
app.patch('/api/handoff-notes/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { body, carry_until, pinned, resolved } = req.body || {};

  const { rows: own } = await pool.query(
    `SELECT author_user_id FROM handoff_notes WHERE note_id = $1`,
    [id]
  );
  if (!own.length) return res.status(404).json({ success: false, message: 'note not found' });

  const isAuthor = own[0].author_user_id === req.auth.sub;
  const isAdmin  = (req.auth.role === 'admin' || req.auth.role === 'dev');
  if (!isAuthor && !isAdmin) {
    return res.status(403).json({ success: false, message: 'forbidden' });
  }
  if ((pinned !== undefined || resolved !== undefined) && !isAdmin) {
    return res.status(403).json({ success: false, message: 'pin/resolve is admin-only' });
  }

  const sets = [];
  const params = [];
  if (typeof body === 'string') {
    if (!body.trim()) return res.status(400).json({ success: false, message: 'body cannot be empty' });
    params.push(body.trim());
    sets.push(`body = $${params.length}`);
  }
  if (carry_until !== undefined) {
    if (carry_until === null || carry_until === '') {
      sets.push(`carry_until = NULL`);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(carry_until)) {
      params.push(carry_until);
      sets.push(`carry_until = $${params.length}::date`);
    } else {
      return res.status(400).json({ success: false, message: 'carry_until must be YYYY-MM-DD or null' });
    }
  }
  // 10.2: pinned / resolved map to *_at timestamps. Sending `true`
  // stamps NOW(); `false` clears the timestamp. NULL is equivalent
  // to not sending the key at all (no-op).
  if (pinned === true)  sets.push(`pinned_at = NOW()`);
  if (pinned === false) sets.push(`pinned_at = NULL`);
  if (resolved === true)  sets.push(`resolved_at = NOW()`);
  if (resolved === false) sets.push(`resolved_at = NULL`);

  if (sets.length === 0) {
    return res.status(400).json({ success: false, message: 'nothing to update' });
  }

  params.push(id);
  try {
    await pool.query(
      `UPDATE handoff_notes SET ${sets.join(', ')} WHERE note_id = $${params.length}`,
      params
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('[handoff-notes:PATCH]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// POST /api/handoff-notes/mark-read
//   body: { note_ids: [UUID, ...] }
//
// Sprint 10.2: bulk mark a set of notes as read by the current
// user. Idempotent via composite-PK ON CONFLICT DO NOTHING — calling
// twice with the same IDs is a no-op. Returns the inserted count
// (so the client can confirm progress without re-fetching the list).
app.post('/api/handoff-notes/mark-read', requireAuth, async (req, res) => {
  const { note_ids } = req.body || {};
  if (!Array.isArray(note_ids) || note_ids.length === 0) {
    return res.status(400).json({ success: false, message: 'note_ids array required' });
  }
  // Soft cap so a runaway client can't blow up the query.
  if (note_ids.length > 1000) {
    return res.status(400).json({ success: false, message: 'too many note_ids (max 1000)' });
  }
  // Sprint 10.4: admin has no users row → can't FK into
  // handoff_note_reads. Return success with marked=0 instead of
  // crashing — the drawer treats admin as already-read for every
  // row (see GET /handoff-notes), so this is consistent.
  if ((req.auth.type === 'admin' || req.auth.type === 'dev')) {
    return res.json({ success: true, marked: 0 });
  }
  try {
    // unnest() expands the array into rows; INSERT … SELECT skips
    // any IDs the user already marked read.
    const { rowCount } = await pool.query(
      `INSERT INTO handoff_note_reads (note_id, user_id)
       SELECT id::uuid, $2::uuid
       FROM unnest($1::uuid[]) AS id
       ON CONFLICT (note_id, user_id) DO NOTHING`,
      [note_ids, req.auth.sub]
    );
    return res.json({ success: true, marked: rowCount });
  } catch (err) {
    console.error('[handoff-notes/mark-read]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// GET /api/handoff-notes/unread-count
//
// Sprint 10.2: drives the Sidebar's Calendar-nav dot. Counts notes
// the current user hasn't marked read, whose visibility window
// reaches today or tomorrow (so the badge means "there's something
// timely that wants my attention," not "there's any unread note
// anywhere in history"). Resolved notes don't count.
app.get('/api/handoff-notes/unread-count', requireAuth, async (req, res) => {
  // Sprint 10.4: admin has no users row to track reads against, so
  // there's nothing to count. Return 0 — the sidebar dot stays
  // hidden for admin viewers, which is the right HCI: admins are
  // *moderators* of handoffs, not the audience.
  if ((req.auth.type === 'admin' || req.auth.type === 'dev')) {
    return res.json({ success: true, count: 0 });
  }
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM handoff_notes n
       LEFT JOIN handoff_note_reads r
         ON r.note_id = n.note_id AND r.user_id = $1::uuid
       WHERE r.note_id IS NULL
         AND n.resolved_at IS NULL
         AND ( (n.for_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '1 day')
            OR (n.carry_until IS NOT NULL AND n.carry_until >= CURRENT_DATE) )`,
      [req.auth.sub]
    );
    return res.json({ success: true, count: rows[0]?.count || 0 });
  } catch (err) {
    console.error('[handoff-notes/unread-count]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/handoff-notes/counts?from=YYYY-MM-DD&to=YYYY-MM-DD
//   [&department_id=INT]
//
// Sprint 10.1: per-day count aggregation used by Week-view shift
// cells to render `💬 N` badges. One round-trip instead of one
// query per cell. Counts a note for *every* date in [for_date,
// COALESCE(carry_until, for_date)] that falls inside the requested
// window — so a carrying note correctly shows on each day it's
// visible, not only its origin date.
//
// Returns { success, counts: { 'YYYY-MM-DD': { total, unread } } }.
// Days with zero notes are omitted (client treats missing keys as
// {total:0, unread:0}).
app.get('/api/handoff-notes/counts', requireAuth, async (req, res) => {
  const { from, to, department_id } = req.query;
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ success: false, message: 'from and to required (YYYY-MM-DD)' });
  }

  // Sprint 10.4: admin has no users row for read tracking. Drop the
  // reads LEFT JOIN entirely and report unread=0 for admin
  // requests (consistent with admin treatment in the GET /handoff-
  // notes and /unread-count endpoints — admin is moderator, not
  // audience).
  const isAdminReader = (req.auth.type === 'admin' || req.auth.type === 'dev');
  const params = [from, to];
  if (!isAdminReader) params.push(req.auth.sub);
  let deptFilter = '';
  if (department_id) {
    params.push(parseInt(department_id, 10));
    deptFilter = `AND (n.department_id = $${params.length}::int OR n.scope = 'all')`;
  }

  const readJoinSql = isAdminReader
    ? ''
    : `LEFT JOIN handoff_note_reads r ON r.note_id = n.note_id AND r.user_id = $3::uuid`;
  const unreadExpr = isAdminReader
    ? `0`
    : `COUNT(n.note_id) FILTER (WHERE r.note_id IS NULL)`;

  try {
    // generate_series spans every day in the window; cross-join to
    // handoff_notes and keep matches where the day falls inside the
    // note's [for_date, COALESCE(carry_until, for_date)] range.
    // Unread = no row in handoff_note_reads for the requester (or
    // hardcoded 0 for admin).
    const { rows } = await pool.query(
      `WITH days AS (
         SELECT generate_series($1::date, $2::date, INTERVAL '1 day')::date AS d
       )
       SELECT
         to_char(days.d, 'YYYY-MM-DD')         AS date,
         COUNT(n.note_id)                      AS total,
         ${unreadExpr}                          AS unread
       FROM days
       LEFT JOIN handoff_notes n
         ON days.d BETWEEN n.for_date AND COALESCE(n.carry_until, n.for_date)
         ${deptFilter}
       ${readJoinSql}
       GROUP BY days.d
       HAVING COUNT(n.note_id) > 0
       ORDER BY days.d`,
      params
    );

    const counts = {};
    rows.forEach(r => {
      counts[r.date] = { total: Number(r.total), unread: Number(r.unread) };
    });
    return res.json({ success: true, counts });
  } catch (err) {
    console.error('[handoff-notes/counts]', err);
    return res.status(500).json({ success: false, message: 'Server error', detail: err.message });
  }
});

// DELETE /api/handoff-notes/:id  (author or admin only)
app.delete('/api/handoff-notes/:id', requireAuth, async (req, res) => {
  const { id } = req.params;

  const { rows: own } = await pool.query(
    `SELECT author_user_id FROM handoff_notes WHERE note_id = $1`,
    [id]
  );
  if (!own.length) return res.status(404).json({ success: false, message: 'note not found' });

  const isAuthor = own[0].author_user_id === req.auth.sub;
  const isAdmin  = (req.auth.role === 'admin' || req.auth.role === 'dev');
  if (!isAuthor && !isAdmin) {
    return res.status(403).json({ success: false, message: 'forbidden' });
  }

  try {
    await pool.query(`DELETE FROM handoff_notes WHERE note_id = $1`, [id]);
    return res.json({ success: true });
  } catch (err) {
    console.error('[handoff-notes:DELETE]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Sprint 17: Front Desk forecast (Agilysys rGuest Stay) ─────────────────────
// All routes admin-only. Orchestration in server/forecast/runScrape.js;
// pure compute in server/forecast/compute.js; rGuest API client in
// server/agilysys/client.js. Manual-run only for v1 — cron deferred.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/admin/forecast/scrape — manual scrape trigger.
// Body: { forecastDate?: 'YYYY-MM-DD' }. Defaults to today PT.
// Returns the inserted (or dedup-reused) forecast_snapshot row.
app.post('/api/admin/forecast/scrape', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { forecastDate } = req.body || {};
    // Admin triggers have triggered_by=NULL (admins aren't in the
    // users table). The 'manual' source distinguishes them from
    // future cron runs.
    const snapshot = await runForecastScrape({
      pool,
      source:      'manual',
      triggeredBy: null,
      forecastDate,
    });
    // Sprint 20.2: the list scrape is done (fast). Kick off the deep
    // per-reservation fetch in the BACKGROUND and return immediately; the
    // UI polls GET /api/admin/forecast/jobs/latest for progress. Skipped
    // with { details: false } or when the snapshot has no reservations.
    let detailJob = null;
    const wantDetails = !(req.body && req.body.details === false);
    const resList = snapshot && snapshot.payload && snapshot.payload.reservations;
    if (wantDetails && Array.isArray(resList) && resList.length) {
      try {
        const out = await startDetailJob({
          pool, snapshotId: snapshot.snapshot_id,
          // Sprint 21.5: the list now reaches ~12 months; guest details are only deep-fetched near term.
          reservations: withinDetailWindow(resList, snapshot.payload.forecastDate, snapshot.payload.detailWindowDays),
          force: !!(req.body && req.body.forceDetails),
        });
        detailJob = { started: out.started, reused: out.reused, job: out.job };
      } catch (jobErr) {
        // The list scrape succeeded — never fail it because the job couldn't start.
        console.error('[forecast:scrape] detail job failed to start:', jobErr && jobErr.message);
        detailJob = { started: false, error: String(jobErr && jobErr.message).slice(0, 200) };
      }
    }
    return res.json({ success: true, snapshot, detailJob });
  } catch (err) {
    console.error('[forecast:scrape]', err);
    return res.status(500).json({ success: false, message: err.message || 'Scrape failed' });
  }
});

// GET /api/admin/forecast/snapshots?limit=20&offset=0&date=YYYY-MM-DD
// Lean list (no full payload — just KPIs + meta).
app.get('/api/admin/forecast/snapshots', requireAuth, requireRole('dev'), async (req, res) => {
  const limit  = Math.min(Number(req.query.limit)  || 20, 200);
  const offset = Math.max(Number(req.query.offset) || 0,  0);
  const date   = req.query.date || null;
  try {
    const params = [limit, offset];
    let where = '';
    if (date) { where = `WHERE forecast_date = $3`; params.push(date); }
    const { rows } = await pool.query(
      `SELECT snapshot_id, scraped_at, forecast_date, source, triggered_by,
              status, records_processed, error_message,
              payload->'kpis'          AS kpis,
              payload->'scraperOutput' AS scraper_output
         FROM forecast_snapshot
         ${where}
         ORDER BY scraped_at DESC
         LIMIT $1 OFFSET $2`,
      params,
    );
    return res.json({ success: true, snapshots: rows });
  } catch (err) {
    console.error('[forecast:list]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/forecast/snapshots/latest?date=YYYY-MM-DD
// Most recent successful snapshot (full payload + logs). Defaults
// to "today PT".
app.get('/api/admin/forecast/snapshots/latest', requireAuth, requireRole('admin'), async (req, res) => {
  const date = req.query.date || null;
  try {
    const params = [];
    let dateWhere = '';
    if (date) { dateWhere = `AND forecast_date = $1`; params.push(date); }
    const { rows } = await pool.query(
      `SELECT * FROM forecast_snapshot
        WHERE status = 'success' ${dateWhere}
        ORDER BY scraped_at DESC LIMIT 1`,
      params,
    );
    if (!rows.length) return res.json({ success: true, snapshot: null });
    return res.json({ success: true, snapshot: rows[0] });
  } catch (err) {
    console.error('[forecast:latest]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/forecast/snapshots/:id — full snapshot + logs.
app.get('/api/admin/forecast/snapshots/:id', requireAuth, requireRole('dev'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: 'bad snapshot id' });
  try {
    const { rows } = await pool.query(
      `SELECT * FROM forecast_snapshot WHERE snapshot_id = $1`, [id],
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'snapshot not found' });
    return res.json({ success: true, snapshot: rows[0] });
  } catch (err) {
    console.error('[forecast:get]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// DELETE /api/admin/forecast/snapshots/:id — hard delete.
// Backs the admin "free up space" affordance in the history view.
app.delete('/api/admin/forecast/snapshots/:id', requireAuth, requireRole('dev'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: 'bad snapshot id' });
  try {
    const r = await pool.query(`DELETE FROM forecast_snapshot WHERE snapshot_id = $1`, [id]);
    if (!r.rowCount) return res.status(404).json({ success: false, message: 'snapshot not found' });
    return res.json({ success: true });
  } catch (err) {
    console.error('[forecast:delete]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/forecast/config — read singleton config.
app.get('/api/admin/forecast/config', requireAuth, requireRole('dev'), async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM forecast_config WHERE config_id = 1`);
    if (!rows.length) return res.status(500).json({ success: false, message: 'config missing — migration not run?' });
    return res.json({ success: true, config: rows[0] });
  } catch (err) {
    console.error('[forecast:config:get]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// PUT /api/admin/forecast/config — update config knobs.
// Only allow editing: productivity_target, avg_min_per_clean,
// dedup_window_minutes. cron_schedules + cron_timezone are dormant
// in v1 (cron deferred — decision §2.2.3 in part4.md).
app.put('/api/admin/forecast/config', requireAuth, requireRole('dev'), async (req, res) => {
  const body = req.body || {};
  const fields = [];
  const values = [];
  if (body.productivity_target != null) {
    const v = Number(body.productivity_target);
    if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ success: false, message: 'productivity_target must be > 0' });
    fields.push(`productivity_target = $${values.push(v)}`);
  }
  if (body.avg_min_per_clean != null) {
    if (typeof body.avg_min_per_clean !== 'object' || Array.isArray(body.avg_min_per_clean)) {
      return res.status(400).json({ success: false, message: 'avg_min_per_clean must be an object' });
    }
    fields.push(`avg_min_per_clean = $${values.push(JSON.stringify(body.avg_min_per_clean))}::jsonb`);
  }
  if (body.dedup_window_minutes != null) {
    const v = Number(body.dedup_window_minutes);
    if (!Number.isInteger(v) || v < 0) return res.status(400).json({ success: false, message: 'dedup_window_minutes must be >= 0 integer' });
    fields.push(`dedup_window_minutes = $${values.push(v)}`);
  }
  if (!fields.length) return res.status(400).json({ success: false, message: 'no editable fields supplied' });
  fields.push(`updated_at = NOW()`);
  // updated_by intentionally not set — admins aren't in users.
  try {
    const { rows } = await pool.query(
      `UPDATE forecast_config SET ${fields.join(', ')} WHERE config_id = 1 RETURNING *`,
      values,
    );
    return res.json({ success: true, config: rows[0] });
  } catch (err) {
    console.error('[forecast:config:put]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/forecast/mapping — full mapping list.
// Sorted by base_code so admin can scan related codes together.
// Includes a `needs_review` flag for rows where base_code IS NULL
// (unknown prefix — admin should categorize).
app.get('/api/admin/forecast/mapping', requireAuth, requireRole('dev'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT type_code, type_name, base_code, base_label,
              sub_suffix, sub_label, admin_override,
              (base_code IS NULL) AS needs_review,
              first_seen_at, updated_at
         FROM room_type_mapping
         ORDER BY (base_code IS NULL) DESC, base_code NULLS LAST, sub_suffix, type_code`,
    );
    return res.json({ success: true, mapping: rows });
  } catch (err) {
    console.error('[forecast:mapping:list]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// PUT /api/admin/forecast/mapping/:code — override or unpin a mapping.
// Body: { base_code?, base_label?, sub_suffix?, sub_label?, admin_override? }
app.put('/api/admin/forecast/mapping/:code', requireAuth, requireRole('dev'), async (req, res) => {
  const { code } = req.params;
  if (!code || code.length > 20) return res.status(400).json({ success: false, message: 'bad code' });
  const body = req.body || {};
  const fields = [];
  const values = [];
  for (const col of ['base_code', 'base_label', 'sub_suffix', 'sub_label']) {
    if (body[col] !== undefined) fields.push(`${col} = $${values.push(body[col])}`);
  }
  if (body.admin_override !== undefined) {
    fields.push(`admin_override = $${values.push(!!body.admin_override)}`);
  }
  if (!fields.length) return res.status(400).json({ success: false, message: 'no fields supplied' });
  fields.push(`updated_at = NOW()`);
  values.push(code);
  try {
    const { rows } = await pool.query(
      `UPDATE room_type_mapping SET ${fields.join(', ')} WHERE type_code = $${values.length} RETURNING *`,
      values,
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'mapping not found' });
    return res.json({ success: true, mapping: rows[0] });
  } catch (err) {
    console.error('[forecast:mapping:put]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Sprint 18.7 → 20.2: per-reservation detail (STORED, not live) ────────────
// Sprint 20.2 flipped this from "call rGuest when a card is tapped" to
// "read what the background job already stored". The response keeps the
// Sprint 18.7 keys (reservation, profile, comments, balances, stayHistory,
// accountDetails, paymentInstruments, serviceRequests) so the existing UI
// keeps working, and adds the new sections + `summary` + `meta`
// (fetchedAt / remoteState / per-section status) for the redesign.

const detailPayload = (row, source) => ({
  detail:  row.detail || {},
  summary: row.summary || {},
  meta: {
    source,                                   // 'stored' | 'live'
    fetchedAt:   row.fetched_at,
    remoteState: row.remote_state,            // 'ok' | 'gone'
    sections:    row.sections || {},
    lastError:   row.last_error || null,
    attempts:    row.attempts,
  },
});

async function latestListItem(reservationId) {
  // Sprint 22.4: prefer the live mirror payload (the last stored snapshot can be days old once auto-sync is on)
  try {
    if (syncEngine.isMirrorReady()) { const cur = await getMirrorPayload(); const hit = (cur.payload.reservations || []).find(r => r.id === reservationId); if (hit) return hit; }
  } catch { /* fall back to the snapshot below */ }
  const { rows } = await pool.query(
    `SELECT payload FROM forecast_snapshot WHERE status = 'success' ORDER BY scraped_at DESC LIMIT 1`);
  const list = rows[0] && rows[0].payload && rows[0].payload.reservations;
  return Array.isArray(list) ? (list.find(r => r && r.id === reservationId) || null) : null;
}

// GET /api/admin/reservations/:id/detail
app.get('/api/admin/reservations/:id/detail', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ success: false, message: 'bad reservation id' });
  }
  try {
    let { rows } = await pool.query('SELECT * FROM reservation_detail WHERE reservation_id = $1', [id]);
    let source = 'stored';
    if (!rows.length) {
      // Not stored yet (job still running, or outside the snapshot) — fetch
      // once live and store, so the card still works.
      const state = await refreshOne({ pool, reservationId: id, listItem: await latestListItem(id), createClient: () => getSharedAgilysys() });
      ({ rows } = await pool.query('SELECT * FROM reservation_detail WHERE reservation_id = $1', [id]));
      if (!rows.length) {
        return res.status(404).json({ success: false, message: state === 'gone' ? 'Reservation no longer exists in rGuest.' : 'No detail available.' });
      }
      source = 'live';
    }
    return res.json({ success: true, ...detailPayload(rows[0], source) });
  } catch (err) {
    console.error('[reservation:detail]', err);
    return res.status(500).json({ success: false, message: err.message || 'Could not load reservation detail' });
  }
});

// GET /api/admin/reservations/:id/extras — DEV only (Sprint 26.2): the reservation's rGuest audit log, the folio's authorization & payment history and the
// comments (reservation + guest profile). Read from the stored deep fetch — never calls rGuest. Filled in by the next refresh for older rows.
const { buildExtras } = require('./forecast/extras');
app.get('/api/admin/reservations/:id/extras', requireAuth, requireRole('dev'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: 'bad reservation id' });
  try {
    const { rows } = await pool.query('SELECT detail, sections, fetched_at, remote_state FROM reservation_detail WHERE reservation_id = $1', [id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'No saved details for this reservation yet.' });
    return res.json({ success: true, extras: buildExtras(rows[0].detail, rows[0].sections), fetchedAt: rows[0].fetched_at, remoteState: rows[0].remote_state });
  } catch (err) { console.error('[reservation:extras]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// POST /api/admin/reservations/:id/refresh — live re-fetch of ONE reservation.
// Failure-tolerant: if rGuest 404s the stored data is kept and flagged 'gone';
// if the call fails entirely the stored row is returned with the error.
app.post('/api/admin/reservations/:id/refresh', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ success: false, message: 'bad reservation id' });
  }
  let refreshError = null;
  try {
    await refreshOne({ pool, reservationId: id, listItem: await latestListItem(id), createClient: () => getSharedAgilysys() });
  } catch (err) {
    refreshError = err.message || 'Refresh failed';
    console.error('[reservation:refresh]', id, refreshError);
  }
  const { rows } = await pool.query('SELECT * FROM reservation_detail WHERE reservation_id = $1', [id]);
  if (!rows.length) {
    return res.status(refreshError ? 502 : 404).json({ success: false, message: refreshError || 'No detail available.' });
  }
  return res.json({ success: true, refreshError, ...detailPayload(rows[0], refreshError ? 'stored' : 'live') });
});

// GET /api/admin/reservations/summaries — compact card data for every
// reservation in the latest successful snapshot, in ONE query (the cards
// render from this; no per-card requests).
app.get('/api/admin/reservations/summaries', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    let ids;
    if (typeof req.query.ids === 'string' && req.query.ids.trim()) {
      // Sprint 20.4: the page asks only for the rows it is showing (≤ 100) —
      // a full-snapshot response would be MBs.
      ids = [...new Set(req.query.ids.split(',').map(x => x.trim()).filter(x => UUID_RE.test(x)))].slice(0, 100);
    } else {
      const snap = await pool.query(
        `SELECT payload FROM forecast_snapshot WHERE status = 'success' ORDER BY scraped_at DESC LIMIT 1`);
      const list = snap.rows[0] && snap.rows[0].payload && snap.rows[0].payload.reservations;
      ids = Array.isArray(list) ? list.map(r => r && r.id).filter(Boolean) : [];
    }
    if (!ids.length) return res.json({ success: true, summaries: {} });
    const { rows } = await pool.query(
      `SELECT reservation_id, summary, remote_state, fetched_at, sections, last_error
         FROM reservation_detail WHERE reservation_id = ANY($1::uuid[])`, [ids]);
    const summaries = {};
    rows.forEach(r => {
      const failed = Object.entries(r.sections || {}).filter(([, v]) => v && v.ok === false).map(([k]) => k);
      summaries[r.reservation_id] = {
        summary: r.summary, remoteState: r.remote_state, fetchedAt: r.fetched_at,
        failedSections: failed, lastError: r.last_error || null,
      };
    });
    return res.json({ success: true, summaries, total: ids.length, stored: rows.length });
  } catch (err) {
    console.error('[reservations:summaries]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/reservations/search?q= — ids of stored reservations whose guest
// contact / confirmation / group / notes / preferences match (the page also
// matches name / conf / room instantly on the list fields it already has).
// Admin-only; only called once the user has typed ≥ 2 characters.
app.get('/api/admin/reservations/search', requireAuth, requireRole('admin'), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 64);
  if (q.length < 2) return res.json({ success: true, ids: [] });
  try {
    const like = '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';   // escape LIKE wildcards
    const digits = q.replace(/\D/g, '');
    const phoneLike = digits.length >= 4 ? '%' + digits + '%' : null;
    const { rows } = await pool.query(
      `SELECT reservation_id FROM reservation_detail
        WHERE summary->'guest'->>'name'          ILIKE $1
           OR summary->'guest'->>'email'         ILIKE $1
           OR summary->'guest'->>'address'       ILIKE $1
           OR summary->'booking'->>'confirmationCode' ILIKE $1
           OR summary->'group'->>'name'          ILIKE $1
           OR (summary->'comments')::text        ILIKE $1
           OR (summary->'preferences')::text     ILIKE $1
           OR ($2::text IS NOT NULL
               AND regexp_replace(COALESCE(summary->'guest'->>'phone', ''), '\\D', '', 'g') LIKE $2::text)
        LIMIT 300`,
      [like, phoneLike],
    );
    return res.json({ success: true, ids: rows.map(r => r.reservation_id) });
  } catch (err) {
    console.error('[reservations:search]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// DELETE /api/admin/reservations/:id/detail — erase the stored guest detail for
// one reservation (data-removal request / mistaken scrape). The list-level row
// stays; the detail is re-saved at the next scrape only while the reservation
// is still current. Audit-logged WITHOUT any guest data.
app.delete('/api/admin/reservations/:id/detail', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: 'bad reservation id' });
  try {
    const del = await pool.query('DELETE FROM reservation_detail WHERE reservation_id = $1', [id]);
    await pool.query(
      `INSERT INTO audit_logs (actor_id, action, table_name, record_id, old_data, new_data)
       VALUES (NULL, 'admin_guest_detail_delete', 'reservation_detail', $1, NULL, $2)`,
      [id, JSON.stringify({ admin_username: req.auth.sub, existed: (del.rowCount || 0) > 0 })],
    );
    return res.json({ success: true, deleted: (del.rowCount || 0) > 0 });
  } catch (err) {
    console.error('[reservation:detail:delete]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/forecast/live — Sprint 21.3: the live "today board" for the Room Forecast.
// Straight from rGuest (rooms + today's remaining arrivals + guests still departing), NO database access,
// so the page can refresh it every couple of minutes without waking Neon. One shared rGuest client (token
// reused), a 20 s cache and in-flight de-duplication so several admins/tabs never multiply the calls.
// A rejected rGuest login is remembered by the client and never retried (account-lockout protection).
let _liveClient = null;
const getSharedAgilysys = () => (_liveClient = _liveClient || createAgilysysClient());   // ONE client (one login/token) for live board + sync
const _live = { at: 0, data: null, inflight: null };
const LIVE_TTL_MS = 20 * 1000;
const FD_LIVE_TTL_MS = 120 * 1000;     // Sprint 25.5: the front desk never makes rGuest pull more often than every 2 minutes, however often Refresh / reload is pressed
const liveHandler = (ttlMs) => async (req, res) => {
  try {
    if (_live.data && Date.now() - _live.at < ttlMs) return res.json({ success: true, cached: true, live: _live.data });
    if (!_live.inflight) {
      getSharedAgilysys();
      _live.inflight = _liveClient.fetchTodayLive()
        .then(d => { _live.data = d; _live.at = Date.now(); return d; })
        .finally(() => { _live.inflight = null; _liveClient.clearLogs(); });
    }
    const live = await _live.inflight;
    return res.json({ success: true, cached: false, live });
  } catch (err) {
    console.error('[forecast:live]', err && err.message);
    return res.status(502).json({ success: false, message: 'Could not read live room data from rGuest.' });
  }
};
const forecastLive = liveHandler(LIVE_TTL_MS), forecastLiveFrontDesk = liveHandler(FD_LIVE_TTL_MS);
app.get('/api/admin/forecast/live',     requireAuth, requireRole('admin'),      forecastLive);
app.get('/api/frontdesk/forecast/live', requireAuth, requirePage('reservations', 'housekeeping'), forecastLiveFrontDesk);   // Sprint 24: room numbers + housekeeping status only, no guest data

// ── Sprint 22: auto-sync engine ───────────────────────────────────────────────
// POST /api/sync/tick is pinged every ~5 min by an EXTERNAL scheduler (cron-job.org) with the header
// `x-sync-secret: <SYNC_TICK_SECRET>`. It is the one non-JWT route besides login: it only decides (in memory) whether a sync is
// due and starts it in the background. Nothing in the request body is trusted. Skipped by the shift-cap DB middleware above.
const { createSyncEngine } = require('./sync/engine');
const syncEngine = createSyncEngine({ getPool: () => pool, getClient: () => getSharedAgilysys() });
const _secretOk = (given) => {
  const want = process.env.SYNC_TICK_SECRET || '';
  if (!want || want.length < 16 || typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
};
app.post('/api/sync/tick', async (req, res) => {
  if (!process.env.SYNC_TICK_SECRET || process.env.SYNC_TICK_SECRET.length < 16) return res.status(503).json({ success: false, message: 'Sync is not configured.' });
  if (!_secretOk(req.get('x-sync-secret'))) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try { return res.status(202).json({ success: true, ...(await syncEngine.tick()) }); }
  catch (err) { console.error('[sync:tick]', err && err.message); return res.status(500).json({ success: false, message: 'Sync tick failed.' }); }
});
app.get('/api/admin/sync/status', requireAuth, requireRole('dev'), async (req, res) => {
  try { return res.json({ success: true, status: await syncEngine.getStatus(), tickConfigured: !!(process.env.SYNC_TICK_SECRET && process.env.SYNC_TICK_SECRET.length >= 16) }); }
  catch (err) { console.error('[sync:status]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
app.put('/api/admin/sync/settings', requireAuth, requireRole('dev'), async (req, res) => {
  try {
    const out = await syncEngine.updateSettings(req.body || {});
    if (!out.ok) return res.status(400).json({ success: false, message: out.errors.join('; '), errors: out.errors });
    return res.json({ success: true, settings: out.settings });
  } catch (err) { console.error('[sync:settings]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
app.post('/api/admin/sync/run', requireAuth, requireRole('admin'), async (req, res) => {
  const kind = req.body && req.body.kind;
  if (!['frequent', 'hourly', 'reconcile', 'backfill', 'full', 'refresh'].includes(kind)) return res.status(400).json({ success: false, message: 'kind must be frequent, hourly, reconcile, backfill, full or refresh' });
  if (kind !== 'refresh' && req.auth.role !== 'dev') return res.status(403).json({ success: false, message: 'Forbidden' });   // managers can only ask for a refresh
  try { return res.status(202).json({ success: true, ...(await syncEngine.trigger(kind)) }); }
  catch (err) { console.error('[sync:run]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
// ── Sprint 22.3: pages read the MIRROR ───────────────────────────────────────
// GET /api/admin/forecast/current — same response shape as /snapshots/latest ({ snapshot: { scraped_at, payload, … } }) but the payload
// is built from the reservation mirror + three small rGuest calls (property date, rooms, metrics) instead of a 20-second scrape.
// Falls back to the latest stored snapshot when the mirror isn't ready (first load not finished, sync stopped >24 h, raw rows off) or
// when building fails (e.g. rGuest down) — the pages never break because of the new path. Cached 30 s, in-flight de-duplicated,
// invalidated whenever the sync writes changes.
const { buildMirrorPayload } = require('./sync/payload');
const _cur = { at: 0, payload: null, syncedAt: null, inflight: null };
const CUR_TTL_MS = 30 * 1000;
async function getMirrorPayload() {
  if (_cur.payload && Date.now() - _cur.at < CUR_TTL_MS) return _cur;
  if (!_cur.inflight) {
    _cur.inflight = (async () => {
      const client = getSharedAgilysys();
      const reference = await syncEngine.getReference(client);
      const payload = await buildMirrorPayload({ pool, client, propertyKey: process.env.SYNC_PROPERTY_KEY || 'default', reference });
      Object.assign(_cur, { at: Date.now(), payload, syncedAt: syncEngine.syncedAt() });
      return _cur;
    })().finally(() => { _cur.inflight = null; client_clear(); });
  }
  return _cur.inflight;
}
const client_clear = () => { try { getSharedAgilysys().clearLogs(); } catch { /* ignore */ } };
async function latestSnapshotRow() {
  const { rows } = await pool.query(`SELECT * FROM forecast_snapshot WHERE status = 'success' ORDER BY scraped_at DESC LIMIT 1`);
  return rows[0] || null;
}
// GET /api/admin/sync/health — the plain "is the data fresh?" summary (managers / front desk); the full status is dev-only.
app.get('/api/admin/sync/health', requireAuth, requireRole('admin'), async (req, res) => {
  try { return res.json({ success: true, health: await syncEngine.health() }); }
  catch (err) { console.error('[sync:health]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
const forecastCurrent = (redact) => async (req, res) => {
  try {
    await syncEngine.ensureHydrated();
    if (syncEngine.isMirrorReady()) {
      try {
        await syncEngine.flushPending();              // make the newest scan visible to the query below
        const cur = await getMirrorPayload();
        return send(res, redact, { success: true, source: 'mirror', sync: await syncEngine.health(), snapshot: { snapshot_id: null, scraped_at: cur.syncedAt || new Date().toISOString(), forecast_date: cur.payload.forecastDate, source: 'mirror', status: 'success', payload: cur.payload } });
      } catch (err) { console.error('[forecast:current] mirror build failed, falling back to the last snapshot:', err && err.message); }
    }
    const row = await latestSnapshotRow();
    return send(res, redact, { success: true, source: 'snapshot', sync: await syncEngine.health().catch(() => null), snapshot: row });
  } catch (err) { console.error('[forecast:current]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
};
const send = (res, redact, body) => res.json(redact ? redactCurrentResponse(body) : body);
app.get('/api/admin/forecast/current',     requireAuth, requireRole('admin'),      forecastCurrent(false));
// Sprint 24: the front-desk portal gets the same payload with every guest identifier removed (server/frontdesk.js).
app.get('/api/frontdesk/forecast/current', requireAuth, requirePage('reservations', 'housekeeping'), forecastCurrent(true));

// ── Sprint 24: the rest of what the front-desk portal reads (read-only; the Housekeeping routes are registered above) ──────────────
// Staff picker for the Housekeeping page: names + department only (the manager route also carries phone, pay rate, birthday, PIN state).
app.get('/api/frontdesk/employees', requireAuth, requirePage('housekeeping'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.name, u.active, u.department_id, d.name AS department
         FROM users u LEFT JOIN departments d ON d.department_id = u.department_id
        WHERE u.deleted_at IS NULL ORDER BY u.name`);
    return res.json({ success: true, employees: rows });
  } catch (err) { console.error('[frontdesk:employees]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
// Only the keys the Housekeeping + Forecast pages read — never the whole app_settings table.
app.get('/api/frontdesk/settings', requireAuth, requirePage(), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT key, value FROM app_settings WHERE key = ANY($1::text[])', [SETTINGS_ALLOWED]);
    return res.json({ success: true, settings: pickSettings(rows) });
  } catch (err) { console.error('[frontdesk:settings]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// After the sync writes changes: drop the payload cache and (re)load guest details for new/changed reservations in the detail window.
syncEngine.setOnFlushed(async (out) => {
  if (!out || !(out.wrote > 0 || out.patches > 0)) return;
  _cur.at = 0;
  const cur = await getMirrorPayload();
  const list = withinDetailWindow(cur.payload.reservations || [], cur.payload.forecastDate, cur.payload.detailWindowDays);
  if (list.length) await startDetailJob({ pool, snapshotId: null, reservations: list, createClient: () => getSharedAgilysys() });
});

// GET /api/admin/forecast/accuracy?days=60 — booked-as-of-N-days-ahead vs guests that actually arrived (see migration 029).
app.get('/api/admin/forecast/accuracy', requireAuth, requireRole('dev'), async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 60, 7), 365);
  try {
    const { rows } = await pool.query(
      `SELECT to_char(r.target_date,'YYYY-MM-DD') AS target_date, r.base_code, r.horizon_days, r.booked, a.arrivals AS actual
         FROM daily_rollups r JOIN daily_actuals a ON a.property_id = r.property_id AND a.arrival_date = r.target_date AND a.base_code = r.base_code
        WHERE r.property_id = $1 AND r.target_date >= CURRENT_DATE - $2::int ORDER BY r.target_date`, [process.env.SYNC_PROPERTY_KEY || 'default', days]);
    return res.json({ success: true, rows, days });
  } catch (err) { console.error('[forecast:accuracy]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// GET /api/dev/rooms/last-stays?rooms=101,102 — Sprint 22.7 (dev only: guest names): the most recent stay that ended in each room
// (departed, or leaving today), for the "Dirty rooms" list on the Reservations page.
app.get('/api/dev/rooms/last-stays', requireAuth, requireRole('dev'), async (req, res) => {
  const rooms = String(req.query.rooms || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!rooms.length || rooms.length > 200 || !rooms.every(r => /^[A-Za-z0-9-]{1,8}$/.test(r))) return res.status(400).json({ success: false, message: 'rooms must be 1–200 room numbers' });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (room_number) room_number, guest_name, confirmation_id, type_code, status,
              to_char(arrival_date,'YYYY-MM-DD') AS arrival_date, to_char(departure_date,'YYYY-MM-DD') AS departure_date
         FROM reservation_history
        WHERE property_id = $1 AND room_number = ANY($2::text[]) AND status IN ('DPT','INH')
          AND departure_date <= (NOW() AT TIME ZONE 'America/Los_Angeles')::date
        ORDER BY room_number, departure_date DESC, arrival_date DESC`, [process.env.SYNC_PROPERTY_KEY || 'default', rooms]);
    const stays = Object.fromEntries(rooms.map(r => [r, null])); rows.forEach(r => { stays[r.room_number] = r; });
    return res.json({ success: true, stays });
  } catch (err) { console.error('[dev:last-stays]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// GET /api/dev/jobs?limit=30 — guest-detail deep-fetch job history (dev logs).
app.get('/api/dev/jobs', requireAuth, requireRole('dev'), async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 200);
  try {
    const { rows } = await pool.query(`SELECT job_id, kind, status, total, skipped, done, failed, gone, error, options, started_at, heartbeat_at, finished_at FROM scrape_job ORDER BY started_at DESC LIMIT $1`, [limit]);
    return res.json({ success: true, jobs: rows });
  } catch (err) { console.error('[dev:jobs]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// GET /api/admin/sync/runs?limit=50 — stored run history (the status endpoint only has this process's recent runs).
app.get('/api/admin/sync/runs', requireAuth, requireRole('dev'), async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  try {
    const { rows } = await pool.query(
      `SELECT run_id, kind, trigger, status, started_at, finished_at, duration_ms, calls, fetched, new_count, changed, gone, unchanged, complete, error, details
         FROM sync_runs ORDER BY started_at DESC LIMIT $1`, [limit]);
    return res.json({ success: true, runs: rows });
  } catch (err) { console.error('[sync:runs]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});

// GET /api/admin/sync/events?limit=50&types=new,cancelled&before=<event_id> — the change feed (newest first) joined with the
// mirror row for display (guest name etc. — admin-only, same as the Reservations page). `summary` = counts for the last 24 h.
const SYNC_EVENT_TYPES = ['new', 'changed', 'arrived', 'departed', 'cancelled', 'no_show', 'moved', 'gone', 'reappeared'];
app.get('/api/admin/sync/events', requireAuth, requireRole('admin'), async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const types = String(req.query.types || 'new,changed,cancelled,no_show,moved,gone,reappeared').split(',').map(x => x.trim()).filter(x => SYNC_EVENT_TYPES.includes(x));
  const beforeRaw = req.query.before;
  if (beforeRaw !== undefined && !/^[0-9]{1,18}$/.test(String(beforeRaw))) return res.status(400).json({ success: false, message: 'before must be an event id' });
  if (!types.length) return res.status(400).json({ success: false, message: 'no valid event types' });
  try {
    const [ev, sum] = await Promise.all([
      pool.query(
        `SELECT e.event_id, e.event_type, e.occurred_at, e.changes, e.info, e.reservation_id,
                h.guest_name, h.confirmation_id, h.type_code, h.base_code, to_char(h.arrival_date,'YYYY-MM-DD') AS arrival_date,
                to_char(h.departure_date,'YYYY-MM-DD') AS departure_date, h.room_number, h.status, h.source, h.booked_by, h.pms_created_at
           FROM reservation_events e LEFT JOIN reservation_history h ON h.reservation_id = e.reservation_id
          WHERE e.event_type = ANY($1::text[]) AND ($2::bigint IS NULL OR e.event_id < $2::bigint)
          ORDER BY e.event_id DESC LIMIT $3`, [types, beforeRaw === undefined ? null : beforeRaw, limit]),
      pool.query(`SELECT event_type, count(*)::int AS n FROM reservation_events WHERE occurred_at > NOW() - INTERVAL '24 hours' GROUP BY 1`),
    ]);
    const summary = Object.fromEntries(sum.rows.map(r => [r.event_type, r.n]));
    return res.json({ success: true, events: ev.rows, summary, hasMore: ev.rows.length === limit });
  } catch (err) { console.error('[sync:events]', err && err.message); return res.status(500).json({ success: false, message: 'Server error' }); }
});
// Write any buffered scan results before the process exits (best effort; the next tick re-detects anything lost).
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { syncEngine.flushNow().catch(() => {}).finally(() => process.exit(0)); });

// GET /api/admin/forecast/jobs/latest — progress of the newest deep-fetch run.
app.get('/api/admin/forecast/jobs/latest', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    return res.json({ success: true, job: await getLatestJob(pool) });
  } catch (err) {
    console.error('[forecast:jobs:latest]', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── Serve React frontend ──────────────────────────────────────────────────────

const buildPath = path.join(__dirname, 'build');
app.use(express.static(buildPath));
app.get('*', (req, res) => res.sendFile(path.join(buildPath, 'index.html')));

// ── Start ─────────────────────────────────────────────────────────────────────

// Sprint 19.4: last-resort error handler for anything forwarded by the
// async-error shim above (or thrown synchronously). Log, never leak details.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('[unhandled route error]', req.method, req.path, err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ success: false, message: 'Server error' });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`HotelOps API running on port ${PORT}`));

// Sprint 19.1: the Sprint 18.13 background setInterval that used to live
// here was removed. It queried the DB every 5 min, 24/7 — Neon's idle
// timer is ~5 min, so the DB never suspended (~140 compute-hours / $30
// in Sept 2026 vs a few dollars before). The hard-shift cap is now
// enforced by the throttled request-driven middleware registered right
// after /api/health: it piggybacks on traffic that already has the DB
// awake, so it adds zero wake-ups. DO NOT add timers that touch the DB.
