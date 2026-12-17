const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const crypto = require('crypto');
const dns = require('dns');
const https = require('https');
const net = require('net');

// Avoid premature 250ms Happy Eyeballs timeouts on multi-IP Cloudflare routes
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
}

const db = require('./src/db');
const walletLedger = require('./src/walletLedger');
const roomManager = require('./src/roomManager');
const adminRoutes = require('./src/adminRoutes');
const referralManager = require('./src/referralManager');
const drawEngine = require('./src/drawEngine');
const telegramBot = require('./src/telegramBot');
const { generateToken, verifyToken, hashPassword, verifyPassword } = require('./src/adminAuth');
const { isValidUuid, createRateLimiter, securityHeaders, urlIntegrityGuard, openRedirectGuard, sanitizeText, sanitizePhone, getEthiopianPhoneVariants, sanitizeDisplayName, verifyTelebirrReceiver } = require('./src/security');

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
  : (process.env.NODE_ENV === 'production'
    ? []
    : ['http://localhost:3000', 'http://localhost:5173', 'http://localhost:5174', 'http://127.0.0.1:3000', 'http://127.0.0.1:5173', 'http://127.0.0.1:5174']);

const NGROK_DEV_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.(ngrok-free\.app|ngrok-free\.dev|ngrok\.io)$/i;

const corsOrigin = (origin, callback) => {
  if (!origin) return callback(null, true);
  if (allowedOrigins.includes(origin)) return callback(null, true);
  if (process.env.NODE_ENV !== 'production' && NGROK_DEV_ORIGIN_RE.test(origin)) {
    return callback(null, true);
  }
  return callback(null, false);
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: corsOrigin } });

app.use(securityHeaders);
app.use(urlIntegrityGuard);
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: '100kb' }));
app.use(openRedirectGuard);

// Rate limiters for auth & financial routes
const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 1000 : 15,
  keyGenerator: (req) => `${req.ip}:login:${String(req.body?.phoneNumber || '').trim()}`,
  message: 'Too many login attempts. Please try again in a few minutes.'
});
const registerLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 1000 : 25,
  message: 'Too many registration attempts from this IP.'
});
const forgotPwLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many password reset requests. Please try again later.'
});
const resetPwLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many verification code attempts. Please try again later.'
});
const walletLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 25,
  message: 'Too many wallet requests. Please slow down.'
});

// Health check for load balancers, reverse proxies, and uptime monitors
app.get('/api/v1/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected', uptime: Math.floor(process.uptime()) });
  } catch {
    res.status(503).json({ status: 'error', database: 'disconnected' });
  }
});

// ── Admin API Routes ──────────────────────────────────────────────────────────
app.use('/api/v1/admin', adminRoutes);

const RESERVED_PREFIX_RE = /^\/(api|socket\.io|admin)(?:\/|$)/i;

// Serve built admin panel at /admin (production)
const adminDistPath = path.join(__dirname, '../admin/dist');
if (fs.existsSync(adminDistPath)) {
  app.use('/admin', express.static(adminDistPath, { dotfiles: 'deny', fallthrough: true }));
  app.get(['/admin', '/admin/*'], (req, res) => {
    if (path.extname(req.path)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    res.sendFile(path.join(adminDistPath, 'index.html'));
  });
}

// Serve built frontend (production)
const distPath = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, { dotfiles: 'deny', fallthrough: true }));
  app.get('*', (req, res, next) => {
    if (RESERVED_PREFIX_RE.test(req.path)) return next();
    if (path.extname(req.path)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// Give roomManager access to the socket server
roomManager.setIo(io);

// ── Player JWT helpers ────────────────────────────────────────────────────────

function generatePlayerToken(userId) {
  return generateToken({ id: userId, role: 'player', email: '' });
}

// Middleware: verifies player Bearer token and sets req.playerId
async function playerMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required. Please login.' });
  }
  let decoded;
  try {
    decoded = verifyToken(auth.split(' ')[1]);
    if (!decoded.id) return res.status(401).json({ error: 'Invalid token' });
  } catch (err) {
    return res.status(401).json({ error: 'Session expired. Please login again.' });
  }
  try {
    const userRes = await db.query('SELECT is_active FROM users WHERE id = $1', [decoded.id]);
    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: 'Account not found. Please login again.' });
    }
    if (userRes.rows[0].is_active === false) {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact support.' });
    }
    req.playerId = decoded.id; // safe, verified userId
    next();
  } catch (err) {
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}

// Resilient IPv4 HTTPS JSON helper (avoids Node undici fetch() Happy Eyeballs 250ms ETIMEDOUT on Cloudflare)
async function httpsJsonRequest(url, options = {}, ms = 15000, maxAttempts = 2) {
  const parsed = new URL(url);
  const method = (options.method || 'GET').toUpperCase();
  const bodyStr = options.body != null
    ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
    : null;
  const headers = {
    ...(options.headers || {}),
    ...(bodyStr != null && !options.headers?.['Content-Length']
      ? { 'Content-Length': Buffer.byteLength(bodyStr) }
      : {})
  };

  let ipv4Addresses = [];
  try {
    ipv4Addresses = await dns.promises.resolve4(parsed.hostname);
  } catch {
    ipv4Addresses = [];
  }

  let lastErr = null;
  const attempts = Math.max(maxAttempts, Math.min(ipv4Addresses.length, 3) || 1);

  for (let i = 0; i < attempts; i++) {
    const targetHost = ipv4Addresses.length > 0 ? ipv4Addresses[i % ipv4Addresses.length] : null;
    try {
      const result = await new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: parsed.hostname,
            host: targetHost || parsed.hostname,
            servername: parsed.hostname,
            port: parsed.port || 443,
            path: parsed.pathname + parsed.search,
            method,
            headers: {
              Host: parsed.host,
              ...headers
            },
            family: 4,
            autoSelectFamily: false,
            timeout: ms
          },
          (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
              let data = null;
              try {
                data = raw ? JSON.parse(raw) : {};
              } catch {
                data = null;
              }
              resolve({
                ok: res.statusCode >= 200 && res.statusCode < 300,
                status: res.statusCode,
                data,
                raw
              });
            });
          }
        );

        req.on('timeout', () => {
          const timeoutErr = new Error('Network request timed out. Please check your connection and try again.');
          timeoutErr.code = 'ETIMEDOUT';
          req.destroy(timeoutErr);
        });

        req.on('error', reject);

        if (bodyStr != null) {
          req.write(bodyStr);
        }
        req.end();
      });

      return result;
    } catch (err) {
      lastErr = err;
      const retryable = ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND'].includes(err.code);
      if (!retryable || i === attempts - 1) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  if (lastErr?.code === 'ETIMEDOUT') {
    throw new Error('Payment verification gateway timed out. Please try again in a moment.');
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN'].includes(lastErr?.code) || lastErr?.message?.includes('wsarecv')) {
    throw new Error('Could not reach the payment verification gateway. Please check your connection and try again.');
  }
  throw lastErr || new Error('Payment verification request failed.');
}

const RECEIVER_INVITE_BONUS = 0.00;
const SENDER_REFERRAL_REWARD = 0.00; // Inviters earn 1% lifetime commissions on winning settlements instead of one-time signup bounty
const VALID_PROMO_CODES = ['WELCOME25', 'FASTDERASH'];

function formatOwnInviteCode(userId, dbInviteCode) {
  if (dbInviteCode && String(dbInviteCode).trim()) {
    return String(dbInviteCode).trim().toUpperCase();
  }
  return `EQUB-${String(userId).slice(0, 4).toUpperCase()}`;
}

function inviteError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function resolveReferrerForCode(client, userId, rawCode) {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (!code) throw inviteError('Invite code is required');

  const userRow = await client.query('SELECT id, invite_code FROM users WHERE id = $1', [userId]);
  const ownDbCode = userRow.rows[0]?.invite_code ? String(userRow.rows[0].invite_code).trim().toUpperCase() : null;
  const ownPrefix4 = `EQUB-${String(userId).slice(0, 4).toUpperCase()}`;
  const ownPrefix6 = `EQUB-${String(userId).slice(0, 6).toUpperCase()}`;
  if (code === ownDbCode || code === ownPrefix4 || code === ownPrefix6) {
    throw inviteError('You cannot use your own invite code.');
  }

  if (VALID_PROMO_CODES.includes(code)) {
    return { code, referrerId: null };
  }

  let referrerRes = await client.query(
    `SELECT id FROM users WHERE UPPER(invite_code) = $1 AND id != $2 AND is_active = true LIMIT 1`,
    [code, userId]
  );

  if (referrerRes.rows.length === 0) {
    const match = code.match(/^EQUB-([A-F0-9]{4,8})$/i);
    if (match) {
      const prefix = match[1].toLowerCase();
      referrerRes = await client.query(
        `SELECT id FROM users WHERE LOWER(id::text) LIKE $1 AND id != $2 AND is_active = true ORDER BY created_at ASC LIMIT 1`,
        [`${prefix}%`, userId]
      );
    }
  }

  if (referrerRes.rows.length === 0) {
    throw inviteError('Invalid invite code. Please enter a valid referral code (e.g. EQUB-A1B2C3).');
  }

  const referrerId = referrerRes.rows[0].id;
  // Prevent two accounts from mutually referring each other in a loop
  const circular = await client.query(
    `SELECT 1 FROM user_invites WHERE user_id = $1 AND referrer_id = $2`,
    [referrerId, userId]
  );
  if (circular.rows.length > 0) {
    throw inviteError('Mutual referral codes are not allowed.');
  }

  return { code, referrerId };
}

async function creditWalletInTx(client, { userId, amount, referenceNote, idempotencyKey }) {
  if (idempotencyKey) {
    const dup = await client.query('SELECT 1 FROM transactions WHERE idempotency_key = $1', [idempotencyKey]);
    if (dup.rows.length > 0) {
      const existingWal = await client.query(`SELECT balance FROM wallets WHERE user_id = $1 AND mode = 'real'`, [userId]);
      return existingWal.rows[0] ? parseFloat(existingWal.rows[0].balance) : 0;
    }
  }

  let walRes = await client.query(
    `SELECT id, balance FROM wallets WHERE user_id = $1 AND mode = 'real' FOR UPDATE`,
    [userId]
  );

  let walletId;
  let newBalance;
  if (walRes.rowCount === 0) {
    const ins = await client.query(
      `INSERT INTO wallets (user_id, mode, balance, total_deposited) VALUES ($1, 'real', $2, $2) RETURNING id, balance`,
      [userId, amount]
    );
    walletId = ins.rows[0].id;
    newBalance = parseFloat(ins.rows[0].balance);
  } else {
    const upd = await client.query(
      `UPDATE wallets SET balance = balance + $1, total_deposited = total_deposited + $1, updated_at = NOW() WHERE id = $2 RETURNING id, balance`,
      [amount, walRes.rows[0].id]
    );
    walletId = upd.rows[0].id;
    newBalance = parseFloat(upd.rows[0].balance);
  }

  await client.query(
    `INSERT INTO transactions (wallet_id, tx_type, amount, direction, running_balance, reference_note, idempotency_key)
     VALUES ($1, 'deposit', $2, 1, $3, $4, $5)`,
    [walletId, amount, newBalance, referenceNote, idempotencyKey]
  );

  return newBalance;
}

async function applyInviteCodeTx(client, { userId, rawCode }) {
  const { code, referrerId } = await resolveReferrerForCode(client, userId, rawCode);

  const already = await client.query('SELECT 1 FROM user_invites WHERE user_id = $1', [userId]);
  if (already.rows.length > 0) {
    throw inviteError('You have already redeemed an invite code.');
  }

  try {
    await client.query(
      `INSERT INTO user_invites (user_id, invite_code, bonus_amount, referrer_id) VALUES ($1, $2, $3, $4)`,
      [userId, code, RECEIVER_INVITE_BONUS, referrerId]
    );
  } catch (err) {
    if (err.code === '23505') {
      throw inviteError('You have already redeemed an invite code.');
    }
    throw err;
  }

  if (referrerId && SENDER_REFERRAL_REWARD > 0) {
    await creditWalletInTx(client, {
      userId: referrerId,
      amount: SENDER_REFERRAL_REWARD,
      referenceNote: `Referral reward (${SENDER_REFERRAL_REWARD} ETB) from invite ${code}`,
      idempotencyKey: `referral_reward:${userId}`
    });
  }

  const receiverWal = await client.query(
    `SELECT balance FROM wallets WHERE user_id = $1 AND mode = 'real'`,
    [userId]
  );
  const newBalance = receiverWal.rows[0] ? parseFloat(receiverWal.rows[0].balance) : 0;

  return {
    code,
    bonus: 0,
    senderReward: 0,
    referrerId,
    newBalance
  };
}

// ── Auth Routes ───────────────────────────────────────────────────────────────

app.post('/api/v1/auth/register', registerLimiter, async (req, res) => {
  const client = await db.getClient();
  let inTx = false;
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const telegramId = typeof req.body?.telegramId === 'string' && req.body.telegramId.trim() ? req.body.telegramId.trim() : null;
    const rawInviteCode = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';

    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX for Ethio Telecom or 07XXXXXXXX for Safaricom)'
      });
    }
    const phoneVariants = getEthiopianPhoneVariants(phoneNumber);
    const displayName = sanitizeDisplayName(rawName, 50);
    if (!displayName) return res.status(400).json({ error: 'Display name must be between 2 and 50 characters' });

    if (!password)
      return res.status(400).json({ error: 'All fields are required' });
    if (password.length < 6 || password.length > 128)
      return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const passwordHash = await hashPassword(password);

    await client.query('BEGIN');
    inTx = true;

    // Duplicate check across canonical and legacy +251 formats
    const existing = await client.query('SELECT id FROM users WHERE phone_number = ANY($1)', [phoneVariants]);
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return res.status(400).json({ error: 'Phone number already registered' });
    }

    // Check if telegram_id is already in use (if provided)
    if (telegramId) {
      const telegramCheck = await client.query('SELECT id FROM users WHERE telegram_id = $1', [telegramId]);
      if (telegramCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        inTx = false;
        return res.status(400).json({ error: 'Telegram ID already linked to another account' });
      }
    }

    // Create user with optional telegram_id
    const userRes = await client.query(
      `INSERT INTO users (phone_number, display_name, password_hash, role, telegram_id)
       VALUES ($1, $2, $3, 'player', $4) RETURNING id`,
      [phoneNumber, displayName, passwordHash, telegramId]
    );
    const userId = userRes.rows[0].id;
    const ownInviteCode = `EQUB-${String(userId).slice(0, 6).toUpperCase()}`;
    await client.query(`UPDATE users SET invite_code = $1 WHERE id = $2`, [ownInviteCode, userId]);

    // Auto-create real, demo, and referral wallets with 0 balance inside transaction
    await client.query(
      `INSERT INTO wallets (user_id, mode, balance) VALUES ($1, 'real', 0), ($1, 'demo', 0), ($1, 'referral', 0) ON CONFLICT (user_id, mode) DO NOTHING`,
      [userId]
    );
    let balance = 0;
    let inviteApplied = false;
    let inviteBonus = 0;

    if (rawInviteCode) {
      const inviteResult = await applyInviteCodeTx(client, { userId, rawCode: rawInviteCode });
      balance = inviteResult.newBalance;
      inviteApplied = true;
      inviteBonus = inviteResult.bonus;
    }

    await client.query('COMMIT');
    inTx = false;

    const token = generatePlayerToken(userId);
    res.json({
      userId,
      username: displayName,
      phoneNumber,
      balance,
      referralBalance: 0,
      gamesWon: 0,
      mode: 'real',
      token,
      inviteCode: ownInviteCode,
      inviteApplied,
      inviteBonus
    });
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => { });
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Register error:', err);
    res.status(500).json({ error: 'Registration failed' });
  } finally {
    client.release();
  }
});

app.post('/api/v1/auth/login', loginLimiter, async (req, res) => {
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!rawPhone || !password)
      return res.status(400).json({ error: 'All fields are required' });

    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX for Ethio Telecom or 07XXXXXXXX for Safaricom)'
      });
    }
    const phoneVariants = getEthiopianPhoneVariants(phoneNumber);

    const userRes = await db.query(
      `SELECT id, display_name, phone_number, password_hash, is_active, invite_code FROM users WHERE phone_number = ANY($1)`,
      [phoneVariants]
    );

    if (userRes.rows.length === 0)
      return res.status(401).json({ error: 'Invalid phone number or password' });

    const user = userRes.rows[0];
    if (user.is_active === false) {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact support.' });
    }
    const isMatch = await verifyPassword(password, user.password_hash);
    if (!isMatch)
      return res.status(401).json({ error: 'Invalid phone number or password' });

    // Transparently upgrade legacy SHA-256 hash to bcrypt
    if (!user.password_hash.startsWith('$2')) {
      const upgraded = await hashPassword(password);
      await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [upgraded, user.id]).catch(() => { });
    }
    const [balance, referralBalance, wonRes] = await Promise.all([
      walletLedger.getBalance(user.id, 'real'),
      walletLedger.getBalance(user.id, 'referral'),
      db.query(
        `SELECT COUNT(*)::int AS games_won FROM tickets WHERE user_id = $1 AND is_winner = TRUE AND is_refunded = FALSE`,
        [user.id]
      )
    ]);
    const gamesWon = wonRes.rows[0]?.games_won || 0;
    const token = generatePlayerToken(user.id);
    const ownInviteCode = formatOwnInviteCode(user.id, user.invite_code);

    // Update last login
    await db.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [user.id]);

    res.json({ userId: user.id, username: user.display_name, phoneNumber: user.phone_number, balance, referralBalance, gamesWon, mode: 'real', token, inviteCode: ownInviteCode });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.put('/api/v1/auth/profile', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId; // from verified token
    const { displayName, password } = req.body;
    const hasNameInput = typeof displayName === 'string' && displayName.trim().length > 0;
    const cleanName = hasNameInput ? sanitizeDisplayName(displayName, 50) : '';
    if (!hasNameInput && !password) {
      return res.status(400).json({ error: 'Display name or password is required' });
    }
    if (hasNameInput && !cleanName) {
      return res.status(400).json({ error: 'Display name must be between 2 and 50 valid characters' });
    }
    if (password && (typeof password !== 'string' || password.length < 6 || password.length > 128)) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const fields = [];
    const values = [];
    if (cleanName) {
      fields.push(`display_name=$${fields.length + 1}`);
      values.push(cleanName);
    }
    if (password) {
      const hash = await hashPassword(password);
      fields.push(`password_hash=$${fields.length + 1}`);
      values.push(hash);
    }
    values.push(userId);
    const query = `UPDATE users SET ${fields.join(', ')}, updated_at=NOW() WHERE id=$${values.length} RETURNING display_name`;
    const result = await db.query(query, values);
    if (result.rowCount === 0) throw new Error('User not found');
    res.json({ success: true, username: result.rows[0].display_name });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/v1/auth/profile', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId; // from verified token

    // 1. Guard against active participation in ongoing games
    const activeTickets = await db.query(
      `SELECT COUNT(*) FROM tickets t
       JOIN rooms r ON t.room_id = r.id
       WHERE t.user_id = $1 AND t.is_refunded = FALSE AND r.status IN ('open', 'drawing')`,
      [userId]
    );
    if (parseInt(activeTickets.rows[0]?.count || 0, 10) > 0) {
      return res.status(400).json({
        error: 'Cannot close account while you have active tickets in ongoing games. Please wait for games to conclude.'
      });
    }

    // 2. Guard against pending/processing withdrawals
    const pendingWithdrawals = await db.query(
      `SELECT COUNT(*) FROM withdrawal_requests WHERE user_id = $1 AND status IN ('pending', 'processing')`,
      [userId]
    );
    if (parseInt(pendingWithdrawals.rows[0]?.count || 0, 10) > 0) {
      return res.status(400).json({
        error: 'Cannot close account while a withdrawal request is pending or processing. Please wait for completion.'
      });
    }

    // 3. Guard against remaining positive real or referral balance
    const walletRes = await db.query(
      `SELECT mode, balance FROM wallets WHERE user_id = $1 AND balance > 0`,
      [userId]
    );
    const positiveWallets = walletRes.rows.filter(w => parseFloat(w.balance) > 0.01);
    if (positiveWallets.length > 0) {
      const totalRemaining = positiveWallets.reduce((acc, w) => acc + parseFloat(w.balance), 0);
      return res.status(400).json({
        error: `Cannot close account with an active balance of ${totalRemaining.toFixed(2)} ETB. Please withdraw your funds first.`
      });
    }

    // 4. Compliant soft-delete preserving immutable financial ledger integrity
    // Suffix unique constraints so phone number and invite code can be recycled if needed
    const deactivatedSuffix = String(userId).replace(/-/g, '').slice(0, 8);
    await db.query(
      `UPDATE users
       SET is_active = FALSE,
           display_name = 'Deactivated User',
           phone_number = 'del_' || $2 || '_' || RIGHT(phone_number, 7),
           invite_code = 'CLOSED_' || $2,
           password_hash = 'DEACTIVATED_' || $2,
           updated_at = NOW()
       WHERE id = $1`,
      [userId, deactivatedSuffix]
    );

    res.json({ success: true, message: 'Account closed successfully' });
  } catch (err) {
    console.error('Account deactivation error:', err);
    res.status(500).json({ error: 'Failed to close account' });
  }
});

// ── Forgot Password Routes ────────────────────────────────────────────────────

// Request password reset - sends verification code via Telegram DM
app.post('/api/v1/auth/forgot-password', forgotPwLimiter, async (req, res) => {
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    if (!rawPhone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }
    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX or 07XXXXXXXX)'
      });
    }

    // Find user by phone number
    const userResult = await db.query('SELECT id, telegram_id, is_active FROM users WHERE phone_number = ANY($1)', [getEthiopianPhoneVariants(phoneNumber)]);
    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userResult.rows[0];
    if (user.is_active === false) {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact support.' });
    }

    // Check if user has Telegram ID linked
    if (!user.telegram_id) {
      return res.status(400).json({
        error: 'No Telegram account linked. Open @fasterekub_bot, tap Start, and share your phone number to link your account.',
        needsSetup: true,
        needsTelegramLink: true,
        botLink: 'https://t.me/fasterekub_bot?start=reset'
      });
    }

    // Enforce server-side 60-second resend cooldown per account
    const recentCode = await db.query(
      `SELECT created_at FROM password_reset_codes
       WHERE user_id = $1 AND created_at > NOW() - INTERVAL '60 seconds'
       ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );
    if (recentCode.rowCount > 0) {
      return res.status(429).json({
        error: 'Please wait 60 seconds before requesting another verification code.',
        cooldownSeconds: 60
      });
    }

    // Invalidate any previous unused codes for this user
    await db.query('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1 AND used = FALSE', [user.id]);

    // Generate cryptographically secure 6-digit verification code
    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Store code in database
    await db.query(
      'INSERT INTO password_reset_codes (user_id, code, expires_at) VALUES ($1, $2, $3)',
      [user.id, code, expiresAt]
    );

    // Send code directly to user via @fasterekub_bot Telegram DM
    if (telegramBot.getToken()) {
      const telegramResult = await telegramBot.sendResetCodeToChat(user.telegram_id, code);
      if (!telegramResult.success) {
        console.log('Telegram send failed:', telegramResult.error);
        return res.status(400).json({
          error: telegramResult.error,
          needsStart: Boolean(telegramResult.needsStart),
          botLink: 'https://t.me/fasterekub_bot?start=reset'
        });
      }
    }

    res.json({
      success: true,
      message: 'Verification code sent to your Telegram account',
      cooldownSeconds: 60,
      expiresIn: 600
    });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: 'Failed to process password reset request' });
  }
});

// Reset password with verification code (with strict brute-force lockout after 5 wrong guesses)
app.post('/api/v1/auth/reset-password', resetPwLimiter, async (req, res) => {
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (!rawPhone || !code || !newPassword) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX or 07XXXXXXXX)'
      });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    // Find user
    const userResult = await db.query('SELECT id FROM users WHERE phone_number = ANY($1)', [getEthiopianPhoneVariants(phoneNumber)]);
    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userId = userResult.rows[0].id;

    // Fetch latest active reset code for this user
    const latestCodeRes = await db.query(
      'SELECT id, code, attempts FROM password_reset_codes WHERE user_id = $1 AND used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1',
      [userId]
    );

    if (latestCodeRes.rowCount === 0) {
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }

    const activeReset = latestCodeRes.rows[0];
    if (activeReset.attempts >= 5) {
      await db.query('UPDATE password_reset_codes SET used = TRUE WHERE id = $1', [activeReset.id]);
      return res.status(429).json({ error: 'Too many failed verification attempts. Please request a new code.' });
    }

    if (activeReset.code !== code) {
      const nextAttempts = (activeReset.attempts || 0) + 1;
      await db.query(
        'UPDATE password_reset_codes SET attempts = $1, used = $2 WHERE id = $3',
        [nextAttempts, nextAttempts >= 5, activeReset.id]
      );
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }

    // Update password and invalidate all unused codes for this user
    const passwordHash = await hashPassword(newPassword);
    await db.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [passwordHash, userId]);
    await db.query('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1 AND used = FALSE', [userId]);

    res.json({ success: true, message: 'Password reset successfully' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});


// ── Invite Code Routes ────────────────────────────────────────────────────────

app.get('/api/v1/user/invite', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;

    const [userRes, existingRes, statsRes, commRes, refWalRes, commRate] = await Promise.all([
      db.query('SELECT invite_code FROM users WHERE id = $1', [userId]),
      db.query('SELECT invite_code, bonus_amount FROM user_invites WHERE user_id = $1', [userId]),
      db.query('SELECT COUNT(*)::int AS total_invites, COALESCE(SUM(total_commissions_earned), 0)::float AS invite_table_commissions FROM user_invites WHERE referrer_id = $1', [userId]),
      db.query(`SELECT COALESCE(SUM(commission_amount), 0)::float AS credited_commissions FROM referral_commissions WHERE referrer_id = $1 AND status = 'credited'`, [userId]),
      referralManager.ensureReferralWallet(db, userId),
      referralManager.getCommissionRate()
    ]);

    const ownInviteCode = formatOwnInviteCode(userId, userRes.rows[0]?.invite_code);
    const totalInvites = statsRes.rows[0]?.total_invites || 0;
    const creditedCommissions = parseFloat(commRes.rows[0]?.credited_commissions || 0);
    const inviteTableCommissions = parseFloat(statsRes.rows[0]?.invite_table_commissions || 0);
    const lifetimeCommissions = creditedCommissions > 0 ? creditedCommissions : inviteTableCommissions;
    const referralEarnings = lifetimeCommissions;
    const redeemed = existingRes.rows[0];

    return res.json({
      ownInviteCode,
      hasRedeemed: Boolean(redeemed),
      inviteCode: redeemed ? redeemed.invite_code : undefined,
      bonus: redeemed ? redeemed.bonus_amount : undefined,
      totalInvites,
      referralEarnings,
      senderReward: 0,
      welcomeBonus: RECEIVER_INVITE_BONUS,
      referralWalletBalance: parseFloat(refWalRes?.balance || 0),
      lifetimeCommissions,
      commissionRate: commRate,
      commissionRatePercent: Math.round(commRate * 1000) / 10
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load invite details' });
  }
});

// ── Advanced Lifetime Referral Commission Routes ─────────────────────────────

app.get('/api/v1/referral/dashboard', playerMiddleware, async (req, res) => {
  try {
    const dashboard = await referralManager.getReferralDashboard(req.playerId);
    res.json(dashboard);
  } catch (err) {
    console.error('Referral dashboard error:', err);
    res.status(500).json({ error: err.message || 'Failed to load referral dashboard' });
  }
});

app.post('/api/v1/referral/withdraw', playerMiddleware, walletLimiter, async (req, res) => {
  try {
    const { amount, phoneNumber, paymentMethod = 'telebirr', accountHolderName } = req.body || {};
    const result = await referralManager.withdrawReferralWallet({
      userId: req.playerId,
      amount,
      phoneNumber,
      paymentMethod,
      accountHolderName
    });
    res.json(result);
  } catch (err) {
    console.error('Referral withdraw error:', err);
    res.status(400).json({ error: err.message || 'Failed to process referral withdrawal' });
  }
});

app.post('/api/v1/user/invite', playerMiddleware, walletLimiter, async (req, res) => {
  const client = await db.getClient();
  let inTx = false;
  try {
    const userId = req.playerId;
    const rawCode = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
    if (!rawCode) return res.status(400).json({ error: 'Invite code is required' });

    await client.query('BEGIN');
    inTx = true;

    const result = await applyInviteCodeTx(client, { userId, rawCode });

    await client.query('COMMIT');
    inTx = false;

    res.json({
      success: true,
      message: 'Invite code applied! Your inviter will now earn 1% on every winning payout from your games.',
      bonus: 0,
      senderReward: 0,
      newBalance: result.newBalance
    });
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => { });
    res.status(err.status || 400).json({ error: err.message || 'Failed to apply invite code' });
  } finally {
    client.release();
  }
});

// ── Public Config Routes ──────────────────────────────────────────────────────

app.get('/api/v1/config', async (req, res) => {
  try {
    const [sysConfig, quotaRows] = await Promise.all([
      db.query(`SELECT * FROM system_config WHERE config_key IN ('TELEBIRR_PHONE', 'TELEBIRR_NAME', 'MIN_DEPOSIT_AMOUNT', 'MIN_WITHDRAWAL_AMOUNT', 'MAX_WITHDRAWAL_AMOUNT')`),
      db.query(`SELECT group_size, max_seats_per_user FROM seat_quotas ORDER BY group_size`)
    ]);
    const configMap = sysConfig.rows.reduce((acc, row) => ({ ...acc, [row.config_key]: row.config_value }), {});
    const seatQuotas = quotaRows.rows.reduce((acc, row) => {
      acc[row.group_size] = Number(row.max_seats_per_user);
      return acc;
    }, {});
    res.json({
      telebirrPhone: configMap.TELEBIRR_PHONE || '',
      telebirrName: configMap.TELEBIRR_NAME || '',
      minDeposit: Math.max(50, parseFloat(configMap.MIN_DEPOSIT_AMOUNT || '50') || 50),
      minWithdrawal: parseFloat(configMap.MIN_WITHDRAWAL_AMOUNT || '500'),
      maxWithdrawal: parseFloat(configMap.MAX_WITHDRAWAL_AMOUNT || '50000'),
      seatQuotas
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load config' });
  }
});

// ── Wallet Routes ─────────────────────────────────────────────────────────────

app.get('/api/v1/wallet/balance', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;
    const [balance, referralBalance, wonRes] = await Promise.all([
      walletLedger.getBalance(userId, 'real'),
      walletLedger.getBalance(userId, 'referral'),
      db.query(
        `SELECT COUNT(*)::int AS games_won FROM tickets WHERE user_id = $1 AND is_winner = TRUE AND is_refunded = FALSE`,
        [userId]
      )
    ]);
    const gamesWon = wonRes.rows[0]?.games_won || 0;
    res.json({ balance, referralBalance, gamesWon });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch balance' });
  }
});

// Direct deposit endpoint removed for security. All deposits must go through telebirr verification.

app.post('/api/v1/wallet/deposit/telebirr', playerMiddleware, walletLimiter, async (req, res) => {
  try {
    const userId = req.playerId;
    const rawTxId = typeof req.body?.transactionId === 'string' ? req.body.transactionId.trim().toUpperCase() : '';
    const mode = 'real'; // Strictly enforce real money mode

    if (!rawTxId || !/^[A-Z0-9_-]{4,64}$/.test(rawTxId)) {
      throw new Error('Please enter a valid Telebirr Transaction ID');
    }

    // Fast pre-check before hitting payment verification API
    const dupCheck = await db.query('SELECT 1 FROM external_deposits WHERE UPPER(transaction_id) = $1', [rawTxId]);
    if (dupCheck.rowCount > 0) {
      throw new Error('This Telebirr transaction has already been used.');
    }

    const cfgResult = await db.query(
      "SELECT config_key, config_value FROM system_config WHERE config_key IN ('VERIFY_ET_API_KEY', 'TELEBIRR_PHONE', 'TELEBIRR_NAME', 'MIN_DEPOSIT_AMOUNT')"
    );
    const cfgMap = {};
    for (const r of cfgResult.rows) cfgMap[r.config_key] = r.config_value;
    const minDepositAmount = Math.max(50, parseFloat(cfgMap.MIN_DEPOSIT_AMOUNT || '50') || 50);

    const apiKey = cfgMap.VERIFY_ET_API_KEY || process.env.VERIFY_ET_API_KEY;
    if (!apiKey) {
      throw new Error('Payment gateway configuration error. Please contact support.');
    }

    // 15-second timeout for initial verify request via resilient IPv4 HTTPS client
    const response = await httpsJsonRequest('https://verify.et/api/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey
      },
      body: JSON.stringify({ reference: rawTxId, bank: 'telebirr' })
    }, 15000, 3);

    let verifyData = response.data || {};

    if (!response.ok || verifyData.success === false) {
      throw new Error(verifyData.message || 'Failed to start transaction verification');
    }

    // If API queues the request, we must poll the statusUrl (restricted strictly to https://verify.et)
    if (verifyData.verification && verifyData.verification.processingStatus === 'queued' && verifyData.statusUrl) {
      let retries = 15;
      let completed = false;
      const statusUrl = verifyData.statusUrl.startsWith('http')
        ? verifyData.statusUrl
        : `https://verify.et${verifyData.statusUrl}`;
      let parsedStatusUrl;
      try {
        parsedStatusUrl = new URL(statusUrl);
      } catch {
        throw new Error('Invalid payment verification status URL');
      }
      if (parsedStatusUrl.protocol !== 'https:' || parsedStatusUrl.hostname !== 'verify.et') {
        throw new Error('Invalid payment verification status URL origin');
      }

      while (retries > 0 && !completed) {
        await new Promise(r => setTimeout(r, 2000)); // wait 2 seconds between polls
        const pollRes = await httpsJsonRequest(statusUrl, { headers: { 'x-api-key': apiKey } }, 10000, 2);
        const pollData = pollRes.data || {};

        if (pollData.data && pollData.data.processingStatus === 'completed') {
          verifyData = pollData;
          completed = true;
        } else if (pollData.data && pollData.data.processingStatus === 'failed') {
          throw new Error(pollData.data.errorMessage || pollData.message || 'Verification failed internally');
        }
        retries--;
      }

      if (!completed) {
        throw new Error('Verification timed out after multiple attempts. Please try again later.');
      }
    }

    const finalResult = verifyData.data && verifyData.data.result ? verifyData.data.result : {};
    const txStatus = String(finalResult.status || verifyData.data?.status || '').toLowerCase();

    if (txStatus === 'not_found') {
      throw new Error('Telebirr transaction not found. Please check your Transaction ID and try again.');
    }

    if (verifyData.data && verifyData.data.status !== 'success' && finalResult.status !== 'success' && finalResult.verified !== true) {
      throw new Error(finalResult.errorMessage || verifyData.data?.errorMessage || 'Invalid or unverified transaction');
    }

    const receiverCheck = verifyTelebirrReceiver(verifyData, cfgMap.TELEBIRR_PHONE, cfgMap.TELEBIRR_NAME);
    if (!receiverCheck.valid) {
      throw new Error(receiverCheck.reason);
    }

    let depositedAmount = finalResult.amount || (finalResult.transaction && finalResult.transaction.amount) || verifyData.data.amount;
    const parsedAmount = Number(depositedAmount);

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 500000) {
      throw new Error('Transaction verified but could not parse amount securely');
    }

    if (parsedAmount < minDepositAmount) {
      throw new Error(`Minimum deposit amount is ${minDepositAmount} Birr (received ${parsedAmount} Birr). Please deposit ${minDepositAmount} Birr or above.`);
    }

    const balance = await walletLedger.depositTelebirr(userId, rawTxId, parsedAmount, mode);

    res.json({ success: true, balance, depositedAmount: parsedAmount });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/v1/wallet/order', playerMiddleware, async (req, res) => {
  try {
    const { amount } = req.body;
    const parsedOrderAmount = parseFloat(amount);
    if (!Number.isFinite(parsedOrderAmount) || parsedOrderAmount < 50) {
      return res.status(400).json({ error: 'Minimum deposit amount is 50 Birr and above' });
    }
    const orderRef = 'ORD-' + Date.now().toString(36).toUpperCase() + '-' + Math.floor(100 + Math.random() * 900);
    const configRes = await db.query("SELECT config_key, config_value FROM system_config WHERE config_key IN ('TELEBIRR_PHONE', 'TELEBIRR_NAME')");
    let telebirrPhone = '0949626463';
    let telebirrName = 'Abel Wondmeneh';
    for (const r of configRes.rows) {
      if (r.config_key === 'TELEBIRR_PHONE' && r.config_value) telebirrPhone = r.config_value;
      if (r.config_key === 'TELEBIRR_NAME' && r.config_value) telebirrName = r.config_value;
    }
    res.json({
      success: true,
      orderRef,
      amount: parseFloat(amount),
      telebirrPhone,
      telebirrName,
      message: `Order ${orderRef} created for ${amount} ETB`
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/v1/wallet/withdraw', playerMiddleware, walletLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const userId = req.playerId;
    const { amount, phoneNumber: rawPayPhone, paymentMethod: rawPayMethod = 'telebirr', accountHolderName: rawHolderName, walletType = 'real' } = req.body || {};

    // If withdrawing specifically from the referral commission wallet
    if (walletType === 'referral') {
      const refResult = await referralManager.withdrawReferralWallet({
        userId,
        amount,
        phoneNumber: rawPayPhone,
        paymentMethod: rawPayMethod,
        accountHolderName: rawHolderName
      });
      return res.json(refResult);
    }

    const mode = 'real'; // Withdrawals strictly in real money mode

    // Validate payment method (allowlist only)
    const ALLOWED_PAYMENT_METHODS = new Set(['telebirr', 'cbe']);
    const paymentMethod = typeof rawPayMethod === 'string' && ALLOWED_PAYMENT_METHODS.has(rawPayMethod.trim().toLowerCase())
      ? rawPayMethod.trim().toLowerCase()
      : 'telebirr';

    const rawAmount = Number(amount);
    const withdrawAmount = Math.round(rawAmount * 100) / 100;
    if (!Number.isFinite(withdrawAmount) || withdrawAmount <= 0) {
      return res.status(400).json({ error: 'Please enter a valid withdrawal amount.' });
    }

    // 1. Fetch system limits
    const configRes = await client.query(
      `SELECT config_key, config_value FROM system_config 
       WHERE config_key IN ('MIN_WITHDRAWAL_AMOUNT', 'MAX_WITHDRAWAL_AMOUNT', 'MAX_PENDING_WITHDRAWALS')`
    );
    const configMap = {};
    configRes.rows.forEach(r => configMap[r.config_key] = parseFloat(r.config_value));

    const minAmount = configMap['MIN_WITHDRAWAL_AMOUNT'] || 500;
    const maxAmount = configMap['MAX_WITHDRAWAL_AMOUNT'] || 50000;
    const maxPending = configMap['MAX_PENDING_WITHDRAWALS'] || 1;

    if (withdrawAmount < minAmount) {
      return res.status(400).json({ error: `Minimum withdrawal amount is ${minAmount} ETB.` });
    }
    if (withdrawAmount > maxAmount) {
      return res.status(400).json({ error: `Maximum withdrawal per request is ${maxAmount.toLocaleString()} ETB.` });
    }

    // 2. Lookup user & validate phone
    const userRes = await client.query(`SELECT phone_number, display_name FROM users WHERE id = $1`, [userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found.' });

    const phone = sanitizePhone(
      (typeof rawPayPhone === 'string' && rawPayPhone.trim()) ? rawPayPhone.trim() : (userRes.rows[0].phone_number || '').trim()
    );
    if (!phone) {
      return res.status(400).json({ error: 'A valid Telebirr phone number is required for payout.' });
    }

    const accountHolderName = sanitizeText(rawHolderName || '', 100) || null;

    // 3. ATOMIC DATABASE TRANSACTION (Lock wallet FIRST to serialize concurrent withdrawal attempts)
    await client.query('BEGIN');

    const walletRes = await client.query(
      `SELECT id, balance, total_withdrawn FROM wallets WHERE user_id = $1 AND mode = 'real' FOR UPDATE`,
      [userId]
    );
    if (walletRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Real money wallet not found.' });
    }

    // 4. Enforce maximum pending withdrawals limit INSIDE the wallet lock to prevent concurrent bypass
    const pendingRes = await client.query(
      `SELECT COUNT(*) FROM withdrawal_requests WHERE user_id = $1 AND status = 'pending'`,
      [userId]
    );
    const pendingCount = parseInt(pendingRes.rows[0].count, 10);
    if (pendingCount >= maxPending) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `You already have ${pendingCount} pending withdrawal request. Please wait for it to be processed or cancel it before submitting a new one.`
      });
    }

    const currentBalance = parseFloat(walletRes.rows[0].balance);
    if (currentBalance < withdrawAmount) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Insufficient balance. Your current balance is ${currentBalance.toFixed(2)} ETB.`
      });
    }

    const newBalance = Math.round((currentBalance - withdrawAmount) * 100) / 100;
    const walletId = walletRes.rows[0].id;

    // Deduct balance and increment total_withdrawn
    await client.query(
      `UPDATE wallets 
       SET balance = $1, total_withdrawn = total_withdrawn + $2, updated_at = NOW() 
       WHERE id = $3`,
      [newBalance, withdrawAmount, walletId]
    );

    // Insert transaction into ledger
    const note = `Withdrawal to ${phone} via ${paymentMethod} (Pending Admin Review)`;
    const txRes = await client.query(
      `INSERT INTO transactions (wallet_id, tx_type, amount, direction, running_balance, reference_note)
       VALUES ($1, 'withdrawal', $2, -1, $3, $4)
       RETURNING id`,
      [walletId, withdrawAmount, newBalance, note]
    );
    const txId = txRes.rows[0]?.id;

    // Insert withdrawal request linked directly to transaction
    const reqRes = await client.query(
      `INSERT INTO withdrawal_requests (user_id, amount, phone_number, status, transaction_id, payment_method, account_holder_name, wallet_type)
       VALUES ($1, $2, $3, 'pending', $4, $5, $6, 'real')
       RETURNING id, amount, phone_number, status, payment_method, account_holder_name, wallet_type, created_at`,
      [userId, withdrawAmount, phone, txId, paymentMethod, accountHolderName ? sanitizeText(String(accountHolderName), 100) : null]
    );
    const newRequest = reqRes.rows[0];

    await client.query('COMMIT');

    res.json({
      success: true,
      balance: newBalance,
      requestId: newRequest.id,
      request: newRequest,
      message: `Withdrawal request for ${withdrawAmount} ETB submitted successfully.`
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('User withdrawal error:', err);
    res.status(400).json({ error: err.message || 'Withdrawal request failed.' });
  } finally {
    client.release();
  }
});

// User Withdrawal History & Status
app.get('/api/v1/wallet/withdrawals', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;
    const result = await db.query(
      `SELECT 
         id, amount, phone_number, status, payment_method, account_holder_name, notes, wallet_type, created_at, updated_at
       FROM withdrawal_requests 
       WHERE user_id = $1 
       ORDER BY created_at DESC 
       LIMIT 50`,
      [userId]
    );

    const statsRes = await db.query(
      `SELECT 
         COUNT(*) FILTER (WHERE status = 'pending') AS pending_count,
         COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0) AS pending_amount,
         COALESCE(SUM(amount) FILTER (WHERE status = 'approved'), 0) AS total_withdrawn
       FROM withdrawal_requests 
       WHERE user_id = $1`,
      [userId]
    );

    res.json({
      requests: result.rows,
      stats: {
        pendingCount: parseInt(statsRes.rows[0]?.pending_count || 0, 10),
        pendingAmount: parseFloat(statsRes.rows[0]?.pending_amount || 0),
        totalWithdrawn: parseFloat(statsRes.rows[0]?.total_withdrawn || 0)
      }
    });
  } catch (err) {
    console.error('Fetch player withdrawals error:', err);
    res.status(500).json({ error: 'Failed to fetch withdrawal history' });
  }
});

// User Cancel Pending Withdrawal (Instantly refunds funds to player wallet)
app.post('/api/v1/wallet/withdraw/:id/cancel', playerMiddleware, walletLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const userId = req.playerId;
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(400).json({ error: 'Invalid withdrawal request ID.' });
    }

    await client.query('BEGIN');

    // Lock withdrawal request for update
    const reqRes = await client.query(
      `SELECT * FROM withdrawal_requests WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (reqRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Withdrawal request not found.' });
    }

    const request = reqRes.rows[0];
    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Cannot cancel request. It has already been ${request.status}.`
      });
    }

    const refundAmount = parseFloat(request.amount);
    const walletMode = request.wallet_type === 'referral' ? 'referral' : 'real';

    // Atomically refund wallet balance via stored procedure
    const refundRes = await client.query(
      `SELECT * FROM fn_wallet_refund($1, $2, $3, $4)`,
      [userId, refundAmount, walletMode, `Withdrawal #${id.slice(0, 8)} cancelled by player`]
    );

    if (!refundRes.rows[0]?.success) {
      await client.query('ROLLBACK');
      return res.status(500).json({ error: 'Failed to refund wallet balance.' });
    }

    const newBalance = parseFloat(refundRes.rows[0].new_balance);

    // Mark withdrawal request as cancelled & reverse original pending transaction if tracked
    if (request.transaction_id) {
      await client.query(
        `UPDATE transactions SET status = 'reversed' WHERE id = $1`,
        [request.transaction_id]
      );
    }

    await client.query(
      `UPDATE withdrawal_requests 
       SET status = 'cancelled', notes = 'Cancelled by player', updated_at = NOW() 
       WHERE id = $1`,
      [id]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `Withdrawal request for ${refundAmount.toFixed(2)} ETB cancelled and refunded to your wallet.`,
      newBalance,
      requestId: id
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Cancel withdrawal error:', err);
    res.status(400).json({ error: err.message || 'Failed to cancel withdrawal request.' });
  } finally {
    client.release();
  }
});

// Withdrawal Configuration / Policy for players
app.get('/api/v1/wallet/withdraw/config', async (req, res) => {
  try {
    const cfgRes = await db.query(
      `SELECT config_key, config_value FROM system_config 
       WHERE config_key IN ('MIN_WITHDRAWAL_AMOUNT', 'MAX_WITHDRAWAL_AMOUNT', 'MAX_PENDING_WITHDRAWALS', 'TELEBIRR_PHONE', 'TELEBIRR_NAME')`
    );
    const map = {};
    cfgRes.rows.forEach(r => map[r.config_key] = r.config_value);

    res.json({
      minAmount: parseFloat(map['MIN_WITHDRAWAL_AMOUNT'] || '10'),
      maxAmount: parseFloat(map['MAX_WITHDRAWAL_AMOUNT'] || '50000'),
      maxPending: parseInt(map['MAX_PENDING_WITHDRAWALS'] || '1', 10),
      telebirrSupportPhone: map['TELEBIRR_PHONE'] || '0949626463',
      telebirrSupportName: map['TELEBIRR_NAME'] || 'Support',
      fee: 0,
      paymentMethods: [
        { id: 'telebirr', name: 'Telebirr', active: true }
      ]
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch withdrawal configuration' });
  }
});

const ALLOWED_ACCOUNT_MODES = new Set(['real', 'demo']);

function parseAccountMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === '') return 'real';
  if (typeof rawMode !== 'string') return null;
  const normalized = rawMode.trim().toLowerCase();
  return ALLOWED_ACCOUNT_MODES.has(normalized) ? normalized : null;
}

app.get('/api/v1/wallet/transactions', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;
    const mode = parseAccountMode(req.query.mode);
    if (!mode) {
      return res.status(400).json({ error: 'Invalid account mode' });
    }

    // Fetch transactions from the ledger view
    const result = await db.query(`
      SELECT t.id, t.tx_type, t.amount, t.direction, t.running_balance, t.created_at, t.reference_note 
      FROM transactions t
      JOIN wallets w ON t.wallet_id = w.id
      WHERE w.user_id = $1 AND w.mode = $2
      ORDER BY t.created_at DESC
      LIMIT 50
    `, [userId, mode]);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch transaction history' });
  }
});

// ── Room Routes ───────────────────────────────────────────────────────────────

// Live room list — used on page load and for polling fallback
app.get('/api/v1/rooms', (req, res) => {
  res.json(roomManager.getRoomSummaries());
});

// Single room details endpoint (useful for joining newly opened cycle)
app.get('/api/v1/rooms/:id', (req, res) => {
  if (!isValidUuid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid room ID' });
  }
  const room = roomManager.rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'Game room not found' });
  res.json({
    id: room.id,
    roomNumber: room.roomNumber,
    gameId: `Game #${room.roomNumber}`,
    tierCategory: room.tierCategory,
    targetJackpot: room.targetJackpot,
    groupSize: room.groupSize,
    ticketPrice: room.ticketPrice,
    filledSeats: room.filledSeats,
    playerCount: new Set((room.seats || []).map(s => s.userId)).size,
    seats: room.seats || [],
    timeRemaining: Math.max(0, room.timeRemaining),
    maxSeatsPerUser: room.maxSeatsPerUser,
    status: room.status
  });
});

// Ensure an open room exists for the selected targetJackpot and groupSize
app.post('/api/v1/rooms/ensure', async (req, res) => {
  try {
    // Rooms are now created on-demand when users place bets to prevent database overhead.
    return res.json({ success: true, rooms: roomManager.getRoomSummaries() });
  } catch (err) {
    console.error('ensure room error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Create a brand-new room (or reuse an existing open one) and immediately join it
app.post('/api/v1/rooms/create_and_join', playerMiddleware, async (req, res) => {
  let createdNow = false;
  let room = null;
  try {
    const userId = req.playerId;
    const { username, groupSize, seatNumbers, targetJackpot } = req.body;
    const mode = 'real'; // Strictly enforce real money mode

    const sizeNum = Number(groupSize);
    const jackpotNum = Number(targetJackpot);
    if (!Number.isInteger(sizeNum) || sizeNum < 2 || sizeNum > 100 || !Number.isFinite(jackpotNum) || jackpotNum <= 0 || jackpotNum > 10000000) {
      return res.status(400).json({ error: 'Valid group size and target jackpot are required' });
    }

    let cleanSeats = null;
    if (seatNumbers !== undefined && seatNumbers !== null) {
      if (!Array.isArray(seatNumbers) || seatNumbers.length === 0) {
        return res.status(400).json({ error: 'Invalid seat numbers selection' });
      }
      cleanSeats = seatNumbers.map(Number);
      if (cleanSeats.some(s => !Number.isInteger(s) || s < 1 || s > sizeNum) || new Set(cleanSeats).size !== cleanSeats.length) {
        return res.status(400).json({ error: 'Seat numbers must be distinct integers within room capacity' });
      }
    }
    const seatCount = cleanSeats ? cleanSeats.length : 1;

    let tierCategory = 'starter';
    if (jackpotNum >= 100000) tierCategory = 'gold';
    else if (jackpotNum >= 10000) tierCategory = 'silver';
    else if (jackpotNum >= 1000) tierCategory = 'bronze';

    // Check if an open room matching this prize and player count already exists
    room = Array.from(roomManager.rooms.values()).find(
      r => r.status === 'open' &&
        r.groupSize === sizeNum &&
        Math.round(r.targetJackpot) === Math.round(jackpotNum) &&
        (r.filledSeats + seatCount <= r.groupSize)
    );

    if (!room) {
      room = await roomManager.createRoom(tierCategory, jackpotNum, sizeNum);
      createdNow = true;
    }

    const { newBalance, assignedSeats } = await roomManager.joinRoom(room.id, userId, seatCount, mode, username, cleanSeats);

    res.json({ success: true, balance: newBalance, assignedSeats, room: roomManager.rooms.get(room.id) || room });
  } catch (err) {
    // Roll back orphan empty room if creation succeeded but joining failed (e.g. insufficient balance)
    if (createdNow && room && room.filledSeats === 0) {
      await roomManager.deleteRoom(room.id).catch(() => { });
    }
    console.error('create_and_join error:', err);
    res.status(400).json({ error: err.message });
  }
});

// Join an existing open room
app.post('/api/v1/rooms/join', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;
    const { roomId, seatCount = 1, username, seatNumbers } = req.body;
    const mode = 'real'; // Strictly enforce real money mode

    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid room ID' });
    }

    let cleanSeats = null;
    let countNum = Number(seatCount);
    if (seatNumbers !== undefined && seatNumbers !== null) {
      if (!Array.isArray(seatNumbers) || seatNumbers.length === 0) {
        return res.status(400).json({ error: 'Invalid seat numbers selection' });
      }
      cleanSeats = seatNumbers.map(Number);
      if (cleanSeats.some(s => !Number.isInteger(s) || s < 1) || new Set(cleanSeats).size !== cleanSeats.length) {
        return res.status(400).json({ error: 'Seat numbers must be distinct positive integers' });
      }
      countNum = cleanSeats.length;
    } else if (!Number.isInteger(countNum) || countNum < 1 || countNum > 20) {
      return res.status(400).json({ error: 'Seat count must be a positive integer' });
    }

    const { newBalance, assignedSeats } = await roomManager.joinRoom(roomId, userId, countNum, mode, username, cleanSeats);
    const balance = newBalance ?? await walletLedger.getBalance(userId, mode);
    res.json({ success: true, balance, assignedSeats });
  } catch (err) {
    console.error('join error:', err);
    res.status(400).json({ error: err.message });
  }
});

// ── History Route ─────────────────────────────────────────────────────────────

app.get('/api/v1/history/my-tickets', playerMiddleware, async (req, res) => {
  try {
    const userId = req.playerId;
    const mode = parseAccountMode(req.query.mode);
    if (!mode) {
      return res.status(400).json({ error: 'Invalid account mode' });
    }
    const result = await db.query(`
      SELECT
        t.id, r.room_number, r.tier, r.target_jackpot,
        t.seat_number, t.is_winner, t.is_refunded, t.purchased_at,
        CASE WHEN t.is_winner THEN r.net_winner_payout WHEN t.is_refunded THEN t.purchase_price ELSE 0 END AS amount_received
      FROM tickets t
      JOIN rooms r ON r.id = t.room_id
      WHERE t.user_id = $1 AND t.mode = $2
      ORDER BY t.purchased_at DESC
      LIMIT 50
    `, [userId, mode]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});

// ── Results Route ─────────────────────────────────────────────────────────────

app.get('/api/v1/results', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT r.id, r.room_number, r.tier, r.group_size, r.target_jackpot,
             u.display_name as winner_username, r.net_winner_payout as amount,
             r.settled_at, t.seat_number,
             r.server_seed, r.server_seed_hash, r.client_seed, r.nonce, r.draw_proof
      FROM rooms r 
      JOIN users u ON u.id = r.winner_user_id 
      JOIN tickets t ON t.id = r.winner_ticket_id
      WHERE r.status = 'settled' AND r.winner_user_id IS NOT NULL AND r.net_winner_payout > 0
      ORDER BY r.settled_at DESC LIMIT 10
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch results' });
  }
});

// Public Cryptographic Draw Proof & Pre-Commitment Audit Endpoint
app.get('/api/v1/draws/:roomId/verify', async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid room ID' });
    }

    const roomRes = await db.query(`
      SELECT r.id, r.room_number, r.tier, r.group_size, r.target_jackpot, r.status,
             r.net_winner_payout, r.settled_at, r.winner_ticket_id,
             r.server_seed, r.server_seed_hash, r.client_seed, r.nonce, r.draw_proof,
             u.display_name AS winner_username, wt.seat_number AS winning_seat_number
      FROM rooms r
      LEFT JOIN tickets wt ON wt.id = r.winner_ticket_id
      LEFT JOIN users u ON u.id = COALESCE(r.winner_user_id, wt.user_id)
      WHERE r.id = $1
    `, [roomId]);

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: 'Game room not found' });
    }

    const room = roomRes.rows[0];
    if (room.status !== 'settled') {
      return res.json({
        settled: false,
        roomId: room.id,
        roomNumber: room.room_number,
        status: room.status,
        commitmentStatus: room.server_seed_hash ? 'LOCKED_PRE_COMMITMENT' : 'PENDING_COMMITMENT',
        serverSeedHash: room.server_seed_hash || null,
        serverSeed: null
      });
    }

    const ticketsRes = await db.query(`
      SELECT t.id, t.seat_number, t.is_winner, u.display_name AS username
      FROM tickets t
      JOIN users u ON u.id = t.user_id
      WHERE t.room_id = $1 AND t.is_refunded = FALSE
      ORDER BY t.seat_number ASC, t.id ASC
    `, [roomId]);

    const tickets = ticketsRes.rows;
    const claimedSeat = room.winning_seat_number
      ?? tickets.find(t => t.is_winner || t.id === room.winner_ticket_id)?.seat_number
      ?? null;

    const proof = drawEngine.verifyDrawProof({
      serverSeed: room.server_seed,
      serverSeedHash: room.server_seed_hash,
      clientSeed: room.client_seed,
      nonce: room.nonce || 1,
      tickets,
      roomId: room.id,
      roomNumber: room.room_number,
      drawProof: room.draw_proof,
      claimedSeatNumber: claimedSeat
    });

    res.json({
      settled: true,
      roomId: room.id,
      roomNumber: room.room_number,
      tier: room.tier,
      groupSize: room.group_size,
      targetJackpot: parseFloat(room.target_jackpot),
      netPayout: room.net_winner_payout != null ? parseFloat(room.net_winner_payout) : null,
      settledAt: room.settled_at,
      winnerUsername: room.winner_username || null,
      winningSeatNumber: claimedSeat,
      serverSeed: room.server_seed || null,
      serverSeedHash: room.server_seed_hash || null,
      clientSeed: room.client_seed || null,
      nonce: room.nonce || 1,
      seats: tickets.map(t => ({
        id: t.id,
        seatNumber: t.seat_number,
        username: t.username,
        isWinner: Boolean(t.is_winner)
      })),
      proof
    });
  } catch (err) {
    console.error('Draw verification error:', err);
    res.status(500).json({ error: 'Failed to verify draw proof' });
  }
});

// ── Socket.io ─────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  // Immediately push live room list to new connection
  socket.emit('room:state_update', roomManager.getRoomSummaries());

  // Allow clients to subscribe to a specific room channel (guarded against malformed payloads)
  socket.on('room:subscribe', (payload) => {
    if (payload && isValidUuid(payload.roomId)) {
      socket.join(`room_${payload.roomId}`);
    }
  });

  socket.on('room:unsubscribe', (payload) => {
    if (payload && isValidUuid(payload.roomId)) {
      socket.leave(`room_${payload.roomId}`);
    }
  });

  // Allow authenticated players to join their personal user channel for real-time commission & payout alerts
  // Strictly verifies JWT signature to prevent IDOR / unauthorized eavesdropping
  socket.on('user:subscribe', (payload) => {
    try {
      const rawToken = (payload && typeof payload.token === 'string')
        ? payload.token
        : (typeof socket.handshake?.auth?.token === 'string' ? socket.handshake.auth.token : null);
      if (!rawToken) return;
      const cleanToken = rawToken.startsWith('Bearer ') ? rawToken.slice(7) : rawToken;
      const decoded = verifyToken(cleanToken);
      if (decoded && decoded.id && isValidUuid(decoded.id)) {
        socket.join(`user_${decoded.id}`);
      }
    } catch (_) {
      // Reject invalid or unverified subscription attempt
    }
  });

  socket.on('user:unsubscribe', (payload) => {
    try {
      const rawToken = (payload && typeof payload.token === 'string')
        ? payload.token
        : (typeof socket.handshake?.auth?.token === 'string' ? socket.handshake.auth.token : null);
      if (!rawToken) return;
      const cleanToken = rawToken.startsWith('Bearer ') ? rawToken.slice(7) : rawToken;
      const decoded = verifyToken(cleanToken);
      if (decoded && decoded.id && isValidUuid(decoded.id)) {
        socket.leave(`user_${decoded.id}`);
      }
    } catch (_) {}
  });
});

// ── Boot Sequence ─────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} is already in use by another process. Retrying or waiting...`);
    process.exit(1);
  } else {
    console.error('❌ Server error:', err);
    process.exit(1);
  }
});

app.use((req, res, next) => {
  if (/^\/api(?:\/|$)/i.test(req.path)) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  next();
});

server.listen(PORT, async () => {
  console.log(`🚀 Fast Derash server starting on port ${PORT}...`);
  try {
    await referralManager.initSchema();
    await roomManager.loadActiveRooms();
    await roomManager.ensureStarterRooms();
    telegramBot.start().catch((e) => console.warn('Telegram bot start warning:', e.message));
    console.log('✅ System fully operational and synced with PostgreSQL.');
  } catch (err) {
    console.error('❌ Failed to initialize system:', err);
    process.exit(1);
  }
});

const cleanup = () => {
  telegramBot.stop();
  server.close(() => {
    process.exit(0);
  });
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
