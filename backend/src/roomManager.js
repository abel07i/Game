const db = require('./db');
const drawEngine = require('./drawEngine');

class RoomManager {
  constructor() {
    this.rooms = new Map();   // roomId -> room object (in-memory cache)
    this.io = null;
    this.syncInterval = null;
  }

  setIo(io) {
    this.io = io;
  }

  // ─── Startup: Ensure crypto draw columns exist & load live rooms ──────────
  async ensureCryptoDrawSchema() {
    await db.query(`
      ALTER TABLE rooms
        ADD COLUMN IF NOT EXISTS server_seed VARCHAR(128),
        ADD COLUMN IF NOT EXISTS server_seed_hash VARCHAR(128),
        ADD COLUMN IF NOT EXISTS client_seed VARCHAR(128),
        ADD COLUMN IF NOT EXISTS nonce INTEGER DEFAULT 1,
        ADD COLUMN IF NOT EXISTS draw_proof JSONB
    `);
  }

  // ─── Startup: Load only live rooms with active bets/draws from DB ─────────────
  async loadActiveRooms() {
    try {
      await this.ensureCryptoDrawSchema();
    } catch (e) {
      console.warn('Notice: Could not ensure crypto draw columns:', e.message);
    }

    try {
      // Clean up stale empty open rooms (0 tickets) from DB so DB stays lean
      await db.query(`
        DELETE FROM rooms 
        WHERE status = 'open' 
          AND id NOT IN (SELECT DISTINCT room_id FROM tickets WHERE is_refunded = FALSE)
      `);
    } catch (e) {
      console.warn('Notice: Could not clean empty open rooms:', e.message);
    }

    // Only load rooms that are drawing OR open with actual joined bets/tickets
    const res = await db.query(`
      SELECT r.*,
             rm.server_seed,
             rm.server_seed_hash,
             rm.nonce,
             COALESCE(
               json_agg(
                 json_build_object(
                   'seatNumber', t.seat_number,
                   'username', u.display_name,
                   'userId', t.user_id
                 )
                 ORDER BY t.seat_number ASC, t.id ASC
               ) FILTER (WHERE t.id IS NOT NULL), '[]'
             ) AS seats_json
      FROM vw_active_rooms r
      JOIN rooms rm ON rm.id = r.id
      LEFT JOIN tickets t ON t.room_id = r.id AND t.is_refunded = FALSE
      LEFT JOIN users u ON u.id = t.user_id
      WHERE r.status = 'drawing' OR (r.status = 'open' AND r.filled_seats > 0)
      GROUP BY r.id, r.room_number, r.tier, r.target_jackpot, r.group_size, r.ticket_price,
               r.filled_seats, r.seats_remaining, r.fill_percent, r.max_seats_per_player,
               r.status, r.started_at, r.seconds_remaining, rm.server_seed, rm.server_seed_hash, rm.nonce
    `);

    for (const r of res.rows) {
      const seats = Array.isArray(r.seats_json) ? r.seats_json : [];
      let serverSeed = r.server_seed || null;
      let serverSeedHash = r.server_seed_hash || null;
      const nonce = Number.isInteger(r.nonce) && r.nonce > 0 ? r.nonce : 1;

      if (!serverSeed || !serverSeedHash) {
        const commitment = drawEngine.createCommitment();
        serverSeed = commitment.serverSeed;
        serverSeedHash = commitment.serverSeedHash;
        await db.query(
          `UPDATE rooms SET server_seed = $1, server_seed_hash = $2, nonce = $3 WHERE id = $4`,
          [serverSeed, serverSeedHash, nonce, r.id]
        ).catch(() => {});
      }

      const roomObj = {
        id: r.id,
        roomNumber: r.room_number,
        tierCategory: r.tier,
        targetJackpot: parseFloat(r.target_jackpot),
        groupSize: r.group_size,
        ticketPrice: parseFloat(r.ticket_price),
        filledSeats: seats.length,
        roundDurationSeconds: 600,
        timeRemaining: Math.max(1, parseInt(r.seconds_remaining, 10) || 600),
        maxSeatsPerUser: r.max_seats_per_player,
        status: r.status,
        serverSeed,
        serverSeedHash,
        nonce,
        createdAt: r.started_at || r.created_at || new Date().toISOString(),
        seats: seats.map(s => ({
          seatNumber: s.seatNumber,
          username: s.username,
          userId: s.userId
        })),
        isProcessing: false
      };

      this.rooms.set(r.id, roomObj);
    }

    console.log(`🗂️  Loaded ${this.rooms.size} active rooms with players into memory cache.`);
    this.startTick();

    // Recover any rooms interrupted mid-draw on server restart
    for (const [id, r] of this.rooms.entries()) {
      if (r.status === 'drawing') {
        console.log(`🔄 Resuming interrupted draw for Game #${r.roomNumber}...`);
        setImmediate(() => this.resolveRoom(id, true));
      }
    }
  }

  // ─── 1-Second Timer Tick (60-Second Game Cycle) ───────────────────────────
  startTick() {
    if (this.syncInterval) clearInterval(this.syncInterval);
    this.syncInterval = setInterval(() => this.tickRooms(), 1000);
  }

  async tickRooms() {
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.status !== 'open' || room.filledSeats === 0) continue;

      room.timeRemaining -= 1;

      const uniquePlayers = new Set(room.seats.map(s => s.userId)).size;

      // Broadcast 1-second tick to all connected players
      if (this.io) {
        this.io.emit('room:time_tick', {
          roomId,
          roomNumber: room.roomNumber,
          timeRemaining: Math.max(0, room.timeRemaining),
          filledSeats: room.filledSeats,
          groupSize: room.groupSize,
          playerCount: uniquePlayers
        });
      }

      // Check if all spaces are filled or 10-minute wait timer has elapsed
      if (room.filledSeats >= room.groupSize) {
        if (uniquePlayers >= 2) {
          console.log(`⚡ All spaces filled for Game #${room.roomNumber} (${room.filledSeats}/${room.groupSize} seats). Starting game!`);
          this.startRoomGame(roomId, false, false);
        } else {
          console.log(`⏳ Game #${room.roomNumber} all seats filled but waiting for ≥2 distinct players.`);
        }
      } else if (room.timeRemaining <= 0) {
        if (uniquePlayers >= 2) {
          console.log(`⏱️ Wait timer elapsed for Game #${room.roomNumber} (${room.filledSeats}/${room.groupSize} seats, ${uniquePlayers} players). Auto-starting with joined players!`);
          this.startRoomGame(roomId, false, true);
        } else {
          // Only 1 player joined after 10 minutes: keep waiting for at least a 2nd player
          room.timeRemaining = 60;
          console.log(`⏳ Game #${room.roomNumber} waiting for a 2nd player (${room.filledSeats}/${room.groupSize} filled, ${uniquePlayers} player).`);
          if (this.io) {
            this.io.emit('room:waiting_for_players', {
              roomId,
              roomNumber: room.roomNumber,
              filledSeats: room.filledSeats,
              groupSize: room.groupSize,
              currentPlayers: uniquePlayers,
              requiredSeats: room.groupSize
            });
            this.io.emit('room:state_update', this.getRoomSummaries());
          }
        }
      }
    }
  }

  // ─── Create a new game room (New Game Cycle with unique Game ID) ───────────
  async createRoom(tierCategory, targetJackpot, groupSize, maxSeatsPerPlayer = null, roundDurationSeconds = 600, customTicketPrice = null) {
    const ticketPrice = customTicketPrice ? parseFloat(customTicketPrice) : parseFloat((targetJackpot / groupSize).toFixed(2));
    const waitSeconds = parseInt(roundDurationSeconds, 10) || 600;
    const { serverSeed, serverSeedHash } = drawEngine.createCommitment();
    const nonce = 1;

    const res = await db.query(`
      INSERT INTO rooms (tier, target_jackpot, group_size, ticket_price, max_seats_per_player, round_duration_seconds, server_seed, server_seed_hash, nonce)
      VALUES ($1, $2, $3, $4, COALESCE($5, (SELECT max_seats_per_user FROM seat_quotas WHERE group_size = $3 LIMIT 1), 2), $6, $7, $8, $9)
      RETURNING *
    `, [tierCategory, targetJackpot, groupSize, ticketPrice, maxSeatsPerPlayer, waitSeconds, serverSeed, serverSeedHash, nonce]);

    const r = res.rows[0];
    const roomObj = {
      id: r.id,
      roomNumber: r.room_number,
      tierCategory: r.tier,
      targetJackpot: parseFloat(r.target_jackpot),
      groupSize: r.group_size,
      ticketPrice: parseFloat(r.ticket_price),
      filledSeats: 0,
      roundDurationSeconds: waitSeconds,
      timeRemaining: waitSeconds,
      maxSeatsPerUser: r.max_seats_per_player,
      status: r.status,
      serverSeed,
      serverSeedHash,
      nonce,
      seats: [],
      createdAt: r.created_at || new Date().toISOString(),
      isProcessing: false
    };

    this.rooms.set(r.id, roomObj);

    if (this.io) {
      this.io.emit('room:state_update', this.getRoomSummaries());
    }

    return roomObj;
  }

  // ─── Update an open game room ─────────────────────────────────────────────
  async updateRoom(roomId, updates = {}) {
    const dbRes = await db.query('SELECT * FROM rooms WHERE id = $1', [roomId]);
    if (dbRes.rows.length === 0) throw new Error('Game room not found');
    const dbRoom = dbRes.rows[0];

    const room = this.rooms.get(roomId);
    const activeStatus = room ? room.status : dbRoom.status;
    if (activeStatus !== 'open') {
      throw new Error('Only open game rooms can be updated');
    }

    const fields = [];
    const values = [];

    if (updates.timeRemaining !== undefined && updates.timeRemaining !== '') {
      const secs = parseInt(updates.timeRemaining, 10);
      if (!Number.isInteger(secs) || secs < 5 || secs > 3600) {
        throw new Error('Countdown duration must be between 5 and 3600 seconds');
      }
      if (room) room.timeRemaining = secs;
      fields.push(`round_duration_seconds = $${fields.length + 1}`);
      values.push(secs);
    }

    const targetSize = room ? room.groupSize : dbRoom.group_size;

    if (updates.maxSeatsPerUser !== undefined && updates.maxSeatsPerUser !== '') {
      const quota = parseInt(updates.maxSeatsPerUser, 10);
      if (!Number.isInteger(quota) || quota < 1 || quota > targetSize) {
        throw new Error(`Max seats per player must be between 1 and ${targetSize}`);
      }
      if (room) room.maxSeatsPerUser = quota;
      fields.push(`max_seats_per_player = $${fields.length + 1}`);
      values.push(quota);
    }

    // Only allow updating pricing/jackpot if 0 seats are filled (checked against DB + memory)
    const currentFilled = Math.max(room ? room.filledSeats : 0, parseInt(dbRoom.filled_seats, 10) || 0);
    if (currentFilled === 0) {
      let nextJackpot = parseFloat(dbRoom.target_jackpot);
      let nextSize = parseInt(dbRoom.group_size, 10);
      let nextPrice = parseFloat(dbRoom.ticket_price);
      let pricingChanged = false;

      const hasJackpotUpdate = updates.targetJackpot !== undefined && updates.targetJackpot !== '';
      const hasSizeUpdate = updates.groupSize !== undefined && updates.groupSize !== '';
      const hasPriceUpdate = updates.ticketPrice !== undefined && updates.ticketPrice !== '';

      if (hasSizeUpdate) {
        const size = parseInt(updates.groupSize, 10);
        if (!Number.isInteger(size) || size < 2 || size > 500) {
          throw new Error('Group size must be between 2 and 500');
        }
        nextSize = size;
        pricingChanged = true;
      }

      if (hasJackpotUpdate) {
        const jackpot = parseFloat(updates.targetJackpot);
        if (!Number.isFinite(jackpot) || jackpot <= 0 || jackpot > 10000000) {
          throw new Error('Target jackpot must be greater than 0');
        }
        nextJackpot = jackpot;
        pricingChanged = true;
      }

      if (hasPriceUpdate) {
        const price = parseFloat(updates.ticketPrice);
        if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
          throw new Error('Ticket price must be greater than 0');
        }
        nextPrice = price;
        if (!hasJackpotUpdate) {
          nextJackpot = parseFloat((nextPrice * nextSize).toFixed(2));
        }
        pricingChanged = true;
      }

      if (pricingChanged) {
        if (hasJackpotUpdate || hasSizeUpdate) {
          nextPrice = parseFloat((nextJackpot / nextSize).toFixed(2));
        }
        if (room) {
          room.targetJackpot = nextJackpot;
          room.groupSize = nextSize;
          room.ticketPrice = nextPrice;
        }
        fields.push(`target_jackpot = $${fields.length + 1}`);
        values.push(nextJackpot);
        fields.push(`group_size = $${fields.length + 1}`);
        values.push(nextSize);
        fields.push(`ticket_price = $${fields.length + 1}`);
        values.push(nextPrice);
      }

      if (updates.tierCategory !== undefined && ['starter', 'bronze', 'silver', 'gold'].includes(updates.tierCategory)) {
        if (room) room.tierCategory = updates.tierCategory;
        fields.push(`tier = $${fields.length + 1}`);
        values.push(updates.tierCategory);
      }
    }

    if (fields.length > 0) {
      values.push(roomId);
      await db.query(`UPDATE rooms SET ${fields.join(', ')} WHERE id = $${values.length}`, values);
    }

    if (this.io) {
      this.io.emit('room:state_update', this.getRoomSummaries());
    }

    return room || { ...dbRoom, id: roomId, success: true };
  }

  // ─── Delete / Cancel a game room ──────────────────────────────────────────
  async deleteRoom(roomId) {
    const dbRes = await db.query('SELECT id, room_number, status FROM rooms WHERE id = $1', [roomId]);
    if (dbRes.rows.length === 0) {
      throw new Error('Game room not found');
    }
    const dbRoom = dbRes.rows[0];
    if (!['open', 'drawing'].includes(dbRoom.status)) {
      throw new Error(`Cannot delete or refund a game room in "${dbRoom.status}" status`);
    }

    const room = this.rooms.get(roomId);

    // Check if tickets were purchased
    const ticketCheck = await db.query('SELECT COUNT(*) FROM tickets WHERE room_id = $1 AND is_refunded = FALSE', [roomId]);
    const soldTickets = parseInt(ticketCheck.rows[0].count, 10);

    if (soldTickets > 0) {
      // Refund all players atomically
      await db.query('SELECT * FROM fn_refund_room($1)', [roomId]);
      await db.query(`UPDATE rooms SET status = 'refunded' WHERE id = $1`, [roomId]);

      // Automatically reverse any referral commissions if room was cancelled
      const referralManager = require('./referralManager');
      await referralManager.reverseCommissionsForRoom({
        client: db,
        roomId,
        roomNumber: room?.roomNumber || dbRoom.room_number || roomId,
        reason: 'Room cancelled & refunded by admin',
        io: this.io
      }).catch(err => console.error('Failed to reverse referral commissions on delete:', err));

      if (this.io) {
        this.io.emit('room:refunded', { roomId, reason: 'Room cancelled & refunded by admin' });
      }
    } else {
      // Safe to delete if no tickets were purchased
      await db.query('DELETE FROM rooms WHERE id = $1', [roomId]).catch(async () => {
        await db.query(`UPDATE rooms SET status = 'refunded' WHERE id = $1`, [roomId]);
      });
    }

    this.rooms.delete(roomId);

    if (this.io) {
      this.io.emit('room:state_update', this.getRoomSummaries());
    }

    return { success: true, roomNumber: dbRoom.room_number, refundedTickets: soldTickets };
  }

  // ─── Join a Room — Enforces limits & atomic seat allocation ────────────────
  async joinRoom(roomId, userId, seatCount, mode, username = 'Anonymous', requestedSeats = null) {
    if (!Number.isInteger(seatCount) || seatCount < 1) {
      throw new Error('Seat count must be a positive integer.');
    }
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('Game not found');
    if (room.status !== 'open') throw new Error(`Game #${room.roomNumber} has already started and closed joining.`);

    // Enforce real, active player validation: reject bots, blocked users, or non-registered accounts
    const userCheck = await db.query('SELECT role, display_name, is_active FROM users WHERE id = $1', [userId]);
    if (userCheck.rows.length === 0 || userCheck.rows[0].role !== 'player' || userCheck.rows[0].is_active === false) {
      throw new Error('Only active registered real players can join games.');
    }
    if (userCheck.rows[0].display_name) {
      username = userCheck.rows[0].display_name;
    }

    // Enforce maximum player / seat limit
    if (room.filledSeats >= room.groupSize || room.filledSeats + seatCount > room.groupSize) {
      throw new Error(`Game #${room.roomNumber} has reached its maximum player limit (${room.filledSeats}/${room.groupSize}). Please join the next game.`);
    }

    // If caller requested specific seat numbers, validate availability in cache
    if (requestedSeats && requestedSeats.length > 0) {
      for (const seatNum of requestedSeats) {
        if (room.seats.some(s => s.seatNumber === seatNum)) {
          throw new Error(`Seat ${seatNum} is already taken in Game #${room.roomNumber}`);
        }
      }
    }

    // Atomic DB stored proc: locks wallet, debits, creates tickets, records ledger
    const res = await db.query(
      'SELECT * FROM fn_purchase_seats($1, $2, $3, $4, $5)',
      [roomId, userId, seatCount, mode, requestedSeats && requestedSeats.length > 0 ? requestedSeats : null]
    );

    const result = res.rows[0];
    if (!result.success) {
      throw new Error(result.error_message || 'Purchase failed');
    }

    const assignedSeats = result.seat_numbers;

    // Update in-memory cache
    const wasEmpty = room.filledSeats === 0;
    const newSeats = assignedSeats.map(num => ({ seatNumber: num, username, userId }));
    room.filledSeats += assignedSeats.length;
    room.seats.push(...newSeats);

    // Start the 10-minute wait timer when the first player joins the room
    if (wasEmpty && room.filledSeats > 0) {
      room.timeRemaining = room.roundDurationSeconds || 600;
      await db.query(`UPDATE rooms SET started_at = NOW() WHERE id = $1`, [roomId]).catch(() => {});
    }

    const uniquePlayers = new Set(room.seats.map(s => s.userId)).size;

    // Broadcast seat claim and updated player count
    if (this.io) {
      this.io.emit('room:seat_claimed', {
        roomId,
        roomNumber: room.roomNumber,
        filledSeats: room.filledSeats,
        groupSize: room.groupSize,
        playerCount: uniquePlayers,
        newSeats
      });
      this.io.emit('room:state_update', this.getRoomSummaries());
    }

    // Check maximum player limit: if room is full (groupSize reached) & has ≥ 2 players, start immediately!
    if (room.filledSeats >= room.groupSize && uniquePlayers >= 2) {
      console.log(`⚡ Game #${room.roomNumber} reached max players limit (${room.filledSeats}/${room.groupSize}). Starting game immediately!`);
      setImmediate(() => this.startRoomGame(roomId));
    }

    return { newBalance: parseFloat(result.new_balance), assignedSeats };
  }

  // ─── Start Game: Close Joining & Immediately Open Next Game Cycle ─────────
  async startRoomGame(roomId, force = false, allowPartial = false) {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== 'open') return;

    // 1. Close player joining for this game
    room.status = 'drawing';
    console.log(`🚀 Game #${room.roomNumber} started drawing!${force ? ' (forced)' : allowPartial ? ' (wait timer elapsed)' : ''}`);

    // 2. Mark room as 'drawing' in PostgreSQL
    await db.query(`UPDATE rooms SET status = 'drawing', draw_started_at = NOW() WHERE id = $1`, [roomId]);

    // 3. Broadcast game start to all clients (including locked pre-commitment hash)
    if (this.io) {
      this.io.emit('draw:started', {
        roomId,
        roomNumber: room.roomNumber,
        totalSeats: room.filledSeats,
        groupSize: room.groupSize,
        tierCategory: room.tierCategory,
        targetJackpot: room.targetJackpot,
        currentPool: parseFloat((room.ticketPrice * room.filledSeats).toFixed(2)),
        serverSeedHash: room.serverSeedHash || null
      });
      this.io.emit('room:state_update', this.getRoomSummaries());
    }

    // 5. Run draw & settlement
    await this.resolveRoom(roomId, force, allowPartial);
  }

  // ─── Resolve Game: Pick Winner, Settle Platform Fee, Credit Winner ───────
  async resolveRoom(roomId, force = false, allowPartial = false) {
    try {
      const room = this.rooms.get(roomId);
      if (!room) return;

      // Fetch all tickets for this room from DB in canonical seat order (ground truth)
      const tRes = await db.query(`
        SELECT t.id, t.user_id, t.mode, t.seat_number, u.display_name AS username
        FROM tickets t
        JOIN users u ON u.id = t.user_id
        WHERE t.room_id = $1 AND t.is_refunded = FALSE
        ORDER BY t.seat_number ASC, t.id ASC
      `, [roomId]);

      const dbTickets = tRes.rows.map(t => ({
        id: t.id,
        userId: t.user_id,
        mode: t.mode,
        seatNumber: t.seat_number,
        username: t.username
      }));

      // Require all seats to be filled unless admin force-started or 10-minute wait timer elapsed
      if (!force && !allowPartial && dbTickets.length < room.groupSize) {
        console.warn(`⚠️ Game #${room.roomNumber} has < all seats filled (${dbTickets.length}/${room.groupSize}). Reverting to open.`);
        room.status = 'open';
        await db.query(`UPDATE rooms SET status = 'open', draw_started_at = NULL WHERE id = $1`, [roomId]).catch(() => {});
        if (this.io) this.io.emit('room:state_update', this.getRoomSummaries());
        return;
      }

      // Require ≥ 2 distinct real players
      const uniqueUsers = new Set(dbTickets.map(t => t.userId)).size;
      if (uniqueUsers < 2) {
        console.warn(`⚠️ Game #${room.roomNumber} has < 2 players at resolution. Refunding.`);
        await db.query('SELECT * FROM fn_refund_room($1)', [roomId]);
        await db.query(`UPDATE rooms SET status = 'refunded' WHERE id = $1`, [roomId]);
        this.rooms.delete(roomId);
        if (this.io) {
          this.io.emit('room:refunded', { roomId, reason: 'Insufficient players' });
          this.io.emit('room:state_update', this.getRoomSummaries());
        }
        return;
      }

      // 6-second exciting draw suspense delay
      await new Promise(resolve => setTimeout(resolve, 6000));

      // Provably fair winner selection using pre-committed serverSeed + deterministic clientSeed + rejection sampling
      const winnerTicket = drawEngine.selectWinner(dbTickets, {
        roomId,
        roomNumber: room.roomNumber,
        serverSeed: room.serverSeed,
        serverSeedHash: room.serverSeedHash,
        nonce: room.nonce || 1
      });

      // Atomic DB settlement: 15% fee to treasury, 85% to winner wallet
      const settleRes = await db.query(
        'SELECT * FROM fn_settle_room($1, $2)',
        [roomId, winnerTicket.id]
      );

      const settlement = settleRes.rows[0];
      if (!settlement.success) {
        throw new Error(settlement.error_message || 'Settlement failed');
      }

      // Automatically award 1% lifetime referral commission to winner's inviter (if any)
      // Note: Winner receives their full 100% net winnings; commission is paid by platform.
      const referralManager = require('./referralManager');
      try {
        await referralManager.processWinningSettlementCommission({
          client: db,
          roomId,
          winnerTicketId: winnerTicket.id,
          winnerUserId: winnerTicket.userId,
          netPayout: parseFloat(settlement.net_payout_out),
          roomNumber: room.roomNumber,
          io: this.io
        });
      } catch (refErr) {
        console.error(`❌ Failed to process referral commission for game #${room.roomNumber}:`, refErr);
      }

      // Persist provably fair seeds & cryptographic proof for auditability
      if (winnerTicket.serverSeed) {
        await db.query(
          `UPDATE rooms SET server_seed = $1, server_seed_hash = $2, client_seed = $3, nonce = $4, draw_proof = $5::jsonb WHERE id = $6`,
          [
            winnerTicket.serverSeed,
            winnerTicket.serverSeedHash,
            winnerTicket.clientSeed,
            winnerTicket.nonce,
            JSON.stringify(winnerTicket.drawProof || null),
            roomId
          ]
        ).catch(e => console.error('Failed to persist provably fair seeds:', e));
      }

      room.status = 'settled';

      // Broadcast winner & revealed cryptographic seeds to all players
      if (this.io) {
        this.io.emit('draw:winner_revealed', {
          roomId,
          roomNumber: room.roomNumber,
          groupSize: room.groupSize,
          winnerUsername: winnerTicket.username,
          winnerUserId: winnerTicket.userId,
          winnerSeatNumber: winnerTicket.seatNumber,
          participantUserIds: dbTickets.map(t => t.userId),
          grossPool: parseFloat(settlement.gross_pool_out),
          platformFee: parseFloat(settlement.platform_fee_out),
          netPayout: parseFloat(settlement.net_payout_out),
          winnerBalance: parseFloat(settlement.winner_new_balance),
          tierCategory: room.tierCategory,
          targetJackpot: room.targetJackpot,
          serverSeed: winnerTicket.serverSeed,
          serverSeedHash: winnerTicket.serverSeedHash,
          clientSeed: winnerTicket.clientSeed,
          nonce: winnerTicket.nonce,
          drawProof: winnerTicket.drawProof
        });

        this.io.emit('feed:big_win', {
          username: winnerTicket.username,
          amount: parseFloat(settlement.net_payout_out),
          tierCategory: room.tierCategory
        });

        this.io.emit('room:state_update', this.getRoomSummaries());
      }

      console.log(`🏆 Game #${room.roomNumber} settled! Winner: ${winnerTicket.username} (Seat #${winnerTicket.seatNumber}) -> ${settlement.net_payout_out} ETB`);

      // Clean up settled room from memory cache after 5 seconds so players can review the result
      setTimeout(() => {
        this.rooms.delete(roomId);
        if (this.io) this.io.emit('room:state_update', this.getRoomSummaries());
      }, 5000);

    } catch (err) {
      console.error(`❌ Failed to resolve game ${roomId}:`, err);
    }
  }

  // ─── Return live room list for API & sockets (All Always-Open Rooms) ──
  getRoomSummaries() {
    return Array.from(this.rooms.values())
      .filter(r => r.status === 'open' || r.status === 'drawing')
      .map(r => ({
        id: r.id,
        roomNumber: r.roomNumber,
        gameId: `Game #${r.roomNumber}`,
        tierCategory: r.tierCategory,
        targetJackpot: r.targetJackpot,
        groupSize: r.groupSize,
        ticketPrice: r.ticketPrice,
        filledSeats: r.filledSeats,
        playerCount: new Set((r.seats || []).map(s => s.userId)).size,
        seats: r.seats || [],
        timeRemaining: Math.max(0, r.timeRemaining),
        maxSeatsPerUser: r.maxSeatsPerUser,
        status: r.status,
        serverSeedHash: r.serverSeedHash || null,
        createdAt: r.createdAt || new Date().toISOString()
      }))
      .sort((a, b) => {
        if (a.status === 'drawing' && b.status !== 'drawing') return -1;
        if (b.status === 'drawing' && a.status !== 'drawing') return 1;
        if (a.groupSize !== b.groupSize) return a.groupSize - b.groupSize;
        return (b.roomNumber || 0) - (a.roomNumber || 0);
      });
  }

  // ─── Deprecated: Rooms are now created on-demand when users place bets ───
  async ensureStarterRooms() {
    // No-op: Rooms open when users bet, preventing database overhead
    return;
  }
}

const roomManager = new RoomManager();
module.exports = roomManager;
