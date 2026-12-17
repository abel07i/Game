const https = require('https');
const crypto = require('crypto');
const db = require('./db');
const { sanitizePhone, getEthiopianPhoneVariants } = require('./security');

const BOT_USERNAME = 'fasterekub_bot';
const CONTACT_BTN_TEXT = '📱 Share Phone Number / ስልኬን አጋራ';
const RESET_CODE_BTN_TEXT = '🔐 Get Reset Code / ኮድ አግኝ';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

class TelegramBotService {
  constructor() {
    this.running = false;
    this.offset = 0;
    this.pollTimer = null;
    this.botUsername = BOT_USERNAME;
    this.backoffMs = 2000;
  }

  getToken() {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token || token === 'YOUR_BOT_TOKEN_HERE' || token === 'your_telegram_bot_token') {
      return null;
    }
    return token.trim();
  }

  apiRequest(method, body = null, timeoutMs = 35000) {
    const token = this.getToken();
    if (!token) {
      return Promise.resolve({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured' });
    }

    const payload = body ? JSON.stringify(body) : null;
    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${token}/${method}`,
      method: payload ? 'POST' : 'GET',
      timeout: timeoutMs,
      headers: payload
        ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        : {}
    };

    return new Promise((resolve) => {
      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve({ statusCode: res.statusCode, ...parsed });
          } catch {
            resolve({ ok: false, statusCode: res.statusCode, description: 'Invalid JSON response from Telegram API' });
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, description: 'Telegram API request timed out' });
      });

      req.on('error', (err) => {
        resolve({ ok: false, description: err.message });
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  async sendMessage(chatId, htmlText, extra = {}) {
    const res = await this.apiRequest('sendMessage', {
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      ...extra
    }, 15000);

    if (res.ok) {
      return { success: true };
    }

    const desc = String(res.description || '');
    if (desc.includes('bot was blocked')) {
      return { success: false, error: `You have blocked @${this.botUsername}. Please unblock it and try again.` };
    }
    if (desc.includes('chat not found') || desc.includes('user not found') || desc.includes('bot can\'t initiate conversation')) {
      return {
        success: false,
        needsStart: true,
        error: `Please open Telegram and start a chat with @${this.botUsername} first, then try again.`
      };
    }
    return { success: false, error: desc || 'Failed to send Telegram message' };
  }

  async sendResetCodeToChat(chatId, code) {
    const html =
      `🔐 <b>Fast Ekub Password Reset</b>\n\n` +
      `Your 6-digit verification code is: <code>${escapeHtml(code)}</code>\n\n` +
      `⏱️ Expires in <b>10 minutes</b>.\n` +
      `⚠️ Never share this code with anyone.\n` +
      `<i>If you didn't request this, you can safely ignore this message.</i>`;

    return this.sendMessage(chatId, html);
  }

  async issueResetCodeForUser(userId, chatId) {
    const recentCode = await db.query(
      `SELECT created_at FROM password_reset_codes
       WHERE user_id = $1 AND created_at > NOW() - INTERVAL '60 seconds'
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    if (recentCode.rowCount > 0) {
      await this.sendMessage(
        chatId,
        `⏳ Please wait <b>60 seconds</b> before requesting another verification code.`
      );
      return;
    }

    await db.query('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1 AND used = FALSE', [userId]);

    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.query(
      'INSERT INTO password_reset_codes (user_id, code, expires_at) VALUES ($1, $2, $3)',
      [userId, code, expiresAt]
    );

    await this.sendResetCodeToChat(chatId, code);
  }

  async promptShareContact(chatId, customIntro = null) {
    const intro = customIntro ||
      `👋 <b>Welcome to Fast Ekub (@${this.botUsername})!</b>\n\n` +
      `To receive Password Reset codes, tap the button below to verify your Ethiopian phone number.\n\n` +
      `የይለፍ ቃል መልሶ ማግኛ ኮድ ለመቀበል ከታች ያለውን <b>"📱 Share Phone Number"</b> ቁልፍ ተጭነው ስልክ ቁጥርዎን ያረጋግጡ።`;

    await this.sendMessage(chatId, intro, {
      reply_markup: {
        keyboard: [[{ text: CONTACT_BTN_TEXT, request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
  }

  async handleContactShare(msg) {
    const chatId = msg.chat.id;
    const fromId = msg.from?.id ? String(msg.from.id) : null;
    const contact = msg.contact;

    // Security check: only accept the user's OWN Telegram-verified phone contact
    if (!fromId || !contact?.user_id || String(contact.user_id) !== fromId) {
      await this.sendMessage(
        chatId,
        `⚠️ For your security, please tap the <b>"${CONTACT_BTN_TEXT}"</b> button directly from your own Telegram account (do not forward another contact).`
      );
      return;
    }

    const normalizedPhone = sanitizePhone(String(contact.phone_number || ''));
    if (!normalizedPhone) {
      await this.sendMessage(
        chatId,
        `❌ Only Ethiopian mobile numbers (<b>Ethio Telecom 09...</b> or <b>Safaricom 07...</b>) are supported.`
      );
      return;
    }

    const variants = getEthiopianPhoneVariants(normalizedPhone);
    const userRes = await db.query(
      `SELECT id, display_name, phone_number, telegram_id, is_active FROM users WHERE phone_number = ANY($1) LIMIT 1`,
      [variants]
    );

    if (userRes.rowCount === 0) {
      await this.sendMessage(
        chatId,
        `⚠️ No registered Fast Ekub account was found for <code>${escapeHtml(normalizedPhone)}</code>.\n\n` +
        `Please register on the website with this phone number first, then tap /start again.`
      );
      return;
    }

    const targetUser = userRes.rows[0];
    if (targetUser.is_active === false) {
      await this.sendMessage(chatId, `🚫 This account is currently suspended. Please contact support.`);
      return;
    }

    // Check if another active user has this telegram_id
    const conflictRes = await db.query(
      `SELECT id, phone_number FROM users WHERE telegram_id = $1 AND id <> $2 LIMIT 1`,
      [fromId, targetUser.id]
    );
    if (conflictRes.rowCount > 0) {
      await this.sendMessage(
        chatId,
        `⚠️ This Telegram account is already linked to another phone number (<code>${escapeHtml(conflictRes.rows[0].phone_number)}</code>).`
      );
      return;
    }

    await db.query(
      `UPDATE users SET telegram_id = $1, updated_at = NOW() WHERE id = $2`,
      [fromId, targetUser.id]
    );

    await this.sendMessage(
      chatId,
      `✅ <b>Telegram Linked Successfully!</b>\n\n` +
      `Account: <b>${escapeHtml(targetUser.display_name || 'Player')}</b>\n` +
      `Phone: <code>${escapeHtml(normalizedPhone)}</code>\n\n` +
      `You can now return to the website and click <b>Send Verification Code</b>, or tap <b>"${RESET_CODE_BTN_TEXT}"</b> below to get a password reset code right now!`,
      {
        reply_markup: {
          keyboard: [[{ text: RESET_CODE_BTN_TEXT }]],
          resize_keyboard: true
        }
      }
    );
  }

  async handleMessage(msg) {
    if (!msg || !msg.chat || msg.chat.type !== 'private') return;

    const chatId = msg.chat.id;
    const fromId = msg.from?.id ? String(msg.from.id) : null;
    if (!fromId) return;

    if (msg.contact) {
      await this.handleContactShare(msg);
      return;
    }

    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const lower = text.toLowerCase();

    if (lower.startsWith('/start')) {
      const existing = await db.query(
        `SELECT id, display_name, phone_number, is_active FROM users WHERE telegram_id = $1 LIMIT 1`,
        [fromId]
      );

      if (existing.rowCount > 0) {
        const u = existing.rows[0];
        if (u.is_active === false) {
          await this.sendMessage(chatId, `🚫 Your account is currently suspended.`);
          return;
        }
        await this.sendMessage(
          chatId,
          `👋 Welcome back, <b>${escapeHtml(u.display_name || 'Player')}</b>!\n\n` +
          `Your Telegram is linked to <code>${escapeHtml(u.phone_number)}</code>.\n\n` +
          `Tap <b>"${RESET_CODE_BTN_TEXT}"</b> below (or return to the website) to receive your 6-digit password reset code.`,
          {
            reply_markup: {
              keyboard: [
                [{ text: RESET_CODE_BTN_TEXT }],
                [{ text: CONTACT_BTN_TEXT, request_contact: true }]
              ],
              resize_keyboard: true
            }
          }
        );
      } else {
        await this.promptShareContact(chatId);
      }
      return;
    }

    if (lower.startsWith('/reset') || text === RESET_CODE_BTN_TEXT) {
      const existing = await db.query(
        `SELECT id, is_active FROM users WHERE telegram_id = $1 LIMIT 1`,
        [fromId]
      );

      if (existing.rowCount === 0) {
        await this.promptShareContact(
          chatId,
          `🔐 <b>Link Your Account First</b>\n\nTap <b>"${CONTACT_BTN_TEXT}"</b> below to verify your phone number before requesting a password reset code.`
        );
        return;
      }

      if (existing.rows[0].is_active === false) {
        await this.sendMessage(chatId, `🚫 Your account is suspended. Please contact support.`);
        return;
      }

      await this.issueResetCodeForUser(existing.rows[0].id, chatId);
      return;
    }

    // Any other message
    await this.sendMessage(
      chatId,
      `Use <code>/start</code> to link your phone number or <code>/reset</code> to receive a password reset verification code.`
    );
  }

  async pollOnce() {
    if (!this.running) return;
    try {
      const res = await this.apiRequest('getUpdates', {
        offset: this.offset,
        timeout: 25,
        allowed_updates: ['message']
      }, 32000);

      if (res.ok && Array.isArray(res.result)) {
        this.backoffMs = 2000;
        for (const update of res.result) {
          this.offset = update.update_id + 1;
          if (update.message) {
            await this.handleMessage(update.message).catch((err) => {
              console.error('Telegram bot message handler error:', err.message);
            });
          }
        }
      } else if (!res.ok) {
        if (res.error_code === 409) {
          // Another poller instance was running; back off cleanly
          this.backoffMs = Math.min(this.backoffMs * 2, 30000);
        } else {
          this.backoffMs = Math.min(this.backoffMs * 1.5, 15000);
        }
        if (this.running) {
          this.pollTimer = setTimeout(() => this.pollOnce(), this.backoffMs);
          return;
        }
      }
    } catch (err) {
      console.error('Telegram bot poll error:', err.message);
      this.backoffMs = Math.min(this.backoffMs * 1.5, 15000);
      if (this.running) {
        this.pollTimer = setTimeout(() => this.pollOnce(), this.backoffMs);
        return;
      }
    }

    if (this.running) {
      this.pollTimer = setImmediate(() => this.pollOnce());
    }
  }

  async start() {
    const token = this.getToken();
    if (!token) {
      console.log('ℹ️  Telegram bot polling skipped (TELEGRAM_BOT_TOKEN not configured).');
      return;
    }
    if (this.running) return;

    const me = await this.apiRequest('getMe', null, 10000);
    if (!me.ok) {
      console.warn('⚠️  Could not connect to Telegram bot:', me.description || me.error);
      return;
    }

    this.botUsername = me.result?.username || BOT_USERNAME;
    // Clear any stale webhook so getUpdates long-polling receives updates reliably
    await this.apiRequest('deleteWebhook', { drop_pending_updates: false }, 10000);

    this.running = true;
    console.log(`🤖 Telegram bot @${this.botUsername} polling started.`);
    this.pollOnce();
  }

  stop() {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      clearImmediate(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

module.exports = new TelegramBotService();
