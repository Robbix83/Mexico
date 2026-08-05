require('dotenv').config();
const compression  = require('compression');
const express      = require('express');
const cookieParser = require('cookie-parser');
const helmet       = require('helmet');
const rateLimit    = require('express-rate-limit');
const jwt          = require('jsonwebtoken');
const bcrypt       = require('bcryptjs');
const path         = require('path');
const fs           = require('fs');
const multer       = require('multer');
const { v4: uuidv4 } = require('uuid');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const pdfParse     = require('pdf-parse');

const crypto  = require('crypto');
const nodemailer = require('nodemailer');
const { totp: _totp } = require('otplib');
const QRCode = require('qrcode');

const db        = require('./db');
const docpack   = require('./docpack');
const docparse  = require('./docparse');
const dsFinder  = require('./ds-finder');

const app  = express();
const PORT = process.env.PORT || 3000;

// L1 — In production we REFUSE to boot with the default dev secret. Forging
// admin JWTs is trivial if attacker knows the fallback string.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('[fatal] JWT_SECRET env var is required in production.');
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const DS_PATH    = path.resolve(process.env.DS_PATH    || path.join(__dirname, 'ds'));
const DS_FALLBACK = path.join(__dirname, 'ds'); // git-committed PDFs — used when DS_PATH is empty
const STATIC_DIR = process.env.STATIC_DIR || __dirname;
const APP_URL    = (process.env.APP_URL || 'https://nuvo.co.il').replace(/\/$/, '');

// ── Email (nodemailer / Gmail) ────────────────────────────────────────────────

const _mailer = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

async function sendMail(to, subject, html) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[mail] SMTP not configured — skipping email to', to);
    return;
  }
  try {
    await _mailer.sendMail({
      from: `"מערכת ניהול" <${process.env.SMTP_USER}>`,
      to,
      subject,
      html,
    });
    console.log('[mail] sent to', to, '|', subject);
  } catch (e) {
    console.error('[mail] send failed to', to, '—', e.message);
  }
}

// ── User-request helpers ──────────────────────────────────────────────────────

function _genUsername(email, existingUsernames) {
  // Use the part of the email before @ as the base username, keep only safe chars.
  const base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'user';
  if (!existingUsernames.has(base)) return base;
  let i = 2;
  while (existingUsernames.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

function _genTempPassword() {
  // 10 random URL-safe chars + guaranteed upper + digit + symbol so it passes validatePassword
  const rand = crypto.randomBytes(8).toString('base64url').slice(0, 8);
  return `${rand.charAt(0).toUpperCase()}${rand.slice(1)}!7`;
}

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // 'unsafe-inline' here is required because dashboard.html uses inline
      // onclick="..." handlers and inline <script> blocks. Removing it would
      // need a full migration of all event handlers to addEventListener.
      scriptSrc:     ["'self'", "'unsafe-inline'", 'cdn.jsdelivr.net', 'cdnjs.cloudflare.com'],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc:   ["'self'", "'unsafe-inline'", 'cdn.jsdelivr.net', 'fonts.googleapis.com'],
      fontSrc:    ["'self'", 'fonts.gstatic.com'],
      imgSrc:     ["'self'", 'data:'],
      frameSrc:   ["'self'"],   // allow same-origin iframes (PDF preview)
      connectSrc: ["'self'"],
    }
  },
  // HSTS preload: 1 year + includeSubDomains + preload directive.
  // Eligible for submission at https://hstspreload.org/ once live.
  strictTransportSecurity: {
    maxAge: 60 * 60 * 24 * 365,    // 1 year
    includeSubDomains: true,
    preload: true,
  },
}));

// Permissions-Policy: explicitly deny browser APIs we don't use. Bonus
// Observatory score + prevents an XSS from accessing camera/mic/geolocation
// even if it somehow runs.
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy',
    'accelerometer=(), autoplay=(), camera=(), display-capture=(), ' +
    'encrypted-media=(), fullscreen=(self), geolocation=(), gyroscope=(), ' +
    'magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), ' +
    'publickey-credentials-get=(), screen-wake-lock=(), sync-xhr=(), usb=(), ' +
    'web-share=(), xr-spatial-tracking=()'
  );
  next();
});
app.use(compression());                    // gzip all responses — critical for mobile
app.use(express.json({ limit: '10mb' }));  // warehouse imports can be ~500KB+
app.use(cookieParser());
app.set('trust proxy', 1);

// Response-time header — useful for diagnosing slow requests in production logs
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (ms > 3000) console.warn(`[slow] ${req.method} ${req.path} took ${ms}ms`);
  });
  next();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

// Parse a URL param as integer — returns null (not NaN) on bad input
function _parseId(val) {
  const n = parseInt(val, 10);
  return isNaN(n) || n <= 0 ? null : n;
}

function validatePassword(pw) {
  if (!pw || pw.length < 8)  return 'הסיסמה חייבת להכיל לפחות 8 תווים';
  if (!/[A-Z]/.test(pw))     return 'הסיסמה חייבת להכיל אות גדולה אחת לפחות';
  if (!/[a-z]/.test(pw))     return 'הסיסמה חייבת להכיל אות קטנה אחת לפחות';
  if (!/[0-9]/.test(pw))     return 'הסיסמה חייבת להכיל ספרה אחת לפחות';
  return null; // valid
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, role: user.role },
    JWT_SECRET,
    { expiresIn: '8h' }
  );
}

function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET); }
  catch { return null; }
}

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// ── Auth middleware ───────────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  const token = req.cookies?.token;
  const payload = verifyToken(token);
  // Reject pending/intermediate TOTP tokens — they cannot access protected APIs
  if (!payload || payload.step) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
    return res.redirect('/login');
  }
  const user = db.getUserById(payload.id);
  if (!user || !user.active) {
    res.clearCookie('token');
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Account disabled' });
    return res.redirect('/login');
  }
  req.user = { id: user.id, username: user.username, role: user.role };
  next();
}

// Middleware for TOTP intermediate steps (pendingToken in request body)
function requirePendingToken(expectedStep) {
  return (req, res, next) => {
    const tok = req.body?.pendingToken;
    const p = tok ? verifyToken(tok) : null;
    if (!p || p.step !== expectedStep) {
      return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
    }
    req.pendingUserId = p.id;
    next();
  };
}

// TOTP helpers
// Generate a TOTP-compatible base32 secret using Node crypto directly.
// Avoids otplib's generateSecret() which can fail if its internal options
// state is corrupted by the options-spread pattern used in _verifyTotpCode.
function _generateSecret() {
  const bytes = crypto.randomBytes(20);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let result = '', bits = 0, value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { result += chars[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) result += chars[(value << (5 - bits)) & 31];
  return result;
}
// Pure Node.js TOTP verification (RFC 6238 / HOTP RFC 4226).
// Does NOT use otplib at all, so there is no risk of options-state corruption.
function _base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const output = [];
  for (const char of str.toUpperCase().replace(/=+$/, '').replace(/\s/g, '')) {
    const idx = alphabet.indexOf(char);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { output.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(output);
}
function _hotpCode(secretBuf, counter) {
  const msg = Buffer.allocUnsafe(8);
  msg.writeUInt32BE(0, 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (
    ((hmac[offset]     & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) <<  8) |
     (hmac[offset + 3] & 0xff)
  ) % 1000000;
  return String(code).padStart(6, '0');
}
function _verifyTotpCode(secret, code) {
  try {
    const clean = String(code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(clean)) return false;
    const key = _base32Decode(secret);
    const counter = Math.floor(Date.now() / 1000 / 30);
    // Allow ±1 window (±30 s) to account for clock skew
    for (let delta = -1; delta <= 1; delta++) {
      if (_hotpCode(key, counter + delta) === clean) return true;
    }
    return false;
  } catch (e) {
    console.error('[verifyTotpCode]', e.message);
    return false;
  }
}
function _generateBackupCodes() {
  return Array.from({ length: 8 }, () => {
    const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
    return raw.slice(0, 4) + '-' + raw.slice(4);
  });
}
function _verifyTotpOrBackup(user, rawCode) {
  const code = String(rawCode || '').replace(/\s/g, '').toUpperCase();
  // 6-digit TOTP
  if (/^\d{6}$/.test(code)) return _verifyTotpCode(user.totp_secret, code);
  // Backup code (XXXX-XXXX)
  if (!user.totp_backup_codes) return false;
  let stored;
  try { stored = JSON.parse(user.totp_backup_codes); } catch { return false; }
  for (let i = 0; i < stored.length; i++) {
    if (bcrypt.compareSync(code, stored[i])) {
      stored.splice(i, 1);
      db.updateUserBackupCodes(user.id, JSON.stringify(stored));
      return true;
    }
  }
  return false;
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') {
      if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Forbidden' });
      return res.status(403).send('<h1>403 Forbidden</h1>');
    }
    next();
  });
}

// H2 — Server-enforced section check (the client-side hiding of tabs is not
// enough on its own; an authenticated viewer could otherwise call any /api
// endpoint directly). Admins always pass. Viewers must have the requested
// section in their `sections` array.
function requireSection(name) {
  return (req, res, next) => requireAuth(req, res, () => {
    if (req.user.role === 'admin') return next();
    const u = db.getUserById(req.user.id);
    let secs = [];
    try { secs = u && u.sections ? JSON.parse(u.sections) : []; } catch {}
    if (!Array.isArray(secs) || !secs.includes(name)) {
      return res.status(403).json({ error: 'Section not allowed' });
    }
    return next();
  });
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 10,
  message: { error: 'Too many login attempts, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Max 5 registration-request submissions per IP per hour
const requestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: 'יותר מדי בקשות — נסה שנית בעוד שעה' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Heavy AI / export endpoints — 20 per user per 10 minutes
const heavyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.cookies?.token || req.ip,
  message: { error: 'יותר מדי פעולות כבדות — המתן מספר דקות' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Reject non-numeric :id params across all routes before hitting handlers
app.param('id', (req, res, next, id) => {
  if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Invalid ID' });
  next();
});

// ── Auth routes ───────────────────────────────────────────────────────────────

// Prevent browsers from caching auth responses (tokens, session info)
app.use('/api/auth', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/login', (req, res) => {
  const token = req.cookies?.token;
  if (verifyToken(token)) return res.redirect('/dashboard');
  res.sendFile(path.join(STATIC_DIR, 'login.html'));
});

app.post('/api/auth/login', loginLimiter, (req, res) => {
  const { username, password } = req.body;
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }
  if (username.length > 100 || password.length > 256) {
    return res.status(400).json({ error: 'Invalid credentials' });
  }

  const user = db.getUserByUsername(username);

  // Account locked after 5 failed attempts
  if (user && user.login_attempts >= 5) {
    db.logAudit(user.id, user.username, 'login_fail', 'Account locked', ip, ua);
    return res.status(401).json({ error: 'החשבון חסום עקב ניסיונות כניסה שגויים. פנה למנהל מערכת לשחרור' });
  }

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    if (user) {
      db.incrementLoginAttempts(user.id);
      const attempts = user.login_attempts + 1;
      if (attempts >= 5) {
        db.logAudit(user.id, user.username, 'login_fail', 'Account locked after too many attempts', ip, ua);
        return res.status(401).json({ error: 'החשבון חסום עקב ניסיונות כניסה שגויים. פנה למנהל מערכת לשחרור' });
      }
      const remaining = 5 - attempts;
      db.logAudit(user.id, user.username, 'login_fail', `Wrong credentials (${attempts}/5 attempts)`, ip, ua);
      return res.status(401).json({ error: `שם משתמש או סיסמה שגויים (${remaining} ניסיונות נותרו לפני חסימה)` });
    }
    db.logAudit(null, username, 'login_fail', 'Wrong credentials', ip, ua);
    return res.status(401).json({ error: 'שם משתמש או סיסמה שגויים' });
  }

  if (!user.active) {
    db.logAudit(user.id, user.username, 'login_fail', 'Account disabled', ip, ua);
    return res.status(401).json({ error: 'Account is disabled' });
  }

  // Successful login — reset attempt counter
  db.resetLoginAttempts(user.id);
  db.updateLastLogin(user.id);
  db.logAudit(user.id, user.username, 'login', null, ip, ua);

  // ── 2FA gate ──────────────────────────────────────────────────────────────
  // In development mode, skip TOTP entirely and issue a full session token.
  if (process.env.NODE_ENV !== 'production') {
    const token = signToken(user);
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 });
    return res.json({ ok: true });
  }
  // Issue a short-lived pending token instead of a full session token.
  // The full JWT cookie is only set after TOTP is verified.
  if (user.totp_enabled) {
    const pendingToken = jwt.sign({ id: user.id, step: 'totp_verify' }, JWT_SECRET, { expiresIn: '5m' });
    return res.json({ ok: true, requires2fa: true, pendingToken });
  }
  // No 2FA set up yet — force enrollment before granting access
  const pendingToken = jwt.sign({ id: user.id, step: 'totp_setup' }, JWT_SECRET, { expiresIn: '30m' });
  return res.json({ ok: true, needsTotpSetup: true, pendingToken, must_change_password: !!user.must_change_password });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  db.logAudit(req.user.id, req.user.username, 'logout', null, ip, ua);
  res.clearCookie('token');
  res.json({ ok: true });
});

// ── TOTP 2FA routes ───────────────────────────────────────────────────────────

// Rate limiter for TOTP verification (prevent brute force on the 6-digit code)
const totpLimiter = rateLimit({
  windowMs: 2 * 60 * 1000,  // 2 minutes
  max: 8,
  message: { error: 'יותר מדי ניסיונות — נסה שנית בעוד 2 דקות' },
  standardHeaders: true, legacyHeaders: false,
});

// Change password during TOTP setup flow (before full JWT is issued)
// Used when must_change_password=1 AND totp not yet configured
app.post('/api/auth/totp/change-password', (req, res) => {
  const { pendingToken, currentPassword, newPassword } = req.body || {};
  if (!pendingToken || !currentPassword || !newPassword)
    return res.status(400).json({ error: 'Missing fields' });
  const pending = verifyToken(pendingToken);
  if (!pending || pending.step !== 'totp_setup')
    return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
  const user = db.getUserById(pending.id);
  if (!user || !user.active) return res.status(401).json({ error: 'Unauthorized' });
  if (!bcrypt.compareSync(currentPassword, user.password_hash))
    return res.status(401).json({ error: 'הסיסמה הנוכחית שגויה' });
  const pwErr = validatePassword(newPassword);
  if (pwErr) return res.status(400).json({ error: pwErr });
  if (currentPassword === newPassword)
    return res.status(400).json({ error: 'הסיסמה החדשה זהה לישנה' });
  db.setPassword(user.id, newPassword);
  db.setMustChangePassword(user.id, 0);
  db.logAudit(user.id, user.username, 'change_password', 'Password changed during TOTP setup', null, '');
  // Issue fresh pending token (extends window after password change)
  const newPendingToken = jwt.sign({ id: user.id, step: 'totp_setup' }, JWT_SECRET, { expiresIn: '30m' });
  res.json({ ok: true, pendingToken: newPendingToken });
});

// Step 1b: Return TOTP secret + otpauth URL (QR is generated client-side)
// Accepts EITHER a pending setup token (body.pendingToken) OR a logged-in session (cookie)
app.post('/api/auth/totp/setup', (req, res) => {
  try {
    let userId;
    const tok = req.body?.pendingToken;
    const pending = tok ? verifyToken(tok) : null;
    if (pending && pending.step === 'totp_setup') {
      userId = pending.id;
    } else {
      const cookiePayload = verifyToken(req.cookies?.token);
      if (!cookiePayload || cookiePayload.step) return res.status(401).json({ error: 'Unauthorized' });
      userId = cookiePayload.id;
    }
    const user = db.getUserById(userId);
    if (!user || !user.active) return res.status(401).json({ error: 'Unauthorized' });

    // Reuse an existing pending secret so the user's already-scanned QR stays valid.
    // Only generate a new one if none is stored yet.
    const secret = user.totp_secret || _generateSecret();
    if (!user.totp_secret) db.setUserTotpSecret(userId, secret);

    const label = encodeURIComponent(`Afcon (${user.username})`);
    const issuer = encodeURIComponent('Afcon');
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;

    // QR code is generated client-side (browser canvas via qrcodejs CDN)
    // Server only returns the raw values — no QR library needed here
    res.json({ ok: true, secret, otpauthUrl });
  } catch (e) {
    console.error('[totp/setup] error:', e.message, e.stack);
    if (!res.headersSent) res.status(500).json({ error: 'שגיאת שרת: ' + e.message });
  }
});

// Step 1c: Activate TOTP — verify code, store backup codes, issue full JWT
app.post('/api/auth/totp/activate', totpLimiter, (req, res) => {
  const { code, pendingToken } = req.body || {};
  let userId;
  const pending = pendingToken ? verifyToken(pendingToken) : null;
  if (pending && pending.step === 'totp_setup') {
    userId = pending.id;
  } else {
    const cookiePayload = verifyToken(req.cookies?.token);
    if (!cookiePayload || cookiePayload.step) return res.status(401).json({ error: 'Unauthorized' });
    userId = cookiePayload.id;
  }
  const user = db.getUserById(userId);
  if (!user || !user.active || !user.totp_secret) return res.status(401).json({ error: 'Unauthorized' });

  if (!_verifyTotpCode(user.totp_secret, code)) {
    return res.status(400).json({ error: 'קוד שגוי — בדוק שהשעה מסונכרנת ונסה שנית' });
  }

  // Generate and hash backup codes
  const rawCodes = _generateBackupCodes();
  const hashedCodes = rawCodes.map(c => bcrypt.hashSync(c, 10));
  db.enableUserTotp(userId, JSON.stringify(hashedCodes));
  db.logAudit(userId, user.username, 'totp_enabled', 'TOTP 2FA activated', null, '');

  // Issue full JWT cookie now that 2FA is confirmed
  const token = signToken(user);
  res.cookie('token', token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge:   8 * 60 * 60 * 1000,
  });
  res.json({ ok: true, backupCodes: rawCodes, role: user.role, must_change_password: !!user.must_change_password });
});

// Step 2: Verify TOTP code after password login (totp_enabled=1 path)
app.post('/api/auth/totp/verify', totpLimiter, (req, res) => {
  const { pendingToken, code } = req.body || {};
  if (!pendingToken || !code) return res.status(400).json({ error: 'Missing fields' });

  const pending = verifyToken(pendingToken);
  if (!pending || pending.step !== 'totp_verify') {
    return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
  }

  const user = db.getUserById(pending.id);
  if (!user || !user.active) return res.status(401).json({ error: 'Unauthorized' });
  if (!user.totp_enabled || !user.totp_secret) return res.status(400).json({ error: '2FA not configured' });

  if (!_verifyTotpOrBackup(user, code)) {
    db.logAudit(user.id, user.username, 'totp_fail', 'Wrong TOTP code', null, '');
    return res.status(401).json({ error: 'קוד שגוי — בדוק את האפליקציה ונסה שנית' });
  }

  db.logAudit(user.id, user.username, 'login_totp', 'TOTP verified', null, '');
  const token = signToken(user);
  res.cookie('token', token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge:   8 * 60 * 60 * 1000,
  });
  res.json({ ok: true, role: user.role, must_change_password: !!user.must_change_password });
});

// Admin: reset 2FA for any user
app.post('/api/admin/users/:id/reset-2fa', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const target = db.getUserById(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  db.disableUserTotp(id);
  db.logAudit(req.user.id, req.user.username, 'totp_reset',
    `Reset 2FA for user: ${target.username}`, getClientIp(req), '');
  res.json({ ok: true });
});

// ── Keep-alive ping (no auth — used by client to prevent Render spin-down) ───
app.get('/api/ping', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ts: Date.now() });
});

// ── TEMP: billing summary JSON (requireAdmin) ─────────────────────────────────
app.get('/api/admin/billing-report', requireAdmin, (req, res) => {
  const rows = db.db.prepare(`
    SELECT p.id, p.name, p.billing_status, p.billing_date,
      COALESCE(SUM(CASE WHEN (i.is_section IS NULL OR i.is_section=0)
        THEN COALESCE(i.executed_qty, i.quantity, 0) * COALESCE(i.contract_unit_price, 0)
        ELSE 0 END), 0) AS billing_total,
      COALESCE(SUM(CASE WHEN (i.is_section IS NULL OR i.is_section=0)
        THEN COALESCE(i.quantity, 0) * COALESCE(i.contract_unit_price, 0)
        ELSE 0 END), 0) AS contract_total
    FROM boq_projects p
    LEFT JOIN boq_items i ON i.project_id = p.id
    GROUP BY p.id
    ORDER BY billing_total DESC
  `).all();
  res.json(rows);
});

// ── General auth routes ────────────────────────────────────────────────────────

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = db.getUserById(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // sections: null = all access (admin), array = specific allowed views (viewer)
  let sections = null;
  if (user.role !== 'admin') {
    try { sections = user.sections ? JSON.parse(user.sections) : []; } catch { sections = []; }
  }
  res.json({ id: user.id, username: user.username, role: user.role, sections, totp_enabled: !!user.totp_enabled });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const user = db.getUserById(req.user.id);
  if (!user || !bcrypt.compareSync(currentPassword, user.password_hash))
    return res.status(401).json({ error: 'הסיסמה הנוכחית שגויה' });
  const pwErr = validatePassword(newPassword);
  if (pwErr) return res.status(400).json({ error: pwErr });
  if (currentPassword === newPassword)
    return res.status(400).json({ error: 'הסיסמה החדשה זהה לישנה' });
  db.setPassword(user.id, newPassword);
  db.setMustChangePassword(user.id, 0);
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  db.logAudit(user.id, user.username, 'change_password', null, ip, ua);
  res.json({ ok: true });
});

// ── Audit event from client ───────────────────────────────────────────────────

app.post('/api/audit/event', requireAuth, (req, res) => {
  const { action, detail } = req.body;
  const allowed = ['view_ds', 'search', 'edit', 'export'];
  if (!allowed.includes(action)) return res.status(400).json({ error: 'Invalid action' });
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  db.logAudit(req.user.id, req.user.username, action, detail, ip, ua);
  res.json({ ok: true });
});

// ── User management (admin only) ──────────────────────────────────────────────

app.get('/api/users', requireAdmin, (req, res) => {
  res.json(db.listUsersWithTotp());
});

app.post('/api/users', requireAdmin, (req, res) => {
  const { username, password, role = 'viewer' } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  if (!['admin', 'viewer'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const pwErr = validatePassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  try {
    const result = db.createUser(username, password, role);
    db.logAudit(req.user.id, req.user.username, 'create_user', `Created user: ${username} (${role})`, getClientIp(req), '');
    res.json({ ok: true, id: result.lastInsertRowid });
  } catch (e) {
    if (e.message.includes('UNIQUE')) return res.status(409).json({ error: 'Username already exists' });
    throw e;
  }
});

app.put('/api/users/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const { active, role } = req.body;
  if (active !== undefined) {
    db.setActive(id, active);
    db.logAudit(req.user.id, req.user.username, 'update_user', `Set active=${active} for user id=${id}`, getClientIp(req), '');
  }
  if (role !== undefined) {
    if (!['admin', 'viewer'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
    db.setRole(id, role);
    db.logAudit(req.user.id, req.user.username, 'update_user', `Set role=${role} for user id=${id}`, getClientIp(req), '');
  }
  res.json({ ok: true });
});

app.post('/api/users/:id/reset-password', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const { password } = req.body;
  const pwErr2 = validatePassword(password);
  if (pwErr2) return res.status(400).json({ error: pwErr2 });
  db.setPassword(id, password);
  db.setMustChangePassword(id, 1);
  db.logAudit(req.user.id, req.user.username, 'reset_password', `Reset password for user id=${id}`, getClientIp(req), '');
  res.json({ ok: true });
});

app.delete('/api/users/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (id === req.user.id)
    return res.status(400).json({ error: 'לא ניתן למחוק את המשתמש שלך' });
  const target = db.getUserById(id);
  if (!target) return res.status(404).json({ error: 'משתמש לא נמצא' });
  if (target.role === 'admin' && db.countAdmins() <= 1)
    return res.status(400).json({ error: 'לא ניתן למחוק את מנהל המערכת האחרון' });
  db.deleteUser(id);
  db.logAudit(req.user.id, req.user.username, 'delete_user', `Deleted user: ${target.username}`, getClientIp(req), '');
  res.json({ ok: true });
});

app.post('/api/users/:id/unlock', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const target = db.getUserById(id);
  if (!target) return res.status(404).json({ error: 'משתמש לא נמצא' });
  db.resetLoginAttempts(id);
  db.logAudit(req.user.id, req.user.username, 'unlock_user', `Unlocked user: ${target.username}`, getClientIp(req), '');
  res.json({ ok: true });
});

app.put('/api/users/:id/sections', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const { sections } = req.body;
  const valid = ['list', 'kanban', 'catalog', 'pricelist', 'warehouse', 'docpack', 'requisition', 'boq', 'budget', 'orders', 'planning'];
  if (!Array.isArray(sections) || sections.some(s => !valid.includes(s)))
    return res.status(400).json({ error: 'Invalid sections value' });
  db.setSections(id, sections);
  db.logAudit(req.user.id, req.user.username, 'update_user',
    `Set sections for user id=${id}: [${sections.join(',')}]`, getClientIp(req), '');
  res.json({ ok: true });
});

// ── User join requests (public) ───────────────────────────────────────────────

// POST /api/user-requests — public, no auth, rate-limited
app.post('/api/user-requests', requestLimiter, async (req, res) => {
  // Accept both field formats:
  //   landing.html sends: { name, email, phone, division, reason }
  //   (legacy/API) sends: { firstName, lastName, email, phone, roleTitle, division }
  let { firstName, lastName, email, phone, roleTitle, division, name, reason } = req.body;
  if (name && (!firstName || !lastName)) {
    const parts = String(name).trim().split(/\s+/);
    firstName = parts[0] || '';
    lastName  = parts.slice(1).join(' ') || parts[0] || '';
  }
  if (!roleTitle && reason) roleTitle = String(reason).trim() || 'לא צוין';
  if (!roleTitle) roleTitle = 'לא צוין';

  // Validate required fields
  if (!firstName || !email || !division)
    return res.status(400).json({ error: 'נא למלא שם, אימייל ומחלקה' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim()))
    return res.status(400).json({ error: 'כתובת מייל אינה תקינה' });
  if (phone && !/^[\d\s\-\+\(\)]{7,20}$/.test(String(phone).trim()))
    return res.status(400).json({ error: 'מספר טלפון אינו תקין' });
  if (String(firstName).length > 60 || String(lastName || '').length > 60)
    return res.status(400).json({ error: 'שם ארוך מדי' });

  const r = db.createUserRequest(
    String(firstName).trim(),
    String(lastName || '').trim(),
    String(email).trim().toLowerCase(),
    String(phone || '').trim(),
    String(roleTitle).trim(),
    String(division).trim()
  );
  const reqId = r.lastInsertRowid;
  const fullName = `${String(firstName).trim()} ${String(lastName || '').trim()}`.trim();

  // Send confirmation to requester (best-effort)
  try {
    await sendMail(
      String(email).trim(),
      'בקשתך התקבלה — מערכת ניהול פרויקטים',
      `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
        <h2 style="color:#1a2a4a">בקשתך התקבלה ✅</h2>
        <p>שלום ${fullName},</p>
        <p>קיבלנו את בקשתך לפתיחת משתמש במערכת ניהול הפרויקטים.</p>
        <p>הבקשה נמצאת בבדיקה — נחזור אליך בהקדם.</p>
        <br><p style="color:#64748b;font-size:.88em">מערכת ניהול פרויקטים</p>
      </div>`
    );
    // Notify admin(s) if configured
    if (process.env.ADMIN_NOTIFY_EMAIL) {
      for (const adminEmail of process.env.ADMIN_NOTIFY_EMAIL.split(',').map(e => e.trim()).filter(Boolean)) {
        await sendMail(
          adminEmail,
          `בקשת הצטרפות חדשה — ${fullName}`,
          `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
            <h2 style="color:#1a2a4a">בקשת הצטרפות חדשה 📋</h2>
            <table style="border-collapse:collapse;width:100%">
              <tr><td style="padding:6px 12px;font-weight:700;color:#475569">שם:</td><td style="padding:6px 12px">${fullName}</td></tr>
              <tr style="background:#f8fafc"><td style="padding:6px 12px;font-weight:700;color:#475569">מייל:</td><td style="padding:6px 12px">${String(email).trim()}</td></tr>
              <tr><td style="padding:6px 12px;font-weight:700;color:#475569">טלפון:</td><td style="padding:6px 12px">${String(phone).trim()}</td></tr>
              <tr style="background:#f8fafc"><td style="padding:6px 12px;font-weight:700;color:#475569">תפקיד:</td><td style="padding:6px 12px">${String(roleTitle).trim()}</td></tr>
              <tr><td style="padding:6px 12px;font-weight:700;color:#475569">חטיבה:</td><td style="padding:6px 12px">${String(division).trim()}</td></tr>
            </table>
            <br>
            <a href="${APP_URL}/admin" style="background:#4f86f7;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:700">לניהול הבקשה ←</a>
          </div>`
        );
      }
    }
  } catch { /* email failure must not block the response */ }

  res.json({ ok: true, id: reqId });
});

// GET /api/user-requests — admin only, list all requests
app.get('/api/user-requests', requireAdmin, (req, res) => {
  res.json(db.listUserRequests());
});

// GET /api/user-requests/pending-count — admin only, for badge
app.get('/api/user-requests/pending-count', requireAdmin, (req, res) => {
  res.json({ count: db.listPendingUserRequests().length });
});

// PUT /api/user-requests/:id/approve
app.put('/api/user-requests/:id/approve', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  const request = db.getUserRequest(id);
  if (!request) return res.status(404).json({ error: 'בקשה לא נמצאה' });
  if (request.status !== 'pending')
    return res.status(400).json({ error: 'הבקשה כבר טופלה' });

  // Generate username from email
  const existingUsernames = new Set(db.listUsers().map(u => u.username.toLowerCase()));
  const username = _genUsername(request.email, existingUsernames);
  const tempPw   = _genTempPassword();

  try {
    db.createUser(username, tempPw, 'viewer');
  } catch (e) {
    if (e.message.includes('UNIQUE')) {
      return res.status(409).json({ error: `שם המשתמש "${username}" כבר קיים` });
    }
    throw e;
  }

  db.approveUserRequest(id, req.user.username);
  db.logAudit(req.user.id, req.user.username, 'user_request_approved',
    `Approved request ${id} — created user: ${username}`, getClientIp(req), '');

  const fullName = `${request.first_name} ${request.last_name}`;

  // Send approval email with credentials (best-effort — user already created)
  try {
    await sendMail(
      request.email,
      'בקשתך אושרה — פרטי כניסה למערכת',
      `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
        <h2 style="color:#166534">בקשתך אושרה ✅</h2>
        <p>שלום ${fullName},</p>
        <p>בקשתך לפתיחת משתמש אושרה! להלן פרטי הכניסה שלך:</p>
        <table style="border-collapse:collapse;width:100%;margin:16px 0;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden">
          <tr style="background:#f0fdf4"><td style="padding:10px 16px;font-weight:700;color:#166534">כתובת המערכת:</td>
            <td style="padding:10px 16px"><a href="${APP_URL}">${APP_URL}</a></td></tr>
          <tr><td style="padding:10px 16px;font-weight:700;color:#475569">שם משתמש:</td>
            <td style="padding:10px 16px;font-family:monospace;font-size:1.1em">${username}</td></tr>
          <tr style="background:#f8fafc"><td style="padding:10px 16px;font-weight:700;color:#475569">סיסמה זמנית:</td>
            <td style="padding:10px 16px;font-family:monospace;font-size:1.1em">${tempPw}</td></tr>
        </table>
        <p style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:10px 14px;font-size:.9em;color:#92400e">
          ⚠️ בכניסה הראשונה תתבקש להחליף את הסיסמה הזמנית לסיסמה אישית.
        </p>
        <br><p style="color:#64748b;font-size:.88em">מערכת ניהול פרויקטים</p>
      </div>`
    );
  } catch { /* email failure must not block the response */ }

  res.json({ ok: true, username });
});

// PUT /api/user-requests/:id/reject
app.put('/api/user-requests/:id/reject', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  const request = db.getUserRequest(id);
  if (!request) return res.status(404).json({ error: 'בקשה לא נמצאה' });
  if (request.status !== 'pending')
    return res.status(400).json({ error: 'הבקשה כבר טופלה' });

  const note = String(req.body.rejection_note || '').trim().slice(0, 500);
  db.rejectUserRequest(id, req.user.username, note);
  db.logAudit(req.user.id, req.user.username, 'user_request_rejected',
    `Rejected request ${id} — ${request.email}`, getClientIp(req), '');

  const fullName = `${request.first_name} ${request.last_name}`;

  // Send rejection email (best-effort)
  try {
    await sendMail(
      request.email,
      'עדכון בקשת הצטרפות',
      `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
        <h2 style="color:#1a2a4a">עדכון לגבי בקשתך</h2>
        <p>שלום ${fullName},</p>
        <p>לצערנו, בקשתך לפתיחת משתמש במערכת לא אושרה בשלב זה.</p>
        ${note ? `<p style="background:#f1f5f9;border-radius:8px;padding:10px 14px;color:#374151"><strong>הערת המנהל:</strong> ${note}</p>` : ''}
        <p>לשאלות, ניתן לפנות ישירות לאחראי המערכת.</p>
        <br><p style="color:#64748b;font-size:.88em">מערכת ניהול פרויקטים</p>
      </div>`
    );
  } catch { /* email failure must not block the response */ }

  res.json({ ok: true });
});

// ── Warehouse inventory (shared across all users) ────────────────────────────

app.get('/api/warehouse', requireAuth, (req, res) => {
  const row = db.getWarehouse();
  let items = [];
  try { items = row ? JSON.parse(row.data) : []; } catch { items = []; }
  res.json({
    items,
    importedAt: row?.imported_at || null,
    count:      row?.count       || 0,
  });
});

app.put('/api/warehouse', requireAdmin, (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items))
    return res.status(400).json({ error: 'items must be an array' });
  db.setWarehouse(JSON.stringify(items), items.length);
  db.logAudit(req.user.id, req.user.username, 'warehouse_import',
    `Imported ${items.length} warehouse items`, getClientIp(req), '');
  res.json({ ok: true, count: items.length });
});

// ── Purchase requisitions (דרישת רכש) ────────────────────────────────────────

function parseReqItems(raw) {
  try {
    const a = JSON.parse(raw || '[]');
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

function normalizeReqItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter(it => it && typeof it === 'object')
    .map(it => ({
      source: it.source === 'warehouse' ? 'warehouse' : it.source === 'catalog' ? 'catalog' : 'pricelist',
      sku:    String(it.sku  ?? '').trim(),
      desc:   String(it.desc ?? '').trim(),
      qty:    Math.max(0, Number(it.qty) || 0),
      unit:   String(it.unit ?? '').trim(),
      price:  Number(it.price) || 0,
      cur:    String(it.cur  ?? '').trim() || 'ILS',
    }))
    .filter(it => it.sku && it.qty > 0);
}

const VALID_REQ_STATUSES = ['draft', 'pending', 'approved', 'done'];

app.get('/api/requisitions', requireAuth, (_req, res) => {
  const rows = db.listRequisitions().map(r => {
    const items = parseReqItems(r.items_json);
    return {
      id:         r.id,
      req_number: r.req_number,
      supplier:   r.supplier,
      requester:  r.requester,
      show_prices: !!r.show_prices,
      status:     r.status || 'draft',
      created_at: r.created_at,
      updated_at: r.updated_at,
      created_by: r.created_by,
      item_count: items.length,
    };
  });
  res.json({ items: rows });
});

app.get('/api/requisitions/:id', requireAuth, (req, res) => {
  const r = db.getRequisition(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json({
    id:          r.id,
    req_number:  r.req_number,
    supplier:    r.supplier,
    requester:   r.requester,
    notes:       r.notes,
    items:       parseReqItems(r.items_json),
    show_prices: !!r.show_prices,
    status:      r.status || 'draft',
    created_at:  r.created_at,
    updated_at:  r.updated_at,
    created_by:  r.created_by,
  });
});

app.patch('/api/requisitions/:id/status', requireAuth, (req, res) => {
  const existing = db.getRequisition(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const { status } = req.body || {};
  if (!VALID_REQ_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_REQ_STATUSES.join(', ')}` });
  }
  db.updateRequisitionStatus(req.params.id, status);
  db.logAudit(req.user.id, req.user.username, 'requisition_status',
    `${existing.req_number}: ${existing.status || 'draft'} → ${status}`, getClientIp(req), '');
  res.json({ ok: true });
});

app.post('/api/requisitions', requireAuth, (req, res) => {
  const { supplier, requester, notes, items, show_prices, status } = req.body || {};
  const normItems = normalizeReqItems(items);
  const id = uuidv4();
  const reqNumber = db.nextReqNumber();
  try {
    db.createRequisition({
      id, reqNumber,
      supplier:  supplier  ? String(supplier).trim().slice(0, 200)  : null,
      requester: requester ? String(requester).trim().slice(0, 100) : null,
      notes:     notes     ? String(notes).trim().slice(0, 5000)    : null,
      itemsJson: JSON.stringify(normItems),
      showPrices: show_prices !== false,
      status: VALID_REQ_STATUSES.includes(status) ? status : 'draft',
      createdBy: req.user.username || null,
    });
    db.logAudit(req.user.id, req.user.username, 'requisition_create',
      `${reqNumber} (${normItems.length} items)`, getClientIp(req), '');
    res.json({ ok: true, id, req_number: reqNumber });
  } catch (e) {
    console.error('[requisitions] create failed:', e.message);
    res.status(500).json({ error: 'Failed to create requisition' });
  }
});

app.put('/api/requisitions/:id', requireAuth, (req, res) => {
  const existing = db.getRequisition(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const { supplier, requester, notes, items, show_prices } = req.body || {};
  const normItems = normalizeReqItems(items);
  try {
    db.updateRequisition(req.params.id, {
      supplier:  supplier  ? String(supplier).trim().slice(0, 200)  : null,
      requester: requester ? String(requester).trim().slice(0, 100) : null,
      notes:     notes     ? String(notes).trim().slice(0, 5000)    : null,
      itemsJson: JSON.stringify(normItems),
      showPrices: show_prices !== false,
    });
    db.logAudit(req.user.id, req.user.username, 'requisition_update',
      `${existing.req_number} (${normItems.length} items)`, getClientIp(req), '');
    res.json({ ok: true });
  } catch (e) {
    console.error('[requisitions] update failed:', e.message);
    res.status(500).json({ error: 'Failed to update requisition' });
  }
});

app.delete('/api/requisitions/:id', requireAuth, (req, res) => {
  const existing = db.getRequisition(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.deleteRequisition(req.params.id);
  db.logAudit(req.user.id, req.user.username, 'requisition_delete',
    existing.req_number, getClientIp(req), '');
  res.json({ ok: true });
});

// ── Doc packs (תיק תיעוד) ─────────────────────────────────────────────────────

// Multer for file uploads — destination = a staging dir, we move files post-validation.
const DOC_UPLOAD_STAGING = path.join(docpack.UPLOADS_DIR, '_staging');
if (!fs.existsSync(DOC_UPLOAD_STAGING)) fs.mkdirSync(DOC_UPLOAD_STAGING, { recursive: true });

// Allowed extensions — combined with mime-type sniffing on each upload.
// SVG intentionally NOT allowed: SVG can carry <script> and our CSP allows
// 'unsafe-inline' for first-party scripts, so a stored SVG opened directly
// from /api/docpacks/:id/files/:fileId would execute in the app origin and
// steal admin sessions. (M3 from the security review.)
const ALLOWED_EXT = /\.(jpe?g|png|webp|gif|bmp|tiff?|mp4|mov|m4v|avi|mkv|webm|pdf|xlsx?|csv|docx?|pptx?|txt|zip)$/i;
const ALLOWED_KINDS = [
  'photo', 'diagram', 'network_diagram', 'site_plan',
  'video', 'pdf', 'excel', 'quote_contractor', 'quote_supplier',
  'datasheet', 'general',
];
// Default visibility per kind. Internal artifacts (quotes, drafts) never reach
// the client deliverable; they stay in the project workspace only.
const KIND_DEFAULT_VISIBILITY = {
  quote_contractor: 'internal',
  quote_supplier:   'internal',
  excel:            'internal',  // working files usually
  general:          'internal',
  // everything else → 'client' (photos, diagrams, datasheets, pdf, video)
};
const PER_PACK_QUOTA_BYTES = 2 * 1024 * 1024 * 1024; // 2GB
const PER_FILE_MAX_BYTES   = 200 * 1024 * 1024;      // 200MB

// H3 — /api/docpacks/:id/generate is expensive (pdf-to-img renders up to
// 50 pages, builds a docx, writes temp PNGs). Cap at 6/min PER USER so
// a logged-in viewer can't saturate CPU / disk.
const generateRateLimiter = rateLimit({
  windowMs: 60 * 1000, max: 6,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => (req.user && req.user.id) ? `u:${req.user.id}` : req.ip,
  message: { error: 'יותר מדי בקשות ייצוא. נסה שוב בעוד דקה.' },
});

const docPackUpload = multer({
  dest: DOC_UPLOAD_STAGING,
  limits: { fileSize: PER_FILE_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    // Reject SVG explicitly regardless of declared mime — see M3 comment above.
    if (/\.svg$/i.test(file.originalname || '') || /svg/i.test(file.mimetype || '')) {
      return cb(new Error('SVG אסור — אנא העלה PNG/JPG'));
    }
    // Accept by extension AND by mime type — both signals must be reasonable.
    const okExt  = ALLOWED_EXT.test(file.originalname || '');
    const okMime = /^(image|video)\//i.test(file.mimetype || '') ||
                   /pdf|excel|spreadsheet|word|presentation|zip|csv|octet-stream/i.test(file.mimetype || '');
    if (okExt || okMime) return cb(null, true);
    cb(new Error('סוג קובץ אסור: ' + (file.originalname || file.mimetype)));
  },
});

function sanitizeFilename(name) {
  // Strip path traversal; the result is used as the export-bundle filename.
  const base = String(name || 'תיק תיעוד').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return base || 'תיק תיעוד';
}

function defaultVisibilityForKind(kind) {
  return KIND_DEFAULT_VISIBILITY[kind] || 'client';
}

function _sanitizeContributorName(raw) {
  let s = String(raw || 'משתתף');
  // Drop control chars (incl. CR/LF) and HTML-significant chars (<>"'&`)
  s = s.replace(/[\x00-\x1f\x7f<>"'`&]/g, '');
  s = s.trim().slice(0, 60);
  return s || 'משתתף';
}

function publicFileShape(f) {
  // Shape sent to clients (admin dashboard + share page).
  return {
    id:            f.id,
    kind:          f.kind,
    original_name: f.original_name,
    mime:          f.mime,
    size:          f.size,
    caption:       f.caption,
    note:          f.note || '',
    visibility:    f.visibility || 'client',
    contributor:   f.contributor || '',
    sort_order:    f.sort_order,
    created_at:    f.created_at,
    is_linked:     !!f.external_path && !f.filename,
  };
}

app.get('/api/docpacks', requireSection('docpack'), (req, res) => {
  res.json({ packs: db.listDocPacks() });
});

app.post('/api/docpacks', requireAdmin, (req, res) => {
  const { name, type } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim())
    return res.status(400).json({ error: 'name is required' });
  const r = db.createDocPack(name.trim(), type || 'cctv', '{}', req.user.id, req.user.username);
  db.logAudit(req.user.id, req.user.username, 'docpack_create',
    `Created doc pack: ${name.trim()}`, getClientIp(req), '');
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.get('/api/docpacks/:id', requireSection('docpack'), (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  // Timeline view: newest-first
  const files = db.listDocPackFilesByDate(id).map(publicFileShape);
  let data = {};
  try { data = JSON.parse(pack.data || '{}'); } catch { data = {}; }
  const usedBytes = db.sumDocPackFileSize(id);
  res.json({
    pack: {
      id: pack.id, name: pack.name, type: pack.type, data,
      status: pack.status || 'draft',
      is_template: pack.is_template || 0,
      created_at: pack.created_at, updated_at: pack.updated_at,
      created_by_username: pack.created_by_username,
    },
    files,
    quota: { used: usedBytes, max: PER_PACK_QUOTA_BYTES },
  });
});

app.put('/api/docpacks/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  const { name, data, status } = req.body || {};
  const finalName = (name && typeof name === 'string' && name.trim()) ? name.trim() : pack.name;
  const VALID_STATUSES = ['draft','planning','execution','as-made','archived'];
  const finalStatus = (status && VALID_STATUSES.includes(status)) ? status : null;
  let dataJson = '{}';
  let dataObj = {};
  if (data && typeof data === 'object') {
    try { dataJson = JSON.stringify(data); dataObj = data; } catch { return res.status(400).json({ error: 'invalid data' }); }
  } else if (typeof data === 'string') {
    dataJson = data;
    try { dataObj = JSON.parse(data); } catch {}
  }
  db.updateDocPack(id, finalName, dataJson, finalStatus);

  // ── Sync linked datasheets to current equipment models ──────────────────────
  // When the user edits/removes equipment rows, auto-linked datasheet files for
  // removed/changed models must be cleaned up so stale PDFs don't appear in the
  // pack timeline or the generated ZIP.
  //
  // Strategy:
  //   1. Collect all model strings from cameras / backhauls / switches / others
  //   2. Resolve each model to a datasheet external_path (if found in the index)
  //   3. Delete any doc_pack_files row that is a linked datasheet (filename=NULL,
  //      external_path set) whose path is no longer in the current model set.
  //   4. Auto-attach missing datasheets for models that have one in the index.
  try {
    const allRows = [
      ...(dataObj.cameras   || []),
      ...(dataObj.backhauls || []),
      ...(dataObj.switches  || []),
      ...(dataObj.others    || []),
    ];
    // Set of external_paths that correspond to current equipment
    const wantedPaths = new Set();
    for (const row of allRows) {
      const model = String(row.model || row.mpn || row.name || '').trim();
      if (!model) continue;
      const ds = docpack.lookupDatasheet(model);
      if (ds) wantedPaths.add(ds.absPath);
    }

    // Remove linked datasheets whose model is no longer present
    const existingFiles = db.listDocPackFiles(id);
    for (const f of existingFiles) {
      if (f.filename !== null) continue;      // uploaded file, not a linked datasheet
      if (!f.external_path) continue;         // skip rows with no path
      if (!wantedPaths.has(f.external_path)) {
        db.deleteDocPackFile(f.id);           // stale — model was changed or removed
      }
    }

    // Auto-attach datasheets for models not yet in the pack
    const remainingPaths = new Set(
      db.listDocPackFiles(id)
        .filter(f => f.external_path)
        .map(f => f.external_path)
    );
    for (const row of allRows) {
      const model = String(row.model || row.mpn || row.name || '').trim();
      if (!model) continue;
      const ds = docpack.lookupDatasheet(model);
      if (!ds) continue;
      if (remainingPaths.has(ds.absPath)) continue; // already attached
      db.addDocPackFile({
        packId: id,
        kind: 'datasheet',
        filename: null,
        originalName: ds.original + '.pdf',
        mime: 'application/pdf',
        size: (() => { try { return fs.statSync(ds.absPath).size; } catch { return 0; } })(),
        caption: ds.mfr,
        note: `דף מוצר עבור ${model}`,
        visibility: 'client',
        contributor: req.user.username,
        sortOrder: Date.now() % 1_000_000,
        externalPath: ds.absPath,
      });
      remainingPaths.add(ds.absPath); // prevent double-add for duplicate models
    }
  } catch (syncErr) {
    console.warn('[docpack] datasheet sync error:', syncErr.message);
    // Non-fatal — the pack data was saved successfully
  }

  res.json({ ok: true });
});

app.delete('/api/docpacks/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  // Delete uploaded files from disk (skip linked datasheets — they live under /data/ds)
  const files = db.listDocPackFiles(id);
  for (const f of files) {
    if (!f.filename) continue; // linked-only (external_path), nothing to remove
    const p = docpack.fileDiskPath(id, f.filename);
    try { fs.unlinkSync(p); } catch {/* missing file is fine */}
  }
  try { fs.rmdirSync(docpack.packDir(id)); } catch {/* dir non-empty or missing — fine */}
  db.deleteDocPack(id); // ON DELETE CASCADE removes rows in doc_pack_files
  db.logAudit(req.user.id, req.user.username, 'docpack_delete',
    `Deleted doc pack: ${pack.name}`, getClientIp(req), '');
  res.json({ ok: true });
});

// ── Shared helpers for file uploads (admin + share-link routes) ──

// multer reports `originalname` decoded as latin1, but browsers send the filename
// as UTF-8 bytes in the multipart header. Hebrew filenames come through as
// mojibake unless we re-decode. This is a well-known multer quirk.
function fixUtf8Filename(name) {
  if (!name) return name;
  try { return Buffer.from(name, 'latin1').toString('utf8'); }
  catch { return name; }
}

async function _ingestUploadedFile(packId, req, contributor) {
  const pack = db.getDocPack(packId);
  if (!pack) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} }
    const e = new Error('Pack not found'); e.status = 404; throw e;
  }
  if (!req.file) { const e = new Error('no file uploaded'); e.status = 400; throw e; }
  // Repair Hebrew (or any non-ASCII) filename
  req.file.originalname = fixUtf8Filename(req.file.originalname);

  // Per-pack disk quota
  const used = db.sumDocPackFileSize(packId);
  if (used + req.file.size > PER_PACK_QUOTA_BYTES) {
    try { fs.unlinkSync(req.file.path); } catch {}
    const e = new Error(`חרגת ממכסת הדיסק לפרויקט (${(PER_PACK_QUOTA_BYTES/1024/1024/1024).toFixed(1)}GB)`);
    e.status = 413; throw e;
  }

  const kind = ALLOWED_KINDS.includes(req.body.kind) ? req.body.kind : 'general';
  const visibility = ['client','internal'].includes(req.body.visibility)
    ? req.body.visibility
    : defaultVisibilityForKind(kind);

  const extMatch = (req.file.originalname || '').match(/\.([a-z0-9]{2,5})$/i);
  const ext = (extMatch ? extMatch[1] : 'bin').toLowerCase();
  const newName = `${uuidv4()}.${ext}`;
  const destPath = docpack.fileDiskPath(packId, newName);
  try { fs.renameSync(req.file.path, destPath); }
  catch (e) {
    try { fs.unlinkSync(req.file.path); } catch {}
    const err = new Error('failed to move uploaded file: ' + e.message); err.status = 500; throw err;
  }

  const sortOrder = Date.now() % 1_000_000;
  const r = db.addDocPackFile({
    packId, kind,
    filename: newName,
    originalName: req.file.originalname,
    mime: req.file.mimetype,
    size: req.file.size,
    caption: req.body.caption || '',
    note: req.body.note || '',
    visibility,
    contributor,
    sortOrder,
  });
  db.updateDocPack(packId, pack.name, pack.data); // touch updated_at
  const row = db.getDocPackFile(r.lastInsertRowid);
  return publicFileShape(row);
}

app.post('/api/docpacks/:id/files', requireAdmin, docPackUpload.single('file'), async (req, res) => {
  try {
    const file = await _ingestUploadedFile(parseInt(req.params.id), req, req.user.username);
    res.json({ ok: true, file });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── Toggle is_template flag ──────────────────────────────────────────────────
app.patch('/api/docpacks/:id/template', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  const isTemplate = !!(req.body && req.body.is_template);
  db.setDocPackTemplate(id, isTemplate);
  db.logAudit(req.user.id, req.user.username, 'docpack_template_toggle',
    `Pack #${id} → is_template=${isTemplate ? 1 : 0}`, getClientIp(req), '');
  res.json({ ok: true, id, is_template: isTemplate ? 1 : 0 });
});

// ── Duplicate / save-as-template ────────────────────────────────────────────
// One endpoint, three behaviours selected by booleans in the body:
//   { strip:false, asTemplate:false, copyFiles:true  } → "שכפל" (full clone)
//   { strip:true,  asTemplate:true,  copyFiles:false } → "שמור כתבנית"
//   { strip:false, asTemplate:false, copyFiles:false } → "צור מתבנית" (from template)
// `strip` removes project-specific content; `copyFiles` physically copies the
// source pack's uploaded files (and re-links its datasheets).
app.post('/api/docpacks/:id/duplicate', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const src = db.getDocPack(id);
  if (!src) return res.status(404).json({ error: 'Pack not found' });

  const strip      = !!(req.body && req.body.strip);
  const asTemplate = !!(req.body && req.body.asTemplate);
  const copyFiles  = !!(req.body && req.body.copyFiles);

  let data = {};
  try { data = JSON.parse(src.data || '{}'); } catch { data = {}; }
  const outData = strip ? docparse.stripToTemplate(data) : data;

  const reqName = (req.body && typeof req.body.name === 'string') ? req.body.name.trim() : '';
  const name = reqName || (asTemplate ? `${src.name} — תבנית` : `${src.name} (עותק)`);

  const r = db.createDocPack(name, src.type, JSON.stringify(outData),
    req.user.id, req.user.username, asTemplate ? 1 : 0);
  const newId = r.lastInsertRowid;

  let filesCopied = 0;
  if (copyFiles) {
    let usedBytes = 0;
    for (const f of db.listDocPackFiles(id)) {
      // Linked datasheet (no physical file) — just re-create the link row.
      if (!f.filename) {
        if (!f.external_path) continue;
        db.addDocPackFile({
          packId: newId, kind: f.kind, filename: null,
          originalName: f.original_name, mime: f.mime, size: f.size,
          caption: f.caption, note: f.note, visibility: f.visibility,
          contributor: req.user.username, sortOrder: f.sort_order,
          externalPath: f.external_path,
        });
        filesCopied++;
        continue;
      }
      const srcPath = docpack.fileDiskPath(id, f.filename);
      if (!fs.existsSync(srcPath)) continue;
      usedBytes += f.size || 0;
      if (usedBytes > PER_PACK_QUOTA_BYTES) break; // safety: don't blow the quota
      const ext = (f.filename.match(/\.([a-z0-9]{2,5})$/i) || [, 'bin'])[1].toLowerCase();
      const newName = `${uuidv4()}.${ext}`;
      try { fs.copyFileSync(srcPath, docpack.fileDiskPath(newId, newName)); }
      catch { continue; }
      db.addDocPackFile({
        packId: newId, kind: f.kind, filename: newName,
        originalName: f.original_name, mime: f.mime, size: f.size,
        caption: f.caption, note: f.note, visibility: f.visibility,
        contributor: req.user.username, sortOrder: f.sort_order,
      });
      filesCopied++;
    }
  }

  db.logAudit(req.user.id, req.user.username, 'docpack_duplicate',
    `Duplicated pack #${id} → #${newId} (${asTemplate ? 'template' : 'project'}${strip ? ', stripped' : ''}, ${filesCopied} files)`,
    getClientIp(req), '');
  res.json({ ok: true, id: newId, is_template: asTemplate ? 1 : 0, files_copied: filesCopied });
});

// ── Import + analyse an existing "תיק תיעוד" Word document ───────────────────
// Parses the uploaded .docx into a pack `data` object, creates a new pack (or
// template), keeps the source .docx attached as an internal reference file, and
// returns an analysis summary describing what was detected.
app.post('/api/docpacks/import', requireAdmin, docPackUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
  req.file.originalname = fixUtf8Filename(req.file.originalname);
  const cleanup = () => { try { fs.unlinkSync(req.file.path); } catch {} };

  if (!/\.docx$/i.test(req.file.originalname)) {
    cleanup();
    return res.status(400).json({ error: 'נא להעלות קובץ Word בפורמט .docx' });
  }

  let parsed;
  try {
    const buf = fs.readFileSync(req.file.path);
    parsed = await docparse.parseDocxToPackData(buf, { geminiApiKey: process.env.GEMINI_API_KEY });
  } catch (e) {
    cleanup();
    return res.status(400).json({ error: 'ניתוח הקובץ נכשל: ' + e.message });
  }

  const asTemplate = !!(req.body && (req.body.asTemplate === '1' || req.body.asTemplate === 'true' || req.body.asTemplate === true));
  let data = parsed.data || {};
  if (asTemplate) data = docparse.stripToTemplate(data);

  const reqName = (req.body && typeof req.body.name === 'string') ? req.body.name.trim() : '';
  const name = reqName || (!asTemplate && data.site_name) ||
    req.file.originalname.replace(/\.docx$/i, '').trim() || 'תיק מיובא';

  const r = db.createDocPack(name, 'cctv', JSON.stringify(data),
    req.user.id, req.user.username, asTemplate ? 1 : 0);
  const newId = r.lastInsertRowid;

  // Keep the original .docx as an internal reference file (provenance).
  try {
    const newName = `${uuidv4()}.docx`;
    fs.renameSync(req.file.path, docpack.fileDiskPath(newId, newName));
    db.addDocPackFile({
      packId: newId, kind: 'general', filename: newName,
      originalName: req.file.originalname, mime: req.file.mimetype, size: req.file.size,
      caption: 'מקור הייבוא', note: 'הקובץ המקורי שממנו יובא התיק',
      visibility: 'internal', contributor: req.user.username, sortOrder: 0,
    });
  } catch {
    cleanup();
  }

  db.logAudit(req.user.id, req.user.username, 'docpack_import',
    `Imported pack from "${req.file.originalname}" → #${newId} (${asTemplate ? 'template' : 'project'})`,
    getClientIp(req), '');
  res.json({ ok: true, id: newId, is_template: asTemplate ? 1 : 0, analysis: parsed.analysis });
});

// Catalog item file upload — saves to DS_PATH/catalog/ and returns a /ds/catalog/ URL.
// Stored on the server (not localStorage base64) so large PDFs don't get truncated.
app.post('/api/catalog/upload', requireAuth, docPackUpload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
    req.file.originalname = fixUtf8Filename(req.file.originalname);
    // Optional target subfolder (e.g. manufacturer name); sanitized, defaults to 'catalog'
    const rawFolder = (req.body && req.body.folder) ? String(req.body.folder) : 'catalog';
    const folder = rawFolder.replace(/[^A-Za-z0-9 _.-]+/g, '_').replace(/\.\.+/g, '_').slice(0, 40) || 'catalog';
    const dir = path.join(DS_PATH, folder);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Keep a readable, collision-safe name: <original-base>__<short-uuid>.<ext>
    const orig = req.file.originalname || 'file';
    const extMatch = orig.match(/\.([a-z0-9]{2,5})$/i);
    const ext = (extMatch ? extMatch[1] : 'bin').toLowerCase();
    // Prefer a client-supplied base name (product model code); fall back to original filename
    const rawBase = (req.body && req.body.basename) ? String(req.body.basename) : orig.replace(/\.[^.]+$/, '');
    const base = (rawBase.replace(/[/\\:*?"<>|\s]+/g, '_').slice(0, 60)) || 'file';
    const newName = `${base}__${uuidv4().slice(0, 8)}.${ext}`;
    const destPath = path.join(dir, newName);
    fs.renameSync(req.file.path, destPath);
    db.logAudit(req.user.id, req.user.username, 'catalog_file_upload', folder + '/' + newName, getClientIp(req), '');
    res.json({ ok: true, url: '/ds/' + encodeURIComponent(folder) + '/' + encodeURIComponent(newName),
               name: req.file.originalname, size: req.file.size, type: req.file.mimetype });
  } catch (e) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} }
    res.status(500).json({ error: e.message });
  }
});

// Resolve a doc-pack file by trying multiple historical upload locations.
// Earlier deploys without DOC_PACK_UPLOADS_DIR landed files under
// <app>/data/doc_packs (ephemeral). Newer deploys use /data/doc_packs
// (persistent). For backward compat we try several paths.
function _resolveDocPackFilePath(packId, f) {
  if (!f) return null;
  if (f.external_path && fs.existsSync(f.external_path)) return f.external_path;
  if (!f.filename) return null;
  const candidates = [
    docpack.fileDiskPath(packId, f.filename),
    path.join('/data/doc_packs', String(packId), f.filename),
    path.join(__dirname, 'data', 'doc_packs', String(packId), f.filename),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

// Admin-only diagnostic: returns the resolved disk path for each file in a pack
// and whether it exists. Use to debug "upload appears in timeline but preview blank".
// MUST be declared BEFORE the catch-all :fileId route below — Express matches
// in registration order and `:fileId` would otherwise eat `_diag` as a parameter.
// M2 — paths are redacted so a compromised admin session learns less about
// the host filesystem layout than the raw paths would expose.
const _APP_DIR_REDACTED = '<APP>';
function _redactPath(p) {
  if (!p) return p;
  return String(p)
    .replace(__dirname, _APP_DIR_REDACTED)
    .replace(/^\/opt\/render\/project\/src/, _APP_DIR_REDACTED);
}
app.get('/api/docpacks/:id/files/_diag', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'pack not found' });
  const files = db.listDocPackFiles(id);
  res.json({
    UPLOADS_DIR: _redactPath(docpack.UPLOADS_DIR),
    DOC_PACK_UPLOADS_DIR_env: process.env.DOC_PACK_UPLOADS_DIR ? '(set)' : '(unset)',
    files: files.map(f => ({
      id: f.id,
      kind: f.kind,
      filename: f.filename,
      external_path: _redactPath(f.external_path),
      resolved: _redactPath(_resolveDocPackFilePath(id, f)),
      exists: !!_resolveDocPackFilePath(id, f),
    })),
  });
});

app.get('/api/docpacks/:id/files/:fileId', requireSection('docpack'), (req, res) => {
  const id = parseInt(req.params.id);
  const fileId = parseInt(req.params.fileId);
  const f = db.getDocPackFile(fileId);
  if (!f || f.pack_id !== id) return res.status(404).send('Not found');
  const p = _resolveDocPackFilePath(id, f);
  if (!p) {
    console.warn(`[docpack] file missing on disk: pack=${id} file=${fileId} name=${f.filename}`);
    return res.status(404).send('Missing on disk');
  }
  // Defense-in-depth: any non-image content gets X-Content-Type-Options and
  // a tight CSP via response header. Prevents stored-XSS even if a bad file
  // slipped past the upload filter.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  res.sendFile(p);
});

app.delete('/api/docpacks/:id/files/:fileId', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const fileId = parseInt(req.params.fileId);
  const f = db.getDocPackFile(fileId);
  if (!f || f.pack_id !== id) return res.status(404).json({ error: 'Not found' });
  // Skip external_path — those PDFs are shared from /data/ds
  if (f.filename) try { fs.unlinkSync(docpack.fileDiskPath(id, f.filename)); } catch {}
  db.deleteDocPackFile(fileId);
  res.json({ ok: true });
});

app.patch('/api/docpacks/:id/files/:fileId', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const fileId = parseInt(req.params.fileId);
  const f = db.getDocPackFile(fileId);
  if (!f || f.pack_id !== id) return res.status(404).json({ error: 'Not found' });
  const fields = {};
  if (req.body?.caption    !== undefined) fields.caption    = req.body.caption;
  if (req.body?.sort_order !== undefined) fields.sortOrder  = req.body.sort_order;
  if (req.body?.visibility !== undefined && ['client','internal'].includes(req.body.visibility))
                                          fields.visibility = req.body.visibility;
  if (req.body?.note       !== undefined) fields.note       = req.body.note;
  if (req.body?.kind       !== undefined && ALLOWED_KINDS.includes(req.body.kind))
                                          fields.kind       = req.body.kind;
  db.updateDocPackFileMeta(fileId, fields);
  res.json({ ok: true });
});

// ── Planning portfolios (תיק תכנון / תיעוד) ──────────────────────────────────

const PLANNING_UPLOADS_DIR = path.join(path.dirname(docpack.UPLOADS_DIR), 'planning_uploads');
if (!fs.existsSync(PLANNING_UPLOADS_DIR)) fs.mkdirSync(PLANNING_UPLOADS_DIR, { recursive: true });
const PLANNING_STAGING = path.join(PLANNING_UPLOADS_DIR, '_staging');
if (!fs.existsSync(PLANNING_STAGING)) fs.mkdirSync(PLANNING_STAGING, { recursive: true });

const planningUpload = multer({
  dest: PLANNING_STAGING,
  limits: { fileSize: PER_FILE_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (/\.svg$/i.test(file.originalname || '') || /svg/i.test(file.mimetype || ''))
      return cb(new Error('SVG אסור'));
    const okExt  = ALLOWED_EXT.test(file.originalname || '');
    const okMime = /^(image|video)\//i.test(file.mimetype || '') ||
                   /pdf|excel|spreadsheet|word|presentation|zip|csv|octet-stream/i.test(file.mimetype || '');
    if (okExt || okMime) return cb(null, true);
    cb(new Error('סוג קובץ אסור: ' + (file.originalname || file.mimetype)));
  },
});

function planningFilePath(portfolioId, filename) {
  const dir = path.join(PLANNING_UPLOADS_DIR, String(portfolioId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, filename);
}

app.get('/api/planning', requireAuth, (req, res) => {
  res.json(db.listPlanningPortfolios());
});

app.post('/api/planning', requireAdmin, (req, res) => {
  const { name, project_number, client, site, date } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'שם חסר' });
  const r = db.createPlanningPortfolio(name.trim(), project_number, client, site, date, req.user.username);
  const portfolio = db.getPlanningPortfolio(r.lastInsertRowid);
  db.logAudit(req.user.id, req.user.username, 'create_planning', `id=${portfolio.id} name=${portfolio.name}`, getClientIp(req), '');
  res.json(portfolio);
});

app.get('/api/planning/:id', requireAuth, (req, res) => {
  const portfolio = db.getPlanningPortfolio(parseInt(req.params.id));
  if (!portfolio) return res.status(404).json({ error: 'לא נמצא' });
  res.json({ ...portfolio, files: db.listPlanningFiles(portfolio.id) });
});

app.put('/api/planning/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (!db.getPlanningPortfolio(id)) return res.status(404).json({ error: 'לא נמצא' });
  db.updatePlanningPortfolio(id, req.body);
  res.json({ ok: true });
});

app.delete('/api/planning/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (!db.getPlanningPortfolio(id)) return res.status(404).json({ error: 'לא נמצא' });
  db.listPlanningFiles(id).forEach(f => {
    try { fs.unlinkSync(planningFilePath(id, f.filename)); } catch {}
  });
  db.deletePlanningPortfolio(id);
  db.logAudit(req.user.id, req.user.username, 'delete_planning', `id=${id}`, getClientIp(req), '');
  res.json({ ok: true });
});

app.post('/api/planning/:id/files', requireAdmin, planningUpload.single('file'), (req, res) => {
  const portfolioId = parseInt(req.params.id);
  if (!db.getPlanningPortfolio(portfolioId)) {
    if (req.file) try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(404).json({ error: 'לא נמצא' });
  }
  if (!req.file) return res.status(400).json({ error: 'קובץ חסר' });
  req.file.originalname = fixUtf8Filename(req.file.originalname);
  const section = String(req.body.section || 'general');
  const extMatch = (req.file.originalname || '').match(/\.([a-z0-9]{2,5})$/i);
  const ext = (extMatch ? extMatch[1] : 'bin').toLowerCase();
  const newName = `${uuidv4()}.${ext}`;
  const destPath = planningFilePath(portfolioId, newName);
  try { fs.renameSync(req.file.path, destPath); }
  catch (e) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(500).json({ error: 'שגיאת שמירת קובץ' });
  }
  const r = db.addPlanningFile({
    portfolioId, section, filename: newName,
    originalName: req.file.originalname,
    mime: req.file.mimetype, size: req.file.size,
    caption: req.body.caption || '',
  });
  res.json(db.getPlanningFile(r.lastInsertRowid));
});

app.delete('/api/planning/:id/files/:fileId', requireAdmin, (req, res) => {
  const portfolioId = parseInt(req.params.id);
  const fileId      = parseInt(req.params.fileId);
  const file = db.getPlanningFile(fileId);
  if (!file || file.portfolio_id !== portfolioId) return res.status(404).json({ error: 'לא נמצא' });
  try { fs.unlinkSync(planningFilePath(portfolioId, file.filename)); } catch {}
  db.deletePlanningFile(fileId);
  res.json({ ok: true });
});

app.get('/api/planning/:id/files/:fileId', requireAuth, (req, res) => {
  const portfolioId = parseInt(req.params.id);
  const fileId      = parseInt(req.params.fileId);
  const file = db.getPlanningFile(fileId);
  if (!file || file.portfolio_id !== portfolioId) return res.status(404).json({ error: 'לא נמצא' });
  const diskPath = planningFilePath(portfolioId, file.filename);
  if (!fs.existsSync(diskPath)) return res.status(404).json({ error: 'קובץ לא נמצא' });
  res.setHeader('Content-Type', file.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.original_name)}`);
  fs.createReadStream(diskPath).pipe(res);
});

// ── Datasheet search (autocomplete for equipment "model" inputs) ──
app.get('/api/datasheets/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ matches: [] });
  const cat = ['cameras','backhauls','switches'].includes(req.query.cat) ? req.query.cat : null;
  res.json({ matches: docpack.searchDatasheets(q, 10, cat) });
});

// Admin can force a re-index after adding new PDFs under /data/ds
app.post('/api/datasheets/reindex', requireAdmin, (req, res) => {
  const n = docpack.buildDatasheetIndex();
  res.json({ ok: true, count: n });
});

// ── DS Finder background worker routes ───────────────────────────────────────

const dsfCatalogLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many catalog sync requests' },
});

// Status: pending/found/not_found/error counts + last-run timestamps
app.get('/api/admin/ds-finder/status', requireAdmin, (_req, res) => {
  res.json(dsFinder.getStatus());
});

// Diagnostic: test PDF rendering on this server — renders 1 page from
// a known-good datasheet and reports success/failure + timing.
// GET /api/admin/test-pdf-render
app.get('/api/admin/test-pdf-render', requireAdmin, async (req, res) => {
  const os = require('os');
  const testModel = req.query.model || 'DS-1227ZJ';
  const ds = docpack.lookupDatasheet(testModel);
  if (!ds) return res.json({ ok: false, error: 'model not in index: ' + testModel });
  if (!fs.existsSync(ds.absPath)) return res.json({ ok: false, error: 'file missing: ' + ds.absPath });
  const tmpDir = path.join(os.tmpdir(), 'dp_test_' + Date.now());
  fs.mkdirSync(tmpDir, { recursive: true });
  const t0 = Date.now();
  try {
    const { pdf } = await import('pdf-to-img');
    const doc = await pdf(ds.absPath, { scale: 1.5 });
    let n = 0;
    for await (const buf of doc) {
      const p = path.join(tmpDir, `page_${++n}.png`);
      fs.writeFileSync(p, buf);
      if (n >= 1) break;
    }
    const elapsed = Date.now() - t0;
    // cleanup
    try { for (let i = 1; i <= n; i++) fs.unlinkSync(path.join(tmpDir, `page_${i}.png`)); fs.rmdirSync(tmpDir); } catch {}
    return res.json({ ok: true, model: testModel, pages: n, ms: elapsed, path: ds.absPath });
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true }); } catch {}
    return res.json({ ok: false, error: e.message, model: testModel, path: ds.absPath });
  }
});

// List queue items (most recent first, optional ?status= filter)
app.get('/api/admin/ds-finder/list', requireAdmin, (req, res) => {
  // By default exclude 'found' items — they don't need attention.
  // Pass ?status=found or ?status=all to include them.
  const status = req.query.status;
  let items;
  if (status === 'all') {
    items = db.listDsQueue(null, 2000);
  } else if (status) {
    items = db.listDsQueue(status, 500);
  } else {
    items = db.listDsQueueActive(500); // default: pending + error + not_found only
  }
  res.json({ items });
});

// Manual trigger: populate queue + process 10 items immediately
app.post('/api/admin/ds-finder/run', requireAdmin, (req, res) => {
  setImmediate(async () => {
    try {
      await dsFinder.populateQueue();
      await dsFinder.processQueue(10);
    } catch (e) {
      console.error('[ds-finder] manual run error:', e.message);
    }
  });
  db.logAudit(req.user.id, req.user.username, 'ds_finder_run',
    'Manual ds-finder triggered', getClientIp(req), '');
  res.json({ ok: true });
});

// Pause the background worker (intervals keep running, processQueue no-ops)
app.post('/api/admin/ds-finder/pause', requireAdmin, (req, res) => {
  dsFinder.pauseWorker();
  db.logAudit(req.user.id, req.user.username, 'ds_finder_pause', 'Worker paused', getClientIp(req), '');
  res.json({ ok: true, paused: true });
});

// Resume the background worker
app.post('/api/admin/ds-finder/resume', requireAdmin, (req, res) => {
  dsFinder.resumeWorker();
  db.logAudit(req.user.id, req.user.username, 'ds_finder_resume', 'Worker resumed', getClientIp(req), '');
  res.json({ ok: true, paused: false });
});

// Manual URL download: any authenticated user can download a datasheet PDF
app.post('/api/admin/ds-finder/manual', requireAuth, async (req, res) => {
  const { model, manufacturer, url } = req.body || {};
  if (!model || !manufacturer || !url) {
    return res.status(400).json({ error: 'model, manufacturer and url are required' });
  }
  try {
    const result = await dsFinder.downloadFromUrl(model.trim(), manufacturer.trim(), url.trim());
    if (result.success) {
      const filename = path.basename(result.path);
      db.logAudit(req.user.id, req.user.username, 'ds_finder_manual',
        `${manufacturer}/${model} → ${filename}`, getClientIp(req), url);
      res.json({ ok: true, path: result.path, filename, foundViaSearch: result.foundViaSearch || false });
    } else {
      res.status(422).json({ ok: false, error: result.error });
    }
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Per-manufacturer settings: list with per-manufacturer stats
app.get('/api/admin/ds-finder/manufacturers', requireAdmin, (_req, res) => {
  res.json({ manufacturers: db.listDsFinderManufacturers() });
});

// Per-manufacturer settings: toggle enabled/disabled
app.put('/api/admin/ds-finder/manufacturers/:mfr', requireAdmin, (req, res) => {
  const mfr     = req.params.mfr;
  const enabled = req.body.enabled !== false && req.body.enabled !== 0;
  db.setDsFinderSetting(mfr, enabled);
  db.logAudit(req.user.id, req.user.username, 'ds_finder_setting',
    `${mfr}: ${enabled ? 'enabled' : 'disabled'}`, getClientIp(req), '');
  res.json({ ok: true, manufacturer: mfr, enabled });
});

// Reset backoff: set next_retry_at=now for all error items so they get processed on next run
app.post('/api/admin/ds-finder/reset-errors', requireAdmin, (req, res) => {
  const info = db.resetDsQueueErrors();
  db.logAudit(req.user.id, req.user.username, 'ds_finder_reset', `Reset ${info.changes} error items`, getClientIp(req), '');
  res.json({ ok: true, count: info.changes });
});

// Catalog sync: browser sends catalog items missing datasheets
app.post('/api/admin/ds-finder/catalog', requireAdmin, dsfCatalogLimiter, (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items must be an array' });
  if (items.length > 500)    return res.status(400).json({ error: 'too many items (max 500)' });
  const added = dsFinder.addCatalogItems(items);
  res.json({ ok: true, added });
});

// ── Equipment entry with auto-datasheet attach ──
function _appendEquipment(packId, payload, contributor) {
  const pack = db.getDocPack(packId);
  if (!pack) { const e = new Error('Pack not found'); e.status = 404; throw e; }
  const { table, row } = payload || {};
  if (!['cameras','backhauls','switches'].includes(table)) {
    const e = new Error('table must be one of cameras|backhauls|switches'); e.status = 400; throw e;
  }
  if (!row || typeof row !== 'object') {
    const e = new Error('row object is required'); e.status = 400; throw e;
  }

  // L6 — Whitelist row fields per-table so a hostile share-link contributor
  // cannot pump arbitrary keys + values into the pack.data JSON (DB bloat or
  // future XSS sink). Each field is also clipped to 200 chars.
  const ROW_FIELDS = {
    cameras:   ['idx','cabinet','name','model','port','ip','location'],
    backhauls: ['idx','type','mpn','vendor','location','ip'],
    switches:  ['idx','name','mpn','vendor','ip'],
  };
  const clean = {};
  for (const k of ROW_FIELDS[table]) {
    if (row[k] === undefined || row[k] === null) continue;
    clean[k] = String(row[k]).slice(0, 200);
  }

  let data = {};
  try { data = JSON.parse(pack.data || '{}'); } catch {}
  if (!Array.isArray(data[table])) data[table] = [];
  const enriched = { ...clean, _contributor: contributor || '' };
  data[table].push(enriched);
  db.updateDocPack(packId, pack.name, JSON.stringify(data));

  // Auto-attach datasheet if we can identify the model
  const model = clean.model || clean.mpn || clean.name;
  let attachedFile = null;
  if (model) {
    const ds = docpack.lookupDatasheet(model);
    if (ds) {
      // Don't dupe: check if this external_path is already attached to this pack
      const existing = db.listDocPackFiles(packId)
        .find(f => f.external_path === ds.absPath);
      if (!existing) {
        const r = db.addDocPackFile({
          packId,
          kind: 'datasheet',
          filename: null,
          originalName: ds.original + '.pdf',
          mime: 'application/pdf',
          size: (() => { try { return fs.statSync(ds.absPath).size; } catch { return 0; } })(),
          caption: ds.mfr,
          note: `דף מוצר עבור ${model}`,
          visibility: 'client',
          contributor: contributor || '',
          sortOrder: Date.now() % 1_000_000,
          externalPath: ds.absPath,
        });
        attachedFile = publicFileShape(db.getDocPackFile(r.lastInsertRowid));
      } else {
        attachedFile = publicFileShape(existing);
      }
    }
  }

  return { table, row: enriched, attached_datasheet: attachedFile, data };
}

app.post('/api/docpacks/:id/equipment', requireAdmin, (req, res) => {
  try {
    const r = _appendEquipment(parseInt(req.params.id), req.body || {}, req.user.username);
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Idempotent: attach a datasheet PDF to a pack by model lookup, WITHOUT
// touching the equipment lists. Used when the admin edits a model field
// inline in the equipment table (the row already exists; we just need to
// make sure the matching datasheet is in the appendix).
app.post('/api/docpacks/:id/datasheets/attach', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  const model = String(req.body?.model || '').trim();
  if (!model) return res.status(400).json({ error: 'model is required' });

  const ds = docpack.lookupDatasheet(model);
  if (!ds) return res.json({ ok: true, found: false });

  const existing = db.listDocPackFiles(id).find(f => f.external_path === ds.absPath);
  if (existing) {
    return res.json({ ok: true, found: true, attached: false, file: publicFileShape(existing) });
  }

  const r = db.addDocPackFile({
    packId: id,
    kind: 'datasheet',
    filename: null,
    originalName: ds.original + '.pdf',
    mime: 'application/pdf',
    size: (() => { try { return fs.statSync(ds.absPath).size; } catch { return 0; } })(),
    caption: ds.mfr,
    note: `דף מוצר עבור ${model}`,
    visibility: 'client',
    contributor: req.user.username,
    sortOrder: Date.now() % 1_000_000,
    externalPath: ds.absPath,
  });
  db.updateDocPack(id, pack.name, pack.data);
  res.json({ ok: true, found: true, attached: true, file: publicFileShape(db.getDocPackFile(r.lastInsertRowid)) });
});

// Sync linked datasheets: remove stale ones, re-resolve broken paths, auto-attach missing.
// Also fixes external_path entries that point to a different machine/OS
// (e.g. C:\Mexico\ds\... stored from a dev machine, needs to become
// /opt/render/project/src/ds/... on the Render server).
app.post('/api/docpacks/:id/cleanup-datasheets', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  let dataObj = {};
  try { dataObj = JSON.parse(pack.data || '{}'); } catch {}

  const allRows = [
    ...(dataObj.cameras   || []),
    ...(dataObj.backhauls || []),
    ...(dataObj.switches  || []),
    ...(dataObj.others    || []),
  ];

  // Build the set of current wanted external_paths (re-resolved via live index)
  const wantedByModel = new Map(); // model → ds
  const wantedPaths   = new Set();
  for (const row of allRows) {
    const model = String(row.model || row.mpn || row.name || '').trim();
    if (!model) continue;
    const ds = docpack.lookupDatasheet(model);
    if (ds) { wantedPaths.add(ds.absPath); wantedByModel.set(model, ds); }
  }

  const existingFiles = db.listDocPackFiles(id);
  let removed = 0, fixed = 0;

  for (const f of existingFiles) {
    if (f.filename !== null) continue;  // uploaded file — skip
    if (!f.external_path) continue;

    // ── Fix stale OS paths (e.g. Windows path on a Linux server) ──
    if (!fs.existsSync(f.external_path)) {
      const modelHint = (f.original_name || path.basename(f.external_path))
        .replace(/\.pdf$/i, '');
      const ds = modelHint ? docpack.lookupDatasheet(modelHint) : null;
      if (ds && fs.existsSync(ds.absPath)) {
        db.updateDocPackFileExternalPath(f.id, ds.absPath);
        fixed++;
        continue; // path fixed — keep the file
      }
    }

    // ── Remove datasheets no longer matching current equipment ──
    if (!wantedPaths.has(f.external_path)) {
      db.deleteDocPackFile(f.id);
      removed++;
    }
  }

  // ── Auto-attach missing datasheets for current equipment ──
  const currentPaths = new Set(
    db.listDocPackFiles(id).filter(f => f.external_path).map(f => f.external_path)
  );
  let added = 0;
  for (const ds of wantedByModel.values()) {
    if (currentPaths.has(ds.absPath)) continue;
    const model = [...wantedByModel.entries()].find(([,v])=>v===ds)?.[0] || ds.original;
    db.addDocPackFile({
      packId: id, kind: 'datasheet', filename: null,
      originalName: ds.original + '.pdf', mime: 'application/pdf',
      size: (() => { try { return fs.statSync(ds.absPath).size; } catch { return 0; } })(),
      caption: ds.mfr, note: `דף מוצר עבור ${model}`,
      visibility: 'client', contributor: req.user.username,
      sortOrder: Date.now() % 1_000_000, externalPath: ds.absPath,
    });
    currentPaths.add(ds.absPath);
    added++;
  }

  res.json({ ok: true, removed, fixed, added });
});

app.post('/api/docpacks/:id/generate', requireSection('docpack'), generateRateLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });

  // ── Phase 1: sweep + attach datasheets (defensive — never fail the whole
  // export just because the sweep encountered a bad row) ──
  try {
    const swept = docpack.sweepAndAttachDatasheets(id, req.user.username);
    if (swept > 0) console.log(`[docpack] export-sweep attached ${swept} datasheet(s) to pack ${id}`);
  } catch (e) {
    console.warn('[docpack] sweep skipped due to error:', e.message, e.stack);
  }

  // ── Phase 2: render the docx — failures here should return JSON to the client ──
  let buf;
  try {
    buf = await docpack.generateDocPack(id);
  } catch (e) {
    console.error('[docpack] generate failed:', e.message);
    console.error(e.stack);
    // Include the error properties from docxtemplater if present
    let detail = e.message || 'Generation failed';
    if (e.properties && e.properties.errors) {
      const subErrs = e.properties.errors.slice(0, 3).map(x => x.message || String(x)).join(' | ');
      detail = `${detail} — sub-errors: ${subErrs}`;
    }
    return res.status(500).json({ error: detail });
  }

  try {
    const filename = sanitizeFilename(pack.name) + '.docx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition',
      `attachment; filename="docpack.docx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('Content-Length', buf.length);
    db.logAudit(req.user.id, req.user.username, 'export',
      `docpack:${pack.name}`, getClientIp(req), '');
    res.end(buf);
  } catch (e) {
    console.error('[docpack] send failed:', e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to send docx: ' + e.message });
  }
});

// ── Share tokens (admin) ──

function _genToken() {
  return require('crypto').randomBytes(24).toString('hex');
}

app.post('/api/docpacks/:id/shares', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const pack = db.getDocPack(id);
  if (!pack) return res.status(404).json({ error: 'Pack not found' });
  const token = _genToken();
  const expiresAt = req.body?.expires_at || null;
  db.createDocPackShare(id, token, req.user.username, expiresAt);
  db.logAudit(req.user.id, req.user.username, 'docpack_share_create',
    `Created share link for doc pack: ${pack.name}`, getClientIp(req), '');
  res.json({ ok: true, token, url: `/public/docpack/${token}` });
});

app.get('/api/docpacks/:id/shares', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  res.json({ shares: db.listDocPackShares(id) });
});

app.delete('/api/docpacks/:id/shares/:shareId', requireAdmin, (req, res) => {
  const shareId = parseInt(req.params.shareId);
  db.revokeDocPackShare(shareId);
  db.logAudit(req.user.id, req.user.username, 'docpack_share_revoke',
    `Revoked share link id=${shareId} for pack id=${req.params.id}`, getClientIp(req), '');
  res.json({ ok: true });
});

// ── Public share-link routes (no auth, token-validated) ──

function _validateShare(token) {
  const row = db.getDocPackShareByToken(token);
  if (!row) return { error: 'invalid', status: 404 };
  if (row.revoked_at) return { error: 'revoked', status: 410 };
  if (row.expires_at && new Date(row.expires_at) < new Date())
    return { error: 'expired', status: 410 };
  const pack = db.getDocPack(row.pack_id);
  if (!pack) return { error: 'pack missing', status: 410 };
  db.touchDocPackShare(row.id);
  return { row, pack };
}

const shareUploadLimiter = rateLimit({
  windowMs: 60 * 1000, max: 60, // 60 uploads/min per IP
  standardHeaders: true, legacyHeaders: false,
});

app.get('/api/share/:token', shareUploadLimiter, (req, res) => {
  const v = _validateShare(req.params.token);
  if (v.error) return res.status(v.status).json({ error: v.error });
  let data = {};
  try { data = JSON.parse(v.pack.data || '{}'); } catch {}
  // Only client-visible files surface in the share view
  const files = db.listDocPackFilesByDate(v.pack.id)
    .filter(f => (f.visibility || 'client') === 'client')
    .map(publicFileShape);
  res.json({
    pack: {
      id: v.pack.id, name: v.pack.name, type: v.pack.type,
      data: { cameras: data.cameras || [], backhauls: data.backhauls || [], switches: data.switches || [] },
    },
    files,
  });
});

app.post('/api/share/:token/equipment', shareUploadLimiter, (req, res) => {
  const v = _validateShare(req.params.token);
  if (v.error) return res.status(v.status).json({ error: v.error });
  // H1 — strip HTML / control / quote chars at WRITE time. The name is stored
  // in many places (contributor field, _contributor in row JSON, audit detail)
  // and we cannot rely on every future render path remembering to escape it.
  const name = _sanitizeContributorName(req.header('X-Contributor-Name'));
  const contributor = `share:${v.row.id}:${name}`;
  try {
    const r = _appendEquipment(v.pack.id, req.body || {}, contributor);
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/share/:token/files', shareUploadLimiter, docPackUpload.single('file'), async (req, res) => {
  const v = _validateShare(req.params.token);
  if (v.error) { if (req.file) try { fs.unlinkSync(req.file.path); } catch {} return res.status(v.status).json({ error: v.error }); }
  // H1 — strip HTML / control / quote chars at WRITE time. The name is stored
  // in many places (contributor field, _contributor in row JSON, audit detail)
  // and we cannot rely on every future render path remembering to escape it.
  const name = _sanitizeContributorName(req.header('X-Contributor-Name'));
  const contributor = `share:${v.row.id}:${name}`;
  try {
    const file = await _ingestUploadedFile(v.pack.id, req, contributor);
    res.json({ ok: true, file });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/share/:token/datasheets/search', shareUploadLimiter, (req, res) => {
  const v = _validateShare(req.params.token);
  if (v.error) return res.status(v.status).json({ error: v.error });
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ matches: [] });
  const cat = ['cameras','backhauls','switches'].includes(req.query.cat) ? req.query.cat : null;
  res.json({ matches: docpack.searchDatasheets(q, 10, cat) });
});

app.get('/api/share/:token/files/:fileId', shareUploadLimiter, (req, res) => {
  const v = _validateShare(req.params.token);
  if (v.error) return res.status(v.status).send('Not found');
  const f = db.getDocPackFile(parseInt(req.params.fileId));
  if (!f || f.pack_id !== v.pack.id) return res.status(404).send('Not found');
  if ((f.visibility || 'client') !== 'client') return res.status(403).send('Forbidden');
  const p = f.filename ? docpack.fileDiskPath(f.pack_id, f.filename) : f.external_path;
  if (!p || !fs.existsSync(p)) return res.status(404).send('Missing on disk');
  res.sendFile(p);
});

// Serve the contractor-facing HTML page (token rendered into it)
app.get('/public/docpack/:token', (req, res) => {
  const v = _validateShare(req.params.token);
  // Even on error, still serve the page; it'll show a friendly "invalid link" state via API call.
  const sharePath = path.join(__dirname, 'share.html');
  if (!fs.existsSync(sharePath)) return res.status(500).send('share.html missing');
  let html = fs.readFileSync(sharePath, 'utf8');
  html = html.replace(/\{\{TOKEN\}\}/g, req.params.token);
  res.set('Content-Type', 'text/html; charset=utf-8').send(html);
});

// ── Exchange rates (Bank of Israel) ──────────────────────────────────────────

let _ratesCache = null, _ratesFetchedAt = 0;

app.get('/api/rates', requireAuth, async (req, res) => {
  if (_ratesCache && Date.now() - _ratesFetchedAt < 60 * 60 * 1000) {
    return res.json(_ratesCache);
  }
  try {
    const r = await fetch('https://boi.org.il/PublicApi/GetExchangeRates');
    const j = await r.json();
    const rates = {};
    for (const item of (j.exchangeRates || [])) {
      if (['USD', 'EUR'].includes(item.key)) {
        rates[item.key] = item.currentExchangeRate;
      }
    }
    if (Object.keys(rates).length) {
      _ratesCache = rates;
      _ratesFetchedAt = Date.now();
    }
    res.json(rates);
  } catch (e) {
    console.error('[rates]', e.message);
    if (_ratesCache) return res.json(_ratesCache); // serve stale cache on error
    res.status(502).json({ error: 'rates unavailable' });
  }
});

// ── Weather (Tel Aviv via open-meteo, no API key required) ───────────────────

let _weatherCache = null, _weatherFetchedAt = 0;

app.get('/api/weather', requireAuth, async (req, res) => {
  if (_weatherCache && Date.now() - _weatherFetchedAt < 15 * 60 * 1000) {
    return res.json(_weatherCache);
  }
  try {
    const r = await fetch(
      'https://api.open-meteo.com/v1/forecast' +
      '?latitude=32.0853&longitude=34.7818&current_weather=true&timezone=Asia%2FJerusalem'
    );
    if (!r.ok) throw new Error('open-meteo ' + r.status);
    const d = await r.json();
    _weatherCache = d;
    _weatherFetchedAt = Date.now();
    res.json(d);
  } catch (e) {
    console.error('[weather]', e.message);
    if (_weatherCache) return res.json(_weatherCache); // serve stale on error
    res.status(502).json({ error: 'weather unavailable' });
  }
});

// ── Audit log (admin only) ────────────────────────────────────────────────────

app.get('/api/audit', requireAdmin, (req, res) => {
  const { username, action, from, to, limit = 100, offset = 0 } = req.query;
  const result = db.listAudit({
    username: username || null,
    action:   action   || null,
    from:     from     || null,
    to:       to       || null,
    limit:    Math.min(parseInt(limit) || 100, 500),
    offset:   parseInt(offset) || 0,
  });
  res.json(result);
});

// ── External PDF proxy (for inline preview of remote datasheets) ─────────────
// Remote servers block iframe embedding (X-Frame-Options) and Google's viewer is
// unreliable. We fetch the PDF server-side and stream it same-origin so a normal
// iframe can render it. Guards: auth required, http(s) only, no private hosts,
// PDF content-type enforced, size capped.
const _PROXY_MAX_BYTES = 40 * 1024 * 1024; // 40MB
function _isPrivateHost(host) {
  const h = (host || '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local')) return true;
  // IPv4 private / loopback / link-local ranges
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(h)) return true;
  if (h === '0.0.0.0' || h === '::1') return true;
  return false;
}
// (duplicate /api/weather route removed — first definition above at line ~2120 is authoritative)

app.get('/api/ds-proxy', requireAuth, async (req, res) => {
  const raw = String(req.query.url || '');
  let u;
  try { u = new URL(raw); } catch { return res.status(400).send('bad url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return res.status(400).send('bad protocol');
  if (_isPrivateHost(u.hostname)) return res.status(403).send('forbidden host');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    // Browser-like headers help bypass basic bot walls that otherwise serve an HTML page
    const r = await fetch(u.href, { signal: ctrl.signal, redirect: 'follow', headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      'Accept': 'application/pdf,application/octet-stream,*/*',
      'Accept-Language': 'en-US,en;q=0.9,he;q=0.8',
      'Referer': u.origin + '/',
    } });
    clearTimeout(timer);
    const probe = req.query.probe === '1';
    if (!r.ok) {
      if (probe) return res.json({ pdf: false, reason: 'upstream ' + r.status });
      return res.status(502).send('upstream ' + r.status);
    }
    const len = parseInt(r.headers.get('content-length') || '0', 10);
    if (len && len > _PROXY_MAX_BYTES) {
      if (probe) return res.json({ pdf: false, reason: 'too large' });
      return res.status(413).send('too large');
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > _PROXY_MAX_BYTES) {
      if (probe) return res.json({ pdf: false, reason: 'too large' });
      return res.status(413).send('too large');
    }
    // Verify real PDF by magic bytes (%PDF) — many sites serve an HTML wall for .pdf URLs
    const isRealPdf = buf.length > 4 && buf.slice(0, 5).toString('latin1') === '%PDF-';
    if (probe) return res.json({ pdf: isRealPdf });
    if (!isRealPdf) return res.status(415).send('not a pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch (e) {
    res.status(502).send('proxy failed');
  }
});

// ── Static files (auth protected) ────────────────────────────────────────────

// Public landing page — authenticated users are redirected directly to dashboard
app.get('/', (req, res) => {
  const token = req.cookies?.token;
  if (verifyToken(token)) return res.redirect('/dashboard');
  res.sendFile(path.join(STATIC_DIR, 'landing.html'));
});

// Main dashboard — requires authentication
// no-store: prevents browser from serving a stale cached copy of the large HTML
app.get('/dashboard', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(STATIC_DIR, 'dashboard.html'));
});

app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'admin.html'));
});

// Serve PDFs — auth required
app.get('/ds/*', requireAuth, (req, res) => {
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';

  // Prevent path traversal
  const relPath = req.params[0];
  if (relPath.includes('..') || relPath.includes('\0')) {
    return res.status(400).send('Invalid path');
  }

  let filePath = path.join(DS_PATH, relPath);

  // Ensure file is inside DS_PATH
  if (!filePath.startsWith(DS_PATH)) return res.status(400).send('Invalid path');

  // If not found in DS_PATH, fall back to the git-committed ./ds/ folder
  if (!fs.existsSync(filePath)) {
    const fallback = path.join(DS_FALLBACK, relPath);
    if (DS_FALLBACK !== DS_PATH && fallback.startsWith(DS_FALLBACK) && fs.existsSync(fallback)) {
      filePath = fallback;
    } else {
      return res.status(404).send('Not found');
    }
  }

  // Log only PDF opens
  if (filePath.endsWith('.pdf')) {
    db.logAudit(req.user.id, req.user.username, 'view_ds', relPath, ip, ua);
  }

  res.sendFile(filePath);
});

// ── BOQ (כתב כמויות) ──────────────────────────────────────────────────────────

const boq = require('./boq');
boq.seedSystemTemplates();

const boqUpload = multer({
  dest: path.join(__dirname, 'data', '_boq_staging'),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/\.xlsx?$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Only .xlsx files are allowed'));
  },
});

// Shared: fetch exchange rates for rollup (reuses the /api/rates cache in memory)
let _boqRatesCache = null, _boqRatesCacheAt = 0;
async function _getBoqRates() {
  if (_boqRatesCache && Date.now() - _boqRatesCacheAt < 55 * 60 * 1000) return _boqRatesCache;
  try {
    const res = await fetch('https://boi.org.il/PublicApi/GetExchangeRates?key=USD,EUR');
    const json = await res.json();
    const rates = {};
    for (const r of json?.result?.exchangeRates || []) {
      if (r.key === 'USD') rates.USD = r.currentExchangeRate;
      if (r.key === 'EUR') rates.EUR = r.currentExchangeRate;
    }
    _boqRatesCache = rates;
    _boqRatesCacheAt = Date.now();
    return rates;
  } catch { return { USD: 3.7, EUR: 4.1 }; }
}

// ── Templates ──

app.get('/api/boq/templates', requireSection('boq'), (_req, res) => {
  const templates = db.listBoqTemplates();
  try {
    res.setHeader('Cache-Control', 'private, max-age=30');
    res.json(templates.map(t => ({
      ...t,
      keywords:   JSON.parse(t.keywords_json   || '[]'),
      components: JSON.parse(t.components_json || '[]'),
    })));
  } catch(e) { res.status(500).json({ error: 'malformed template data' }); }
});

app.post('/api/boq/templates', requireSection('boq'), (req, res) => {
  const { name, city, keywords, components } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const r = db.createBoqTemplate({
    name,
    city: city || null,
    keywordsJson:   JSON.stringify(keywords   || []),
    componentsJson: JSON.stringify(components || []),
    isSystem: false,
  });
  res.json({ id: r.lastInsertRowid });
});

app.put('/api/boq/templates/:id', requireSection('boq'), (req, res) => {
  const { name, city, keywords, components } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  db.updateBoqTemplate(parseInt(req.params.id), {
    name,
    city: city || null,
    keywordsJson:   JSON.stringify(keywords   || []),
    componentsJson: JSON.stringify(components || []),
  });
  res.json({ ok: true });
});

app.delete('/api/boq/templates/:id', requireAdmin, (req, res) => {
  db.deleteBoqTemplate(parseInt(req.params.id));
  res.json({ ok: true });
});

// ── Projects ──

app.get('/api/boq/projects', requireSection('boq'), (_req, res) => {
  const projects = db.listBoqProjects();
  res.setHeader('Cache-Control', 'private, max-age=10');
  res.json(projects);
});

app.post('/api/boq/projects', requireSection('boq'), (req, res) => {
  const { name, description, site, status, currency, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const r = db.createBoqProject({
    name:        String(name).trim().slice(0, 200),
    description: description ? String(description).trim().slice(0, 500) : null,
    site:        site        ? String(site).trim().slice(0, 200)        : null,
    status, currency,
    notes:       notes       ? String(notes).trim().slice(0, 5000)      : null,
    createdBy: req.user.username,
  });
  db.logAudit(req.user.id, req.user.username, 'boq_create_project', name, getClientIp(req), '');
  res.json({ id: r.lastInsertRowid });
});

app.get('/api/boq/projects/:id', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const items = db.listBoqItems(project.id);
  const allComponents = db.listBoqComponentsByProject(project.id);
  const compsByItemId = {};
  for (const c of allComponents) (compsByItemId[c.item_id] = compsByItemId[c.item_id] || []).push(c);
  res.json({ project, items, componentsByItemId: compsByItemId });
});

app.put('/api/boq/projects/:id', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { name, project_number, description, site, status, currency, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  db.updateBoqProject(project.id, {
    name:          String(name).trim().slice(0, 200),
    projectNumber: project_number || null,
    description:   description ? String(description).trim().slice(0, 500) : null,
    site:          site        ? String(site).trim().slice(0, 200)        : null,
    status, currency,
    notes:         notes       ? String(notes).trim().slice(0, 5000)      : null,
  });
  res.json({ ok: true });
});

app.delete('/api/boq/projects/:id', requireAdmin, (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  db.deleteBoqProject(project.id);
  db.logAudit(req.user.id, req.user.username, 'boq_delete_project', project.name, getClientIp(req), '');
  res.json({ ok: true });
});

// ── Items ──

// Compare hierarchical item numbers like "1.20" vs "1.21" vs "2.0"
function _compareItemNums(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const pa = String(a).split('.').map(s => parseFloat(s) || 0);
  const pb = String(b).split('.').map(s => parseFloat(s) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

app.post('/api/boq/projects/:id/items', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { description, itemNumber, parentNumber, unit, quantity, isRfq, isSection, notes } = req.body;
  if (!description) return res.status(400).json({ error: 'description required' });
  if (typeof description === 'string' && description.length > 2000) return res.status(400).json({ error: 'תיאור ארוך מדי (מקסימום 2000 תווים)' });

  // Prevent duplicate item numbers within the same project
  if (itemNumber) {
    const existing = db.listBoqItems(project.id).find(i => i.item_number === itemNumber);
    if (existing) return res.status(409).json({ error: `מספר סעיף ${itemNumber} כבר קיים בפרויקט` });
  }

  let sortOrder;
  if (itemNumber) {
    // Insert at the correct chronological position based on item number
    const allItems = db.listBoqItems(project.id); // ordered by sort_order ASC
    let insertAfterSortOrder = -1;
    for (let i = 0; i < allItems.length; i++) {
      const existingNum = allItems[i].item_number;
      // Skip items without a number — only numbered items define the insertion point
      if (!existingNum) continue;
      if (_compareItemNums(existingNum, itemNumber) < 0) {
        insertAfterSortOrder = allItems[i].sort_order;
      }
    }
    sortOrder = insertAfterSortOrder + 1;
    // Always shift: make room at this exact sort_order position
    db.db.prepare('UPDATE boq_items SET sort_order = sort_order + 1 WHERE project_id = ? AND sort_order >= ?')
      .run(project.id, sortOrder);
  } else {
    sortOrder = db.countBoqItems(project.id);
  }

  const r = db.createBoqItem({ projectId: project.id, description, itemNumber, parentNumber, unit, quantity: quantity || 1, isRfq: !!isRfq, isSection: !!isSection, sortOrder, notes });
  res.json({ id: r.lastInsertRowid });
});

app.put('/api/boq/items/:itemId', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'Not found' });
  const { description, itemNumber, parentNumber, unit, quantity, isRfq, rfqVendor, rfqNotes, rfqPriceIls, isSection, notes, contractUnitPrice } = req.body;
  if (!description) return res.status(400).json({ error: 'description required' });
  if (typeof description === 'string' && description.length > 2000) return res.status(400).json({ error: 'תיאור ארוך מדי (מקסימום 2000 תווים)' });
  db.updateBoqItem(item.id, { description, itemNumber, parentNumber, unit, quantity, isRfq: !!isRfq, rfqVendor, rfqNotes, rfqPriceIls: rfqPriceIls != null ? parseFloat(rfqPriceIls) : null, isSection: !!isSection, notes });
  if (contractUnitPrice !== undefined) db.updateBoqItemContractPrice(item.id, contractUnitPrice != null ? parseFloat(contractUnitPrice) : null);
  res.json({ ok: true });
});

app.delete('/api/boq/projects/:projectId/components', requireAdmin, (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.projectId));
  if (!project) return res.status(404).json({ error: 'Not found' });
  try {
    db.db.prepare(`DELETE FROM boq_components WHERE item_id IN (SELECT id FROM boq_items WHERE project_id=?)`).run(project.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'DB error' }); }
});

app.delete('/api/boq/items/:itemId/components', requireSection('boq'), (req, res) => {
  try {
    const item = db.getBoqItem(parseInt(req.params.itemId));
    if (!item) return res.status(404).json({ error: 'Not found' });
    db.deleteBoqComponentsByItem(item.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/boq/items/:itemId', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.deleteBoqItem(item.id);
  res.json({ ok: true });
});

// Clear all items in a project (reset before re-import) — keeps the project record itself
app.delete('/api/boq/projects/:id/items', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  db.deleteAllBoqItemsByProject(project.id);
  db.logAudit(req.user.id, req.user.username, 'boq_clear_items', project.name, getClientIp(req), '');
  res.json({ ok: true });
});

app.post('/api/boq/projects/:id/items/reorder', requireSection('boq'), (req, res) => {
  const { pairs } = req.body; // [{id, sortOrder}]
  if (!Array.isArray(pairs)) return res.status(400).json({ error: 'pairs array required' });
  db.reorderBoqItems(pairs.map(p => ({ id: parseInt(p.id), sortOrder: parseInt(p.sortOrder) })));
  res.json({ ok: true });
});

app.patch('/api/boq/items/:itemId/contract-price', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'Not found' });
  const raw = req.body.price;
  const price = raw === '' || raw == null ? null : parseFloat(raw);
  if (price !== null && isNaN(price)) return res.status(400).json({ error: 'price must be a number' });
  db.updateBoqItemContractPrice(item.id, price);
  res.json({ ok: true });
});

app.patch('/api/boq/items/:itemId/rfq-price', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'Not found' });
  const price = parseFloat(req.body.priceIls);
  if (isNaN(price)) return res.status(400).json({ error: 'priceIls must be a number' });
  db.updateBoqItemRfqPrice(item.id, price);
  res.json({ ok: true });
});

// ── Components ──

// Auto-learn: called after any component add/edit/delete to keep (item_code, city) knowledge base current
function _autoLearnFromItem(itemId) {
  try {
    const item = db.db.prepare(`
      SELECT i.*, p.site AS city
      FROM boq_items i JOIN boq_projects p ON p.id = i.project_id
      WHERE i.id = ?
    `).get(itemId);
    if (!item || item.is_section || !item.item_number) return;
    const city = item.city || null;
    const rawComps = db.db.prepare('SELECT * FROM boq_components WHERE item_id=? ORDER BY sort_order').all(itemId);
    const itemQty = item.quantity || 1;
    const perUnit = rawComps
      .filter(c => c.label && (c.unit_price > 0 || c.quantity_formula === '__variable__'))
      .map(c => ({
        key: c.component_key, label: c.label, unitPrice: c.unit_price,
        currency: c.currency || 'ILS',
        quantity: c.quantity_formula === '__variable__' ? 1
          : (c.quantity % itemQty === 0 ? c.quantity / itemQty : c.quantity),
        formula: c.quantity_formula !== '__variable__' ? c.quantity_formula : null,
        variable: c.quantity_formula === '__variable__'
      }));
    if (!perUnit.length) return;
    const componentsJson = JSON.stringify(perUnit);
    let tmpl = city
      ? db.db.prepare('SELECT * FROM boq_component_templates WHERE item_code=? AND city=?').get(item.item_number, city)
      : db.db.prepare('SELECT * FROM boq_component_templates WHERE item_code=? AND city IS NULL').get(item.item_number);
    if (tmpl) {
      db.db.prepare('UPDATE boq_component_templates SET components_json=?, review_status=? WHERE id=?')
        .run(componentsJson, 'active', tmpl.id);
      db.db.prepare('UPDATE boq_items SET template_id=? WHERE id=?').run(tmpl.id, itemId);
    } else {
      const name = (item.description || '').slice(0, 60);
      const r = db.db.prepare(`INSERT INTO boq_component_templates
        (name, keywords_json, components_json, item_code, city, review_status, trained_count)
        VALUES (?,?,?,?,?,'active',1)`)
        .run(name, '[]', componentsJson, item.item_number, city);
      db.db.prepare('UPDATE boq_items SET template_id=? WHERE id=?').run(r.lastInsertRowid, itemId);
    }
  } catch(e) { console.error('[autoLearn]', e); }
}

app.post('/api/boq/items/:itemId/components', requireSection('boq'), (req, res) => {
  try {
    const item = db.getBoqItem(parseInt(req.params.itemId));
    if (!item) return res.status(404).json({ error: 'Not found' });
    const { componentKey, label, unitPrice, currency, quantity, quantityFormula } = req.body;
    if (!label) return res.status(400).json({ error: 'label required' });
    const existing = db.listBoqComponents(item.id);
    const r = db.createBoqComponent({ itemId: item.id, componentKey: componentKey || 'custom', label, unitPrice: parseFloat(unitPrice) || 0, currency: currency || 'ILS', quantity: parseFloat(quantity) || 1, quantityFormula: quantityFormula || null, sortOrder: existing.length });
    _autoLearnFromItem(item.id);
    res.json({ id: r.lastInsertRowid });
  } catch(e) { console.error('[boq POST comp]', e); res.status(500).json({ error: e.message }); }
});

app.put('/api/boq/components/:compId', requireSection('boq'), (req, res) => {
  try {
    const comp = db.db.prepare('SELECT * FROM boq_components WHERE id=?').get(parseInt(req.params.compId));
    if (!comp) return res.status(404).json({ error: 'Not found' });
    const { componentKey, label, unitPrice, currency, quantity, quantityFormula, sortOrder } = req.body;
    if (!label) return res.status(400).json({ error: 'label required' });
    db.updateBoqComponent(comp.id, { componentKey: componentKey || 'custom', label, unitPrice: parseFloat(unitPrice) || 0, currency: currency || 'ILS', quantity: parseFloat(quantity) || 1, quantityFormula: quantityFormula || null, sortOrder: sortOrder != null ? parseInt(sortOrder) : comp.sort_order });
    _autoLearnFromItem(comp.item_id);
    res.json({ ok: true });
  } catch(e) { console.error('[boq PUT comp]', e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/boq/components/:compId', requireSection('boq'), (req, res) => {
  try {
    const comp = db.db.prepare('SELECT * FROM boq_components WHERE id=?').get(parseInt(req.params.compId));
    if (!comp) return res.status(404).json({ error: 'Not found' });
    const itemId = comp.item_id;
    db.deleteBoqComponent(comp.id);
    _autoLearnFromItem(itemId);
    res.json({ ok: true });
  } catch(e) { console.error('[boq DELETE comp]', e); res.status(500).json({ error: e.message }); }
});

app.post('/api/boq/items/:itemId/apply-template/:templateId', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  const tmpl = db.getBoqTemplate(parseInt(req.params.templateId));
  if (!item || !tmpl) return res.status(404).json({ error: 'Not found' });
  db.deleteBoqComponentsByItem(item.id);
  db.updateBoqItemTemplate(item.id, tmpl.id);
  let comps;
  try { comps = JSON.parse(tmpl.components_json || '[]'); } catch { comps = []; }
  let i = 0;
  for (const c of comps) {
    db.createBoqComponent({ itemId: item.id, componentKey: c.key || 'custom', label: c.label, unitPrice: c.unitPrice || 0, currency: c.currency || 'ILS', quantity: c.quantity || 1, quantityFormula: c.formula || null, sortOrder: i++ });
  }
  res.json({ ok: true, applied: comps.length });
});

// Sync knowledge base: build per-city templates from items with existing costs
// Key: (item_code, city) — each city has its own per-unit costs for each item number
app.post('/api/boq/sync-item-codes', requireAdmin, (req, res) => {
  const itemsWithCosts = db.db.prepare(`
    SELECT DISTINCT i.id, i.item_number, i.description, i.quantity, i.template_id,
           p.site AS city
    FROM boq_items i
    JOIN boq_components c ON c.item_id = i.id
    JOIN boq_projects p ON p.id = i.project_id
    WHERE i.is_section = 0
      AND i.item_number IS NOT NULL AND i.item_number != ''
  `).all();

  let created = 0, updated = 0;
  const tx = db.db.transaction(() => {
    for (const item of itemsWithCosts) {
      const city = item.city || null;
      // Build per-unit components
      const rawComps = db.db.prepare('SELECT * FROM boq_components WHERE item_id=? ORDER BY sort_order').all(item.id);
      const itemQty = item.quantity || 1;
      const perUnit = rawComps
        .filter(c => c.label && (c.unit_price > 0 || c.quantity_formula === '__variable__'))
        .map(c => ({
          key: c.component_key, label: c.label, unitPrice: c.unit_price,
          currency: c.currency || 'ILS',
          quantity: c.quantity_formula === '__variable__' ? 1
            : (c.quantity % itemQty === 0 ? c.quantity / itemQty : c.quantity),
          formula: c.quantity_formula !== '__variable__' ? c.quantity_formula : null,
          variable: c.quantity_formula === '__variable__'
        }));
      if (!perUnit.length) continue;
      const componentsJson = JSON.stringify(perUnit);
      // Find template by (item_code, city)
      let tmpl = city
        ? db.db.prepare('SELECT * FROM boq_component_templates WHERE item_code=? AND city=?').get(item.item_number, city)
        : db.db.prepare('SELECT * FROM boq_component_templates WHERE item_code=? AND city IS NULL').get(item.item_number);
      if (tmpl) {
        db.db.prepare('UPDATE boq_component_templates SET components_json=?, review_status=? WHERE id=?')
          .run(componentsJson, 'active', tmpl.id);
        updated++;
      } else {
        const name = (item.description || '').slice(0, 60);
        const r = db.db.prepare(`INSERT INTO boq_component_templates
          (name, keywords_json, components_json, item_code, city, review_status, trained_count)
          VALUES (?,?,?,?,?,'active',1)`)
          .run(name, '[]', componentsJson, item.item_number, city);
        tmpl = { id: r.lastInsertRowid };
        created++;
      }
      // Link item to its template
      db.db.prepare('UPDATE boq_items SET template_id=? WHERE id=?').run(tmpl.id, item.id);
    }
  });
  tx();
  res.json({ ok: true, created, updated });
});

// Clear all template_id links from all boq_items (reset before re-learning)
app.delete('/api/boq/template-links', requireAdmin, (req, res) => {
  const info = db.db.prepare('UPDATE boq_items SET template_id=NULL WHERE template_id IS NOT NULL').run();
  res.json({ ok: true, cleared: info.changes });
});

// Link a template to an item WITHOUT replacing its components
app.put('/api/boq/items/:itemId/link-template/:templateId', requireSection('boq'), (req, res) => {
  const item = db.getBoqItem(parseInt(req.params.itemId));
  const tmpl = db.getBoqTemplate(parseInt(req.params.templateId));
  if (!item || !tmpl) return res.status(404).json({ error: 'Not found' });
  db.updateBoqItemTemplate(item.id, tmpl.id);
  res.json({ ok: true });
});

// Sync current item component prices back to the template
app.post('/api/boq/templates/:id/sync-prices', requireSection('boq'), (req, res) => {
  const tmpl = db.getBoqTemplate(parseInt(req.params.id));
  if (!tmpl) return res.status(404).json({ error: 'Template not found' });
  const { itemId } = req.body;
  if (!itemId) return res.status(400).json({ error: 'itemId required' });
  const item = db.getBoqItem(parseInt(itemId));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const liveComps = db.listBoqComponents(item.id);
  let tmplComps;
  try { tmplComps = JSON.parse(tmpl.components_json || '[]'); } catch { tmplComps = []; }
  // Merge: update unitPrice for matching keys; append new keys
  const byKey = {};
  for (const tc of tmplComps) byKey[tc.key] = tc;
  for (const lc of liveComps) {
    if (byKey[lc.component_key]) {
      byKey[lc.component_key].unitPrice = lc.unit_price;
    } else {
      tmplComps.push({ key: lc.component_key, label: lc.label, unitPrice: lc.unit_price, currency: lc.currency, quantity: lc.quantity, formula: lc.quantity_formula || null, sort: lc.sort_order });
    }
  }
  db.updateBoqTemplate(tmpl.id, { name: tmpl.name, keywordsJson: tmpl.keywords_json, componentsJson: JSON.stringify(tmplComps) });
  res.json({ ok: true, syncedCount: liveComps.length });
});

// ── Cost Learning ──

// GET /api/boq/insights — all templates sorted for review
app.get('/api/boq/insights', requireAdmin, (req, res) => {
  res.json(db.listBoqTemplatesForReview());
});

// PUT /api/boq/items/:id/components — replace all components for an item (from learning view)
app.put('/api/boq/items/:id/components', requireAdmin, (req, res) => {
  const itemId = parseInt(req.params.id);
  const { components } = req.body;
  if (!Array.isArray(components)) return res.status(400).json({ error: 'components array required' });
  const item = db.db.prepare('SELECT * FROM boq_items WHERE id=?').get(itemId);
  if (!item) return res.status(404).json({ error: 'item not found' });
  const validComps = components.filter(c => c.label && String(c.label).trim());
  if (components.length > 0 && validComps.length === 0)
    return res.status(400).json({ error: 'כל הרכיבים חסרי תיאור — נדרש לפחות רכיב אחד עם תיאור' });
  db.db.transaction(() => {
    db.db.prepare('DELETE FROM boq_components WHERE item_id=?').run(itemId);
    validComps.forEach((c, i) => {
      const isVar = !!c.variable;
      db.db.prepare(`INSERT INTO boq_components
        (item_id, component_key, label, unit_price, currency, quantity, quantity_formula, sort_order)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(itemId, c.key||('c'+i), c.label||'', isVar?0:(c.unitPrice||0),
          c.currency||'ILS', c.quantity||1, isVar?'__variable__':(c.formula||null), i);
    });
    if (item.template_id) {
      db.db.prepare(`UPDATE boq_component_templates SET trained_count=(
        SELECT COUNT(DISTINCT i2.id) FROM boq_items i2
        JOIN boq_components c2 ON c2.item_id=i2.id WHERE i2.template_id=?
      ) WHERE id=?`).run(item.template_id, item.template_id);
    }
  })();
  _autoLearnFromItem(itemId);
  res.json({ ok: true });
});

// GET /api/boq/insights/items — deduplicated by (item_number, city): one row per unique item+city
// Optional query param: ?project_ids=1,2,3  — filter source projects
app.get('/api/boq/insights/items', requireAdmin, (req, res) => {
  try {
  const projectIds = req.query.project_ids
    ? req.query.project_ids.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0)
    : null;
  const innerFilter = projectIds && projectIds.length
    ? `AND ii.project_id IN (${projectIds.join(',')})` : '';
  const outerFilter = projectIds && projectIds.length
    ? `AND i.project_id IN (${projectIds.join(',')})` : '';
  // Pick best item per (item_number, city): prefer item with template_id, else min id
  const items = db.db.prepare(`
    SELECT i.id, i.description, i.item_number, i.quantity, i.unit, i.template_id,
           p.id AS project_id, p.site AS project_name,
           t.name AS template_name
    FROM boq_items i
    JOIN boq_projects p ON p.id = i.project_id
    LEFT JOIN boq_component_templates t ON t.id = i.template_id
    WHERE i.is_section = 0 AND i.item_number IS NOT NULL AND i.item_number != ''
      ${outerFilter}
      AND i.id IN (
        SELECT COALESCE(
          MAX(CASE WHEN ii.template_id IS NOT NULL THEN ii.id END),
          MIN(ii.id)
        )
        FROM boq_items ii
        JOIN boq_projects pp ON pp.id = ii.project_id
        WHERE ii.is_section = 0 AND ii.item_number IS NOT NULL AND ii.item_number != ''
          ${innerFilter}
        GROUP BY ii.item_number, pp.site
      )
    ORDER BY p.site, CAST(i.item_number AS REAL)
  `).all();
  const itemIds = items.map(i => i.id);
  if (!itemIds.length) return res.json([]);
  const allComps = db.db.prepare(`
    SELECT c.* FROM boq_components c
    WHERE c.item_id IN (${itemIds.join(',')})
    ORDER BY c.sort_order ASC
  `).all();
  const compMap = {};
  for (const c of allComps) {
    if (!compMap[c.item_id]) compMap[c.item_id] = [];
    compMap[c.item_id].push(c);
  }
  res.json(items.map(item => ({ ...item, components: compMap[item.id] || [] })));
  } catch (e) {
    console.error('[insights/items]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/boq/insights/extract — learn from existing BOQ items with components
app.post('/api/boq/insights/extract', requireAdmin, heavyLimiter, (req, res) => {
  const rows = db.listAllItemsWithComponents();
  // Group rows by item_id → { item_id, description, template_id, components[] }
  const byItem = new Map();
  for (const r of rows) {
    if (!byItem.has(r.item_id)) byItem.set(r.item_id, { description: r.description, template_id: r.template_id, components: [] });
    byItem.get(r.item_id).components.push({ key: r.component_key, label: r.label, unit_price: r.unit_price, currency: r.currency, quantity: r.quantity, formula: r.quantity_formula });
  }
  // Group items by template_id (for items with a template)
  const byTemplate = new Map(); // templateId → [items]
  const unlinked = [];
  for (const [, item] of byItem) {
    if (item.template_id) {
      if (!byTemplate.has(item.template_id)) byTemplate.set(item.template_id, []);
      byTemplate.get(item.template_id).push(item);
    } else {
      unlinked.push(item);
    }
  }
  let updated = 0, created = 0, skipped = 0;
  // For template-linked items: compute averaged component prices
  for (const [tmplId, items] of byTemplate) {
    const tmpl = db.getBoqTemplate(tmplId);
    if (!tmpl) { skipped++; continue; }
    let existingComps;
    try { existingComps = JSON.parse(tmpl.components_json || '[]'); } catch { existingComps = []; }
    // Aggregate: sum unit_price per component_key, count occurrences
    const agg = new Map(); // key → { labels:[], sum: 0, count: 0, currency, quantity, formula }
    for (const item of items) {
      for (const c of item.components) {
        if (!agg.has(c.key)) agg.set(c.key, { labels: [], sum: 0, count: 0, currency: c.currency, quantity: c.quantity, formula: c.formula });
        const a = agg.get(c.key);
        a.labels.push(c.label);
        a.sum += c.unit_price;
        a.count++;
      }
    }
    // Build merged components: keep existing labels/keys, update prices with averages
    const byKey = new Map(existingComps.map((c, i) => [c.key, { ...c, sort: i }]));
    for (const [key, a] of agg) {
      const avgPrice = Math.round(a.sum / a.count * 100) / 100;
      if (byKey.has(key)) {
        byKey.get(key).unitPrice = avgPrice;
      } else {
        const label = a.labels.reduce((acc, l) => { acc[l] = (acc[l] || 0) + 1; return acc; }, {});
        const mostCommon = Object.entries(label).sort((x, y) => y[1] - x[1])[0][0];
        byKey.set(key, { key, label: mostCommon, unitPrice: avgPrice, currency: a.currency, quantity: a.quantity, formula: a.formula || null, sort: byKey.size });
      }
    }
    const merged = Array.from(byKey.values()).sort((a, b) => a.sort - b.sort);
    db.updateBoqTemplateTraining(tmplId, JSON.stringify(merged), items.length);
    updated++;
  }
  // For unlinked items: try keyword-match to existing template, else create proposed
  const allTemplates = db.listBoqTemplates();
  function normalizeDesc(desc) {
    return (desc || '').replace(/[\d\-./()]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 4).join(' ');
  }
  function matchTemplate(desc, templates) {
    const lower = desc.toLowerCase();
    for (const t of templates) {
      let kws; try { kws = JSON.parse(t.keywords_json || '[]'); } catch { kws = []; }
      if (kws.some(k => lower.includes(k.toLowerCase()))) return t;
    }
    return null;
  }
  // Group unlinked items by normalized description
  const byDesc = new Map();
  for (const item of unlinked) {
    const key = normalizeDesc(item.description);
    if (!byDesc.has(key)) byDesc.set(key, { desc: item.description, items: [] });
    byDesc.get(key).items.push(item);
  }
  for (const [, group] of byDesc) {
    const existing = matchTemplate(group.desc, allTemplates);
    if (existing) {
      // Treat like template-linked — add to byTemplate logic
      const agg = new Map();
      for (const item of group.items) {
        for (const c of item.components) {
          if (!agg.has(c.key)) agg.set(c.key, { labels: [], sum: 0, count: 0, currency: c.currency, quantity: c.quantity, formula: c.formula });
          const a = agg.get(c.key);
          a.labels.push(c.label); a.sum += c.unit_price; a.count++;
        }
      }
      let existingComps; try { existingComps = JSON.parse(existing.components_json || '[]'); } catch { existingComps = []; }
      const byKey = new Map(existingComps.map((c, i) => [c.key, { ...c, sort: i }]));
      for (const [key, a] of agg) {
        const avgPrice = Math.round(a.sum / a.count * 100) / 100;
        if (byKey.has(key)) { byKey.get(key).unitPrice = avgPrice; }
        else { byKey.set(key, { key, label: a.labels[0], unitPrice: avgPrice, currency: a.currency, quantity: a.quantity, formula: a.formula || null, sort: byKey.size }); }
      }
      const merged = Array.from(byKey.values()).sort((a, b) => a.sort - b.sort);
      db.updateBoqTemplateTraining(existing.id, JSON.stringify(merged), (existing.trained_count || 0) + group.items.length);
      updated++;
    } else {
      // Create proposed template from the description
      const agg = new Map();
      for (const item of group.items) {
        for (const c of item.components) {
          if (!agg.has(c.key)) agg.set(c.key, { labels: [], sum: 0, count: 0, currency: c.currency, quantity: c.quantity, formula: c.formula });
          const a = agg.get(c.key);
          a.labels.push(c.label); a.sum += c.unit_price; a.count++;
        }
      }
      const comps = Array.from(agg.entries()).map(([key, a], sort) => {
        const label = Object.entries(a.labels.reduce((acc, l) => { acc[l] = (acc[l] || 0) + 1; return acc; }, {})).sort((x, y) => y[1] - x[1])[0][0];
        return { key, label, unitPrice: Math.round(a.sum / a.count * 100) / 100, currency: a.currency, quantity: a.quantity, formula: a.formula || null, sort };
      });
      const words = normalizeDesc(group.desc).split(' ').filter(Boolean);
      db.createBoqTemplateProposed({ name: group.desc.slice(0, 50), keywordsJson: JSON.stringify(words), componentsJson: JSON.stringify(comps), city: null, trainedCount: group.items.length });
      created++;
    }
  }
  res.json({ ok: true, updated, created, skipped });
});

// PUT /api/boq/templates/:id/confirm — user confirmed/edited a template
app.put('/api/boq/templates/:id/confirm', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const tmpl = db.getBoqTemplate(id);
  if (!tmpl) return res.status(404).json({ error: 'Not found' });
  const { components_json, name, keywords_json, item_code, city } = req.body;
  if (components_json !== undefined) db.confirmBoqTemplate(id, components_json);
  if (name || keywords_json) db.updateBoqTemplate(id, { name: name || tmpl.name, keywordsJson: keywords_json || tmpl.keywords_json, componentsJson: components_json || tmpl.components_json, city: city !== undefined ? city : tmpl.city });
  if (item_code !== undefined) db.db.prepare('UPDATE boq_component_templates SET item_code=? WHERE id=?').run(item_code || null, id);
  if (city !== undefined) db.db.prepare('UPDATE boq_component_templates SET city=? WHERE id=?').run(city || null, id);
  res.json({ ok: true });
});

// Helper: find best template match for an item description
function _templateHasRealComponents(t) {
  let comps; try { comps = JSON.parse(t.components_json || '[]'); } catch { comps = []; }
  return comps.some(c => c.label && (c.unitPrice > 0 || c.variable));
}

function _findBestTemplate(desc, templateId, templates, itemNumber, city) {
  // 1. Match by (item_number + city) — most reliable
  if (itemNumber && city) {
    const byCodeCity = templates.find(t => t.item_code === itemNumber && t.city === city && _templateHasRealComponents(t));
    if (byCodeCity) return { template: byCodeCity, confidence: 'high' };
  }
  // 2. Match by item_number only (no city stored yet)
  if (itemNumber) {
    const byCode = templates.find(t => t.item_code === itemNumber && !t.city && _templateHasRealComponents(t));
    if (byCode) return { template: byCode, confidence: 'high' };
  }
  // 3. Fall back to explicit template_id
  if (!templateId) return null;
  const t = templates.find(t => t.id === templateId);
  if (!t || !_templateHasRealComponents(t)) return null;
  return { template: t, confidence: 'high' };
}

// Direct item_number + city lookup across projects — bypasses templates entirely
function _findComponentsByItemNumber(itemNumber, excludeProjectId, city) {
  if (!itemNumber) return null;
  // Use parameterized city filter
  const query = city
    ? `SELECT i.id, i.quantity, i.description FROM boq_items i
       JOIN boq_components c ON c.item_id = i.id
       JOIN boq_projects p ON p.id = i.project_id
       WHERE i.item_number = ? AND i.project_id != ? AND i.is_section = 0 AND p.site = ?
       GROUP BY i.id ORDER BY i.updated_at DESC LIMIT 1`
    : `SELECT i.id, i.quantity, i.description FROM boq_items i
       JOIN boq_components c ON c.item_id = i.id
       WHERE i.item_number = ? AND i.project_id != ? AND i.is_section = 0
       GROUP BY i.id ORDER BY i.updated_at DESC LIMIT 1`;
  const srcItem = city
    ? db.db.prepare(query).get(itemNumber, excludeProjectId, city)
    : db.db.prepare(query).get(itemNumber, excludeProjectId);
  if (!srcItem) return null;
  const comps = db.db.prepare('SELECT * FROM boq_components WHERE item_id=? ORDER BY sort_order').all(srcItem.id);
  const srcQty = srcItem.quantity || 1;
  const perUnit = comps
    .filter(c => c.label && (c.unit_price > 0 || c.quantity_formula === '__variable__'))
    .map(c => ({
      key: c.component_key, label: c.label, unitPrice: c.unit_price,
      currency: c.currency || 'ILS',
      quantity: c.quantity_formula === '__variable__' ? 1
        : (c.quantity % srcQty === 0 ? c.quantity / srcQty : c.quantity),
      formula: c.quantity_formula !== '__variable__' ? c.quantity_formula : null,
      variable: c.quantity_formula === '__variable__'
    }));
  if (!perUnit.length) return null;
  return { name: (srcItem.description || '').slice(0, 50), components: perUnit };
}

// POST /api/boq/projects/:id/auto-price — propose component fills (read-only)
app.post('/api/boq/projects/:id/auto-price', requireAdmin, heavyLimiter, (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const city = project.site || null;
  const items = db.listBoqItemsWithoutComponents(project.id);
  const templates = db.listBoqTemplatesForReview();
  const proposals = items.map(item => {
    let comps, templateName, templateId, confidence;
    // 1. Try city-aware template lookup
    const match = _findBestTemplate(item.description, item.template_id, templates, item.item_number, city);
    if (match) {
      try { comps = JSON.parse(match.template.components_json || '[]'); } catch { comps = []; }
      templateName = match.template.name; templateId = match.template.id; confidence = match.confidence;
    } else {
      // 2. Direct item lookup in same city
      const direct = _findComponentsByItemNumber(item.item_number, project.id, city);
      if (!direct) return { itemId: item.id, itemDesc: item.description, templateName: null, confidence: 'none', components: [] };
      comps = direct.components; templateName = direct.name; templateId = null; confidence = 'medium';
    }
    const itemQty = item.quantity || 1;
    const resolved = comps.map(c => {
      let qty = (c.quantity || 1) * itemQty;
      if (c.formula && !c.variable) {
        try { qty = Function('item_qty', `return ${c.formula}`)(itemQty); } catch { qty = (c.quantity || 1) * itemQty; }
      }
      return { ...c, resolvedQty: qty };
    });
    return { itemId: item.id, itemDesc: item.description, templateId, templateName, confidence, components: resolved };
  });
  res.json({ proposals });
});

// POST /api/boq/projects/:id/auto-price/apply — apply approved proposals
app.post('/api/boq/projects/:id/auto-price/apply', requireAdmin, (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { itemIds } = req.body;
  const city = project.site || null;
  if (!Array.isArray(itemIds) || !itemIds.length) return res.status(400).json({ error: 'itemIds required' });
  const templates = db.listBoqTemplatesForReview();
  let applied = 0;
  try {
    const tx = db.db.transaction(() => {
      for (const rawId of itemIds) {
        const itemId = parseInt(rawId);
        const item = db.getBoqItem(itemId);
        if (!item || item.project_id !== project.id) continue;
        let comps, tmplId;
        const match = _findBestTemplate(item.description, item.template_id, templates, item.item_number, city);
        if (match) {
          try { comps = JSON.parse(match.template.components_json || '[]'); } catch { comps = []; }
          tmplId = match.template.id;
        } else {
          const direct = _findComponentsByItemNumber(item.item_number, project.id, city);
          if (!direct) continue;
          comps = direct.components; tmplId = null;
        }
        db.deleteBoqComponentsByItem(itemId);
        const itemQty = item.quantity || 1;
        comps.forEach((c, idx) => {
          let qty = (c.quantity || 1) * itemQty;
          if (c.formula && !c.variable) { try { qty = Function('item_qty', `return ${c.formula}`)(itemQty); } catch { qty = (c.quantity || 1) * itemQty; } }
          const formula = c.variable ? '__variable__' : (c.formula || null);
          const price   = c.variable ? 0 : (c.unitPrice || 0);
          db.createBoqComponent({ itemId, componentKey: c.key || 'custom', label: c.label || '', unitPrice: price, currency: c.currency || 'ILS', quantity: qty, quantityFormula: formula, sortOrder: idx });
        });
        if (tmplId && !item.template_id) db.updateBoqItemTemplate(itemId, tmplId);
        applied++;
      }
    });
    tx();
  } catch (e) {
    console.error('[auto-price apply] tx error:', e.message);
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true, applied });
});

// ── Import ──

app.post('/api/boq/projects/:id/import/xlsx', requireSection('boq'), boqUpload.single('file'), async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ip = getClientIp(req);
  try {
    const buf = fs.readFileSync(req.file.path);
    fs.unlinkSync(req.file.path);
    const { items: parsedItems, warnings, colMapDebug } = await boq.parseXlsx(buf);
    let inserted = 0;
    const tx = db.db.transaction(() => {
      let sortOrder = db.countBoqItems(project.id);
      for (const pi of parsedItems) {
        db.createBoqItem({ projectId: project.id, itemNumber: pi.itemNumber, parentNumber: pi.parentNumber, description: pi.description, unit: pi.unit, quantity: pi.quantity || 1, isRfq: pi.isRfq, isSection: pi.isSection, sortOrder: sortOrder++, templateId: null, contractUnitPrice: pi.contractUnitPrice ?? null });
        inserted++;
      }
    });
    tx();
    db.logAudit(req.user.id, req.user.username, 'boq_import_xlsx', `Project ${project.id}: ${inserted} items`, ip, '');
    // Detect if BOQ is complete (sequential item numbers, not a filtered subset)
    const nonSection = parsedItems.filter(p => !p.isSection && p.itemNumber);
    const isSequential = nonSection.length >= 3 && (() => {
      const nums = nonSection.map(p => parseFloat(p.itemNumber)).filter(n => !isNaN(n));
      if (nums.length < 3) return false;
      const sorted = [...nums].sort((a, b) => a - b);
      const gaps = sorted.slice(1).filter((n, i) => n - sorted[i] > 1.5);
      return gaps.length === 0;
    })();
    res.json({ ok: true, insertedCount: inserted, warnings, colMapDebug, isSequential, boqProjectId: project.id });
  } catch (e) {
    if (req.file?.path) try { fs.unlinkSync(req.file.path); } catch {}
    console.error('[boq] xlsx import error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/boq/projects/:id/import/csv', requireSection('boq'), async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { csv } = req.body;
  if (!csv) return res.status(400).json({ error: 'csv required' });
  if (typeof csv === 'string' && csv.length > 500_000) return res.status(413).json({ error: 'CSV גדול מדי (מקסימום 500KB)' });
  const { items: parsedItems, warnings } = boq.parseCsv(csv);
  let inserted = 0;
  try {
    const tx = db.db.transaction(() => {
      let sortOrder = db.countBoqItems(project.id);
      for (const pi of parsedItems) {
        db.createBoqItem({ projectId: project.id, itemNumber: pi.itemNumber, parentNumber: pi.parentNumber, description: pi.description, unit: pi.unit, quantity: pi.quantity || 1, isRfq: pi.isRfq, isSection: false, sortOrder: sortOrder++, templateId: null, contractUnitPrice: pi.contractUnitPrice ?? null });
        inserted++;
      }
    });
    tx();
  } catch (e) {
    console.error('[boq] csv import tx error:', e);
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true, insertedCount: inserted, warnings });
});

app.post('/api/boq/projects/:id/import/rows', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { rows } = req.body;
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows array required' });
  if (rows.length > 2000) return res.status(413).json({ error: 'יותר מדי שורות (מקסימום 2000)' });
  let inserted = 0;
  const tx = db.db.transaction(() => {
    let sortOrder = db.countBoqItems(project.id);
    for (const row of rows) {
      if (!row.description) continue;
      const match = boq.matchTemplate(row.description);
      const r = db.createBoqItem({ projectId: project.id, itemNumber: row.itemNumber || null, parentNumber: row.parentNumber || null, description: row.description, unit: row.unit || null, quantity: row.quantity || 1, isRfq: !!row.isRfq, isSection: !!row.isSection, sortOrder: sortOrder++, templateId: match?.template?.id || null, contractUnitPrice: row.contractUnitPrice ?? null });
      if (match && !row.isSection) {
        let tmplComps;
        try { tmplComps = JSON.parse(match.template.components_json || '[]'); } catch { tmplComps = []; }
        let ci = 0;
        for (const c of tmplComps) db.createBoqComponent({ itemId: r.lastInsertRowid, componentKey: c.key || 'custom', label: c.label, unitPrice: c.unitPrice || 0, currency: c.currency || 'ILS', quantity: c.quantity || 1, sortOrder: ci++ });
      }
      inserted++;
    }
  });
  try {
    tx();
  } catch (e) {
    console.error('[boq] import rows tx error:', e.message);
    return res.status(500).json({ error: 'שגיאה בייבוא — ' + e.message });
  }
  res.json({ ok: true, insertedCount: inserted });
});

// ── Summary & Export ──

app.get('/api/boq/projects/:id/summary', requireSection('boq'), async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const items = db.listBoqItems(project.id);
  const allComponents = db.listBoqComponentsByProject(project.id);
  const rates = await _getBoqRates();
  const rollup = boq.rollupProject(items, allComponents, rates);
  res.json({ ...rollup, rates });
});

app.get('/api/boq/projects/:id/export/xlsx', requireSection('boq'), heavyLimiter, async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const items = db.listBoqItems(project.id);
  const allComponents = db.listBoqComponentsByProject(project.id);
  const rates = await _getBoqRates();
  try {
    const buf = await boq.exportXlsx(project, items, allComponents, rates);
    const filename = encodeURIComponent(`BOQ-${project.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[boq] xlsx export error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/boq/projects/:id/export/pdf', requireSection('boq'), heavyLimiter, async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const items = db.listBoqItems(project.id);
  const allComponents = db.listBoqComponentsByProject(project.id);
  const rates = await _getBoqRates();
  try {
    const buf = await boq.exportPdf(project, items, allComponents, rates);
    const filename = encodeURIComponent(`BOQ-${project.name}.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[boq] pdf export error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── BOQ Billing / Payment Certificate ─────────────────────────────────────────

app.get('/api/orders/all', requireAuth, (_req, res) => {
  const orders = db.getAllOrders().map(o => ({
    ...o,
    pdf_exists: !!o.pdf_path
  }));
  res.json(orders);
});

app.patch('/api/boq/projects/:id/order', requireSection('boq'), (req, res) => {
  const id = parseInt(req.params.id);
  const project = db.getBoqProject(id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { order_id } = req.body || {};
  db.updateBoqBilling(id, {
    orderId: order_id || null,
    billingStatus: project.billing_status || 'none',
    billingDate: project.billing_date || null,
    billingNotes: project.billing_notes || null,
    billingIsPartial: project.billing_is_partial || false,
  });
  res.json(db.getBoqProject(id));
});

app.patch('/api/boq/projects/:id/billing', requireSection('boq'), (req, res) => {
  const id = parseInt(req.params.id);
  const project = db.getBoqProject(id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { order_id, billing_status, billing_date, billing_notes, billing_is_partial, items } = req.body || {};
  db.updateBoqBilling(id, {
    orderId: order_id || null,
    billingStatus: billing_status || 'none',
    billingDate: billing_date || null,
    billingNotes: billing_notes || null,
    billingIsPartial: billing_is_partial || false,
  });
  if (Array.isArray(items)) {
    for (const it of items) {
      if (it.item_id) {
        db.updateBoqItemBilling(it.item_id, {
          executedQty: it.executed_qty != null ? it.executed_qty : null,
          billingNotes: it.billing_notes || null,
        });
      }
    }
  }
  res.json(db.getBoqProject(id));
});

app.get('/api/boq/projects/:id/billing/export/xlsx', requireSection('boq'), async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const items = db.listBoqItems(project.id);
  const order = project.order_id ? db.getOrder(project.order_id) : null;
  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('חשבון לתשלום', { views: [{ rightToLeft: true }] });

    let row = 1;
    const setRow = (vals, style) => {
      ws.getRow(row).values = ['', ...vals];
      if (style) Object.assign(ws.getRow(row), style);
      row++;
    };

    const STATUS_LABELS_XL = { none: 'כתב כמויות', draft: 'כתב כמויות — טיוטה', pending_partial: 'כתב כמויות — לאישור חלקי', pending_final: 'כתב כמויות — לאישור סופי', approved: 'כתב כמויות — מאושר' };
    const statusTitle = STATUS_LABELS_XL[project.billing_status] || 'כתב כמויות';
    setRow([`${statusTitle} — ${project.name}${project.site ? ' / ' + project.site : ''}`], { font: { bold: true, size: 13 } });
    if (order) setRow([`הזמנה: ${order.order_number || ''}  |  ${order.ordering_entity || ''}  |  ₪${(order.amount_pre_vat || 0).toLocaleString('he-IL')}`]);
    if (project.billing_date) setRow([`תאריך אישור: ${project.billing_date}`]);
    row++; // blank

    const _BLN = { style: 'thin', color: { argb: 'FFD1D5DB' } };
    const _brd = r => r.eachCell({ includeEmpty: true }, c => {
      c.border = { top: _BLN, left: _BLN, bottom: _BLN, right: _BLN };
    });

    const hdrs = ['מס׳ סעיף', 'תיאור', 'יח׳ מידה', 'כמות חוזה', 'כמות ביצוע', 'מחיר יחידה ₪', 'סכום לתשלום ₪', 'הערות'];
    const hdrRow = ws.getRow(row);
    hdrRow.values = ['', ...hdrs];
    hdrRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hdrRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    hdrRow.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 'rtl' };
    hdrRow.height = 22;
    _brd(hdrRow);
    row++;

    let totalContract = 0, totalBilling = 0;
    for (const item of items) {
      const r = ws.getRow(row);
      if (item.is_section) {
        r.values = ['', item.item_number || '', item.description, '', '', '', '', '', ''];
        r.font = { bold: true };
        r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
        r.alignment = { vertical: 'middle', readingOrder: 'rtl' };
        r.getCell(3).alignment = { wrapText: true, vertical: 'middle', readingOrder: 'rtl' };
      } else {
        const contractQty = item.quantity || 0;
        const execQty = item.executed_qty != null ? item.executed_qty : contractQty;
        const unitPrice = item.contract_unit_price || 0;
        const contractTotal = contractQty * unitPrice;
        const billingTotal = execQty * unitPrice;
        totalContract += contractTotal;
        totalBilling += billingTotal;
        r.values = ['', item.item_number || '', item.description || '', item.unit || '', contractQty, execQty, unitPrice, billingTotal, item.billing_item_notes || ''];
        r.alignment = { vertical: 'top', readingOrder: 'rtl' };
        r.getCell(3).alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
        r.getCell(9).alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
      }
      _brd(r);
      row++;
    }

    row++;
    const tc1 = ws.getRow(row);
    tc1.values = ['', '', 'סה"כ חוזה', '', '', '', '', totalContract, ''];
    tc1.font = { bold: true };
    tc1.alignment = { vertical: 'middle', readingOrder: 'rtl' };
    _brd(tc1);
    row++;
    const tc2 = ws.getRow(row);
    tc2.values = ['', '', 'סה"כ לתשלום', '', '', '', '', totalBilling, ''];
    tc2.font = { bold: true, color: { argb: 'FF1E3A5F' } };
    tc2.alignment = { vertical: 'middle', readingOrder: 'rtl' };
    _brd(tc2);

    ws.columns = [{ width: 2 }, { width: 10 }, { width: 38 }, { width: 9 }, { width: 11 }, { width: 11 }, { width: 13 }, { width: 14 }, { width: 22 }];
    [7, 8].forEach(c => { ws.getColumn(c).numFmt = '#,##0.00'; });

    const buf = await wb.xlsx.writeBuffer();
    const filename = encodeURIComponent(`חשבון-לתשלום-${project.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[boq] billing xlsx error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── BOQ Billing Phases (חשבון 2, 3…) ──────────────────────────────────────────
app.get('/api/boq/projects/:id/billing/phases', requireSection('boq'), (req, res) => {
  const id = parseInt(req.params.id);
  const phases = db.listBoqBillingPhases(id).map(ph => ({
    ...ph,
    items: db.listBoqBillingPhaseItems(ph.id),
  }));
  res.json(phases);
});

app.post('/api/boq/projects/:id/billing/phases', requireSection('boq'), (req, res) => {
  const projectId = parseInt(req.params.id);
  const project = db.getBoqProject(projectId);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const existing = db.listBoqBillingPhases(projectId);
  const nextPhase = existing.length > 0 ? Math.max(...existing.map(p => p.phase_num)) + 1 : 2;
  const r = db.createBoqBillingPhase(projectId, nextPhase, 'none', null, null, false);
  const phase = db.getBoqBillingPhase(r.lastInsertRowid);
  res.json({ ...phase, items: [] });
});

app.patch('/api/boq/projects/:id/billing/phases/:phaseId', requireSection('boq'), (req, res) => {
  const phase = db.getBoqBillingPhase(parseInt(req.params.phaseId));
  if (!phase || phase.project_id !== parseInt(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const { billing_status, billing_date, billing_notes, is_partial, items } = req.body || {};
  db.updateBoqBillingPhase(phase.id, {
    billingStatus: billing_status || 'none',
    billingDate: billing_date || null,
    billingNotes: billing_notes || null,
    isPartial: !!is_partial,
  });
  if (Array.isArray(items)) db.saveBoqBillingPhaseItems(phase.id, items);
  res.json({ ...db.getBoqBillingPhase(phase.id), items: db.listBoqBillingPhaseItems(phase.id) });
});

app.delete('/api/boq/projects/:id/billing/phases/:phaseId', requireSection('boq'), (req, res) => {
  const phase = db.getBoqBillingPhase(parseInt(req.params.phaseId));
  if (!phase || phase.project_id !== parseInt(req.params.id)) return res.status(404).json({ error: 'Not found' });
  db.deleteBoqBillingPhase(phase.id);
  res.json({ ok: true });
});

app.get('/api/boq/projects/:id/billing/phases/:phaseId/export/xlsx', requireSection('boq'), async (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.id));
  const phase   = db.getBoqBillingPhase(parseInt(req.params.phaseId));
  if (!project || !phase || phase.project_id !== project.id) return res.status(404).json({ error: 'Not found' });
  const allItems    = db.listBoqItems(project.id);
  const phaseItems  = db.listBoqBillingPhaseItems(phase.id);
  const phaseItemMap = {};
  phaseItems.forEach(pi => { phaseItemMap[pi.item_id] = pi.executed_qty; });
  // Phase 1 executed qtys to compute remaining
  const phase1Map = {};
  allItems.forEach(it => { if (it.executed_qty != null) phase1Map[it.id] = it.executed_qty; });

  const order = project.order_id ? db.getOrder(project.order_id) : null;
  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(`חשבון ${phase.phase_num}`, { views: [{ rightToLeft: true }] });

    let row = 1;
    const setRow = (vals, style) => {
      ws.getRow(row).values = ['', ...vals];
      if (style) Object.assign(ws.getRow(row), style);
      row++;
    };

    const STATUS_LABELS_XL = { none: 'כתב כמויות', draft: 'טיוטה', pending_partial: 'לאישור חלקי', pending_final: 'לאישור סופי', approved: 'מאושר' };
    const statusTitle = STATUS_LABELS_XL[phase.billing_status] || '';
    setRow([`חשבון ${phase.phase_num}${statusTitle?' — '+statusTitle:''} — ${project.name}${project.site ? ' / ' + project.site : ''}`], { font: { bold: true, size: 13 } });
    if (order) setRow([`הזמנה: ${order.order_number || ''}  |  ${order.ordering_entity || ''}  |  ₪${(order.amount_pre_vat || 0).toLocaleString('he-IL')}`]);
    if (phase.billing_date) setRow([`תאריך: ${phase.billing_date}`]);
    row++;

    const _BLN2 = { style: 'thin', color: { argb: 'FFD1D5DB' } };
    const _brd2 = r => r.eachCell({ includeEmpty: true }, c => {
      c.border = { top: _BLN2, left: _BLN2, bottom: _BLN2, right: _BLN2 };
    });

    const phHdrRow = ws.getRow(row);
    phHdrRow.values = ['', 'מס׳ סעיף', 'תיאור', 'יח׳ מידה', 'יתרה', 'כמות חשבון', 'מחיר יחידה ₪', 'סכום לתשלום ₪'];
    phHdrRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    phHdrRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    phHdrRow.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 'rtl' };
    phHdrRow.height = 22;
    _brd2(phHdrRow);
    row++;

    let totalBilling = 0;
    for (const item of allItems) {
      const r = ws.getRow(row);
      if (item.is_section) {
        r.values = ['', item.item_number || '', item.description || '', '', '', '', '', ''];
        r.font = { bold: true };
        r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
        r.alignment = { vertical: 'middle', readingOrder: 'rtl' };
        r.getCell(3).alignment = { wrapText: true, vertical: 'middle', readingOrder: 'rtl' };
      } else {
        const contractQty = item.quantity || 0;
        const phase1Exec  = phase1Map[item.id] != null ? phase1Map[item.id] : contractQty;
        const remaining   = Math.max(0, contractQty - phase1Exec);
        const execQty     = phaseItemMap[item.id] != null ? phaseItemMap[item.id] : remaining;
        const unitPrice   = item.contract_unit_price || 0;
        const billingTotal = execQty * unitPrice;
        totalBilling += billingTotal;
        r.values = ['', item.item_number || '', item.description || '', item.unit || '', remaining, execQty, unitPrice, billingTotal];
        r.alignment = { vertical: 'top', readingOrder: 'rtl' };
        r.getCell(3).alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
      }
      _brd2(r);
      row++;
    }

    row++;
    const phTotal = ws.getRow(row);
    phTotal.values = ['', '', 'סה"כ חשבון ' + phase.phase_num, '', '', '', '', totalBilling];
    phTotal.font = { bold: true, color: { argb: 'FF1E3A5F' } };
    phTotal.alignment = { vertical: 'middle', readingOrder: 'rtl' };
    _brd2(phTotal);

    ws.columns = [{ width: 2 }, { width: 10 }, { width: 38 }, { width: 9 }, { width: 10 }, { width: 11 }, { width: 13 }, { width: 14 }];
    [7, 8].forEach(c => { ws.getColumn(c).numFmt = '#,##0.00'; });

    const buf = await wb.xlsx.writeBuffer();
    const filename = encodeURIComponent(`חשבון-${phase.phase_num}-${project.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[boq] phase xlsx error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Budget Control (בקרה תקציבית) ─────────────────────────────────────────────

const budget = require('./budget');

const budgetUpload = multer({
  dest: path.join(__dirname, 'data', '_budget_staging'),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/\.xlsx?$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Only .xlsx files are allowed'));
  },
});

app.get('/api/budget/projects', requireSection('budget'), (_req, res) => {
  const projects = db.listBudgetProjects();
  const result = projects.map(p => {
    const items  = db.listBudgetItems(p.id);
    const rollup = budget.rollupBudget(items);
    return { ...p, itemCount: items.length, rollup };
  });
  res.json(result);
});

app.post('/api/budget/projects', requireSection('budget'), (req, res) => {
  const { name, site, notes } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const r = db.createBudgetProject({ name, site, notes, createdBy: req.user.username });
  res.json(db.getBudgetProject(r.lastInsertRowid));
});

app.get('/api/budget/projects/:id', requireSection('budget'), (req, res) => {
  const id = parseInt(req.params.id);
  const proj = db.getBudgetProject(id);
  if (!proj) return res.status(404).json({ error: 'Not found' });
  const items  = db.listBudgetItems(id);
  const rollup = budget.rollupBudget(items);
  res.json({ ...proj, items, rollup });
});

app.put('/api/budget/projects/:id', requireSection('budget'), (req, res) => {
  const id = parseInt(req.params.id);
  const proj = db.getBudgetProject(id);
  if (!proj) return res.status(404).json({ error: 'Not found' });
  const { name, site, notes } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  db.updateBudgetProject(id, { name, site, notes });
  res.json(db.getBudgetProject(id));
});

app.delete('/api/budget/projects/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const proj = db.getBudgetProject(id);
  if (!proj) return res.status(404).json({ error: 'Not found' });
  db.deleteBudgetProject(id);
  db.logAudit(req.user.id, req.user.username, 'budget_delete_project', proj.name, getClientIp(req), '');
  res.json({ ok: true });
});

app.post('/api/budget/projects/:id/import/xlsx', requireSection('budget'), budgetUpload.single('file'), async (req, res) => {
  const id   = parseInt(req.params.id);
  const proj = db.getBudgetProject(id);
  if (!proj) return res.status(404).json({ error: 'Not found' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const buf = fs.readFileSync(req.file.path);
    fs.unlinkSync(req.file.path);
    const { items: parsed, warnings } = await budget.parseBudgetXlsx(buf);
    if (!parsed.length) return res.status(422).json({ error: warnings.join('; ') || 'No items found' });

    // Replace existing items
    db.deleteBudgetItemsByProject(id);
    for (let i = 0; i < parsed.length; i++) {
      db.createBudgetItem({ ...parsed[i], projectId: id, sortOrder: i });
    }
    db.logAudit(req.user.id, req.user.username, 'budget_import', `Project ${id}: ${parsed.length} items`, getClientIp(req), '');
    res.json({ insertedCount: parsed.length, warnings });
  } catch (e) {
    console.error('[budget] import error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/budget/projects/:id/items', requireSection('budget'), (req, res) => {
  const id = parseInt(req.params.id);
  db.deleteBudgetItemsByProject(id);
  res.json({ ok: true });
});

app.put('/api/budget/items/:itemId', requireSection('budget'), (req, res) => {
  const id   = parseInt(req.params.itemId);
  const item = db.db.prepare('SELECT * FROM budget_items WHERE id=?').get(id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.updateBudgetItem(id, req.body);
  res.json(db.db.prepare('SELECT * FROM budget_items WHERE id=?').get(id));
});

app.delete('/api/budget/items/:itemId', requireSection('budget'), (req, res) => {
  const id   = parseInt(req.params.itemId);
  const item = db.db.prepare('SELECT * FROM budget_items WHERE id=?').get(id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.deleteBudgetItem(id);
  res.json({ ok: true });
});

app.get('/api/budget/projects/:id/export/xlsx', requireSection('budget'), async (req, res) => {
  const id   = parseInt(req.params.id);
  const proj = db.getBudgetProject(id);
  if (!proj) return res.status(404).json({ error: 'Not found' });
  const items = db.listBudgetItems(id);
  try {
    const buf      = await budget.exportBudgetXlsx(proj, items);
    const filename = encodeURIComponent(`Budget-${proj.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[budget] export error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Public: logo served without auth (needed on landing page before login)
app.get('/logo.png', (req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'logo.png'));
});

// Public: design preview files (no auth needed — static mockups only)
app.get('/preview/:file', (req, res) => {
  const name = path.basename(req.params.file);
  if (!name.endsWith('.html')) return res.status(403).send('Forbidden');
  const filePath = path.join(STATIC_DIR, name);
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
  res.sendFile(filePath);
});

// ══════════════════════════════════════════════════════════════════════════════
// ── ORDERS (הזמנות נכנסות) ────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// Derive base data dir from DB_PATH so files land on the persistent disk on Render
const _DATA_DIR = path.dirname(process.env.DB_PATH || path.join(__dirname, 'data', 'db.sqlite'));
const ORDER_STORAGE_DIR   = path.join(_DATA_DIR, 'orders');
const INVOICE_STORAGE_DIR = path.join(_DATA_DIR, 'invoices');
[ORDER_STORAGE_DIR, INVOICE_STORAGE_DIR,
 path.join(_DATA_DIR, '_order_staging'),
 path.join(_DATA_DIR, '_invoice_staging')
].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

const orderUpload = multer({
  dest: path.join(_DATA_DIR, '_order_staging'),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.pdf$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('יש להעלות קובץ PDF בלבד'));
  }
});
const invoiceUpload = multer({
  dest: path.join(_DATA_DIR, '_invoice_staging'),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.(pdf|jpe?g|png)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('יש להעלות PDF או תמונה'));
  }
});

const EXTRACT_PROMPT = `אתה מנתח הזמנות רכש ישראליות. חלץ את השדות הבאים וחזור JSON בלבד ללא markdown:
{
  "order_number": "מספר ההזמנה",
  "order_date": "YYYY-MM-DD או null",
  "ordering_entity": "שם הגורם המזמין / הרשות / החברה",
  "description": "תיאור קצר של מה שהוזמן (עד 200 תווים)",
  "amount_pre_vat": 12345.67,
  "currency": "ILS"
}
אם שדה לא נמצא — החזר null עבורו. הסכום חייב להיות מספר (לא מחרוזת).`;


// ── Helper: parse line items from the work items section ─────────────────────


function parseNetanyaOrderItems(rawText) {
  const text = rawText.replace(/[-]/g, '');
  const items = [];
  const ROW_HDR = '\u05E9\u05D5\u05E8\u05D4\n';
  const secStart = text.indexOf(ROW_HDR);
  if (secStart === -1) return items;
  const section = text.slice(secStart + ROW_HDR.length);
  const lines = section.split('\n').map(l => l.trim()).filter(Boolean);

  // Format A: desc + numbers on one line \u2014 "\u05E4\u05E8\u05D5\u05D9\u05D9\u05E7\u05D8 \u05D4\u05EA\u05E7\u05E0\u05EA \u05DE\u05E6\u05DC\u05DE\u05D5\u05EA50,198.0050,198.001"
  const oneLinePat = /^(.+?)([\d,]+\.\d{2})([\d,]+\.\d{2})(\d+)$/;
  // Format B: numbers-only line, desc on preceding lines \u2014 "42,400.0042,400.001"
  const numLinePat = /^([\d,]+\.\d{2})([\d,]+\.\d{2})(\d+)$/;

  let descLines = [];
  for (const line of lines) {
    if (/\u05D9\u05D7\u05D9\u05D3\u05D4 \u05DE\u05E7\u05D1\u05DC\u05EA\s*:/.test(line)) break;
    if (/\u05E1\u05D4.{0,3}\u05DB/.test(line)) break;

    // numLinePat first \u2014 pure-number lines must not fall through to oneLinePat
    const mB = line.match(numLinePat);
    if (mB) {
      const total = parseFloat(mB[1].replace(/,/g, ''));
      const unit_price = parseFloat(mB[2].replace(/,/g, ''));
      const desc = descLines.join(' ').trim().slice(0, 300);
      if (desc && total > 0) {
        items.push({ description: desc, qty: 1, unit: null, total,
                     unit_price: unit_price !== total ? unit_price : null });
      }
      descLines = [];
      continue;
    }

    const mA = line.match(oneLinePat);
    if (mA) {
      const desc = mA[1].trim();
      const total = parseFloat(mA[2].replace(/,/g, ''));
      const unit_price = parseFloat(mA[3].replace(/,/g, ''));
      if (desc && total > 0) {
        items.push({ description: desc, qty: 1, unit: null, total,
                     unit_price: unit_price !== total ? unit_price : null });
      }
      descLines = [];
      continue;
    }

    descLines.push(line);
  }
  return items;
}

function parseOrderItems(rawText) {
  // Remove PUA chars, normalise inline whitespace (keep newlines for line splitting)
  const text = rawText.replace(/[-]/g, '').replace(/[ \t]+/g, ' ');

  const items = [];

  const SEC_HEADER = 'רשימת פריטי העבודה';
  const secStart = text.indexOf(SEC_HEADER);
  if (secStart === -1) return items;

  // Take the whole remaining text from section start — end is detected while parsing
  const lines = text.slice(secStart).split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length > 1) console.log('[parse-debug] first 3 lines:', JSON.stringify(lines.slice(0,3)));

  // Unit words that appear between qty and description in RTL column order
  const UNIT_RE = /^(קומפלט|יח\.|חודש|שנה|סט)[ \t]*/u;

  let current   = null;
  let extra     = [];
  let seenItems = false; // true once the first real item line is processed

  const saveItem = () => {
    if (!current) return;
    if (extra.length)
      current.description = (current.description + ' ' + extra.join(' ')).trim().slice(0, 300);
    if (current.total > 0) items.push(current);
    current = null;
    extra   = [];
  };

  for (const line of lines) {
    // ── Non-amount line ────────────────────────────────────────────────────────
    if (!/^[\d,]+\.\d{2}/.test(line)) {
      // Stop once items have started and we see a totals-section marker
      if (seenItems && /סה.{0,3}כ/.test(line)) { saveItem(); break; }

      // Append as description continuation (skip totals text)
      if (current &&
          /[א-ת]/.test(line) &&
          !/^\d+$/.test(line) &&
          !/סה.{0,3}כ/.test(line))
        extra.push(line);
      continue;
    }

    // ── Amount line: extract all leading numbers ───────────────────────────────
    let r = line;
    const nums = [];
    let m;
    while ((m = r.match(/^([\d,]+\.\d{2})/))) {
      nums.push(parseFloat(m[1].replace(/,/g, '')));
      r = r.slice(m[1].length);
    }

    // Skip single-amount summary lines and zero-total lines
    if (nums.length < 2 || nums[0] === 0) continue;

    // Stop if the text after the amounts contains a totals marker
    if (/סה.{0,3}כ/.test(r)) { saveItem(); break; }

    // ── Qty: in RTL layout the LAST extracted number is qty ───────────────────
    let qty = 1;
    if (nums.length >= 3) {
      qty = nums.pop();           // [total, pre_disc, unit_price, qty] → pop qty
    } else if (nums.length === 2 && nums[0] !== nums[1]) {
      const implied = nums[0] / nums[1];
      if (Number.isInteger(implied) && implied >= 1 && implied <= 999) qty = implied;
    }

    const total      = nums[0];
    const unit_price = nums.length > 1 && nums[nums.length - 1] !== nums[0]
                         ? nums[nums.length - 1] : null;

    // ── Unit word ──────────────────────────────────────────────────────────────
    let unit = '';
    const unitM = r.match(UNIT_RE);
    if (unitM) { unit = unitM[1].trim(); r = r.slice(unitM[0].length); }

    // ── Description cleanup ────────────────────────────────────────────────────
    let desc = r
      .replace(/\d+\.\d+סעיף\s*/gu, '')   // strip "15.3סעיף" section codes
      .replace(/\s+\d+\s*$/, '')            // strip trailing item number
      .trim();

    // Fix RTL extraction artifacts:
    // 1. Leading "5%" (or any NN%) before Hebrew → move to end
    //    e.g. "5%הוצאה בלתי מתוכננת" → "הוצאה בלתי מתוכננת 5%"
    const leadPct = desc.match(/^(\d+%)\s*/);
    if (leadPct && /[א-ת]/.test(desc.slice(leadPct[0].length))) {
      desc = desc.slice(leadPct[0].length).trim() + ' ' + leadPct[1];
    }
    // 2. Isolated lone digit sandwiched between Hebrew words → remove
    //    e.g. "כל שנה 2 נוספת" → "כל שנה נוספת"
    desc = desc.replace(/([א-ת])\s+\d{1,2}\s+([א-ת])/gu, '$1 $2');

    saveItem();
    seenItems = true;
    current   = { description: desc, qty, unit: unit || null, total, unit_price };
  }
  saveItem();
  return items;
}


async function extractOrderFromPdf(buffer) {
  let rawText = '';
  try {
    const pdfData = await pdfParse(buffer);
    rawText = (pdfData.text || '').trim();
  } catch (e) {
    console.warn('[extractOrderFromPdf] pdf-parse error:', e.message);
  }

  if (rawText.length < 80) {
    return { order_number: null, order_date: null, ordering_entity: null,
             description: null, amount_pre_vat: null, currency: 'ILS', items: [] };
  }

  // Clean text: remove PUA chars, collapse whitespace (no newlines)
  const flat = rawText.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ');
  // Clean text preserving newlines (for description extraction)
  const cleanText = rawText.replace(/[\uE000-\uF8FF]/g, '').replace(/\r/g, '');

  // ── Order number ──────────────────────────────────────────────────────
  let order_number = null;
  const onMatch =
    flat.match(/\u05D4\u05D6\u05DE\u05E0\u05EA \u05E2\u05D1\u05D5\u05D3\u05D4 \/ \u05E7\u05D1\u05DC\u05E0\u05D9\u05EA\s*:\s*(\d+)/) ||
    flat.match(/\u05D4\u05D6\u05DE\u05E0\u05EA \u05E2\u05D1\u05D5\u05D3\u05D4 \u05DE\u05E1'? ?(\d+)/) ||
    flat.match(/\u05DE\u05E1' \u05D4\u05D6\u05DE\u05E0\u05D4 (\d+)/i) ||
    flat.match(/purchase order #? ?([\d\-\/]+)/i) ||
    flat.match(/order (?:no|number|#) ?:? ?([\d\-\/]+)/i);
  if (onMatch) order_number = onMatch[1].trim();

  // ── Date (Israeli DD/MM/YYYY → stored as YYYY-MM-DD) ─────────────────
  let order_date = null;
  const dateMatch =
    flat.match(/\u05EA\u05D0\u05E8\u05D9\u05DA \u05E4\u05EA\u05D9\u05D7\u05EA \u05D4\S+:? ?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{4})/) ||
    flat.match(/\u05EA\u05D0\u05E8\u05D9\u05DA[^:]*: ?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{4})/) ||
    flat.match(/(\d{2}\.\d{2}\.\d{4})/);
  if (dateMatch) {
    const parts = dateMatch[1].split(/[\/\-\.]/);
    if (parts.length === 3) {
      let [d, mo, y] = parts;
      if (y.length === 2) y = '20' + y;
      if (parseInt(y) > 1900 && parseInt(y) < 2100)
        order_date = String(y) + '-' + String(mo).padStart(2,'0') + '-' + String(d).padStart(2,'0');
    }
  }

  // ── Ordering entity ───────────────────────────────────────────────────
  let ordering_entity = null;
  // Netanya: city name appears as standalone line before שנת תקציב
  const cityLineMatch = cleanText.match(/\n([\u05D0-\u05EA]{2,20})\n\d{4}\u05E9\u05E0\u05EA\s*\u05EA\u05E7\u05E6\u05D9\u05D1/);
  const entityMatch =
    flat.match(/(\u05E2\u05D9\u05E8\u05D9\u05D9\u05EA [\u05D0-\u05EA ]{2,20})/) ||
    flat.match(/(\u05DE\u05D5\u05E2\u05E6\u05D4 [^\d,]{3,35})/) ||
    flat.match(/(?:\u05DC\u05DB\u05D1\u05D5\u05D3 )([^\n\r,]{3,50})/);
  if (cityLineMatch) {
    ordering_entity = '\u05E2\u05D9\u05E8\u05D9\u05D9\u05EA ' + cityLineMatch[1].trim();
  } else if (entityMatch) {
    ordering_entity = entityMatch[1].trim()
      .replace(/\s+(?:\u05D8\u05DC\u05E4\u05D5\u05DF|\u05E4\u05E7\u05E1|\u05DE\u05E1'|\u05DB\u05EA\u05D5\u05D1\u05EA).*$/i, '')
      .replace(/\s+https?:\/\/\S+|\s+www\.\S+/gi, '')
      .replace(/\s+/g, ' ').trim().slice(0, 60);
  } else {
    const ls = flat.split(' ');
    const cand = ls.find(w => /[\u05D0-\u05EA]{4,}/.test(w));
    if (cand) ordering_entity = cand.slice(0, 60);
  }

  // ── Amount pre-VAT ────────────────────────────────────────────────────
  let amount_pre_vat = null;
  // Match "סה"כ לפני מע"מ 160,402.20" in various quote styles
  const amtMatch =
    flat.match(/\u05E1\u05D4.{0,5}\u05DB.{0,15}\u05DE\u05E2.{0,5}\u05DE\s*([\d,]+\.\d{2})/) ||
    flat.match(/([\d,]+\.\d{2})\s*\u05E1\u05D4.{0,5}\u05DB\s*\u05DC\u05E4\u05E0\u05D9\s*\u05DE\u05E2/) ||
    flat.match(/(?:subtotal|net amount)\s*([\d,]+\.\d{2})/i);
  if (amtMatch) {
    const num = parseFloat((amtMatch[1] || amtMatch[2] || '').replace(/,/g, ''));
    if (!isNaN(num) && num > 0) amount_pre_vat = num;
  }

  // ── Description ──────────────────────────────────────────────────────────────
  let description = null;
  {
    // Netanya (pdf-parse): capture block between פרטי יחידה מזמינה and הערות,
    // take the first Hebrew-starting line and clean up admin boilerplate.
    const netBlock = cleanText.match(/פרטי יחידה מזמינה\n([\s\S]{3,700}?)\nהערות/);
    if (netBlock) {
      const lines = netBlock[1].split('\n').filter(l => l.trim());
      const hebLine = lines.find(l => /^[א-ת]/.test(l.trim()));
      if (hebLine) {
        description = hebLine
          .replace(/^הועבר[^.]+\.\s*/, '')
          .replace(/^כתבי כמויות\s+/, '')
          .replace(/\s+עפ.{0,4}י חוזה\s+\d+.*$/, '')
          .replace(/\s+חוזה\s+\d+\s+תוקף.*$/, '')
          .replace(/\s+/g, ' ').trim().slice(0, 250);
      }
    }
    // Fallback A: line right after empty אימייל: field
    if (!description) {
      const m = cleanText.match(/אימייל:\n([א-ת][^\n]{3,150})\n/);
      if (m) description = m[1].replace(/\s+/g, ' ').trim().slice(0, 250);
    }
    // Fallback B: Bat Yam / standard תאור: or reversed ור:
    if (!description) {
      const vorPat  = /ור:\s*([^\n\r]{3,180})/;
      const taorPat = /תאור\s*:\s*([^\n\r]{3,180})/;
      const m = cleanText.match(vorPat) || cleanText.match(taorPat);
      if (m) description = m[1].replace(/תא\s*$/, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    }
  }
  // ── Binarit (בנארית בענן) format overrides ───────────────────────────────
  if (rawText.includes('בנארית בענן')) {
    // Amount: "1,234,567.00 :הזוחה ףקיה" = reversed "היקף החוזה: X"
    if (amount_pre_vat == null) {
      const m = flat.match(/([\d,]+\.\d{2})\s*:הזוחה ףקיה/);
      if (m) amount_pre_vat = parseFloat(m[1].replace(/,/g, ''));
    }
    // Date: anchored to first 500 chars (header area) to avoid picking up contract/milestone dates
    if (!order_date) {
      const headerFlat = flat.slice(0, 500);
      const m = headerFlat.match(/(\d{2}\/\d{2}\/\d{4})/);
      if (m) {
        const [d, mo, y] = m[1].split('/');
        const yi = parseInt(y);
        if (yi > 1900 && yi < 2100)
          order_date = `${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;
      }
    }
    // Description: "החוזה - ..." line (document type)
    if (!description) {
      const m = cleanText.match(/\n(החוזה - [^\n]+)/);
      if (m) description = m[1].trim();
    }
    // Entity: first full Hebrew line — only override if generic regexes didn't find a better structured value
    if (!ordering_entity) {
      const firstHebLine = cleanText.split('\n').find(l => /^[א-ת]{3}/.test(l.trim()));
      if (firstHebLine) ordering_entity = firstHebLine.trim().replace(/\s+ח\.פ\s+\d+/, '').trim();
    }
  }

  // ── Line items ─────────────────────────────────────────────────────────
  // Detect format: Netanya uses '/ קבלנית' pattern, Bat Yam uses 'רשימת פריטי העבודה'
  const items = rawText.includes('בנארית בענן') ? []
    : /הזמנת עבודה \/ קבלנית/.test(flat)
      ? parseNetanyaOrderItems(rawText) : parseOrderItems(rawText);

  return { order_number, order_date, ordering_entity, description, amount_pre_vat, currency: 'ILS', items };
}

// ── Cities ───────────────────────────────────────────────────────────────────
app.get('/api/orders/cities', requireSection('orders'), (req, res) => {
  const cities = db.listOrderCities();
  // Attach project counts
  res.json(cities.map(c => ({
    ...c,
    projects: db.listOrderProjects(c.id)
  })));
});

app.get('/api/orders/cities/:id/summary', requireSection('orders'), (req, res) => {
  const city = db.getOrderCity(parseInt(req.params.id));
  if (!city) return res.status(404).json({ error: 'Not found' });
  const projects = db.listOrderProjects(city.id);
  const result = projects.map(p => {
    const orders = db.listOrders(p.id);
    const total = orders.reduce((s, o) => s + (o.amount_pre_vat || 0), 0);
    const invoiced = orders.filter(o => o.is_invoiced).length;
    return { id: p.id, name: p.name, client: p.client, order_count: orders.length, total_amount: total, invoiced_count: invoiced };
  });
  const cityTotal = result.reduce((s, p) => s + p.total_amount, 0);
  res.json({ city, projects: result, city_total: cityTotal });
});

app.post('/api/orders/cities', requireSection('orders'), (req, res) => {
  const { name, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'שם עיר נדרש' });
  try {
    const r = db.createOrderCity(name.trim(), notes);
    res.json({ id: r.lastInsertRowid, name: name.trim() });
  } catch (e) {
    if (e.message.includes('UNIQUE')) return res.status(409).json({ error: 'עיר עם שם זה כבר קיימת' });
    throw e;
  }
});

app.patch('/api/orders/cities/:id', requireSection('orders'), (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'שם נדרש' });
  db.updateOrderCity(parseInt(req.params.id), name.trim());
  res.json({ ok: true });
});

app.delete('/api/orders/cities/:id', requireSection('orders'), (req, res) => {
  db.deleteOrderCity(parseInt(req.params.id));
  res.json({ ok: true });
});

// ── Projects ─────────────────────────────────────────────────────────────────
app.post('/api/orders/cities/:cityId/projects', requireSection('orders'), (req, res) => {
  const cityId = parseInt(req.params.cityId);
  const { name, client, contractNumber, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'שם פרויקט נדרש' });
  const r = db.createOrderProject({ cityId, name: name.trim(), client, contractNumber, notes, createdBy: req.user.username });
  res.json({ id: r.lastInsertRowid });
});

app.put('/api/orders/projects/:id', requireSection('orders'), (req, res) => {
  const { name, client, contractNumber, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'שם פרויקט נדרש' });
  db.updateOrderProject(parseInt(req.params.id), { name, client, contractNumber, notes });
  res.json({ ok: true });
});

app.delete('/api/orders/projects/:id', requireSection('orders'), (req, res) => {
  db.deleteOrderProject(parseInt(req.params.id));
  res.json({ ok: true });
});

// ── Orders ───────────────────────────────────────────────────────────────────
app.get('/api/orders/projects/:id', requireSection('orders'), (req, res) => {
  const project = db.getOrderProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const orders = db.listOrders(project.id).map(o => ({
    ...o,
    pdf_exists: !!o.pdf_path,
    boq_projects: db.getBoqProjectsByOrderId(o.id),
    invoices: db.listOrderInvoices(o.id)
  }));
  res.json({ project, orders });
});

// BOQ summary for an order — all linked כ"כ with contract totals
app.get('/api/orders/:id/boq-summary', requireSection('boq'), (req, res) => {
  const orderId = parseInt(req.params.id);
  const order = db.getOrder(orderId);
  if (!order) return res.status(404).json({ error: 'Not found' });
  const boqProjects = db.getBoqProjectsByOrderId(orderId);
  const grandTotal = boqProjects.reduce((s, p) => s + (p.contract_total || 0), 0);
  res.json({
    order_amount: order.amount_pre_vat,
    boq_projects: boqProjects,
    grand_total: grandTotal,
    diff: order.amount_pre_vat != null ? order.amount_pre_vat - grandTotal : null,
  });
});

// Upload PDF → extract with Claude → return extracted data (not yet saved)
app.post('/api/orders/projects/:id/upload', requireSection('orders'),
  orderUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'קובץ PDF נדרש' });
    const stagingPath = req.file.path;
    try {
      // No API key check needed — extraction is fully local
      const buffer = fs.readFileSync(stagingPath);
      const extracted = await extractOrderFromPdf(buffer);

      // Move to permanent storage
      const ext = '.pdf';
      const storedName = uuidv4() + ext;
      const destPath = path.join(ORDER_STORAGE_DIR, storedName);
      fs.renameSync(stagingPath, destPath);

      // Convert ISO date → DD/MM/YYYY for display in the confirm modal
      if (extracted.order_date && /^\d{4}-\d{2}-\d{2}$/.test(extracted.order_date)) {
        const [y, mo, d] = extracted.order_date.split('-');
        extracted.order_date_display = `${d}/${mo}/${y}`;
      } else {
        extracted.order_date_display = extracted.order_date || '';
      }

      res.json({
        extracted,
        tempFile: { storedName, originalName: Buffer.from(req.file.originalname, 'latin1').toString('utf8') }
      });
    } catch (e) {
      try { fs.unlinkSync(stagingPath); } catch (_) {}
      console.error('[orders/upload]', e);
      res.status(500).json({ error: 'שגיאה בניתוח ה-PDF: ' + e.message });
    }
  }
);

// Confirm & save order after user reviews extracted data
app.post('/api/orders/projects/:id/confirm', requireSection('orders'), (req, res) => {
  const project = db.getOrderProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { orderNumber, orderDate, orderingEntity, description, amountPreVat,
          currency, notes, pdfStoredName, pdfOriginalName, rawExtracted, items } = req.body;

  // Duplicate check — same order number already in the system
  if (orderNumber) {
    const existing = db.findOrderByNumber(orderNumber.trim());
    if (existing) {
      return res.status(409).json({
        error: `הזמנה מספר ${orderNumber} כבר קיימת במערכת`,
        existingId: existing.id,
      });
    }
  }

  const pdfPath = pdfStoredName ? path.join(ORDER_STORAGE_DIR, pdfStoredName) : null;
  const r = db.createOrder({
    projectId: project.id, orderNumber, orderDate, orderingEntity,
    description, amountPreVat: amountPreVat != null ? parseFloat(amountPreVat) : null,
    currency: currency || 'ILS',
    pdfPath: pdfPath ? pdfPath : null,
    pdfOriginalName: pdfOriginalName || null,
    notes: notes || null,
    rawExtracted: rawExtracted ? JSON.stringify(rawExtracted) : null,
    itemsJson: items ? JSON.stringify(items) : '[]'
  });
  res.json({ id: r.lastInsertRowid });
});

app.put('/api/orders/:id', requireSection('orders'), (req, res) => {
  const order = db.getOrder(parseInt(req.params.id));
  if (!order) return res.status(404).json({ error: 'Not found' });
  const { orderNumber, orderDate, orderingEntity, description, amountPreVat,
          isInvoiced, invoiceDate, invoiceNumber, notes } = req.body;
  db.updateOrder(order.id, { orderNumber, orderDate, orderingEntity, description,
    amountPreVat: amountPreVat != null ? parseFloat(amountPreVat) : null,
    isInvoiced: !!isInvoiced, invoiceDate, invoiceNumber, notes });
  res.json({ ok: true });
});

app.delete('/api/orders/:id', requireSection('orders'), (req, res) => {
  const order = db.getOrder(parseInt(req.params.id));
  if (!order) return res.status(404).json({ error: 'Not found' });
  // Delete physical PDF if exists
  if (order.pdf_path && fs.existsSync(order.pdf_path)) {
    try { fs.unlinkSync(order.pdf_path); } catch (_) {}
  }
  if (order.invoice_file_path && fs.existsSync(order.invoice_file_path)) {
    try { fs.unlinkSync(order.invoice_file_path); } catch (_) {}
  }
  db.deleteOrder(order.id);
  res.json({ ok: true });
});

// ── Invoice PDF extraction ────────────────────────────────────────────────────
async function extractInvoiceFromPdf(buffer) {
  try {
    const data = await pdfParse(buffer);
    const raw  = data.text;
    const flat = raw.replace(/\r?\n/g, ' ');

    // Invoice number — e.g. "SI432500241"
    let invoice_number = null;
    const invM = flat.match(/\b([A-Z]{1,3}\d{5,})\b/);
    if (invM) invoice_number = invM[1];

    // Invoice date — appears before label in RTL: "18/05/25תאריך חשבונית"
    let invoice_date = null;
    const dateM = flat.match(/(\d{2}\/\d{2}\/\d{2,4})\s*תאריך חשבונית/) ||
                  flat.match(/תאריך חשבונית[:\s]+(\d{2}\/\d{2}\/\d{2,4})/);
    if (dateM) {
      const p = dateM[1].split('/');
      const y = p[2].length === 2 ? '20' + p[2] : p[2];
      invoice_date = `${y}-${p[1].padStart(2,'0')}-${p[0].padStart(2,'0')}`;
    }

    // Description — item line after "תאור מוצר" header
    let description = null;
    const hdrIdx = raw.indexOf('תאור מוצר');
    if (hdrIdx >= 0) {
      const afterHdr = raw.slice(hdrIdx + 'תאור מוצר'.length + 1);
      const itemLine = afterHdr.split('\n').find(l => /[\d,]+\.\d{2}/.test(l) && /[א-ת]/.test(l)) || '';
      const descM = itemLine.match(/[\d,]+\.\d{2}\s*ש.{0,2}ח[\d,]+\.\d{2}\s*שח[\d.]+(.+?)\d*\s*$/);
      if (descM) description = descM[1].trim();
      else {
        const heM = itemLine.match(/[א-ת][א-ת\s,"'"-]+/);
        if (heM) description = heM[0].trim().slice(0, 200);
      }
    }

    // Amount pre-VAT — "91,180.30מחיר כולל" (number before label in RTL)
    let amount_pre_vat = null;
    const preM = flat.match(/([\d,]+\.\d{2})\s*מחיר כולל/) ||
                 flat.match(/מחיר כולל\s*([\d,]+\.\d{2})/);
    if (preM) amount_pre_vat = parseFloat(preM[1].replace(/,/g, ''));

    // Amount with VAT — "ש\"ח107,592.75סה\"כ מחיר"
    let amount_with_vat = null;
    const totM = flat.match(/ש.{0,2}ח\s*([\d,]+\.\d{2})\s*סה.{0,2}כ מחיר/) ||
                 flat.match(/סה.{0,2}כ מחיר\s*ש.{0,2}ח\s*([\d,]+\.\d{2})/);
    if (totM) amount_with_vat = parseFloat(totM[1].replace(/,/g, ''));

    return { invoice_number, invoice_date, description, amount_pre_vat, amount_with_vat };
  } catch (e) {
    return { invoice_number: null, invoice_date: null, description: null, amount_pre_vat: null, amount_with_vat: null };
  }
}

// ── Multi-invoice endpoints ───────────────────────────────────────────────────

// Extract only (no save) — called when user picks a file before confirming
app.post('/api/orders/:id/invoices/extract', requireSection('orders'),
  invoiceUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'קובץ נדרש' });
    try {
      let extracted = { invoice_number: null, invoice_date: null, description: null, amount_pre_vat: null, amount_with_vat: null };
      if (/\.pdf$/i.test(req.file.originalname)) {
        const buf = fs.readFileSync(req.file.path);
        extracted = await extractInvoiceFromPdf(buf);
      }
      // Keep file in staging — client will POST /invoices with stagingPath to finalize
      res.json({ ...extracted, stagingPath: req.file.path, originalName: Buffer.from(req.file.originalname,'latin1').toString('utf8') });
    } catch (e) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      res.status(500).json({ error: e.message });
    }
  }
);

// Save invoice (with already-staged file or no file)
app.post('/api/orders/:id/invoices', requireSection('orders'), express.json(), async (req, res) => {
  const order = db.getOrder(parseInt(req.params.id));
  if (!order) return res.status(404).json({ error: 'Not found' });
  const { invoiceNumber, invoiceDate, description, amountPreVat, amountWithVat, stagingPath, originalName } = req.body;

  let filePath = null, origName = null;
  if (stagingPath && fs.existsSync(stagingPath)) {
    const ext = path.extname(originalName || stagingPath).toLowerCase();
    const stored = uuidv4() + ext;
    const dest = path.join(INVOICE_STORAGE_DIR, stored);
    fs.renameSync(stagingPath, dest);
    filePath = dest;
    origName = originalName || path.basename(stagingPath);
  }

  const inv = db.createOrderInvoice({
    orderId: order.id,
    invoiceNumber: invoiceNumber || null,
    invoiceDate: invoiceDate || null,
    description: description || null,
    amountPreVat: amountPreVat != null ? parseFloat(amountPreVat) : null,
    amountWithVat: amountWithVat != null ? parseFloat(amountWithVat) : null,
    filePath,
    originalName: origName
  });
  // Mark order as invoiced — targeted update only, don't touch other fields
  db.db.prepare("UPDATE orders SET is_invoiced=1, updated_at=datetime('now') WHERE id=?").run(order.id);
  res.json({ ok: true, id: inv.lastInsertRowid });
});

// List invoices for order
app.get('/api/orders/:id/invoices', requireSection('orders'), (req, res) => {
  const order = db.getOrder(parseInt(req.params.id));
  if (!order) return res.status(404).json({ error: 'Not found' });
  res.json(db.listOrderInvoices(order.id));
});

// Download invoice file
app.get('/api/orders/:id/invoices/:invId/file', requireSection('orders'), (req, res) => {
  const inv = db.getOrderInvoice(parseInt(req.params.invId));
  if (!inv || parseInt(inv.order_id) !== parseInt(req.params.id)) return res.status(404).send('Not found');
  if (!inv.file_path || !fs.existsSync(inv.file_path)) return res.status(404).send('File not found');
  const ext = path.extname(inv.original_name || inv.file_path).toLowerCase();
  const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(inv.original_name || 'invoice')}"`);
  fs.createReadStream(inv.file_path).pipe(res);
});

// Delete invoice
app.delete('/api/orders/:id/invoices/:invId', requireSection('orders'), (req, res) => {
  const inv = db.getOrderInvoice(parseInt(req.params.invId));
  if (!inv || parseInt(inv.order_id) !== parseInt(req.params.id)) return res.status(404).json({ error: 'Not found' });
  if (inv.file_path) try { fs.unlinkSync(inv.file_path); } catch (_) {}
  db.deleteOrderInvoice(inv.id);
  // If no more invoices, unmark is_invoiced
  const remaining = db.listOrderInvoices(parseInt(req.params.id));
  if (remaining.length === 0) {
    const order = db.getOrder(parseInt(req.params.id));
    if (order) db.updateOrder(order.id, { ...order, isInvoiced: false });
  }
  res.json({ ok: true });
});

// Attach invoice to order (legacy single-invoice — kept for compat)
app.post('/api/orders/:id/invoice', requireSection('orders'),
  invoiceUpload.single('file'),
  (req, res) => {
    const order = db.getOrder(parseInt(req.params.id));
    if (!order) { try { fs.unlinkSync(req.file?.path); } catch (_) {} return res.status(404).json({ error: 'Not found' }); }
    const { invoiceNumber, invoiceDate } = req.body;
    const ext = path.extname(req.file.originalname).toLowerCase();
    const storedName = uuidv4() + ext;
    const destPath = path.join(INVOICE_STORAGE_DIR, storedName);
    fs.renameSync(req.file.path, destPath);
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    db.updateOrderInvoice(order.id, {
      invoiceFilePath: destPath,
      invoiceOriginalName: originalName,
      invoiceDate: invoiceDate || null,
      invoiceNumber: invoiceNumber || null
    });
    res.json({ ok: true, originalName });
  }
);

// Serve order PDF
app.get('/api/orders/:id/pdf', requireSection('orders'), (req, res) => {
  const order = db.getOrder(parseInt(req.params.id));
  if (!order || !order.pdf_path) return res.status(404).send('Not found');
  if (!fs.existsSync(order.pdf_path)) return res.status(404).send('File not found');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(order.pdf_original_name || 'order.pdf')}"`);
  fs.createReadStream(order.pdf_path).pipe(res);
});

// Export orders to Excel
app.get('/api/orders/projects/:id/export/xlsx', requireSection('orders'), async (req, res) => {
  const project = db.getOrderProject(parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const orders = db.listOrders(project.id);
  const city = db.getOrderCity(project.city_id);

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('הזמנות', { views: [{ rightToLeft: true }] });

  ws.columns = [
    { header: 'מס׳', key: 'idx',     width: 6  },
    { header: 'מס׳ הזמנה',  key: 'order_number',    width: 18 },
    { header: 'תאריך',      key: 'order_date',       width: 13 },
    { header: 'גורם מזמין', key: 'ordering_entity',  width: 28 },
    { header: 'תיאור',      key: 'description',      width: 40 },
    { header: 'סכום לפני מעמ', key: 'amount_pre_vat', width: 16 },
    { header: 'חויבה',      key: 'is_invoiced',      width: 10 },
    { header: 'מס׳ חשבונית', key: 'invoice_number',  width: 18 },
    { header: 'תאריך חשבונית', key: 'invoice_date',  width: 15 },
    { header: 'הערות',      key: 'notes',            width: 30 },
  ];

  const _OBLN = { style: 'thin', color: { argb: 'FFD1D5DB' } };
  const _obrd = r => r.eachCell({ includeEmpty: true }, c => {
    c.border = { top: _OBLN, left: _OBLN, bottom: _OBLN, right: _OBLN };
  });

  // Header row style
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1e3a5f' } };
  headerRow.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 'rtl' };
  headerRow.height = 22;
  _obrd(headerRow);

  // Title row above headers
  ws.spliceRows(1, 0, [`הזמנות — ${city?.name || ''} / ${project.name}`]);
  ws.mergeCells('A1:J1');
  const titleCell = ws.getCell('A1');
  titleCell.font = { bold: true, size: 13 };
  titleCell.alignment = { horizontal: 'center' };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFe8f0fe' } };

  let totalAmount = 0;
  orders.forEach((o, i) => {
    const row = ws.addRow({
      idx: i + 1,
      order_number: o.order_number || '',
      order_date: o.order_date || '',
      ordering_entity: o.ordering_entity || '',
      description: o.description || '',
      amount_pre_vat: o.amount_pre_vat != null ? o.amount_pre_vat : '',
      is_invoiced: o.is_invoiced ? 'כן' : 'לא',
      invoice_number: o.invoice_number || '',
      invoice_date: o.invoice_date || '',
      notes: o.notes || ''
    });
    row.alignment = { vertical: 'top', readingOrder: 'rtl' };
    row.getCell('description').alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
    row.getCell('notes').alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
    _obrd(row);
    if (o.amount_pre_vat) totalAmount += o.amount_pre_vat;
    // Stripe rows
    if (i % 2 === 1) {
      row.eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFf8faff' } }; });
    }
    // Color invoiced
    const invCell = row.getCell('is_invoiced');
    invCell.font = { color: { argb: o.is_invoiced ? 'FF15803d' : 'FFc53030' } };
  });

  // Totals row
  const totalRow = ws.addRow({ idx: '', order_number: 'סה"כ', amount_pre_vat: totalAmount });
  totalRow.font = { bold: true };
  totalRow.alignment = { vertical: 'middle', readingOrder: 'rtl' };
  _obrd(totalRow);
  ws.getColumn('amount_pre_vat').numFmt = '#,##0';

  const buf = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="orders-${project.id}.xlsx"`);
  res.send(buf);
});


// Static assets — auth required
app.use(requireAuth, express.static(STATIC_DIR, {
  index: false,
  dotfiles: 'deny',
  extensions: ['png', 'jpg', 'ico', 'svg'],
}));

// ── Error handler ─────────────────────────────────────────────────────────────

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Quote Suppliers & Project Quotes ──────────────────────────────────────────
{
  const QUOTES_DIR = path.join(__dirname, 'data', 'quotes');
  try { if (!fs.existsSync(QUOTES_DIR)) fs.mkdirSync(QUOTES_DIR, { recursive: true }); }
  catch (e) { console.error('[quotes] failed to create dir:', e.message); }

  const quotesUpload = multer({
    dest: QUOTES_DIR,
    limits: { fileSize: 30 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (/\.(xlsx?|csv)$/i.test(file.originalname)) cb(null, true);
      else cb(new Error('קבצי Excel ו-CSV בלבד'));
    },
  });

  // GET /api/boq/quotes/suppliers — list known suppliers + their mappings
  app.get('/api/boq/quotes/suppliers', requireAuth, (req, res) => {
    const rows = db.listQuoteSuppliers();
    try {
      res.json(rows.map(r => ({ ...r, column_map: JSON.parse(r.column_map || '{}') })));
    } catch(e) { res.status(500).json({ error: 'malformed supplier data' }); }
  });

  // POST /api/boq/quotes/suppliers — create or update supplier mapping
  app.post('/api/boq/quotes/suppliers', requireAuth, (req, res) => {
    const { name, column_map } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'שם ספק חסר' });
    const existing = db.getQuoteSupplierByName(name.trim());
    if (existing) {
      db.updateQuoteSupplier(existing.id, name.trim(), column_map || {});
      return res.json({ id: existing.id, name: name.trim(), column_map: column_map || {} });
    }
    const r = db.createQuoteSupplier(name.trim(), column_map || {});
    res.json({ id: r.lastInsertRowid, name: name.trim(), column_map: column_map || {} });
  });

  // DELETE /api/boq/quotes/suppliers/:id
  app.delete('/api/boq/quotes/suppliers/:id', requireAuth, (req, res) => {
    db.deleteQuoteSupplier(parseInt(req.params.id));
    res.json({ ok: true });
  });

  // Auto-detect column mapping from Hebrew/English header keywords
  function _bqAutoDetect(headers) {
    const map = {};
    headers.forEach((h, i) => {
      const l = String(h).replace(/['"״]/g, '').toLowerCase().trim();
      if (map.name_col  == null && /תאו|שם\s*מוצר|שם\s*פריט|פריט|item|description|product\s*name/.test(l)) map.name_col  = i;
      if (map.sku_col   == null && /מק.*ט|מקט|קטלוג|מס.*הזמנ|מספר.*הזמנ|order.*no|sku|catalog|part\s*no/.test(l))   map.sku_col   = i;
      if (map.price_col == null && /מחיר|עלות\s*כולל|סכום|price|cost|amount/.test(l)) map.price_col = i;
      if (map.qty_col   == null && /כמות|qty|quantity/.test(l)) map.qty_col   = i;
      if (map.unit_col  == null && /יחידה|unit/.test(l)) map.unit_col  = i;
      if (map.brand_col == null && /יצרן|מותג|brand|manufacturer/.test(l)) map.brand_col = i;
    });
    return map;
  }

  // Helper: fix multer's latin1 filename for Hebrew filenames
  function _fixFilename(name) {
    try { return Buffer.from(name, 'latin1').toString('utf8'); } catch { return name; }
  }

  // POST /api/boq/quotes/parse-preview — upload Excel, return headers + first rows, no save
  app.post('/api/boq/quotes/parse-preview', requireAuth, (req, res, next) => {
    quotesUpload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'שגיאה בהעלאה' });
      next();
    });
  }, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'קובץ חסר' });
    try {
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      if (/\.csv$/i.test(req.file.originalname)) {
        await wb.csv.readFile(req.file.path);
      } else {
        await wb.xlsx.readFile(req.file.path);
      }
      fs.unlink(req.file.path, () => {});
      const ws = wb.worksheets[0];
      if (!ws) return res.status(400).json({ error: 'הגיליון ריק' });
      // Read up to 8 rows
      const allRows = [];
      ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
        if (rowNum > 10) return;
        allRows.push(row.values.slice(1).map(v => (v == null ? '' : String(v && v.text != null ? v.text : v)).trim()));
      });
      if (!allRows.length) return res.status(400).json({ error: 'הגיליון ריק' });
      // Try to detect header row (first non-empty row)
      const headers = allRows[0];
      const preview = allRows.slice(1, 6);
      res.json({ headers, preview, rowCount: ws.rowCount, sheetName: ws.name, suggested_map: _bqAutoDetect(headers) });
    } catch (e) {
      if (req.file) fs.unlink(req.file.path, () => {});
      res.status(500).json({ error: e.message });
    }
  });

  // GET /api/boq/projects/:id/quotes — list quotes for a project
  app.get('/api/boq/projects/:id/quotes', requireAuth, (req, res) => {
    const projectId = parseInt(req.params.id);
    const rows = db.listProjectQuotes(projectId);
    res.json(rows.map(r => {
      let data;
      try { data = JSON.parse(r.rows_json || 'null'); } catch { data = null; }
      // Support both new format { headers, rows, map } and legacy array format
      const isNew = data && !Array.isArray(data) && data.headers;
      return {
        ...r,
        headers: isNew ? data.headers : [],
        data_rows: isNew ? data.rows : (Array.isArray(data) ? data : []),
        col_map: isNew ? (data.map || {}) : {},
        row_count: isNew ? data.rows.length : (Array.isArray(data) ? data.length : 0),
      };
    }));
  });

  // POST /api/boq/projects/:id/quotes — upload + parse + save quote
  app.post('/api/boq/projects/:id/quotes', requireSection('boq'), quotesUpload.single('file'), async (req, res) => {
    const projectId = parseInt(req.params.id);
    if (!req.file) return res.status(400).json({ error: 'קובץ חסר' });
    const { supplier_name, column_map: colMapRaw, save_supplier } = req.body;
    if (!supplier_name || !supplier_name.trim()) return res.status(400).json({ error: 'שם ספק חסר' });
    let colMap = {};
    try { colMap = JSON.parse(colMapRaw || '{}'); } catch {}

    try {
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      if (/\.csv$/i.test(req.file.originalname)) await wb.csv.readFile(req.file.path);
      else await wb.xlsx.readFile(req.file.path);
      fs.unlink(req.file.path, () => {});

      const ws = wb.worksheets[0];
      if (!ws) return res.status(400).json({ error: 'הגיליון ריק' });

      const cellVal = v => {
        if (v == null) return '';
        if (typeof v === 'object') {
          if (v.richText) return v.richText.map(rt => rt.text || '').join('').trim();
          if (v.text != null) return String(v.text).trim();
          if (v.result != null) return String(v.result).trim();
        }
        return String(v).trim();
      };

      // Read ALL rows (including empty) at fixed width = ws.columnCount
      const maxCols = Math.max(ws.columnCount || 1, 1);
      const allRowsRaw = [];
      ws.eachRow({ includeEmpty: true }, (row) => {
        const vals = [];
        for (let c = 1; c <= maxCols; c++) vals.push(cellVal(row.getCell(c).value));
        allRowsRaw.push(vals);
      });

      // Find header row: highest keyword score among first 30 rows
      const HDR_KW = ['תאור', 'כמות', 'מחיר', 'יחידה', 'סה"כ', 'דגם', 'פריט', 'description', 'qty', 'price', 'unit'];
      let headerIdx = 0, bestScore = 0;
      for (let i = 0; i < Math.min(allRowsRaw.length, 30); i++) {
        const score = HDR_KW.filter(k => allRowsRaw[i].join(' ').includes(k)).length;
        if (score > bestScore) { bestScore = score; headerIdx = i; }
      }
      // Fallback: row with most non-empty cells
      if (bestScore < 2) {
        let mx = 0;
        for (let i = 0; i < Math.min(allRowsRaw.length, 30); i++) {
          const ne = allRowsRaw[i].filter(v => v !== '').length;
          if (ne > mx) { mx = ne; headerIdx = i; }
        }
      }

      const headers = allRowsRaw[headerIdx] || [];

      // Extract data rows after headerIdx; stop at standalone total/terms rows
      const dataRows = [];
      for (let i = headerIdx + 1; i < allRowsRaw.length; i++) {
        const r = allRowsRaw[i];
        if (!r.some(v => v !== '')) continue;
        const firstCell = r[0].trim();
        const rowText = r.join(' ');
        const isTotal = /סה.*כ|סך הכל|grand total/i.test(rowText) && !/^\d+$/.test(firstCell);
        const isTerms = /^(תנאי|תנאים|אחריות|תשלום|תוקף|לתשומת|הערות:|חתימה|בכבוד|שם|לשאלות)/i.test(firstCell) && !/^\d+$/.test(firstCell);
        if (isTotal || isTerms) break;
        dataRows.push(r);
      }

      // Apply auto-detect if no mapping supplied
      const effectiveMap = Object.keys(colMap).length ? colMap : _bqAutoDetect(headers);

      // Store structured data: raw headers + rows + the mapping applied
      const stored = { headers, rows: dataRows, map: effectiveMap };

      // Save/update supplier mapping if requested
      let supplierId = null;
      if (save_supplier === '1' || save_supplier === true) {
        const existing = db.getQuoteSupplierByName(supplier_name.trim());
        if (existing) {
          db.updateQuoteSupplier(existing.id, supplier_name.trim(), effectiveMap);
          supplierId = existing.id;
        } else {
          const r2 = db.createQuoteSupplier(supplier_name.trim(), effectiveMap);
          supplierId = r2.lastInsertRowid;
        }
      } else {
        const existing = db.getQuoteSupplierByName(supplier_name.trim());
        if (existing) supplierId = existing.id;
      }

      const filename = _fixFilename(req.file.originalname);
      const r = db.createProjectQuote({
        projectId, supplierId, supplierName: supplier_name.trim(),
        filename, rows: stored,
      });
      res.json({ id: r.lastInsertRowid, supplier_name: supplier_name.trim(), rowCount: dataRows.length });
    } catch (e) {
      if (req.file) fs.unlink(req.file.path, () => {});
      res.status(500).json({ error: e.message });
    }
  });

  // DELETE /api/boq/projects/:id/quotes/:qid
  app.delete('/api/boq/projects/:id/quotes/:qid', requireSection('boq'), (req, res) => {
    const q = db.getProjectQuote(parseInt(req.params.qid));
    if (!q || q.project_id !== parseInt(req.params.id)) return res.status(404).json({ error: 'לא נמצא' });
    db.deleteProjectQuote(q.id);
    res.json({ ok: true });
  });

  // PATCH /api/boq/projects/:id/quotes/:qid — rename
  app.patch('/api/boq/projects/:id/quotes/:qid', requireSection('boq'), (req, res) => {
    const q = db.getProjectQuote(parseInt(req.params.qid));
    if (!q || q.project_id !== parseInt(req.params.id)) return res.status(404).json({ error: 'לא נמצא' });
    const name = (req.body.supplier_name || '').trim();
    if (!name) return res.status(400).json({ error: 'שם ריק' });
    db.updateProjectQuoteName(q.id, name);
    res.json({ ok: true, supplier_name: name });
  });
}

// ── Document Analyser ─────────────────────────────────────────────────────────
{
  const ANALYZE_DIR = path.join(__dirname, 'data', 'docanalyze');
  try { if (!fs.existsSync(ANALYZE_DIR)) fs.mkdirSync(ANALYZE_DIR, { recursive: true }); }
  catch (e) { console.error('[docanalyze] failed to create dir:', e.message); }

  const analyzeUpload = multer({
    dest: ANALYZE_DIR,
    limits: { fileSize: 30 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (/\.(xlsx?|csv)$/i.test(file.originalname)) cb(null, true);
      else cb(new Error('קבצי Excel ו-CSV בלבד'));
    },
  });

  // POST /api/docanalyze — upload + analyze + return token
  app.post('/api/docanalyze', requireAuth, (req, res, next) => {
    analyzeUpload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'שגיאה בהעלאה' });
      next();
    });
  }, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'לא הועלה קובץ' });
    const tmpPath = req.file.path;
    try {
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      const isCsv = /\.csv$/i.test(req.file.originalname);
      if (isCsv) {
        await wb.csv.readFile(tmpPath);
      } else {
        await wb.xlsx.readFile(tmpPath);
      }
      const ws = wb.worksheets[0];
      if (!ws) { try { fs.unlinkSync(tmpPath); } catch {} return res.status(400).json({ error: 'הגיליון ריק' }); }

      // ── Read all rows into JS arrays ──
      const rawRows = [];
      ws.eachRow({ includeEmpty: false }, (row) => {
        rawRows.push(row.values.slice(1).map(v => {
          if (v === null || v === undefined) return '';
          if (typeof v === 'object' && v.result !== undefined) return v.result;
          if (typeof v === 'object' && v.text !== undefined) return v.text;
          return v;
        }));
      });

      if (rawRows.length === 0) { try { fs.unlinkSync(tmpPath); } catch {} return res.status(400).json({ error: 'אין נתונים בקובץ' }); }

      // ── Find header row heuristic: row with most non-empty string cells ──
      let headerIdx = 0;
      let maxStrCells = 0;
      const searchRange = Math.min(10, rawRows.length);
      for (let i = 0; i < searchRange; i++) {
        const strCount = rawRows[i].filter(c => typeof c === 'string' && c.trim().length > 1).length;
        if (strCount > maxStrCells) { maxStrCells = strCount; headerIdx = i; }
      }
      const headers = rawRows[headerIdx].map(h => (h || '').toString().trim());
      const dataRows = rawRows.slice(headerIdx + 1);

      // ── Programmatic cleanup ──
      const isEmptyRow = r => r.every(c => c === '' || c === null || c === undefined);
      const cleaned = dataRows.filter(r => !isEmptyRow(r));

      // Remove duplicate rows
      const seenKeys = new Set();
      const deduped = cleaned.filter(r => {
        const k = JSON.stringify(r);
        if (seenKeys.has(k)) return false;
        seenKeys.add(k); return true;
      });
      const removedEmpty  = cleaned.length < dataRows.length ? dataRows.length - cleaned.length : 0;
      const removedDupes  = deduped.length < cleaned.length ? cleaned.length - deduped.length : 0;

      // Detect column types from data
      const dateRe = /^\d{1,4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,4}$/;
      const colTypes = headers.map((_, ci) => {
        const vals = deduped.map(r => r[ci]).filter(v => v !== '' && v !== null && v !== undefined);
        if (vals.length === 0) return 'empty';
        // Date check before number — dates like 2/11/2025 would otherwise parse as 2
        const dateCount = vals.filter(v => dateRe.test(String(v).trim())).length;
        if (dateCount / vals.length > 0.6) return 'date';
        // Number check — exclude IP-like values (multiple dots) and CIDR notation (/24)
        const numericCount = vals.filter(v => {
          const s = String(v).replace(/[,₪$%]/g, '');
          if (/\d+\.\d+\.\d+/.test(s) || /\/\d{1,3}$/.test(s)) return false;
          if (dateRe.test(s.trim())) return false;
          const n = Number(s.trim());
          return !isNaN(n) && isFinite(n);
        }).length;
        if (numericCount / vals.length > 0.7) return 'number';
        return 'text';
      });

      // Normalize cells: trim strings, parse numbers
      const normalizedRows = deduped.map(r =>
        r.map((v, ci) => {
          if (v === '' || v === null || v === undefined) return '';
          if (colTypes[ci] === 'number') {
            const n = Number(String(v).replace(/[,₪$%\s]/g, ''));
            return isNaN(n) ? v : n;
          }
          if (typeof v === 'string') return v.trim();
          return v;
        })
      );

      // ── AI analysis via Gemini ──
      let aiSummary = '', aiIssues = [], aiRenames = {};
      try {
        const genai = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genai.getGenerativeModel({ model: 'gemini-2.0-flash' });
        const sampleRows = normalizedRows.slice(0, 50);
        const prompt = `אתה מנתח גיליונות Excel. קיבלת גיליון עם הכותרות הבאות ו-${normalizedRows.length} שורות נתונים.
כותרות: ${JSON.stringify(headers)}
דוגמה (${sampleRows.length} שורות ראשונות): ${JSON.stringify(sampleRows)}

החזר JSON בדיוק בפורמט הבא (ללא markdown, רק JSON):
{
  "summary": "תיאור קצר של הגיליון ב-1-2 משפטים בעברית",
  "issues": [{"type":"empty_column"|"inconsistent_format"|"wrong_type"|"suspicious_value"|"missing_data", "column": "שם העמודה", "description": "תיאור הבעיה בעברית"}],
  "renames": {"שם_עמודה_ישן": "שם_עמודה_חדש_מוצע"},
  "highlights": ["נקודה חשובה 1","נקודה חשובה 2"]
}
אם אין שמות עמודה טובים יותר, השאר renames ריק. ציין עד 5 בעיות ו-3 highlights.`;

        const r = await model.generateContent(prompt);
        const text = r.response.text().replace(/```json|```/g, '').trim();
        const parsed = JSON.parse(text);
        aiSummary  = parsed.summary  || '';
        aiIssues   = parsed.issues   || [];
        aiRenames  = parsed.renames  || {};
      } catch (e) {
        console.warn('[docanalyze] AI analysis failed:', e.message);
        aiSummary = 'ניתוח AI לא זמין';
      }

      // Apply AI column renames
      const finalHeaders = headers.map(h => aiRenames[h] || h);

      // ── Classify number columns more precisely ──
      // "ID-like": all numeric values are integers with 5+ digits → store as text
      const ID_HDR = /מספר|מס[׳']|קוד|code|id\b|no\b|number/i;
      const colKind = colTypes.map((t, ci) => {
        if (t !== 'number') return t;
        const hdr = finalHeaders[ci] || '';
        if (ID_HDR.test(hdr)) return 'id';
        const numVals = normalizedRows.map(r => r[ci]).filter(v => typeof v === 'number');
        if (numVals.length === 0) return t;
        const allIntegers = numVals.every(v => Number.isInteger(v));
        const allLarge    = numVals.every(v => Math.abs(v) >= 10000);
        if (allIntegers && allLarge) return 'id';
        // Distinguish integer vs decimal for number format
        return allIntegers ? 'int' : 'decimal';
      });

      // Re-normalize: ID columns → stringify (no thousand separators, no dot)
      const finalRows = normalizedRows.map(r =>
        r.map((v, ci) => colKind[ci] === 'id' && typeof v === 'number' ? String(Math.round(v)) : v)
      );

      // ── Build cleaned & formatted Excel ──
      const outWb = new ExcelJS.Workbook();
      const outWs = outWb.addWorksheet('נתונים מנוקים', {
        views: [{ state: 'frozen', ySplit: 1, rightToLeft: true }],
      });

      // Header row
      outWs.addRow(finalHeaders);
      const hdrRow = outWs.getRow(1);
      hdrRow.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      hdrRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
      hdrRow.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 'rtl' };
      hdrRow.height = 22;

      // Data rows with alternating colors
      finalRows.forEach((r, ri) => {
        const row = outWs.addRow(r);
        if (ri % 2 === 1) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F9FC' } };
        row.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 'rtl', wrapText: true };
        r.forEach((v, ci) => {
          const cell = row.getCell(ci + 1);
          const kind = colKind[ci];
          if (kind === 'id') {
            cell.numFmt = '@';
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
          } else if (kind === 'int') {
            cell.numFmt = '#,##0';
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
          } else if (kind === 'decimal') {
            cell.numFmt = '#,##0.00';
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
          }
        });
      });

      // Auto-filter
      outWs.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: finalHeaders.length } };

      // Auto-fit column widths
      finalHeaders.forEach((h, ci) => {
        const col = outWs.getColumn(ci + 1);
        let max = (h || '').length + 4;
        finalRows.slice(0, 100).forEach(r => {
          const len = (r[ci] !== null && r[ci] !== undefined) ? String(r[ci]).length : 0;
          if (len > max) max = len;
        });
        col.width = Math.min(Math.max(max, 10), 40);
      });

      // Add thin borders to data range
      const totalRows = finalRows.length + 1;
      for (let ri = 1; ri <= totalRows; ri++) {
        for (let ci = 1; ci <= finalHeaders.length; ci++) {
          const cell = outWs.getCell(ri, ci);
          cell.border = {
            top:    { style: 'thin', color: { argb: 'FFD1D5DB' } },
            left:   { style: 'thin', color: { argb: 'FFD1D5DB' } },
            bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
            right:  { style: 'thin', color: { argb: 'FFD1D5DB' } },
          };
        }
      }

      // ── Save output file ──
      const token = uuidv4();
      const outName = (req.file.originalname || 'cleaned').replace(/\.[^.]+$/, '') + '_מנוקה.xlsx';
      const outPath = path.join(ANALYZE_DIR, token + '.xlsx');
      await outWb.xlsx.writeFile(outPath);

      // Schedule deletion after 2 hours
      setTimeout(() => { try { fs.unlinkSync(outPath); } catch {} }, 2 * 60 * 60 * 1000);

      fs.unlinkSync(tmpPath);

      res.json({
        token,
        filename: outName,
        stats: {
          original_rows:  dataRows.length,
          cleaned_rows:   normalizedRows.length,
          removed_empty:  removedEmpty,
          removed_dupes:  removedDupes,
          columns:        finalHeaders.length,
          header_row:     headerIdx + 1,
        },
        headers: finalHeaders,
        preview: normalizedRows.slice(0, 50),
        col_types: colTypes,
        ai: { summary: aiSummary, issues: aiIssues, renames: aiRenames },
      });
    } catch (e) {
      try { fs.unlinkSync(tmpPath); } catch {}
      console.error('[docanalyze] error:', e);
      res.status(500).json({ error: e.message || 'שגיאה בניתוח הקובץ' });
    }
  });

  // GET /api/docanalyze/download/:token
  app.get('/api/docanalyze/download/:token', requireAuth, (req, res) => {
    const token = req.params.token.replace(/[^a-f0-9\-]/g, '');
    const filePath = path.join(ANALYZE_DIR, token + '.xlsx');
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'הקובץ לא נמצא או פג תוקפו' });
    res.download(filePath, req.query.name || 'cleaned.xlsx');
  });
}

// ── Global error middleware (must have 4 params for Express to treat as error handler) ──
// eslint-disable-next-line no-unused-vars
// ── Price Quotes (הצעות מחיר) ────────────────────────────────────────────────

app.get('/api/price-quotes', requireSection('boq'), (req, res) => {
  const quotes = db.listPriceQuotes();
  res.json(quotes);
});

app.get('/api/price-quotes/frequent', requireSection('boq'), (req, res) => {
  const rows = db.getFrequentItemNumbers();
  const map = {};
  rows.forEach(r => { map[r.item_number] = r.cnt; });
  res.json(map);
});

app.post('/api/price-quotes', requireSection('boq'), (req, res) => {
  const { name, clientName, boqProjectId, indexFactor, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const r = db.createPriceQuote({ name, clientName, boqProjectId, indexFactor: indexFactor || 1.0, notes, createdBy: req.user.username });
  res.json({ id: r.lastInsertRowid });
});

app.get('/api/price-quotes/:id', requireSection('boq'), (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  const items = db.listPriceQuoteItems(quote.id);
  res.json({ ...quote, items });
});

app.put('/api/price-quotes/:id', requireSection('boq'), (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  const { name, clientName, recipient, attentionTo, subjectLine, indexFactor, status, notes } = req.body;
  db.updatePriceQuote(quote.id, { name: name || quote.name, clientName, recipient, attentionTo, subjectLine, indexFactor, status, notes });
  res.json({ ok: true });
});

app.delete('/api/price-quotes/:id', requireSection('boq'), (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  db.deletePriceQuote(quote.id);
  res.json({ ok: true });
});

app.put('/api/price-quotes/:id/items', requireSection('boq'), (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items array required' });
  db.savePriceQuoteItems(quote.id, items);
  res.json({ ok: true });
});

// Create price quote from a BOQ project (copies all items, strips notes)
app.post('/api/price-quotes/from-boq/:boqProjectId', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.boqProjectId));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const boqItems = db.listBoqItems(project.id);
  const { indexFactor, name } = req.body;
  const quoteName = name || `הצעת מחיר — ${project.name}`;
  const r = db.createPriceQuote({ name: quoteName, clientName: project.site || null, boqProjectId: project.id, indexFactor: indexFactor || 1.0, notes: null, createdBy: req.user.username });
  const quoteId = r.lastInsertRowid;
  const allComponents = db.listBoqComponentsByProject(project.id);
  const compByItem = {};
  allComponents.forEach(c => { (compByItem[c.item_id] = compByItem[c.item_id] || []).push(c); });
  const items = boqItems.map((bi, i) => {
    // Unit price: use contract price, or sum of components, or 0
    let unitPrice = bi.contract_unit_price || 0;
    if (!unitPrice && compByItem[bi.id]) {
      unitPrice = compByItem[bi.id].reduce((s, c) => s + (c.unit_price * c.quantity), 0);
    }
    return {
      boqItemId: bi.id,
      itemNumber: bi.item_number,
      description: bi.description,
      unit: bi.unit,
      quantity: bi.quantity || 1,
      unitPrice,
      currency: project.currency || 'ILS',
      isSection: bi.is_section ? 1 : 0,
      isIncluded: bi.is_section ? false : true,
      notes: '',
      manufacturer: bi.manufacturer || null,
      model: bi.model || null,
    };
  });
  db.savePriceQuoteItems(quoteId, items);
  res.json({ id: quoteId, name: quoteName });
});

// Direct xlsx import into an existing price quote
app.post('/api/price-quotes/:id/import/xlsx', requireSection('boq'), boqUpload.single('file'), async (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const buf = fs.readFileSync(req.file.path);
    fs.unlinkSync(req.file.path);
    const { items: parsed, warnings } = await boq.parseXlsx(buf, { rawMode: true });
    const items = parsed.map(pi => ({
      boqItemId:    null,
      itemNumber:   pi.itemNumber   || null,
      description:  pi.description  || '',
      unit:         pi.unit         || null,
      quantity:     0,
      unitPrice:    pi.contractUnitPrice || 0,
      currency:     'ILS',
      isSection:    pi.isSection    ? 1 : 0,
      isIncluded:   pi.isSection    ? 0 : 1,
      notes:        '',
      manufacturer: pi.manufacturer || null,
      model:        pi.model        || null,
    }));
    db.savePriceQuoteItems(quote.id, items);
    res.json({ ok: true, insertedCount: items.length, warnings });
  } catch (e) {
    if (req.file?.path) try { fs.unlinkSync(req.file.path); } catch {}
    res.status(500).json({ error: e.message });
  }
});

// Return BOQ items formatted for a price quote (without creating one)
app.get('/api/price-quotes/boq-items/:boqProjectId', requireSection('boq'), (req, res) => {
  const project = db.getBoqProject(parseInt(req.params.boqProjectId));
  if (!project) return res.status(404).json({ error: 'Not found' });
  const boqItems = db.listBoqItems(project.id);
  const allComponents = db.listBoqComponentsByProject(project.id);
  const compByItem = {};
  allComponents.forEach(c => { (compByItem[c.item_id] = compByItem[c.item_id] || []).push(c); });
  const items = boqItems.map(bi => {
    let unitPrice = bi.contract_unit_price || 0;
    if (!unitPrice && compByItem[bi.id]) {
      unitPrice = compByItem[bi.id].reduce((s, c) => s + (c.unit_price * c.quantity), 0);
    }
    return {
      boq_item_id: bi.id,
      item_number: bi.item_number,
      description: bi.description,
      unit: bi.unit,
      quantity: bi.quantity || 1,
      unit_price: unitPrice,
      currency: project.currency || 'ILS',
      is_section: bi.is_section ? 1 : 0,
      is_included: bi.is_section ? 0 : 1,
      notes: '',
      manufacturer: bi.manufacturer || null,
      model: bi.model || null,
    };
  });
  res.json({ items, projectName: project.name });
});

// XLSX export for a price quote — letter format with logo, header, items, terms
app.get('/api/price-quotes/:id/export/xlsx', requireSection('boq'), heavyLimiter, async (req, res) => {
  const quote = db.getPriceQuote(parseInt(req.params.id));
  if (!quote) return res.status(404).json({ error: 'Not found' });
  const allItems = db.listPriceQuoteItems(quote.id);
  const idxFactor = parseFloat(quote.index_factor) || 1.0;
  try {
    const ExcelJS = require('exceljs');
    const nodePath = require('path');
    const fs = require('fs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('הצעת מחיר', { views: [{ rightToLeft: true, activeCell: 'I8' }] });

    // Auto-fit column widths from actual item data
    const COL_MIN = [22, 10, 6, 8, 12, 16, 14, 8, 10];
    const COL_MAX = [22, 48, 10, 12, 16, 20, 16, 28, 22];
    const hdrTxts = ['מס׳', 'תיאור', 'יח׳', 'כמות', 'מחיר יחידה',
      `מחיר מעודכן מדד ${new Date().getFullYear()}`, 'סך מחיר', 'הערות', 'יצרן / דגם'];
    const colW = hdrTxts.map((h, i) => Math.max(h.length + 2, COL_MIN[i]));
    for (const it of allItems) {
      const idxP = (it.unit_price || 0) * idxFactor;
      const tot  = idxP * (it.quantity || 0);
      const vals = [
        String(it.item_number || ''),
        String(it.description  || ''),
        String(it.unit         || ''),
        String(it.quantity != null ? it.quantity : ''),
        it.unit_price != null ? Number(it.unit_price).toFixed(2) : '',
        idxP ? idxP.toFixed(2) : '',
        tot  ? tot.toFixed(2)  : '',
        String(it.notes || ''),
        [it.manufacturer, it.model].filter(Boolean).join(' / '),
      ];
      vals.forEach((v, i) => { colW[i] = Math.min(Math.max(colW[i], v.length + 2), COL_MAX[i]); });
    }
    ws.columns = colW.map((w, i) => ({ key: `c${i + 1}`, width: w }));

    const thinBorder  = { style: 'thin', color: { argb: 'FFD1D5DB' } };
    const cellBorder  = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    const applyBorders = (row) => { for (let c = 1; c <= 9; c++) row.getCell(c).border = cellBorder; };

    const mkFill    = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
    const whiteFill = mkFill('FFFFFFFF');
    const navyFill  = mkFill('FF1E3A5F');
    const sectionBg = mkFill('FFE8F0FE');

    // ── HEADER helpers ────────────────────────────────────────────────────────
    // Two-zone header row:
    //   Col 1 (A, visual RIGHT in RTL) → white background, logo will overlay
    //   Cols 2-9 (B-I, visual LEFT)    → merged, right-aligned RTL text
    const addHdrRow = (text, font = {}, height = 22) => {
      const r = ws.addRow([null, text, null, null, null, null, null, null, null]);
      r.getCell(1).fill = whiteFill;
      ws.mergeCells(r.number, 2, r.number, 9);
      const cell = r.getCell(2);
      cell.font = { size: 11, ...font };
      cell.alignment = { horizontal: 'right', vertical: 'middle', readingOrder: 'rtl' };
      r.height = height;
      return r;
    };

    // Full-width merged row (all 9 cols) — recipient info, terms, signature
    const addDocRow = (text, font = {}, height = 20) => {
      const r = ws.addRow([text, null, null, null, null, null, null, null, null]);
      ws.mergeCells(r.number, 1, r.number, 9);
      const cell = r.getCell(1);
      cell.font = { size: 11, ...font };
      cell.alignment = { horizontal: 'right', vertical: 'middle', wrapText: true, readingOrder: 'rtl' };
      r.height = height;
      return r;
    };

    // ── HEADER ────────────────────────────────────────────────────────────────
    const logoPath = nodePath.join(__dirname, 'logo.png');
    const fullDate = new Date().toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric' });

    // Row 1: tall row — company name (cols B-I) + logo (col A only)
    // Height 88pt ≈ 117px; col A 22 units ≈ 159px → ratio 159/117 ≈ 1.36 ≈ logo's 1.39
    addHdrRow('אפקון בקרה ואוטומציה בע"מ', { bold: true, size: 15, color: { argb: 'FF1E3A5F' } }, 88);

    // Logo: fills ONLY col A, row 1 — no overlap with text rows below
    if (fs.existsSync(logoPath)) {
      const logoId = wb.addImage({ filename: logoPath, extension: 'png' });
      ws.addImage(logoId, { tl: { col: 0, row: 0 }, br: { col: 1, row: 1 } });
    }

    // Row 2: address + phone + date — full width, completely BELOW the logo
    addDocRow(`א.ת. גולה ת.ד. 4710, פתח-תקוה  |  טל': 073-2001810  |  פקס': 03-9245393  |  תאריך: ${fullDate}`,
      { size: 9, color: { argb: 'FF64748B' } }, 18);

    // Navy divider
    const divRow = ws.addRow([null, null, null, null, null, null, null, null, null]);
    ws.mergeCells(divRow.number, 1, divRow.number, 9);
    ws.getCell(divRow.number, 1).fill = navyFill;
    divRow.height = 4;

    ws.addRow([]).height = 12;

    // ── RECIPIENT / SUBJECT ──────────────────────────────────────────────────
    if (quote.recipient)    addDocRow(`לכבוד: ${quote.recipient}`,       { bold: true, size: 12 }, 24);
    if (quote.client_name)  addDocRow(`עבור חברת: ${quote.client_name}`, { bold: true, size: 11 }, 20);
    if (quote.attention_to) addDocRow(`לידי: ${quote.attention_to}`,      { size: 11 },             18);
    ws.addRow([]).height = 8;
    addDocRow(`הנדון: ${quote.subject_line || ''}`, { bold: true, underline: true, size: 12 }, 26);
    ws.addRow([]).height = 8;
    addDocRow(`להלן הצעתנו${quote.subject_line ? ' ל' + quote.subject_line : ''}:`, {}, 18);
    ws.addRow([]).height = 10;

    // ── ITEMS TABLE ───────────────────────────────────────────────────────────
    const hdrs = ['מס׳', 'תיאור', 'יח׳', 'כמות', 'מחיר יחידה', `מחיר מעודכן מדד ${new Date().getFullYear()}`, 'סך מחיר', 'הערות', 'יצרן / דגם'];
    const hdrRow = ws.addRow(hdrs);
    hdrRow.font = { bold: true };
    hdrRow.height = 22;
    hdrRow.eachCell(cell => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    });
    hdrRow.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
    applyBorders(hdrRow);

    // Filter: only sections with ≥1 included child + included items
    const exportItems = [];
    for (let i = 0; i < allItems.length; i++) {
      if (allItems[i].is_section) {
        let hasIncluded = false;
        for (let j = i + 1; j < allItems.length; j++) {
          if (allItems[j].is_section) break;
          if (allItems[j].is_included) { hasIncluded = true; break; }
        }
        if (hasIncluded) exportItems.push(allItems[i]);
      } else if (allItems[i].is_included) {
        exportItems.push(allItems[i]);
      }
    }

    let grandTotal = 0, sectionTotal = 0, currentSection = null;

    const flushSectionTotal = () => {
      if (currentSection && sectionTotal > 0) {
        const label = 'סה"כ פרק' +
          (currentSection.item_number ? ' ' + currentSection.item_number : '') +
          (currentSection.description  ? ': ' + currentSection.description  : '');
        const stRow = ws.addRow([null, label, null, null, null, null, sectionTotal, null, null]);
        stRow.font = { bold: true };
        stRow.getCell(7).numFmt = '#,##0.00';
        for (let c = 1; c <= 9; c++) {
          const cell = stRow.getCell(c);
          cell.fill = sectionBg;
          cell.border = cellBorder;
        }
        stRow.getCell(2).alignment = { vertical: 'middle', readingOrder: 'rtl' };
        stRow.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };
      }
    };

    for (const it of exportItems) {
      if (it.is_section) {
        flushSectionTotal();
        sectionTotal = 0; currentSection = it;
        const sr = ws.addRow([it.item_number, it.description, null, null, null, null, null, null, null]);
        sr.font = { bold: true };
        sr.height = 20;
        for (let c = 1; c <= 9; c++) {
          const cell = sr.getCell(c);
          cell.fill = sectionBg;
          cell.border = cellBorder;
          cell.alignment = { vertical: 'middle', readingOrder: 'rtl' };
        }
        continue;
      }
      const idxPrice = (it.unit_price || 0) * idxFactor;
      const total = idxPrice * (it.quantity || 0);
      grandTotal += total; sectionTotal += total;
      const dr = ws.addRow([
        it.item_number, it.description, it.unit, it.quantity,
        it.unit_price, idxPrice, total, it.notes || '',
        [it.manufacturer, it.model].filter(Boolean).join(' / ') || '',
      ]);
      dr.getCell(5).numFmt = '#,##0.00';
      dr.getCell(6).numFmt = '#,##0.00';
      dr.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF9C4' } };
      dr.getCell(7).numFmt = '#,##0.00';
      // description and notes: right-aligned with wrap; all other cells: center
      dr.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(2).alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
      dr.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(5).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(6).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };
      dr.getCell(8).alignment = { wrapText: true, vertical: 'top', readingOrder: 'rtl' };
      dr.getCell(9).alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorders(dr);
    }
    flushSectionTotal();

    // Grand total
    const totalRow = ws.addRow([null, 'סה"כ כולל (לא כולל מע"מ)', null, null, null, null, grandTotal, null, null]);
    totalRow.font = { bold: true, size: 12 };
    totalRow.getCell(7).numFmt = '#,##0.00';
    totalRow.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
    totalRow.getCell(2).alignment = { vertical: 'middle', readingOrder: 'rtl' };
    totalRow.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };
    const mediumTopBorder = { ...cellBorder, top: { style: 'medium', color: { argb: 'FF1E3A5F' } } };
    for (let c = 1; c <= 9; c++) totalRow.getCell(c).border = mediumTopBorder;

    // ── TERMS ─────────────────────────────────────────────────────────────────
    const TERMS = [
      '1. העבודה תבוצע בשעות העבודה המקובלות: 08:00-17:00 בימים א-ה.',
      '2. הצעתנו אינה כוללת מתקני הרמה ועבודות בינוי שונות.',
      '3. המחירים בהצעתנו אינם כוללים מע"מ, אשר יתוסף חוקית.',
      '4. תנאי תשלום: שוטף+30',
      '5. הצעתנו על כל חלקיה, תוכנה ומהווה סוד מקצועי שלנו. אין לאפשר לכל מי שאינו המזמין לעיין בחלק כלשהו של הצעתנו ללא הסכמתנו בכתב ומראש.',
      '6. בשום מקרה לא תעלה אחריותנו ומי מטעמנו על הנזקים הנגרמים בגין העבודות מעבר לסכום ההזמנה.',
      '7. באחריות המזמין לגבות את מערכות המחשוב ולבצע גיבויים למידע שיש לו לפני ביצוע עבודה מצידנו.',
      '8. ההגנה ובגיבויים יבוצעו תוך שימוש בכלים מעודכנים כפי שיומלצו על ידינו.',
      '9. מועד אספקה: 28 ימי עבודה',
    ];

    ws.addRow([]).height = 10;
    ws.addRow([]).height = 6;
    addDocRow('תנאים כלליים:', { bold: true, underline: true, size: 11 }, 22);
    for (const term of TERMS) {
      addDocRow(term, { size: 10 }, 18);
    }

    // ── SIGNATURE ─────────────────────────────────────────────────────────────
    ws.addRow([]).height = 10;
    ws.addRow([]).height = 6;
    addDocRow('נתכבד בהזמנתכם הרשמית ונבצע רצונכם מלאה', { bold: true, size: 11 }, 22);
    ws.addRow([]).height = 6;
    for (const line of [
      'ברכה,', 'מלי מיכאלי פדר', 'מחלקת תפעול', 'אפקון בקרה ואוטומציה בע"מ', '',
      'טל\': 073-2001810', 'פקס\': 03-9245393',
      'כתובת: סמטת תלבור 4', 'א.ת. גולה ת.ד. 4710', 'פתח-תקוה 49146',
    ]) {
      addDocRow(line, { size: 10 }, 16);
    }

    const buf = await wb.xlsx.writeBuffer();
    const filename = encodeURIComponent(`הצעת-מחיר-${quote.name}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(buf);
  } catch (e) {
    console.error('[price-quotes] xlsx export error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.use((err, req, res, next) => {
  // Multer file-size / file-type errors
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'הקובץ גדול מדי' });
  }
  if (err && err.message && req.path.startsWith('/api/')) {
    console.error('[express-error]', req.method, req.path, err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
  next(err);
});

// ── Process-level safety ──────────────────────────────────────────────────────

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  // Don't exit — log and continue so a single bad request doesn't kill the server.
  // For truly fatal errors (ENOMEM, EADDRINUSE) the process will crash on its own.
});

// Graceful shutdown — flush SQLite WAL to disk before Render kills the container
function _gracefulShutdown(signal) {
  console.log(`[server] ${signal} received — closing SQLite and exiting`);
  try { db.db.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGTERM', () => _gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => _gracefulShutdown('SIGINT'));

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`[server] Running on http://localhost:${PORT} — NODE_ENV=${process.env.NODE_ENV||'development'}`);
  console.log(`[server] DS_PATH: ${DS_PATH}`);
  console.log(`[server] DB_PATH: ${process.env.DB_PATH || 'data/db.sqlite'}`);
  console.log(`[server] GEMINI_API_KEY: ${process.env.GEMINI_API_KEY ? 'set' : 'NOT SET'}`);
  console.log(`[server] SMTP: ${process.env.SMTP_USER ? process.env.SMTP_USER : 'NOT CONFIGURED'}`);
  try { docpack.dryRenderAllTemplates(); } catch (e) { console.error('[docpack] dry-render error:', e.message); }
  // Start the background datasheet-finder worker
  // Runs in production automatically; set DS_FINDER_ENABLED=1 to test locally
  if (process.env.NODE_ENV === 'production' || process.env.DS_FINDER_ENABLED === '1') {
    try { dsFinder.startWorker(); }
    catch (e) { console.error('[ds-finder] failed to start:', e.message); }
  }
});
