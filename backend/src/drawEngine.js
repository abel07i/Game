const crypto = require('crypto');

const ALGORITHM_V2 = 'HMAC-SHA256-RS32-V2';
const ALGORITHM_V1 = 'HMAC-SHA256-MOD32-V1';
const UINT32_RANGE = 0x100000000; // 2^32

class DrawEngine {
  constructor() {
    this.ALGORITHM_V2 = ALGORITHM_V2;
    this.ALGORITHM_V1 = ALGORITHM_V1;
  }

  generateServerSeed() {
    return crypto.randomBytes(32).toString('hex');
  }

  hashServerSeed(serverSeed) {
    return crypto.createHash('sha256').update(String(serverSeed)).digest('hex');
  }

  createCommitment() {
    const serverSeed = this.generateServerSeed();
    const serverSeedHash = this.hashServerSeed(serverSeed);
    return { serverSeed, serverSeedHash };
  }

  generateClientSeed() {
    return crypto.randomBytes(16).toString('hex');
  }

  sortTicketsCanonically(tickets = []) {
    return [...tickets].sort((a, b) => {
      const seatA = Number(a.seatNumber ?? a.seat_number ?? 0);
      const seatB = Number(b.seatNumber ?? b.seat_number ?? 0);
      if (seatA !== seatB) return seatA - seatB;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  buildClientSeed(roomMeta = {}, sortedTickets = []) {
    const ticketList = sortedTickets
      .map(t => `${t.seatNumber ?? t.seat_number ?? 0}:${t.id ?? ''}`)
      .join(',');
    const transcript = `fast-ekub-v2|room:${roomMeta.roomId || 'unknown'}|num:${roomMeta.roomNumber ?? 0}|tickets:${ticketList}`;
    const clientSeed = crypto.createHash('sha256').update(transcript).digest('hex');
    return { clientSeed, clientSeedTranscript: transcript };
  }

  computeResultDetailed(serverSeed, clientSeed, nonce, totalTickets, algorithm = ALGORITHM_V2) {
    const count = Number(totalTickets) || 0;
    if (count <= 0) {
      return {
        index: 0,
        cursor: 0,
        chunkOffset: 0,
        hmacHex: '',
        sampleUint32: 0,
        unbiasedLimit: UINT32_RANGE,
        algorithm
      };
    }

    if (algorithm === ALGORITHM_V1) {
      const message = `${clientSeed}:${nonce}`;
      const hmacHex = crypto.createHmac('sha256', serverSeed).update(message).digest('hex');
      const sampleUint32 = parseInt(hmacHex.slice(0, 8), 16);
      return {
        index: sampleUint32 % count,
        cursor: 0,
        chunkOffset: 0,
        hmacHex,
        sampleUint32,
        unbiasedLimit: UINT32_RANGE,
        algorithm: ALGORITHM_V1
      };
    }

    // Unbiased 32-bit rejection sampling over HMAC-SHA256 blocks
    const unbiasedLimit = Math.floor(UINT32_RANGE / count) * count;
    for (let cursor = 0; cursor < 64; cursor++) {
      const message = `${clientSeed}:${nonce}:${cursor}`;
      const hmacHex = crypto.createHmac('sha256', serverSeed).update(message).digest('hex');
      for (let offset = 0; offset < 64; offset += 8) {
        const sampleUint32 = parseInt(hmacHex.slice(offset, offset + 8), 16);
        if (sampleUint32 < unbiasedLimit) {
          return {
            index: sampleUint32 % count,
            cursor,
            chunkOffset: offset / 8,
            hmacHex,
            sampleUint32,
            unbiasedLimit,
            algorithm: ALGORITHM_V2
          };
        }
      }
    }

    throw new Error('Cryptographic rejection sampling exceeded cursor limit');
  }

  computeResult(serverSeed, clientSeed, nonce, totalTickets, algorithm = ALGORITHM_V2) {
    return this.computeResultDetailed(serverSeed, clientSeed, nonce, totalTickets, algorithm).index;
  }

  verifyFairness(serverSeed, clientSeed, nonce, totalTickets, algorithm = ALGORITHM_V2) {
    return this.computeResult(serverSeed, clientSeed, nonce, totalTickets, algorithm);
  }

  selectWinner(tickets, options = {}) {
    if (!tickets || tickets.length === 0) return null;

    const sortedTickets = this.sortTicketsCanonically(tickets);

    // Use pre-committed serverSeed when valid; otherwise generate fresh commitment
    let serverSeed = options.serverSeed;
    let serverSeedHash = options.serverSeedHash;
    const hasValidPreCommitment = Boolean(
      serverSeed &&
      serverSeedHash &&
      this.hashServerSeed(serverSeed) === serverSeedHash
    );

    if (!hasValidPreCommitment) {
      const fresh = this.createCommitment();
      serverSeed = fresh.serverSeed;
      serverSeedHash = fresh.serverSeedHash;
    }

    const { clientSeed, clientSeedTranscript } = this.buildClientSeed(
      { roomId: options.roomId, roomNumber: options.roomNumber },
      sortedTickets
    );
    const nonce = Number.isInteger(options.nonce) && options.nonce > 0 ? options.nonce : 1;

    const detailed = this.computeResultDetailed(
      serverSeed,
      clientSeed,
      nonce,
      sortedTickets.length,
      ALGORITHM_V2
    );

    const winner = { ...sortedTickets[detailed.index] };

    winner.serverSeed = serverSeed;
    winner.serverSeedHash = serverSeedHash;
    winner.clientSeed = clientSeed;
    winner.nonce = nonce;
    winner.drawProof = {
      algorithm: ALGORITHM_V2,
      preCommitted: hasValidPreCommitment,
      index: detailed.index,
      cursor: detailed.cursor,
      chunkOffset: detailed.chunkOffset,
      hmacHex: detailed.hmacHex,
      sampleUint32: detailed.sampleUint32,
      unbiasedLimit: detailed.unbiasedLimit,
      totalTickets: sortedTickets.length,
      clientSeedTranscript,
      ticketSeats: sortedTickets.map(t => ({
        id: t.id,
        seatNumber: Number(t.seatNumber ?? t.seat_number)
      }))
    };

    return winner;
  }

  verifyDrawProof({
    serverSeed,
    serverSeedHash,
    clientSeed,
    nonce = 1,
    tickets = [],
    roomId = null,
    roomNumber = null,
    drawProof = null,
    claimedSeatNumber = null
  }) {
    const parsedProof = typeof drawProof === 'string'
      ? (() => { try { return JSON.parse(drawProof); } catch { return null; } })()
      : drawProof;

    const sortedTickets = this.sortTicketsCanonically(tickets);
    const totalTickets = sortedTickets.length;

    const algorithm = (parsedProof && parsedProof.algorithm === ALGORITHM_V2)
      ? ALGORITHM_V2
      : (parsedProof && parsedProof.algorithm === ALGORITHM_V1)
        ? ALGORITHM_V1
        : (clientSeed && clientSeed.length === 64 && parsedProof?.clientSeedTranscript)
          ? ALGORITHM_V2
          : ALGORITHM_V1;

    const computedServerSeedHash = serverSeed ? this.hashServerSeed(serverSeed) : null;
    const seedHashMatches = Boolean(
      serverSeed &&
      serverSeedHash &&
      computedServerSeedHash === serverSeedHash
    );

    let clientSeedMatches = true;
    let expectedClientSeedTranscript = parsedProof?.clientSeedTranscript || null;
    if (algorithm === ALGORITHM_V2 && roomId && totalTickets > 0) {
      const rebuilt = this.buildClientSeed({ roomId, roomNumber }, sortedTickets);
      expectedClientSeedTranscript = rebuilt.clientSeedTranscript;
      clientSeedMatches = rebuilt.clientSeed === clientSeed;
    }

    if (!serverSeed || !clientSeed || totalTickets === 0) {
      return {
        verified: false,
        algorithm,
        seedHashMatches,
        clientSeedMatches,
        seatMatches: false,
        computedServerSeedHash,
        expectedClientSeedTranscript,
        totalTickets,
        computedIndex: null,
        computedSeatNumber: null,
        hmacHex: null,
        cursor: null,
        chunkOffset: null,
        sampleUint32: null,
        unbiasedLimit: null
      };
    }

    const detailed = this.computeResultDetailed(
      serverSeed,
      clientSeed,
      nonce || 1,
      totalTickets,
      algorithm
    );

    const computedTicket = sortedTickets[detailed.index];
    const computedSeatNumber = computedTicket
      ? Number(computedTicket.seatNumber ?? computedTicket.seat_number)
      : null;

    const seatMatches = claimedSeatNumber == null
      ? true
      : Number(claimedSeatNumber) === computedSeatNumber;

    const verified = Boolean(
      seedHashMatches &&
      seatMatches &&
      (algorithm !== ALGORITHM_V2 || clientSeedMatches)
    );

    return {
      verified,
      algorithm,
      preCommitted: Boolean(parsedProof?.preCommitted),
      seedHashMatches,
      clientSeedMatches,
      seatMatches,
      computedServerSeedHash,
      expectedClientSeedTranscript,
      totalTickets,
      computedIndex: detailed.index,
      computedSeatNumber,
      hmacHex: detailed.hmacHex,
      cursor: detailed.cursor,
      chunkOffset: detailed.chunkOffset,
      sampleUint32: detailed.sampleUint32,
      unbiasedLimit: detailed.unbiasedLimit
    };
  }
}

const engine = new DrawEngine();
module.exports = engine;
