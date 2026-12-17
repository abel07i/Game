const express = require('express');
const router = express.Router();
const db = require('./db');
const { hashPassword, verifyPassword, generateToken, adminMiddleware } = require('./adminAuth');
const { isValidUuid, createRateLimiter, sanitizeText, sanitizePhone, getEthiopianPhoneVariants, sanitizeDisplayName, openRedirectGuard } = require('./security');
const referralManager = require('./referralManager');
const drawEngine = require('./drawEngine');

// Apply open-redirect guard to all admin routes
router.use(openRedirectGuard);

const adminLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `${req.ip}:adminlogin:${String(req.body?.phoneNumber || '').trim()}`,
  message: 'Too many admin login attempts. Please wait 15 minutes.'
});

const txMutationLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: (req) => `${req.ip}:${req.admin?.id || 'anon'}:txdel`,
  message: 'Too many transaction modification attempts. Please wait 15 minutes.'
});

const withdrawalMutationLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: (req) => `${req.ip}:${req.admin?.id || 'anon'}:wdr`,
  message: 'Too many withdrawal modification attempts. Please wait 15 minutes.'
});

const adminPrivilegedLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: (req) => `${req.ip}:${req.admin?.id || 'anon'}:priv`,
  message: 'Too many sensitive administrative actions. Please wait 15 minutes.'
});

const adminReadLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => `${req.ip}:${req.admin?.id || 'anon'}:adminread`,
  message: 'Too many admin requests. Please slow down.'
});

const ALLOWED_TX_TYPES = new Set([
  'deposit', 'withdrawal', 'ticket_buy', 'payout_win',
  'platform_tax', 'refund', 'demo_credit', 'adjustment',
  'referral_commission', 'referral_reversal', 'referral_payout'
]);
const ALLOWED_TX_STATUSES = new Set(['pending', 'completed', 'failed', 'reversed']);
const ALLOWED_WITHDRAWAL_STATUSES = new Set(['pending', 'approved', 'rejected', 'cancelled']);
const ALLOWED_ROOM_STATUSES = new Set(['open', 'drawing', 'settled', 'refunded', 'cancelled']);
const ALLOWED_TIERS = new Set(['starter', 'bronze', 'silver', 'gold']);
const ALLOWED_CHART_PERIODS = { '7d': 7, '30d': 30, '90d': 90 };
const ALLOWED_BALANCE_FILTERS = new Set(['zero', 'positive', 'high', '']);
const ALLOWED_PLAYER_SORT = new Set(['balance_desc', 'balance_asc', 'newest']);
const ALLOWED_PLAYER_STATUSES = new Set(['active', 'inactive', '']);
const ALLOWED_PAYMENT_METHODS = new Set(['telebirr', 'cbe']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BULK_ITEMS = 100;

// Reject any tampered non-UUID :id route parameter uniformly before hitting DB queries
router.param('id', (req, res, next, id) => {
  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'Invalid resource ID format' });
  }
  next();
});

function validateDateRange(dateFrom, dateTo) {
  if (dateFrom && !ISO_DATE_RE.test(String(dateFrom))) {
    return { ok: false, error: 'Invalid dateFrom format (expected YYYY-MM-DD)' };
  }
  if (dateTo && !ISO_DATE_RE.test(String(dateTo))) {
    return { ok: false, error: 'Invalid dateTo format (expected YYYY-MM-DD)' };
  }
  return { ok: true };
}

function validateUuidArray(ids, label = 'IDs') {
  if (!Array.isArray(ids) || ids.length === 0) {
    return { ok: false, error: `Please provide an array of ${label}.` };
  }
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length > MAX_BULK_ITEMS) {
    return { ok: false, error: `Bulk action is capped at ${MAX_BULK_ITEMS} records per request.` };
  }
  if (!uniqueIds.every(isValidUuid)) {
    return { ok: false, error: `All ${label} must be valid UUIDs.` };
  }
  return { ok: true, uniqueIds };
}

async function verifyAdminActionPassword(adminId, confirmPassword) {
  if (typeof confirmPassword !== 'string' || confirmPassword.length === 0) {
    return { ok: false, status: 400, error: 'Admin password confirmation is required' };
  }
  const res = await db.query(
    `SELECT id, display_name, password_hash, is_active FROM users WHERE id = $1 AND role = 'admin'`,
    [adminId]
  );
  if (res.rows.length === 0 || res.rows[0].is_active === false) {
    return { ok: false, status: 403, error: 'Admin account is inactive or unauthorized' };
  }
  const matched = await verifyPassword(confirmPassword, res.rows[0].password_hash);
  if (!matched) {
    return { ok: false, status: 403, error: 'Incorrect admin password confirmation' };
  }
  return { ok: true, adminName: res.rows[0].display_name || null };
}

async function recordAdminAudit(client, { adminId, adminUsername, action, targetType, targetIds, snapshot, req }) {
  const ip = String(req.ip || '').slice(0, 64) || null;
  const ua = String(req.headers['user-agent'] || '').slice(0, 500) || null;
  await client.query(
    `INSERT INTO admin_audit_logs
       (admin_id, admin_username, action, target_type, target_ids, snapshot, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5::text[], $6::jsonb, $7, $8)`,
    [adminId, adminUsername, action, targetType, targetIds, JSON.stringify(snapshot), ip, ua]
  );
}

async function deleteTransactionsWithAudit({ client, ids, action, adminId, adminUsername, req }) {
  const locked = await client.query(
    `SELECT t.id, t.wallet_id, t.tx_type, t.amount, t.direction, t.status,
            t.reference_note, t.created_at, w.user_id
     FROM transactions t
     LEFT JOIN wallets w ON w.id = t.wallet_id
     WHERE t.id = ANY($1::uuid[])
     FOR UPDATE OF t`,
    [ids]
  );
  if (locked.rows.length === 0) {
    return [];
  }

  const targetIds = locked.rows.map(r => r.id);
  await recordAdminAudit(client, {
    adminId,
    adminUsername,
    action,
    targetType: 'transaction',
    targetIds,
    snapshot: locked.rows,
    req
  });

  await client.query("SET LOCAL app.allow_tx_delete = 'true'");
  const delRes = await client.query(
    'DELETE FROM transactions WHERE id = ANY($1::uuid[]) RETURNING id',
    [targetIds]
  );
  return delRes.rows.map(r => r.id);
}

async function applyWithdrawalDecisions({ client, items, status, adminId, adminUsername, action, trimmedNotes, req }) {
  for (const reqItem of items) {
    if (status === 'rejected') {
      const refundAmount = parseFloat(reqItem.amount);
      if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
        throw new Error('Invalid withdrawal refund amount');
      }
      const refundNote = trimmedNotes ? `Withdrawal rejected: ${trimmedNotes}` : 'Withdrawal rejected/refunded by Admin';
      const walletMode = reqItem.wallet_type === 'referral' ? 'referral' : 'real';
      const refundRes = await client.query(
        `SELECT * FROM fn_wallet_refund($1, $2, $3, $4)`,
        [reqItem.user_id, refundAmount, walletMode, refundNote]
      );
      if (!refundRes.rows[0]?.success) {
        throw new Error('Failed to refund user balance');
      }
      if (reqItem.transaction_id) {
        await client.query(
          `UPDATE transactions SET status = 'reversed' WHERE id = $1 AND status = 'pending'`,
          [reqItem.transaction_id]
        );
      }
    } else if (status === 'approved' && reqItem.transaction_id) {
      const payoutNote = trimmedNotes ? `Withdrawal paid via Telebirr (${trimmedNotes})` : 'Withdrawal paid via Telebirr';
      await client.query(
        `UPDATE transactions SET reference_note = $1, status = 'completed' WHERE id = $2`,
        [payoutNote, reqItem.transaction_id]
      );
    }
  }

  const processedIds = items.map(r => r.id);
  const snapshot = items.map(r => ({ ...r, decision: status, decision_notes: trimmedNotes || null }));
  await recordAdminAudit(client, {
    adminId,
    adminUsername,
    action,
    targetType: 'withdrawal',
    targetIds: processedIds,
    snapshot,
    req
  });

  await client.query(
    `UPDATE withdrawal_requests
     SET status = $1, admin_id = $2, notes = $3, updated_at = NOW()
     WHERE id = ANY($4::uuid[])`,
    [status, adminId, trimmedNotes || null, processedIds]
  );
  return processedIds;
}

async function deleteWithdrawalsWithAudit({ client, ids, refundPending, adminId, adminUsername, action, req }) {
  const locked = await client.query(
    `SELECT * FROM withdrawal_requests WHERE id = ANY($1::uuid[]) FOR UPDATE`,
    [ids]
  );
  if (locked.rows.length === 0) {
    return { ok: false, status: 404, error: 'Withdrawal request not found' };
  }

  const pendingList = locked.rows.filter(r => r.status === 'pending');
  if (pendingList.length > 0 && !refundPending) {
    return {
      ok: false,
      status: 400,
      error: pendingList.length === 1 && ids.length === 1
        ? 'This withdrawal request is currently PENDING. Deleting it would leave the user without their funds. To automatically refund the player before deleting, confirm with refundPending=true, or reject it first.'
        : `Selected items contain ${pendingList.length} PENDING request(s). Please confirm refunding them prior to deletion (set refundPending: true).`
    };
  }

  let refundedCount = 0;
  for (const reqItem of pendingList) {
    const refundAmount = parseFloat(reqItem.amount);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new Error('Invalid withdrawal refund amount');
    }
    const walletMode = reqItem.wallet_type === 'referral' ? 'referral' : 'real';
    const refundRes = await client.query(
      `SELECT * FROM fn_wallet_refund($1, $2, $3, $4)`,
      [reqItem.user_id, refundAmount, walletMode, `Withdrawal #${reqItem.id.slice(0, 8)} deleted & refunded by Admin`]
    );
    if (!refundRes.rows[0]?.success) {
      throw new Error('Failed to refund user balance before deletion');
    }
    refundedCount++;
  }

  const targetIds = locked.rows.map(r => r.id);
  await recordAdminAudit(client, {
    adminId,
    adminUsername,
    action,
    targetType: 'withdrawal',
    targetIds,
    snapshot: locked.rows.map(r => ({ ...r, refunded_on_delete: r.status === 'pending' && Boolean(refundPending) })),
    req
  });

  const delRes = await client.query(
    `DELETE FROM withdrawal_requests WHERE id = ANY($1::uuid[]) RETURNING id`,
    [targetIds]
  );
  return { ok: true, deletedIds: delRes.rows.map(r => r.id), refundedCount };
}

// ── Admin Auth ────────────────────────────────────────────────────────────────

router.post('/auth/login', adminLoginLimiter, async (req, res) => {
  try {
    const phoneNumber = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!phoneNumber || !password)
      return res.status(400).json({ error: 'Phone number and password required' });

    const result = await db.query(
      `SELECT id, display_name, phone_number, password_hash, role, is_active FROM users
       WHERE phone_number = $1 AND role = 'admin'`,
      [phoneNumber]
    );

    if (result.rows.length === 0)
      return res.status(401).json({ error: 'Invalid credentials or not an admin' });

    const admin = result.rows[0];
    if (admin.is_active === false) {
      return res.status(403).json({ error: 'Admin account is deactivated' });
    }
    const isMatch = await verifyPassword(password, admin.password_hash);
    if (!isMatch)
      return res.status(401).json({ error: 'Invalid credentials or not an admin' });

    // Transparently upgrade legacy SHA-256 hash to bcrypt
    if (!admin.password_hash.startsWith('$2')) {
      const upgraded = await hashPassword(password);
      await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [upgraded, admin.id]).catch(() => { });
    }

    await db.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [admin.id]);

    const token = generateToken({
      id: admin.id,
      role: admin.role,
      email: admin.phone_number
    });

    res.json({
      token,
      admin: {
        id: admin.id,
        name: admin.display_name,
        phone: admin.phone_number,
        role: admin.role
      }
    });
  } catch (err) {
    console.error('Admin login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

router.get('/auth/me', adminMiddleware, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, display_name, phone_number, role, last_login_at, created_at FROM users WHERE id = $1`,
      [req.admin.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Admin not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch admin profile' });
  }
});

router.put('/auth/profile', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const displayName = sanitizeDisplayName(req.body?.displayName, 50);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const confirmPassword = req.body?.confirmPassword;

    if (!displayName) {
      return res.status(400).json({ error: 'Display name must be 2-50 valid characters' });
    }
    if (password.length > 0 && password.trim().length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    let query, values;
    if (password.length > 0) {
      const hash = await hashPassword(password);
      query = `UPDATE users SET display_name=$1, password_hash=$2, updated_at=NOW() WHERE id=$3 RETURNING display_name`;
      values = [displayName, hash, req.admin.id];
    } else {
      query = `UPDATE users SET display_name=$1, updated_at=NOW() WHERE id=$2 RETURNING display_name`;
      values = [displayName, req.admin.id];
    }
    const result = await db.query(query, values);
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: displayName,
      action: 'update_own_profile',
      targetType: 'admin',
      targetIds: [req.admin.id],
      snapshot: [{ id: req.admin.id, displayName, passwordChanged: password.length > 0 }],
      req
    });
    res.json({ success: true, name: result.rows[0].display_name });
  } catch (err) {
    console.error('Admin profile update error:', err);
    res.status(500).json({ error: 'Failed to update admin profile' });
  }
});

// ── Dashboard Stats ───────────────────────────────────────────────────────────

router.get('/dashboard/stats', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const [players, activeGames, finance, today, depositTotal, withdrawalTotal, referralStats] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE role = 'player') AS total_players,
          COUNT(*) FILTER (WHERE role = 'player' AND is_active = TRUE) AS active_players
        FROM users
      `),
      db.query(`
        SELECT
          COUNT(*) AS total_rooms,
          COUNT(*) FILTER (WHERE status = 'open') AS open_rooms,
          COUNT(*) FILTER (WHERE status = 'drawing') AS drawing_rooms,
          COUNT(*) FILTER (WHERE status = 'settled') AS settled_rooms,
          COUNT(*) FILTER (WHERE status = 'refunded') AS refunded_rooms
        FROM rooms
      `),
      db.query(`
        SELECT
          COALESCE(SUM(gross_pool), 0) AS total_gross,
          COALESCE(SUM(tax_collected), 0) AS total_platform_fees,
          COALESCE(SUM(net_paid_out), 0) AS total_payouts,
          COUNT(*) AS total_settled_games
        FROM platform_treasury
      `),
      db.query(`
        SELECT
          COALESCE(SUM(pt.gross_pool), 0) AS today_gross,
          COALESCE(SUM(pt.tax_collected), 0) AS today_fees,
          COALESCE(SUM(pt.net_paid_out), 0) AS today_payouts,
          COUNT(DISTINCT pt.id) AS today_games
        FROM platform_treasury pt
        WHERE pt.collected_at >= CURRENT_DATE
      `),
      db.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE tx_type = 'deposit'`),
      db.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE tx_type = 'withdrawal'`),
      referralManager.getAdminStats().catch(err => {
        console.error('Failed to load referral stats for dashboard:', err);
        return null;
      })
    ]);

    res.json({
      players: players.rows[0],
      games: activeGames.rows[0],
      finance: {
        ...finance.rows[0],
        total_deposits: depositTotal.rows[0].total,
        total_withdrawals: withdrawalTotal.rows[0].total
      },
      today: today.rows[0],
      referrals: referralStats || {
        total_referred_players: 0,
        total_referrers: 0,
        total_commissions_paid: 0,
        active_commission_rate_percent: 1.0
      }
    });
  } catch (err) {
    console.error('Dashboard stats error:', err);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

router.get('/dashboard/recent-transactions', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        t.id, t.tx_type, t.amount, t.direction, t.status,
        t.reference_note, t.created_at,
        u.display_name AS player_name, u.phone_number
      FROM transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN users u ON u.id = w.user_id
      ORDER BY t.created_at DESC
      LIMIT 20
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch recent transactions' });
  }
});

router.get('/dashboard/recent-games', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        r.id, r.room_number, r.tier, r.target_jackpot, r.group_size,
        r.filled_seats, r.status, r.gross_pool, r.platform_fee,
        r.net_winner_payout, r.started_at, r.settled_at,
        u.display_name AS winner_name
      FROM rooms r
      LEFT JOIN users u ON u.id = r.winner_user_id
      ORDER BY r.started_at DESC
      LIMIT 20
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch recent games' });
  }
});

router.get('/dashboard/revenue-chart', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        DATE_TRUNC('day', collected_at)::DATE AS date,
        SUM(gross_pool) AS gross,
        SUM(tax_collected) AS profit,
        SUM(net_paid_out) AS payouts,
        COUNT(*) AS games
      FROM platform_treasury
      WHERE collected_at > NOW() - INTERVAL '30 days'
      GROUP BY DATE_TRUNC('day', collected_at)
      ORDER BY date
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch chart data' });
  }
});

// ── Player Management ─────────────────────────────────────────────────────────

router.get('/players', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const {
      search,
      status,
      balanceFilter,
      minBalance,
      maxBalance,
      sortBy,
      page = 1,
      limit = 20
    } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;
    const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';

    // Enum validation for status and balanceFilter (IDOR/param tampering prevention)
    if (status !== undefined && !ALLOWED_PLAYER_STATUSES.has(String(status))) {
      return res.status(400).json({ error: 'Invalid status filter' });
    }
    if (balanceFilter !== undefined && !ALLOWED_BALANCE_FILTERS.has(String(balanceFilter))) {
      return res.status(400).json({ error: 'Invalid balance filter' });
    }
    if (sortBy !== undefined && sortBy !== '' && !ALLOWED_PLAYER_SORT.has(String(sortBy))) {
      return res.status(400).json({ error: 'Invalid sort field' });
    }

    let whereClause = `WHERE u.role = 'player' AND u.phone_number NOT LIKE 'del\\_%'`;
    const params = [];

    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      whereClause += ` AND (u.display_name ILIKE $${params.length} OR u.phone_number ILIKE $${params.length} OR COALESCE(u.invite_code, '') ILIKE $${params.length})`;
    }
    if (status === 'active') {
      whereClause += ` AND u.is_active = TRUE`;
    } else if (status === 'inactive') {
      whereClause += ` AND u.is_active = FALSE`;
    }

    if (balanceFilter === 'zero') {
      whereClause += ` AND COALESCE(w.balance, 0) = 0`;
    } else if (balanceFilter === 'positive') {
      whereClause += ` AND COALESCE(w.balance, 0) > 0`;
    } else if (balanceFilter === 'high') {
      whereClause += ` AND COALESCE(w.balance, 0) >= 1000`;
    }

    let parsedMin = null;
    if (minBalance !== undefined && minBalance !== '') {
      parsedMin = Number(minBalance);
      if (!Number.isFinite(parsedMin) || parsedMin < 0) {
        return res.status(400).json({ error: 'Invalid minimum balance filter' });
      }
      params.push(parsedMin);
      whereClause += ` AND COALESCE(w.balance, 0) >= $${params.length}`;
    }

    let parsedMax = null;
    if (maxBalance !== undefined && maxBalance !== '') {
      parsedMax = Number(maxBalance);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        return res.status(400).json({ error: 'Invalid maximum balance filter' });
      }
      params.push(parsedMax);
      whereClause += ` AND COALESCE(w.balance, 0) <= $${params.length}`;
    }

    if (parsedMin !== null && parsedMax !== null && parsedMin > parsedMax) {
      return res.status(400).json({ error: 'Minimum balance cannot exceed maximum balance' });
    }

    const orderByMap = {
      balance_desc: 'COALESCE(w.balance, 0) DESC, u.created_at DESC',
      balance_asc: 'COALESCE(w.balance, 0) ASC, u.created_at DESC',
      newest: 'u.created_at DESC'
    };
    const orderByClause = orderByMap[sortBy] || orderByMap.newest;

    const countResult = await db.query(
      `SELECT COUNT(*) FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id AND w.mode = 'real'
       ${whereClause}`,
      params
    );

    const dataParams = [...params, limitNum, offset];
    const result = await db.query(`
      SELECT
        u.id, u.display_name, u.phone_number, u.telegram_id, u.invite_code, u.is_active, u.role,
        u.created_at, u.last_login_at,
        COALESCE(w.balance, 0) AS real_balance,
        COALESCE(rw.balance, 0) AS referral_balance,
        COALESCE(w.total_deposited, 0) AS total_deposited,
        COALESCE(w.total_withdrawn, 0) AS total_withdrawn,
        COALESCE(w.total_wagered, 0) AS total_wagered,
        COALESCE(w.total_won, 0) AS total_won,
        COUNT(DISTINCT t.room_id) AS games_played,
        COUNT(t.id) FILTER (WHERE t.is_winner = TRUE) AS games_won
      FROM users u
      LEFT JOIN wallets w ON w.user_id = u.id AND w.mode = 'real'
      LEFT JOIN wallets rw ON rw.user_id = u.id AND rw.mode = 'referral'
      LEFT JOIN tickets t ON t.user_id = u.id
      ${whereClause}
      GROUP BY u.id, u.telegram_id, u.invite_code, w.balance, rw.balance, w.total_deposited, w.total_withdrawn, w.total_wagered, w.total_won
      ORDER BY ${orderByClause}
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `, dataParams);

    res.json({
      players: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page: pageNum,
      limit: limitNum
    });
  } catch (err) {
    console.error('Players list error:', err);
    res.status(500).json({ error: 'Failed to fetch players' });
  }
});

router.post('/players', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const telegramId = typeof req.body?.telegramId === 'string' ? req.body.telegramId.trim() : '';

    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX for Ethio Telecom or 07XXXXXXXX for Safaricom)' });
    }
    const displayName = sanitizeDisplayName(rawName, 50);
    if (!displayName) return res.status(400).json({ error: 'Display name must be 2-50 characters with no HTML or special sequences' });
    if (!password) return res.status(400).json({ error: 'All fields required' });
    if (password.trim().length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters' });
    }
    if (telegramId && !/^\d{4,20}$/.test(telegramId)) {
      return res.status(400).json({ error: 'Telegram ID must be a numeric user ID' });
    }

    const existing = await client.query(`SELECT id FROM users WHERE phone_number = ANY($1)`, [getEthiopianPhoneVariants(phoneNumber)]);
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Phone number already registered' });

    if (telegramId) {
      const telegramCheck = await client.query('SELECT id FROM users WHERE telegram_id = $1', [telegramId]);
      if (telegramCheck.rows.length > 0) {
        return res.status(400).json({ error: 'Telegram ID already linked to another account' });
      }
    }

    const hash = await hashPassword(password);
    await client.query('BEGIN');
    const result = await client.query(`
      INSERT INTO users (phone_number, display_name, password_hash, role, telegram_id)
      VALUES ($1, $2, $3, 'player', $4) RETURNING id, display_name, phone_number, telegram_id, created_at
    `, [phoneNumber, displayName, hash, telegramId || null]);

    const newUserId = result.rows[0].id;
    const ownInviteCode = `EQUB-${String(newUserId).slice(0, 6).toUpperCase()}`;
    await client.query(`UPDATE users SET invite_code = $1 WHERE id = $2`, [ownInviteCode, newUserId]);
    await client.query(
      `INSERT INTO wallets (user_id, mode) VALUES ($1, 'real'), ($1, 'demo'), ($1, 'referral')`,
      [newUserId]
    );
    await recordAdminAudit(client, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'create_player',
      targetType: 'player',
      targetIds: [newUserId],
      snapshot: [{ ...result.rows[0], invite_code: ownInviteCode }],
      req
    });
    await client.query('COMMIT');
    res.json({ success: true, player: { ...result.rows[0], invite_code: ownInviteCode } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Create player error:', err);
    res.status(500).json({ error: 'Failed to create player account' });
  } finally {
    client.release();
  }
});

router.put('/players/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(400).json({ error: 'Invalid player ID' });
    }
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const telegramId = typeof req.body?.telegramId === 'string' ? req.body.telegramId.trim() : '';

    const phoneNumber = sanitizePhone(rawPhone);
    if (!phoneNumber) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Ethiopian phone number (09XXXXXXXX for Ethio Telecom or 07XXXXXXXX for Safaricom)' });
    }
    const displayName = sanitizeDisplayName(rawName, 50);
    if (!displayName) return res.status(400).json({ error: 'Display name must be 2-50 characters with no special sequences' });
    if (password.length > 0 && (password.trim().length < 6 || password.length > 128)) {
      return res.status(400).json({ error: 'New password must be between 6 and 128 characters' });
    }
    if (telegramId && !/^\d{4,20}$/.test(telegramId)) {
      return res.status(400).json({ error: 'Telegram ID must be a numeric user ID' });
    }

    const existing = await db.query(`SELECT id FROM users WHERE phone_number = ANY($1) AND id != $2`, [getEthiopianPhoneVariants(phoneNumber), id]);
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Phone number already in use by another user' });

    if (telegramId) {
      const telegramCheck = await db.query('SELECT id FROM users WHERE telegram_id = $1 AND id != $2', [telegramId, id]);
      if (telegramCheck.rows.length > 0) {
        return res.status(400).json({ error: 'Telegram ID already linked to another account' });
      }
    }

    let updRes;
    if (password.length > 0) {
      const hash = await hashPassword(password);
      updRes = await db.query(
        `UPDATE users SET phone_number = $1, display_name = $2, password_hash = $3, telegram_id = $4, updated_at = NOW()
         WHERE id = $5 AND role = 'player' AND phone_number NOT LIKE 'del\\_%'
         RETURNING id, display_name, phone_number, telegram_id`,
        [phoneNumber, displayName, hash, telegramId || null, id]
      );
    } else {
      updRes = await db.query(
        `UPDATE users SET phone_number = $1, display_name = $2, telegram_id = $3, updated_at = NOW()
         WHERE id = $4 AND role = 'player' AND phone_number NOT LIKE 'del\\_%'
         RETURNING id, display_name, phone_number, telegram_id`,
        [phoneNumber, displayName, telegramId || null, id]
      );
    }
    if (updRes.rowCount === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'update_player',
      targetType: 'player',
      targetIds: [id],
      snapshot: updRes.rows,
      req
    });
    res.json({ success: true, player: updRes.rows[0] });
  } catch (err) {
    console.error('Update player error:', err);
    res.status(500).json({ error: 'Failed to update player account' });
  }
});

/**
 * Safely deletes players with zero financial/game history, or soft-archives players
 * who have immutable ledger transactions / tickets (preserving audit integrity).
 */
async function deleteOrArchivePlayersTx(client, playerIds) {
  const locked = await client.query(
    `SELECT id, display_name, phone_number
     FROM users
     WHERE id = ANY($1::uuid[]) AND role = 'player' AND phone_number NOT LIKE 'del\\_%'
     FOR UPDATE`,
    [playerIds]
  );
  if (locked.rows.length === 0) {
    return { ok: false, status: 404, error: 'Player not found' };
  }

  for (const p of locked.rows) {
    const balRes = await client.query(
      `SELECT COALESCE(SUM(balance), 0)::float AS total_bal
       FROM wallets WHERE user_id = $1 AND mode IN ('real', 'referral')`,
      [p.id]
    );
    const totalBal = parseFloat(balRes.rows[0]?.total_bal || 0);
    if (totalBal > 0) {
      return {
        ok: false,
        status: 400,
        error: `Cannot delete player "${p.display_name}" with an active balance of ${totalBal.toFixed(2)} ETB. Adjust balance to 0 first.`
      };
    }

    const pendingWdr = await client.query(
      `SELECT 1 FROM withdrawal_requests WHERE user_id = $1 AND status = 'pending' LIMIT 1`,
      [p.id]
    );
    if (pendingWdr.rowCount > 0) {
      return {
        ok: false,
        status: 400,
        error: `Cannot delete player "${p.display_name}" while they have pending withdrawal requests.`
      };
    }
  }

  let hardDeletedCount = 0;
  let archivedCount = 0;
  const processed = [];

  for (const p of locked.rows) {
    const historyCheck = await client.query(
      `SELECT
        EXISTS (SELECT 1 FROM tickets WHERE user_id = $1) OR
        EXISTS (SELECT 1 FROM transactions tx JOIN wallets w ON w.id = tx.wallet_id WHERE w.user_id = $1) OR
        EXISTS (SELECT 1 FROM withdrawal_requests WHERE user_id = $1) OR
        EXISTS (SELECT 1 FROM external_deposits WHERE user_id = $1) OR
        EXISTS (SELECT 1 FROM referral_commissions WHERE referrer_id = $1 OR referred_user_id = $1) AS has_history`,
      [p.id]
    );
    const hasHistory = Boolean(historyCheck.rows[0]?.has_history);

    if (hasHistory) {
      await client.query(
        `UPDATE users
         SET is_active = FALSE,
             phone_number = 'del_' || LEFT(id::text, 8) || '_' || RIGHT(phone_number, 7),
             telegram_id = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [p.id]
      );
      archivedCount++;
      processed.push({ ...p, resolution: 'archived' });
    } else {
      await client.query(`DELETE FROM users WHERE id = $1 AND role = 'player'`, [p.id]);
      hardDeletedCount++;
      processed.push({ ...p, resolution: 'deleted' });
    }
  }

  return { ok: true, processed, hardDeletedCount, archivedCount };
}

router.delete('/players/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  if (!isValidUuid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid player ID' });
  }
  const pwCheck = await verifyAdminActionPassword(req.admin.id, req.body?.confirmPassword);
  if (!pwCheck.ok) {
    return res.status(pwCheck.status).json({ error: pwCheck.error });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const outcome = await deleteOrArchivePlayersTx(client, [req.params.id]);
    if (!outcome.ok) {
      await client.query('ROLLBACK');
      return res.status(outcome.status).json({ error: outcome.error });
    }
    await recordAdminAudit(client, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'delete_player',
      targetType: 'player',
      targetIds: [req.params.id],
      snapshot: outcome.processed,
      req
    });
    await client.query('COMMIT');
    res.json({
      success: true,
      archived: outcome.archivedCount > 0,
      deleted: outcome.hardDeletedCount > 0
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Delete player error:', err);
    res.status(500).json({ error: 'Failed to delete player' });
  } finally {
    client.release();
  }
});

router.post('/players/bulk-delete', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  const { ids, confirmPassword } = req.body || {};
  const idCheck = validateUuidArray(ids, 'player IDs');
  if (!idCheck.ok) {
    return res.status(400).json({ error: idCheck.error });
  }

  const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
  if (!pwCheck.ok) {
    return res.status(pwCheck.status).json({ error: pwCheck.error });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const outcome = await deleteOrArchivePlayersTx(client, idCheck.uniqueIds);
    if (!outcome.ok) {
      await client.query('ROLLBACK');
      return res.status(outcome.status).json({ error: outcome.error });
    }
    await recordAdminAudit(client, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'bulk_delete_players',
      targetType: 'player',
      targetIds: outcome.processed.map(r => r.id),
      snapshot: outcome.processed,
      req
    });
    await client.query('COMMIT');
    res.json({
      success: true,
      count: outcome.processed.length,
      deletedCount: outcome.hardDeletedCount,
      archivedCount: outcome.archivedCount
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Bulk delete players error:', err);
    res.status(500).json({ error: 'Failed to delete selected players' });
  } finally {
    client.release();
  }
});

router.get('/players/:id', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(400).json({ error: 'Invalid player ID' });
    }
    const [player, wallets, tickets, transactions] = await Promise.all([
      db.query(`
        SELECT id, display_name, phone_number, telegram_id, invite_code, is_active, role, created_at, last_login_at
        FROM users WHERE id = $1 AND role = 'player'
      `, [id]),
      db.query(`
        SELECT mode, balance, total_deposited, total_withdrawn, total_wagered, total_won
        FROM wallets WHERE user_id = $1
      `, [id]),
      db.query(`
        SELECT
          t.id, t.room_id, r.room_number, r.tier, r.target_jackpot, r.status AS room_status, t.seat_number,
          t.purchase_price, t.is_winner, t.is_refunded, t.purchased_at,
          CASE WHEN t.is_winner THEN r.net_winner_payout WHEN t.is_refunded THEN t.purchase_price ELSE 0 END AS amount_received
        FROM tickets t
        JOIN rooms r ON r.id = t.room_id
        WHERE t.user_id = $1
        ORDER BY t.purchased_at DESC LIMIT 50
      `, [id]),
      db.query(`
        SELECT tx.tx_type, tx.amount, tx.direction, tx.running_balance, tx.reference_note, tx.created_at, tx.status
        FROM transactions tx
        JOIN wallets w ON w.id = tx.wallet_id
        WHERE w.user_id = $1
        ORDER BY tx.created_at DESC LIMIT 50
      `, [id])
    ]);

    if (player.rows.length === 0) return res.status(404).json({ error: 'Player not found' });

    res.json({
      player: player.rows[0],
      wallets: wallets.rows,
      tickets: tickets.rows,
      transactions: transactions.rows
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch player details' });
  }
});

router.put('/players/:id/status', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(400).json({ error: 'Invalid player ID' });
    }
    const { isActive } = req.body || {};
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive boolean is required' });
    }
    const upd = await db.query(
      `UPDATE users SET is_active = $1, updated_at = NOW() WHERE id = $2 AND role = 'player' AND phone_number NOT LIKE 'del\\_%' RETURNING id, display_name, is_active`,
      [isActive, id]
    );
    if (upd.rowCount === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: isActive ? 'unblock_player' : 'block_player',
      targetType: 'player',
      targetIds: [id],
      snapshot: upd.rows,
      req
    });
    res.json({ success: true });
  } catch (err) {
    console.error('Player status error:', err);
    res.status(500).json({ error: 'Failed to update player status' });
  }
});

router.post('/players/:id/adjust-balance', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, mode = 'real', confirmPassword } = req.body || {};
    if (!['real', 'demo'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid wallet mode (must be real or demo)' });
    }
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount === 0 || Math.abs(parsedAmount) > 1000000) {
      return res.status(400).json({ error: 'Amount must be between -1,000,000 and +1,000,000 ETB (non-zero)' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const playerCheck = await db.query(`SELECT id, display_name FROM users WHERE id = $1 AND role = 'player'`, [id]);
    if (playerCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }

    if (parsedAmount > 0) {
      const dRes = await db.query('SELECT * FROM fn_wallet_deposit($1, $2, $3, $4)', [id, parsedAmount, mode, null]);
      if (!dRes.rows[0]?.success) {
        return res.status(400).json({ error: 'Deposit failed' });
      }
    } else {
      const wRes = await db.query('SELECT * FROM fn_wallet_withdraw($1, $2, $3, $4)', [id, Math.abs(parsedAmount), mode, null]);
      if (!wRes.rows[0]?.success) {
        return res.status(400).json({ error: wRes.rows[0]?.error_message || 'Deduction failed' });
      }
    }

    const newBal = await db.query(`SELECT balance FROM wallets WHERE user_id=$1 AND mode=$2`, [id, mode]);
    const finalBalance = parseFloat(newBal.rows[0]?.balance || 0);
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: parsedAmount > 0 ? 'credit_player_balance' : 'debit_player_balance',
      targetType: 'wallet',
      targetIds: [id],
      snapshot: [{ userId: id, playerName: playerCheck.rows[0].display_name, mode, amount: parsedAmount, newBalance: finalBalance }],
      req
    });

    res.json({ success: true, newBalance: finalBalance });
  } catch (err) {
    console.error('Adjust balance error:', err);
    res.status(500).json({ error: 'Failed to adjust player balance' });
  }
});

// ── Game Management ───────────────────────────────────────────────────────────

router.get('/games', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { status, tier, page = 1, limit = 20, search } = req.query;
    if (status && !ALLOWED_ROOM_STATUSES.has(String(status))) {
      return res.status(400).json({ error: 'Invalid room status filter' });
    }
    if (tier && !ALLOWED_TIERS.has(String(tier))) {
      return res.status(400).json({ error: 'Invalid tier filter' });
    }

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (safePage - 1) * safeLimit;
    const rawSearch = typeof search === 'string' ? search.trim().slice(0, 30) : '';
    const cleanSearch = rawSearch.replace(/^(game\s*)?#/i, '').trim();

    let whereClause = 'WHERE 1=1';
    const params = [];

    if (status) { params.push(String(status)); whereClause += ` AND r.status = $${params.length}`; }
    if (tier) { params.push(String(tier)); whereClause += ` AND r.tier = $${params.length}`; }
    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      whereClause += ` AND r.room_number::TEXT ILIKE $${params.length}`;
    }

    const countResult = await db.query(`SELECT COUNT(*) FROM rooms r ${whereClause}`, params);

    const dataParams = [...params, safeLimit, offset];
    const result = await db.query(`
      SELECT
        r.id, r.room_number, r.tier, r.target_jackpot, r.group_size,
        r.ticket_price, r.filled_seats, r.max_seats_per_player, r.round_duration_seconds,
        r.status, r.gross_pool, r.platform_fee, r.net_winner_payout,
        r.started_at, r.settled_at, r.draw_started_at,
        COALESCE(u.display_name, wu.display_name) AS winner_name,
        wt.seat_number AS winner_seat,
        (SELECT COUNT(DISTINCT t.user_id)::int FROM tickets t WHERE t.room_id = r.id AND t.is_refunded = FALSE) AS unique_players
      FROM rooms r
      LEFT JOIN users u ON u.id = r.winner_user_id
      LEFT JOIN tickets wt ON wt.room_id = r.id AND wt.is_winner = TRUE
      LEFT JOIN users wu ON wu.id = wt.user_id
      ${whereClause}
      ORDER BY r.started_at DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `, dataParams);

    res.json({
      games: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page: safePage,
      limit: safeLimit
    });
  } catch (err) {
    console.error('Fetch games error:', err);
    res.status(500).json({ error: 'Failed to fetch games' });
  }
});

router.get('/games/:id', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidUuid(id)) {
      return res.status(400).json({ error: 'Invalid game room ID' });
    }
    const [game, tickets] = await Promise.all([
      db.query(`
        SELECT r.*,
               COALESCE(u.display_name, wu.display_name) AS winner_name,
               COALESCE(u.phone_number, wu.phone_number) AS winner_phone
        FROM rooms r
        LEFT JOIN users u ON u.id = r.winner_user_id
        LEFT JOIN tickets wt ON wt.room_id = r.id AND wt.is_winner = TRUE
        LEFT JOIN users wu ON wu.id = wt.user_id
        WHERE r.id = $1
      `, [id]),
      db.query(`
        SELECT
          t.id, t.seat_number, t.purchase_price, t.is_winner, t.is_refunded, t.purchased_at,
          u.display_name AS player_name, u.phone_number, t.user_id
        FROM tickets t
        JOIN users u ON u.id = t.user_id
        WHERE t.room_id = $1
        ORDER BY t.seat_number
      `, [id])
    ]);

    if (game.rows.length === 0) return res.status(404).json({ error: 'Game not found' });

    const gameRow = { ...game.rows[0] };
    let proof = null;

    if (gameRow.status !== 'settled') {
      // Never expose the private server_seed before a draw settles
      gameRow.server_seed = null;
    } else {
      const nonRefundedTickets = tickets.rows.filter(t => !t.is_refunded);
      const winningTicket = nonRefundedTickets.find(t => t.is_winner);
      proof = drawEngine.verifyDrawProof({
        serverSeed: gameRow.server_seed,
        serverSeedHash: gameRow.server_seed_hash,
        clientSeed: gameRow.client_seed,
        nonce: gameRow.nonce || 1,
        tickets: nonRefundedTickets,
        roomId: gameRow.id,
        roomNumber: gameRow.room_number,
        drawProof: gameRow.draw_proof,
        claimedSeatNumber: winningTicket?.seat_number ?? null
      });
    }

    res.json({ game: gameRow, tickets: tickets.rows, proof });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch game details' });
  }
});

router.post('/games/:id/refund', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const roomId = req.params.id;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid game room ID' });
    }
    const roomRes = await db.query(`SELECT id, room_number, status FROM rooms WHERE id = $1`, [roomId]);
    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: 'Game room not found' });
    }
    if (!['open', 'drawing'].includes(roomRes.rows[0].status)) {
      return res.status(400).json({ error: `Cannot refund room in status "${roomRes.rows[0].status}"` });
    }

    const roomManager = require('./roomManager');
    await db.query('SELECT * FROM fn_refund_room($1)', [roomId]);
    await db.query(`UPDATE rooms SET status = 'refunded' WHERE id = $1`, [roomId]);

    // Automatically reverse referral commissions if any were credited for this game
    await referralManager.reverseCommissionsForRoom({
      client: db,
      roomId,
      roomNumber: roomRes.rows[0].room_number,
      reason: 'Manually refunded by admin',
      io: roomManager.io
    }).catch(err => console.error('Failed to reverse referral commissions:', err));

    if (roomManager.io) {
      roomManager.io.emit('room:refunded', { roomId, reason: 'Manually refunded by admin' });
      roomManager.io.emit('room:state_update', roomManager.getRoomSummaries());
    }
    roomManager.rooms.delete(roomId);

    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'refund_game',
      targetType: 'game',
      targetIds: [roomId],
      snapshot: roomRes.rows,
      req
    });

    res.json({ success: true, message: 'Room manually refunded successfully' });
  } catch (err) {
    console.error('Refund game error:', err);
    res.status(500).json({ error: 'Failed to refund room' });
  }
});

router.post('/games/:id/force-start', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const roomId = req.params.id;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid game room ID' });
    }
    const roomManager = require('./roomManager');
    const room = roomManager.rooms.get(roomId);

    if (!room || room.status !== 'open') {
      return res.status(400).json({ error: 'Room is not open or not active in memory' });
    }

    const uniqueUsers = new Set(room.seats.map(s => s.userId)).size;
    if (uniqueUsers < 2) {
      return res.status(400).json({ error: 'Need at least 2 unique players to force start' });
    }

    roomManager.startRoomGame(roomId, true);
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'force_start_game',
      targetType: 'game',
      targetIds: [roomId],
      snapshot: [{ roomId, filledSeats: room.seats.length, uniqueUsers }],
      req
    });

    res.json({ success: true, message: 'Game forced to start successfully' });
  } catch (err) {
    console.error('Force start game error:', err);
    res.status(500).json({ error: 'Failed to force start game' });
  }
});

// Create new custom game room
router.post('/games', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const { targetJackpot, groupSize, maxSeatsPerPlayer, roundDurationSeconds, customTicketPrice } = req.body || {};
    let { tierCategory } = req.body || {};

    const jackpotNum = Number(targetJackpot);
    const sizeNum = parseInt(groupSize, 10);

    if (!Number.isFinite(jackpotNum) || jackpotNum <= 0 || jackpotNum > 10000000) {
      return res.status(400).json({ error: 'Valid target jackpot is required' });
    }
    if (!Number.isInteger(sizeNum) || sizeNum < 2 || sizeNum > 500) {
      return res.status(400).json({ error: 'Group size must be between 2 and 500 players' });
    }

    let maxSeats = null;
    if (maxSeatsPerPlayer !== undefined && maxSeatsPerPlayer !== null && maxSeatsPerPlayer !== '') {
      maxSeats = parseInt(maxSeatsPerPlayer, 10);
      if (!Number.isInteger(maxSeats) || maxSeats < 1 || maxSeats > sizeNum) {
        return res.status(400).json({ error: `Max seats per player must be between 1 and ${sizeNum}` });
      }
    }

    let roundSecs = 600;
    if (roundDurationSeconds !== undefined && roundDurationSeconds !== null && roundDurationSeconds !== '') {
      roundSecs = parseInt(roundDurationSeconds, 10);
      if (!Number.isInteger(roundSecs) || roundSecs < 5 || roundSecs > 3600) {
        return res.status(400).json({ error: 'Countdown duration must be between 5 and 3600 seconds' });
      }
    }

    if (!tierCategory) {
      if (jackpotNum >= 100000) tierCategory = 'gold';
      else if (jackpotNum >= 10000) tierCategory = 'silver';
      else if (jackpotNum >= 1000) tierCategory = 'bronze';
      else tierCategory = 'starter';
    } else if (!ALLOWED_TIERS.has(String(tierCategory))) {
      return res.status(400).json({ error: 'Invalid tier category' });
    }

    const roomManager = require('./roomManager');
    const room = await roomManager.createRoom(
      tierCategory,
      jackpotNum,
      sizeNum,
      maxSeats,
      roundSecs,
      customTicketPrice ? parseFloat(customTicketPrice) : null
    );

    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'create_game',
      targetType: 'game',
      targetIds: [room.id],
      snapshot: [{ roomId: room.id, roomNumber: room.roomNumber, tierCategory, jackpotNum, sizeNum }],
      req
    });

    res.status(201).json({ success: true, game: room });
  } catch (err) {
    console.error('Create game error:', err);
    res.status(400).json({ error: err.message || 'Failed to create game room' });
  }
});

// Update open game room
router.put('/games/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const roomId = req.params.id;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid game room ID' });
    }
    const roomManager = require('./roomManager');
    const updated = await roomManager.updateRoom(roomId, req.body);
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'update_game',
      targetType: 'game',
      targetIds: [roomId],
      snapshot: [req.body || {}],
      req
    });
    res.json({ success: true, game: updated });
  } catch (err) {
    console.error('Update game error:', err);
    const status = err.message === 'Game room not found' ? 404 : 400;
    res.status(status).json({ error: err.message || 'Failed to update game' });
  }
});

// Delete / Cancel game room (with auto-refund if seats were filled)
router.delete('/games/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const roomId = req.params.id;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid game room ID' });
    }
    const roomManager = require('./roomManager');
    const result = await roomManager.deleteRoom(roomId);
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: req.admin.email || null,
      action: 'delete_game',
      targetType: 'game',
      targetIds: [roomId],
      snapshot: [result || { roomId }],
      req
    });
    res.json({ success: true, message: 'Game room deleted / refunded successfully', ...result });
  } catch (err) {
    console.error('Delete game error:', err);
    const status = err.message === 'Game room not found' ? 404 : 400;
    res.status(status).json({ error: err.message || 'Failed to delete game' });
  }
});

// ── Room/Seat Configuration ───────────────────────────────────────────────────

router.get('/room-configs', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const quotas = await db.query(`SELECT * FROM seat_quotas ORDER BY tier_index`);
    const tiers = await db.query(`SELECT tier, COUNT(*) AS jackpot_options, MIN(jackpot_amount) AS min_jackpot, MAX(jackpot_amount) AS max_jackpot FROM tier_config GROUP BY tier ORDER BY tier`);
    res.json({ quotas: quotas.rows, tiers: tiers.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch room configs' });
  }
});

router.put('/room-configs/quota/:groupSize', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const groupSizeNum = parseInt(req.params.groupSize, 10);
    const maxSeatsNum = parseInt(req.body?.maxSeatsPerUser, 10);
    if (!Number.isInteger(groupSizeNum) || groupSizeNum < 2) {
      return res.status(400).json({ error: 'Invalid group size' });
    }
    if (!Number.isInteger(maxSeatsNum) || maxSeatsNum < 1 || maxSeatsNum >= groupSizeNum) {
      return res.status(400).json({ error: `maxSeatsPerUser must be between 1 and ${groupSizeNum - 1}` });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, req.body?.confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const upd = await db.query(
      `UPDATE seat_quotas SET max_seats_per_user = $1 WHERE group_size = $2 RETURNING group_size, max_seats_per_user`,
      [maxSeatsNum, groupSizeNum]
    );
    if (upd.rowCount === 0) {
      return res.status(404).json({ error: 'Room quota configuration not found' });
    }
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'update_room_quota',
      targetType: 'settings',
      targetIds: [String(groupSizeNum)],
      snapshot: upd.rows,
      req
    });
    res.json({ success: true });
  } catch (err) {
    console.error('Update quota error:', err);
    res.status(500).json({ error: 'Failed to update seat quota' });
  }
});

// ── Transactions ──────────────────────────────────────────────────────────────

router.get('/transactions', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { type, status, mode, dateFrom, dateTo, search, page = 1, limit = 20 } = req.query;

    if (type && !ALLOWED_TX_TYPES.has(String(type))) {
      return res.status(400).json({ error: 'Invalid transaction type filter' });
    }
    if (status && !ALLOWED_TX_STATUSES.has(String(status))) {
      return res.status(400).json({ error: 'Invalid transaction status filter' });
    }
    if (mode && !['real', 'referral', 'demo'].includes(String(mode))) {
      return res.status(400).json({ error: 'Invalid wallet mode filter' });
    }
    const dr = validateDateRange(dateFrom, dateTo);
    if (!dr.ok) {
      return res.status(400).json({ error: dr.error });
    }

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (safePage - 1) * safeLimit;
    const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';

    let whereClause = 'WHERE 1=1';
    const params = [];

    if (type) { params.push(String(type)); whereClause += ` AND t.tx_type = $${params.length}`; }
    if (status) { params.push(String(status)); whereClause += ` AND t.status = $${params.length}`; }
    if (mode) { params.push(String(mode)); whereClause += ` AND w.mode = $${params.length}`; }
    if (dateFrom) { params.push(String(dateFrom)); whereClause += ` AND t.created_at >= $${params.length}::DATE`; }
    if (dateTo) { params.push(String(dateTo)); whereClause += ` AND t.created_at < ($${params.length}::DATE + INTERVAL '1 day')`; }
    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      whereClause += ` AND (u.display_name ILIKE $${params.length} OR u.phone_number ILIKE $${params.length} OR COALESCE(t.reference_note, '') ILIKE $${params.length} OR t.id::text ILIKE $${params.length})`;
    }

    const countResult = await db.query(`
      SELECT COUNT(*) FROM transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN users u ON u.id = w.user_id ${whereClause}
    `, params);

    const dataParams = [...params, safeLimit, offset];
    const result = await db.query(`
      SELECT
        t.id, t.tx_type, t.amount, t.direction, t.running_balance,
        t.fee_deducted, t.status, t.reference_note, t.created_at, t.room_id,
        u.display_name AS player_name, u.phone_number, u.id AS user_id,
        w.mode
      FROM transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN users u ON u.id = w.user_id
      ${whereClause}
      ORDER BY t.created_at DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `, dataParams);

    res.json({
      transactions: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page: safePage,
      limit: safeLimit
    });
  } catch (err) {
    console.error('Transactions error:', err);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// Forensic Security Audit Log for Ledger Operations
router.get('/transactions/audit-logs', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, admin_id, admin_username, action, target_type, target_ids,
              snapshot, ip_address, created_at
       FROM admin_audit_logs
       WHERE target_type = 'transaction'
       ORDER BY created_at DESC
       LIMIT 50`
    );
    res.json({ logs: result.rows });
  } catch (err) {
    console.error('Transaction audit log error:', err);
    res.status(500).json({ error: 'Failed to fetch security audit logs' });
  }
});

// Single Delete Transaction (requires admin password confirmation + immutable audit log)
router.delete('/transactions/:id', adminMiddleware, txMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { id } = req.params;
    const pwCheck = await verifyAdminActionPassword(req.admin.id, req.body?.confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');
    const deletedIds = await deleteTransactionsWithAudit({
      client,
      ids: [id],
      action: 'delete_transaction',
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      req
    });

    if (deletedIds.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Transaction not found' });
    }

    await client.query('COMMIT');
    res.json({ success: true, message: 'Transaction deleted and logged', id: deletedIds[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Delete transaction error:', err);
    res.status(500).json({ error: 'Failed to delete transaction' });
  } finally {
    client.release();
  }
});

// Bulk Delete Transactions (requires admin password confirmation + bounded batch + immutable audit log)
router.post('/transactions/bulk-delete', adminMiddleware, txMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { ids, confirmPassword } = req.body || {};

    const idCheck = validateUuidArray(ids, 'transaction IDs');
    if (!idCheck.ok) {
      return res.status(400).json({ error: idCheck.error });
    }
    const uniqueIds = idCheck.uniqueIds;

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');
    const deletedIds = await deleteTransactionsWithAudit({
      client,
      ids: uniqueIds,
      action: 'bulk_delete_transactions',
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      req
    });

    await client.query('COMMIT');

    res.json({
      success: true,
      deletedCount: deletedIds.length,
      deletedIds
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Bulk delete transactions error:', err);
    res.status(500).json({ error: 'Failed to bulk delete transactions' });
  } finally {
    client.release();
  }
});


// ── Profit / Revenue ──────────────────────────────────────────────────────────

router.get('/profit/summary', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const [treasury, deposits, withdrawals, pendingWdr, balances, refBalances, refComm] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(tax_collected), 0)::float AS gross_fees, COALESCE(SUM(gross_pool), 0)::float AS total_wagered, COALESCE(SUM(net_paid_out), 0)::float AS total_won, COUNT(*)::int AS settled_games FROM platform_treasury`),
      db.query(`SELECT COALESCE(SUM(amount), 0)::float AS total_deposits FROM transactions WHERE tx_type = 'deposit' AND status = 'completed'`),
      db.query(`SELECT COALESCE(SUM(amount), 0)::float AS total_withdrawals FROM withdrawal_requests WHERE status = 'approved'`),
      db.query(`SELECT COALESCE(SUM(amount), 0)::float AS pending_withdrawals, COUNT(*)::int AS pending_count FROM withdrawal_requests WHERE status = 'pending'`),
      db.query(`SELECT COALESCE(SUM(balance), 0)::float AS real_balances FROM wallets WHERE mode = 'real'`),
      db.query(`SELECT COALESCE(SUM(balance), 0)::float AS referral_balances FROM wallets WHERE mode = 'referral'`),
      db.query(`SELECT COALESCE(SUM(commission_amount), 0)::float AS total_referral_commissions FROM referral_commissions WHERE status = 'credited'`)
    ]);

    const grossFees = parseFloat(treasury.rows[0]?.gross_fees || 0);
    const totalReferralCommissions = parseFloat(refComm.rows[0]?.total_referral_commissions || 0);
    const netProfit = parseFloat((grossFees - totalReferralCommissions).toFixed(2));
    const realBalances = parseFloat(balances.rows[0]?.real_balances || 0);
    const referralBalances = parseFloat(refBalances.rows[0]?.referral_balances || 0);
    const totalPlayerBalances = parseFloat((realBalances + referralBalances).toFixed(2));

    res.json({
      gross_platform_fees: grossFees,
      total_referral_commissions: totalReferralCommissions,
      platform_profit: netProfit,
      total_wagered: parseFloat(treasury.rows[0]?.total_wagered || 0),
      total_won: parseFloat(treasury.rows[0]?.total_won || 0),
      settled_games: treasury.rows[0]?.settled_games || 0,
      total_deposits: parseFloat(deposits.rows[0]?.total_deposits || 0),
      total_withdrawals: parseFloat(withdrawals.rows[0]?.total_withdrawals || 0),
      pending_withdrawals: parseFloat(pendingWdr.rows[0]?.pending_withdrawals || 0),
      pending_withdrawals_count: pendingWdr.rows[0]?.pending_count || 0,
      real_player_balances: realBalances,
      referral_player_balances: referralBalances,
      total_player_balances: totalPlayerBalances
    });
  } catch (err) {
    console.error('Profit summary error:', err);
    res.status(500).json({ error: 'Failed to fetch profit summary' });
  }
});

router.get('/profit/chart', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const rawPeriod = req.query.period === undefined ? '30d' : String(req.query.period).trim().toLowerCase();
    const days = ALLOWED_CHART_PERIODS[rawPeriod];
    if (!days) {
      return res.status(400).json({ error: 'Invalid chart period' });
    }
    const result = await db.query(`
      SELECT
        DATE_TRUNC('day', collected_at)::DATE AS date,
        SUM(tax_collected) AS profit,
        SUM(gross_pool) AS gross,
        COUNT(*) AS games
      FROM platform_treasury
      WHERE collected_at >= NOW() - ($1 || ' days')::INTERVAL
      GROUP BY DATE_TRUNC('day', collected_at)
      ORDER BY date
    `, [days]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch profit chart' });
  }
});

// ── Prize / Platform Settings ─────────────────────────────────────────────────

router.get('/prize-settings', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const quotas = await db.query(`SELECT * FROM seat_quotas ORDER BY tier_index`);
    res.json({
      platformFeePct: 15,
      prizePct: 85,
      quotas: quotas.rows,
      note: 'Platform fee is 15% of gross pool. Prize is 85% of gross pool.'
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch prize settings' });
  }
});

// ── Reports ───────────────────────────────────────────────────────────────────

router.get('/reports/players', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;
    const dr = validateDateRange(dateFrom, dateTo);
    if (!dr.ok) return res.status(400).json({ error: dr.error });

    let whereClause = `WHERE u.role = 'player'`;
    const params = [];
    if (dateFrom) { params.push(String(dateFrom)); whereClause += ` AND u.created_at >= $${params.length}::DATE`; }
    if (dateTo) { params.push(String(dateTo)); whereClause += ` AND u.created_at < ($${params.length}::DATE + INTERVAL '1 day')`; }

    const result = await db.query(`
      SELECT
        u.id, u.display_name, u.phone_number, u.is_active, u.created_at, u.last_login_at,
        COALESCE(w.balance, 0) AS balance,
        COALESCE(w.total_deposited, 0) AS total_deposited,
        COALESCE(w.total_withdrawn, 0) AS total_withdrawn,
        COALESCE(w.total_wagered, 0) AS total_wagered,
        COALESCE(w.total_won, 0) AS total_won,
        COUNT(DISTINCT t.room_id) AS games_played,
        COUNT(t.id) FILTER (WHERE t.is_winner = TRUE) AS wins
      FROM users u
      LEFT JOIN wallets w ON w.user_id = u.id AND w.mode = 'real'
      LEFT JOIN tickets t ON t.user_id = u.id
      ${whereClause}
      GROUP BY u.id, w.balance, w.total_deposited, w.total_withdrawn, w.total_wagered, w.total_won
      ORDER BY u.created_at DESC
      LIMIT 2000
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate player report' });
  }
});

router.get('/reports/games', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { dateFrom, dateTo, tier, status } = req.query;
    const dr = validateDateRange(dateFrom, dateTo);
    if (!dr.ok) return res.status(400).json({ error: dr.error });
    if (tier && !ALLOWED_TIERS.has(String(tier))) {
      return res.status(400).json({ error: 'Invalid tier filter' });
    }
    if (status && !ALLOWED_ROOM_STATUSES.has(String(status))) {
      return res.status(400).json({ error: 'Invalid room status filter' });
    }

    let whereClause = 'WHERE 1=1';
    const params = [];
    if (dateFrom) { params.push(String(dateFrom)); whereClause += ` AND r.started_at >= $${params.length}::DATE`; }
    if (dateTo) { params.push(String(dateTo)); whereClause += ` AND r.started_at < ($${params.length}::DATE + INTERVAL '1 day')`; }
    if (tier) { params.push(String(tier)); whereClause += ` AND r.tier = $${params.length}`; }
    if (status) { params.push(String(status)); whereClause += ` AND r.status = $${params.length}`; }

    const result = await db.query(`
      SELECT r.room_number, r.tier, r.target_jackpot, r.group_size, r.ticket_price, r.filled_seats,
        r.status, r.gross_pool, r.platform_fee, r.net_winner_payout, r.started_at, r.settled_at,
        u.display_name AS winner_name
      FROM rooms r
      LEFT JOIN users u ON u.id = r.winner_user_id
      ${whereClause}
      ORDER BY r.started_at DESC
      LIMIT 2000
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate game report' });
  }
});

router.get('/reports/transactions', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { dateFrom, dateTo, type } = req.query;
    const dr = validateDateRange(dateFrom, dateTo);
    if (!dr.ok) return res.status(400).json({ error: dr.error });
    if (type && !ALLOWED_TX_TYPES.has(String(type))) {
      return res.status(400).json({ error: 'Invalid transaction type filter' });
    }

    let whereClause = 'WHERE 1=1';
    const params = [];
    if (dateFrom) { params.push(String(dateFrom)); whereClause += ` AND t.created_at >= $${params.length}::DATE`; }
    if (dateTo) { params.push(String(dateTo)); whereClause += ` AND t.created_at < ($${params.length}::DATE + INTERVAL '1 day')`; }
    if (type) { params.push(String(type)); whereClause += ` AND t.tx_type = $${params.length}`; }

    const result = await db.query(`
      SELECT t.id, t.tx_type, t.amount, t.direction, t.running_balance, t.status, t.reference_note, t.created_at,
        u.display_name AS player_name, u.phone_number, w.mode
      FROM transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN users u ON u.id = w.user_id
      ${whereClause}
      ORDER BY t.created_at DESC
      LIMIT 2000
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate transaction report' });
  }
});

router.get('/reports/profit', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;
    const dr = validateDateRange(dateFrom, dateTo);
    if (!dr.ok) return res.status(400).json({ error: dr.error });

    let whereClause = 'WHERE 1=1';
    const params = [];
    if (dateFrom) { params.push(String(dateFrom)); whereClause += ` AND pt.collected_at >= $${params.length}::DATE`; }
    if (dateTo) { params.push(String(dateTo)); whereClause += ` AND pt.collected_at < ($${params.length}::DATE + INTERVAL '1 day')`; }

    const result = await db.query(`
      SELECT r.room_number, r.tier, pt.gross_pool, pt.tax_rate, pt.tax_collected AS profit,
        pt.net_paid_out, u.display_name AS winner_name, pt.collected_at
      FROM platform_treasury pt
      JOIN rooms r ON r.id = pt.room_id
      LEFT JOIN users u ON u.id = pt.winner_user_id
      ${whereClause}
      ORDER BY pt.collected_at DESC
      LIMIT 2000
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate profit report' });
  }
});

// ── Platform Settings ─────────────────────────────────────────────────────────

router.get('/settings', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const quotas = await db.query(`SELECT * FROM seat_quotas ORDER BY tier_index`);
    const tiers = await db.query(`SELECT tier, COUNT(*) AS jackpot_options FROM tier_config GROUP BY tier ORDER BY tier`);
    const sysConfig = await db.query(`SELECT * FROM system_config`);
    const configMap = sysConfig.rows.reduce((acc, row) => ({ ...acc, [row.config_key]: row.config_value }), {});
    const platformFee = parseFloat(configMap.PLATFORM_FEE_RATE || '0.15');
    const referralCommissionRate = parseFloat(configMap.REFERRAL_COMMISSION_RATE || '0.01');
    const rawKey = configMap.VERIFY_ET_API_KEY || '';
    const maskedKey = rawKey ? `${'•'.repeat(Math.min(12, Math.max(4, rawKey.length - 4)))}${rawKey.slice(-4)}` : '';

    res.json({
      quotas: quotas.rows,
      tiers: tiers.rows,
      platformFee: platformFee,
      prizePct: 1 - platformFee,
      referralCommissionRate: referralCommissionRate,
      referralCommissionRatePercent: Math.round(referralCommissionRate * 1000) / 10,
      minWithdrawalAmount: parseFloat(configMap.MIN_WITHDRAWAL_AMOUNT || '500'),
      maxWithdrawalAmount: parseFloat(configMap.MAX_WITHDRAWAL_AMOUNT || '50000'),
      telebirrPhone: configMap.TELEBIRR_PHONE || '',
      telebirrName: configMap.TELEBIRR_NAME || '',
      hasVerifyEtApiKey: Boolean(rawKey),
      verifyEtApiKeyMasked: maskedKey
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

router.get('/settings/audit-logs', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, admin_id, admin_username, action, target_type, target_ids,
              snapshot, ip_address, created_at
       FROM admin_audit_logs
       WHERE target_type IN ('settings', 'admin', 'wallet', 'player', 'game')
       ORDER BY created_at DESC
       LIMIT 50`
    );
    res.json({ logs: result.rows });
  } catch (err) {
    console.error('Settings audit log error:', err);
    res.status(500).json({ error: 'Failed to fetch security audit logs' });
  }
});

router.put('/settings', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const { telebirrPhone, telebirrName, verifyEtApiKey, platformFee, referralCommissionRate, minWithdrawalAmount, confirmPassword } = req.body || {};

    if (platformFee !== undefined) {
      const feeNum = Number(platformFee);
      if (!Number.isFinite(feeNum) || feeNum < 0 || feeNum > 1) {
        return res.status(400).json({ error: 'Platform fee must be between 0 and 1 (0% to 100%)' });
      }
    }
    if (referralCommissionRate !== undefined) {
      const rateNum = Number(referralCommissionRate);
      if (!Number.isFinite(rateNum) || rateNum < 0 || rateNum > 0.50) {
        return res.status(400).json({ error: 'Referral commission rate must be between 0% and 50% (0.00 to 0.50)' });
      }
    }
    if (minWithdrawalAmount !== undefined) {
      const minNum = Number(minWithdrawalAmount);
      if (!Number.isFinite(minNum) || minNum < 1 || minNum > 100000) {
        return res.status(400).json({ error: 'Minimum withdrawal amount must be between 1 and 100,000 ETB' });
      }
    }
    if (telebirrPhone !== undefined && String(telebirrPhone).trim().length > 30) {
      return res.status(400).json({ error: 'Telebirr phone number too long (max 30 chars)' });
    }
    if (telebirrName !== undefined && String(telebirrName).trim().length > 100) {
      return res.status(400).json({ error: 'Telebirr receiver name too long (max 100 chars)' });
    }
    if (verifyEtApiKey !== undefined && String(verifyEtApiKey).trim().length > 256) {
      return res.status(400).json({ error: 'API key too long (max 256 chars)' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const changedKeys = [];
    if (platformFee !== undefined) {
      await db.query('INSERT INTO system_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value', ['PLATFORM_FEE_RATE', String(Number(platformFee))]);
      changedKeys.push('PLATFORM_FEE_RATE');
    }
    if (referralCommissionRate !== undefined) {
      await referralManager.setCommissionRate(Number(referralCommissionRate));
      changedKeys.push('REFERRAL_COMMISSION_RATE');
    }
    if (minWithdrawalAmount !== undefined) {
      await db.query('INSERT INTO system_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value', ['MIN_WITHDRAWAL_AMOUNT', String(Number(minWithdrawalAmount))]);
      changedKeys.push('MIN_WITHDRAWAL_AMOUNT');
    }
    if (telebirrPhone !== undefined) {
      await db.query('INSERT INTO system_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value', ['TELEBIRR_PHONE', String(telebirrPhone).trim()]);
      changedKeys.push('TELEBIRR_PHONE');
    }
    if (telebirrName !== undefined) {
      await db.query('INSERT INTO system_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value', ['TELEBIRR_NAME', String(telebirrName).trim()]);
      changedKeys.push('TELEBIRR_NAME');
    }
    if (typeof verifyEtApiKey === 'string' && verifyEtApiKey.trim().length > 0 && !verifyEtApiKey.trim().startsWith('•')) {
      await db.query('INSERT INTO system_config (config_key, config_value) VALUES ($1, $2) ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value', ['VERIFY_ET_API_KEY', verifyEtApiKey.trim()]);
      changedKeys.push('VERIFY_ET_API_KEY_ROTATED');
    }

    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'update_settings',
      targetType: 'settings',
      targetIds: changedKeys,
      snapshot: [{
        changedKeys,
        platformFee: platformFee !== undefined ? Number(platformFee) : undefined,
        referralCommissionRate: referralCommissionRate !== undefined ? Number(referralCommissionRate) : undefined,
        minWithdrawalAmount: minWithdrawalAmount !== undefined ? Number(minWithdrawalAmount) : undefined
      }],
      req
    });

    res.json({ success: true });
  } catch (err) {
    console.error('Update settings error:', err);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

// ── Admin Users CRUD ──────────────────────────────────────────────────────────

router.get('/admins', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id, phone_number, display_name, role, is_active, created_at, last_login_at
      FROM users
      WHERE role = 'admin'
      ORDER BY created_at ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch admins' });
  }
});

router.post('/create-admin', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const displayName = sanitizeDisplayName(req.body?.displayName, 50);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const confirmPassword = req.body?.confirmPassword;

    if (!rawPhone || /[^\x20-\x7e]|[<>]/.test(rawPhone)) {
      return res.status(400).json({ error: 'Username / phone number must use valid ASCII characters' });
    }
    const phoneNumber = rawPhone;
    if (!displayName || !password)
      return res.status(400).json({ error: 'Username/phone, valid display name (2-50 chars), and password are required' });
    if (phoneNumber.length > 20)
      return res.status(400).json({ error: 'Username / phone number must be 20 characters or less' });
    if (password.trim().length < 6)
      return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const existing = await db.query(`SELECT id FROM users WHERE phone_number = $1`, [phoneNumber]);
    if (existing.rows.length > 0)
      return res.status(400).json({ error: 'Username or phone number is already registered' });

    const hash = await hashPassword(password);
    const result = await db.query(`
      INSERT INTO users (phone_number, display_name, password_hash, role)
      VALUES ($1, $2, $3, 'admin') RETURNING id, display_name, phone_number, role, is_active, created_at, last_login_at
    `, [phoneNumber, displayName, hash]);

    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'create_admin',
      targetType: 'admin',
      targetIds: [result.rows[0].id],
      snapshot: [{ id: result.rows[0].id, phone_number: phoneNumber, display_name: displayName }],
      req
    });

    res.json({ success: true, admin: result.rows[0] });
  } catch (err) {
    console.error('Create admin error:', err);
    res.status(500).json({ error: 'Failed to create administrator' });
  }
});

router.put('/admins/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const targetId = req.params.id;
    const rawPhone = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';
    const displayName = sanitizeDisplayName(req.body?.displayName, 50);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const hasIsActive = typeof req.body?.isActive === 'boolean';
    const isActive = req.body?.isActive;
    const confirmPassword = req.body?.confirmPassword;

    const existingAdmin = await db.query(
      `SELECT id, phone_number, display_name, is_active FROM users WHERE id = $1 AND role = 'admin'`,
      [targetId]
    );
    if (existingAdmin.rows.length === 0) {
      return res.status(404).json({ error: 'Administrator account not found.' });
    }

    if (!rawPhone || /[^\x20-\x7e]|[<>]/.test(rawPhone)) {
      return res.status(400).json({ error: 'Username / phone number must use valid ASCII characters.' });
    }
    const phoneNumber = rawPhone;
    if (!displayName) {
      return res.status(400).json({ error: 'Display name must be 2-50 valid characters.' });
    }
    if (phoneNumber.length > 20) {
      return res.status(400).json({ error: 'Username / phone number must be 20 characters or less.' });
    }
    if (password.length > 0 && password.trim().length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const dupCheck = await db.query(
      `SELECT id FROM users WHERE phone_number = $1 AND id <> $2`,
      [phoneNumber, targetId]
    );
    if (dupCheck.rows.length > 0) {
      return res.status(400).json({ error: 'Username or phone number is already in use by another account.' });
    }

    if (hasIsActive && isActive === false) {
      if (req.admin && req.admin.id === targetId) {
        return res.status(400).json({ error: 'You cannot deactivate your own admin account.' });
      }
      const activeOthers = await db.query(
        `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1`,
        [targetId]
      );
      if (parseInt(activeOthers.rows[0].cnt, 10) < 1) {
        return res.status(400).json({ error: 'Cannot deactivate the last remaining active administrator.' });
      }
    }

    const setClauses = ['phone_number = $1', 'display_name = $2', 'updated_at = NOW()'];
    const values = [phoneNumber, displayName];

    if (password.length > 0) {
      const hash = await hashPassword(password);
      values.push(hash);
      setClauses.push(`password_hash = $${values.length}`);
    }
    if (hasIsActive) {
      values.push(isActive);
      setClauses.push(`is_active = $${values.length}`);
    }

    values.push(targetId);
    const updated = await db.query(
      `UPDATE users SET ${setClauses.join(', ')}
       WHERE id = $${values.length} AND role = 'admin'
       RETURNING id, phone_number, display_name, role, is_active, created_at, last_login_at`,
      values
    );

    const updatedAdmin = updated.rows[0];
    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'update_admin',
      targetType: 'admin',
      targetIds: [targetId],
      snapshot: [{ id: targetId, phone_number: phoneNumber, display_name: displayName, is_active: updatedAdmin.is_active, passwordChanged: password.length > 0 }],
      req
    });

    const responsePayload = { success: true, admin: updatedAdmin };
    if (req.admin && req.admin.id === targetId) {
      responsePayload.token = generateToken({
        id: updatedAdmin.id,
        role: updatedAdmin.role,
        email: updatedAdmin.phone_number
      });
    }

    res.json(responsePayload);
  } catch (err) {
    console.error('Update admin error:', err);
    res.status(500).json({ error: 'Failed to update administrator' });
  }
});

router.delete('/admins/:id', adminMiddleware, adminPrivilegedLimiter, async (req, res) => {
  try {
    const targetId = req.params.id;
    if (req.admin && req.admin.id === targetId) {
      return res.status(400).json({ error: 'You cannot delete your own admin account.' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, req.body?.confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    const countRes = await db.query(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'`);
    if (parseInt(countRes.rows[0].cnt, 10) <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last remaining administrator account.' });
    }

    const delRes = await db.query(`DELETE FROM users WHERE id = $1 AND role = 'admin' RETURNING id, display_name, phone_number`, [targetId]);
    if (delRes.rowCount === 0) {
      return res.status(404).json({ error: 'Admin user not found.' });
    }

    await recordAdminAudit(db, {
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'delete_admin',
      targetType: 'admin',
      targetIds: [targetId],
      snapshot: delRes.rows,
      req
    });

    res.json({ success: true, message: `Admin ${delRes.rows[0].display_name} deleted successfully.` });
  } catch (err) {
    console.error('Delete admin error:', err);
    res.status(500).json({ error: 'Failed to delete admin account' });
  }
});

// ── Withdrawals ──────────────────────────────────────────────────────────────

router.get('/withdrawals', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const { status, search, limit = 200, walletType } = req.query;

    if (status && status !== 'all' && !ALLOWED_WITHDRAWAL_STATUSES.has(String(status))) {
      return res.status(400).json({ error: 'Invalid withdrawal status filter' });
    }
    if (walletType && walletType !== 'all' && !['real', 'referral'].includes(String(walletType).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid wallet type filter' });
    }

    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 200));
    const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';

    let query = `
      SELECT 
        w.*, 
        COALESCE(u.display_name, 'Unknown Player') AS user_name,
        u.phone_number AS user_phone,
        COALESCE(wal.balance, 0) AS user_balance,
        adm.display_name AS admin_name
      FROM withdrawal_requests w 
      LEFT JOIN users u ON w.user_id = u.id 
      LEFT JOIN wallets wal ON wal.user_id = w.user_id AND wal.mode = (CASE WHEN w.wallet_type = 'referral' THEN 'referral'::account_mode ELSE 'real'::account_mode END)
      LEFT JOIN users adm ON w.admin_id = adm.id
    `;
    const params = [];
    const conditions = [];

    if (status && status !== 'all') {
      params.push(String(status));
      conditions.push(`w.status = $${params.length}`);
    }

    if (walletType && walletType !== 'all') {
      params.push(String(walletType).toLowerCase());
      conditions.push(`COALESCE(w.wallet_type, 'real') = $${params.length}`);
    }

    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      conditions.push(`(u.display_name ILIKE $${params.length} OR u.phone_number ILIKE $${params.length} OR w.phone_number ILIKE $${params.length} OR COALESCE(w.account_holder_name, '') ILIKE $${params.length} OR COALESCE(w.notes, '') ILIKE $${params.length} OR CAST(w.id AS TEXT) ILIKE $${params.length})`);
    }

    if (conditions.length > 0) {
      query += ` WHERE ` + conditions.join(' AND ');
    }

    params.push(safeLimit);
    query += ` ORDER BY w.created_at DESC LIMIT $${params.length}`;

    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch withdrawals error:', err);
    res.status(500).json({ error: 'Failed to fetch withdrawals' });
  }
});

// Forensic Security Audit Log for Withdrawal Operations
router.get('/withdrawals/audit-logs', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, admin_id, admin_username, action, target_type, target_ids,
              snapshot, ip_address, created_at
       FROM admin_audit_logs
       WHERE target_type = 'withdrawal'
       ORDER BY created_at DESC
       LIMIT 50`
    );
    res.json({ logs: result.rows });
  } catch (err) {
    console.error('Withdrawal audit log error:', err);
    res.status(500).json({ error: 'Failed to fetch withdrawal security audit logs' });
  }
});

// Single update (Approve / Reject) with password confirmation, concurrency protection & audit log
router.put('/withdrawals/:id', adminMiddleware, withdrawalMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { id } = req.params;
    const { status, notes = '', confirmPassword } = req.body || {};

    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be approved or rejected.' });
    }

    // Sanitize notes to prevent stored XSS via admin notes field
    if (typeof notes === 'string' && notes.length > 500) {
      return res.status(400).json({ error: 'Notes must be 500 characters or less' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');

    // Row-level lock on the request to prevent race conditions & double processing
    const requestRes = await client.query(
      `SELECT * FROM withdrawal_requests WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (requestRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Withdrawal request not found' });
    }
    const request = requestRes.rows[0];

    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Request already processed (Status: ${request.status})` });
    }

    const trimmedNotes = sanitizeText(notes, 500);
    await applyWithdrawalDecisions({
      client,
      items: [request],
      status,
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: status === 'approved' ? 'approve_withdrawal' : 'reject_withdrawal',
      trimmedNotes,
      req
    });

    await client.query('COMMIT');
    res.json({ success: true, status, id });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Update withdrawal error:', err);
    res.status(500).json({ error: 'Failed to update withdrawal request' });
  } finally {
    client.release();
  }
});

// Single Delete Withdrawal Request (requires password confirmation + immutable audit log)
router.delete('/withdrawals/:id', adminMiddleware, withdrawalMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { id } = req.params;
    const refundPending = req.query.refundPending === 'true' || req.body?.refundPending === true;

    const pwCheck = await verifyAdminActionPassword(req.admin.id, req.body?.confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');
    const delResult = await deleteWithdrawalsWithAudit({
      client,
      ids: [id],
      refundPending,
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'delete_withdrawal',
      req
    });

    if (!delResult.ok) {
      await client.query('ROLLBACK');
      return res.status(delResult.status).json({ error: delResult.error });
    }

    await client.query('COMMIT');
    res.json({ success: true, message: 'Withdrawal request deleted and logged', id: delResult.deletedIds[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Delete withdrawal error:', err);
    res.status(500).json({ error: 'Failed to delete withdrawal request' });
  } finally {
    client.release();
  }
});

// Bulk Delete Withdrawal Requests (requires password confirmation + bounded batch + immutable audit log)
router.post('/withdrawals/bulk-delete', adminMiddleware, withdrawalMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { ids, refundPending = false, confirmPassword } = req.body || {};

    const idCheck = validateUuidArray(ids, 'withdrawal request IDs');
    if (!idCheck.ok) {
      return res.status(400).json({ error: idCheck.error });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');
    const delResult = await deleteWithdrawalsWithAudit({
      client,
      ids: idCheck.uniqueIds,
      refundPending,
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: 'bulk_delete_withdrawals',
      req
    });

    if (!delResult.ok) {
      await client.query('ROLLBACK');
      return res.status(delResult.status).json({ error: delResult.error });
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      deletedCount: delResult.deletedIds.length,
      refundedCount: delResult.refundedCount,
      deletedIds: delResult.deletedIds
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Bulk delete withdrawals error:', err);
    res.status(500).json({ error: 'Failed to perform bulk delete' });
  } finally {
    client.release();
  }
});

// Bulk Update / Batch Process (requires password confirmation + bounded batch + immutable audit log)
router.post('/withdrawals/bulk-update', adminMiddleware, withdrawalMutationLimiter, async (req, res) => {
  const client = await db.getClient();
  try {
    const { ids, status, notes = '', confirmPassword } = req.body || {};

    const idCheck = validateUuidArray(ids, 'withdrawal request IDs');
    if (!idCheck.ok) {
      return res.status(400).json({ error: idCheck.error });
    }

    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    // Sanitize notes
    if (typeof notes === 'string' && notes.length > 500) {
      return res.status(400).json({ error: 'Notes must be 500 characters or less' });
    }

    const pwCheck = await verifyAdminActionPassword(req.admin.id, confirmPassword);
    if (!pwCheck.ok) {
      return res.status(pwCheck.status).json({ error: pwCheck.error });
    }

    await client.query('BEGIN');

    // Fetch and lock pending requests
    const fetchRes = await client.query(
      `SELECT * FROM withdrawal_requests WHERE id = ANY($1::uuid[]) AND status = 'pending' FOR UPDATE`,
      [idCheck.uniqueIds]
    );

    if (fetchRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No pending withdrawal requests found among selected IDs.' });
    }

    const trimmedNotes = sanitizeText(notes, 500);
    const processedIds = await applyWithdrawalDecisions({
      client,
      items: fetchRes.rows,
      status,
      adminId: req.admin.id,
      adminUsername: pwCheck.adminName,
      action: status === 'approved' ? 'bulk_approve_withdrawals' : 'bulk_reject_withdrawals',
      trimmedNotes,
      req
    });

    await client.query('COMMIT');

    res.json({
      success: true,
      status,
      processedCount: processedIds.length,
      processedIds
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('Bulk update withdrawals error:', err);
    res.status(500).json({ error: 'Failed to perform bulk update' });
  } finally {
    client.release();
  }
});


// ── Referral Commission Management ──────────────────────────────────────────

router.get('/referrals/stats', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const stats = await referralManager.getAdminStats();
    res.json(stats);
  } catch (err) {
    console.error('Admin referral stats error:', err);
    res.status(500).json({ error: 'Failed to fetch referral statistics' });
  }
});

router.get('/referrals/commissions', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const data = await referralManager.getAdminCommissions(req.query);
    res.json(data);
  } catch (err) {
    console.error('Admin referral commissions error:', err);
    res.status(500).json({ error: 'Failed to fetch referral commissions' });
  }
});

router.get('/referrals/top-referrers', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 10;
    const top = await referralManager.getAdminTopReferrers(limit);
    res.json({ referrers: top, top });
  } catch (err) {
    console.error('Admin top referrers error:', err);
    res.status(500).json({ error: 'Failed to fetch top referrers' });
  }
});

router.get('/referrals/relationships', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const data = await referralManager.getAdminRelationships(req.query);
    res.json(data);
  } catch (err) {
    console.error('Admin referral relationships error:', err);
    res.status(500).json({ error: 'Failed to fetch referral relationships' });
  }
});

router.get('/reports/referrals', adminMiddleware, adminReadLimiter, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        rc.id,
        rc.created_at,
        rc.status,
        ref.display_name AS referrer_name,
        ref.phone_number AS referrer_phone,
        u.display_name AS referred_player_name,
        u.phone_number AS referred_player_phone,
        r.room_number,
        r.tier,
        rc.winning_amount,
        rc.commission_rate,
        rc.commission_amount,
        rc.idempotency_key
      FROM referral_commissions rc
      JOIN users ref ON ref.id = rc.referrer_id
      JOIN users u ON u.id = rc.referred_user_id
      LEFT JOIN rooms r ON r.id = rc.room_id
      ORDER BY rc.created_at DESC
      LIMIT 2000
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Referral report error:', err);
    res.status(500).json({ error: 'Failed to generate referral report' });
  }
});

module.exports = router;

