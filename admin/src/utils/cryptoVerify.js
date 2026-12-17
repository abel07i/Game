const UINT32_RANGE = 0x100000000;

function bufferToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await window.crypto.subtle.digest("SHA-256", bytes);
  return bufferToHex(digest);
}

export async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await window.crypto.subtle.sign("HMAC", key, enc.encode(String(message)));
  return bufferToHex(sig);
}

export async function verifyDrawInBrowser({
  serverSeed,
  serverSeedHash,
  clientSeed,
  nonce = 1,
  tickets = [],
  roomId = null,
  roomNumber = null,
  algorithm = "HMAC-SHA256-RS32-V2",
  claimedSeatNumber = null,
}) {
  if (!window.crypto?.subtle) {
    throw new Error("WebCrypto API is unavailable in this browser context.");
  }

  const sortedTickets = [...tickets].sort((a, b) => {
    const seatA = Number(a.seatNumber ?? a.seat_number ?? 0);
    const seatB = Number(b.seatNumber ?? b.seat_number ?? 0);
    if (seatA !== seatB) return seatA - seatB;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  const count = sortedTickets.length;
  const computedServerSeedHash = serverSeed ? await sha256Hex(serverSeed) : null;
  const seedHashMatches = Boolean(
    serverSeed && serverSeedHash && computedServerSeedHash === serverSeedHash
  );

  let clientSeedMatches = true;
  let computedClientSeed = clientSeed;
  if (algorithm === "HMAC-SHA256-RS32-V2" && roomId && count > 0) {
    const ticketList = sortedTickets
      .map((t) => `${t.seatNumber ?? t.seat_number ?? 0}:${t.id ?? ""}`)
      .join(",");
    const transcript = `fast-ekub-v2|room:${roomId}|num:${roomNumber ?? 0}|tickets:${ticketList}`;
    computedClientSeed = await sha256Hex(transcript);
    clientSeedMatches = computedClientSeed === clientSeed;
  }

  if (!serverSeed || !clientSeed || count === 0) {
    return {
      verified: false,
      algorithm,
      seedHashMatches,
      clientSeedMatches,
      seatMatches: false,
      computedServerSeedHash,
      computedClientSeed,
      hmacHex: null,
      computedIndex: null,
      computedSeatNumber: null,
      sampleUint32: null,
      unbiasedLimit: null,
      cursor: null,
    };
  }

  let detailed = null;
  if (algorithm === "HMAC-SHA256-MOD32-V1") {
    const hmacHex = await hmacSha256Hex(serverSeed, `${clientSeed}:${nonce}`);
    const sampleUint32 = parseInt(hmacHex.slice(0, 8), 16);
    detailed = {
      index: sampleUint32 % count,
      cursor: 0,
      chunkOffset: 0,
      hmacHex,
      sampleUint32,
      unbiasedLimit: UINT32_RANGE,
    };
  } else {
    const unbiasedLimit = Math.floor(UINT32_RANGE / count) * count;
    for (let cursor = 0; cursor < 64; cursor++) {
      const hmacHex = await hmacSha256Hex(serverSeed, `${clientSeed}:${nonce}:${cursor}`);
      for (let offset = 0; offset < 64; offset += 8) {
        const sampleUint32 = parseInt(hmacHex.slice(offset, offset + 8), 16);
        if (sampleUint32 < unbiasedLimit) {
          detailed = {
            index: sampleUint32 % count,
            cursor,
            chunkOffset: offset / 8,
            hmacHex,
            sampleUint32,
            unbiasedLimit,
          };
          break;
        }
      }
      if (detailed) break;
    }
  }

  const winningTicket = detailed ? sortedTickets[detailed.index] : null;
  const computedSeatNumber = winningTicket
    ? Number(winningTicket.seatNumber ?? winningTicket.seat_number)
    : null;
  const seatMatches =
    claimedSeatNumber == null ? true : Number(claimedSeatNumber) === computedSeatNumber;

  return {
    verified: Boolean(
      detailed &&
        seedHashMatches &&
        seatMatches &&
        (algorithm !== "HMAC-SHA256-RS32-V2" || clientSeedMatches)
    ),
    algorithm,
    seedHashMatches,
    clientSeedMatches,
    seatMatches,
    computedServerSeedHash,
    computedClientSeed,
    hmacHex: detailed?.hmacHex || null,
    computedIndex: detailed?.index ?? null,
    computedSeatNumber,
    sampleUint32: detailed?.sampleUint32 ?? null,
    unbiasedLimit: detailed?.unbiasedLimit ?? null,
    cursor: detailed?.cursor ?? null,
  };
}
