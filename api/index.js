"use strict";

function send(res, status, body, cache) {
  res.statusCode = status;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (cache) res.setHeader("Cache-Control", cache);
  res.end(JSON.stringify(body));
}

async function tmdb(key, path, params = {}) {
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  const headers = {};
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  else params = { ...params, api_key: key };
  url.search = new URLSearchParams(params);
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (res.status === 401) throw new Error("TMDB rejected the key");
  if (!res.ok) throw new Error(`TMDB error ${res.status}`);
  return res.json();
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
// ─────────────────────────────────────────────
// MATCH GAME  /match/*
// Two-player movie compatibility game.
// Room state stored in Vercel KV (production) or an in-memory Map (local dev).
// ─────────────────────────────────────────────

// Try to load Vercel KV; fall back to an in-memory store so local dev works.
let kv = null;
try { kv = require("@vercel/kv"); } catch (_) {}

const matchRooms = new Map(); // local-dev fallback

const ROOM_TTL = 7200; // 2 hours in seconds

function roomKey(code) { return `match:room:${code}`; }

async function getRoom(code) {
  if (kv) {
    const r = await kv.get(roomKey(code));
    // @vercel/kv auto-parses JSON, so r is usually already an object
    return r ? (typeof r === "string" ? JSON.parse(r) : r) : null;
  }
  const r = matchRooms.get(code);
  if (!r) return null;
  if (Date.now() > r.expiresAt) { matchRooms.delete(code); return null; }
  return r;
}

async function setRoom(code, room) {
  room.expiresAt = Date.now() + ROOM_TTL * 1000;
  if (kv) {
    await kv.set(roomKey(code), JSON.stringify(room), { ex: ROOM_TTL });
  } else {
    matchRooms.set(code, room);
    // Prune old rooms occasionally
    if (matchRooms.size > 500) {
      const now = Date.now();
      for (const [k, v] of matchRooms) if (now > v.expiresAt) matchRooms.delete(k);
    }
  }
}

function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Fetch a deck suitable for the match game.
// Mixes current hits with older favourites (so not everyone needs to be up to date),
// then shuffles, so every fresh deck is in a different order with different titles.
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
async function fetchMatchDeck(tmdbKeyArg) {
  const key = String(tmdbKeyArg || process.env.TMDB_KEY || "").trim();
  if (!key) return [];
  // Random result pages, so repeat games pull different titles from the same lists.
  const page = () => 1 + Math.floor(Math.random() * 3);
  try {
    const older = { "primary_release_date.lte": "2016-12-31", "vote_count.gte": "1000", sort_by: "vote_average.desc" };
    const results = await Promise.allSettled([
      tmdb(key, "/trending/movie/week", { page: page() }),          // what's hot now
      tmdb(key, "/movie/popular", { page: page() }),                 // broadly popular
      tmdb(key, "/movie/top_rated", { page: page() }),               // older classics
      tmdb(key, "/discover/movie", { ...older, page: page() }),      // older crowd-pleasers
    ]);
    const lists = results.filter((r) => r.status === "fulfilled").map((r) => r.value.results || []);
    // Interleave the lists so no single source dominates the top of the deck.
    const pool = [];
    const longest = Math.max(0, ...lists.map((l) => l.length));
    for (let i = 0; i < longest; i++) for (const l of lists) if (l[i]) pool.push(l[i]);
    const seen = new Set();
    const items = [];
    for (const item of pool) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (!item.poster_path) continue;
      items.push({
        id: item.id,
        title: item.title || item.name || "?",
        year: (item.release_date || item.first_air_date || "").slice(0, 4) || null,
        poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
        overview: (item.overview || "").slice(0, 200) || null,
        genres: [],
        kind: "movie",
      });
      if (items.length >= 40) break;
    }
    return shuffle(items);
  } catch (e) {
    console.error("fetchMatchDeck:", e.message);
    return [];
  }
}

// Detect new matches between two players and return newly matched items.
function findNewMatches(room) {
  const [p1, p2] = Object.values(room.players);
  if (!p1 || !p2) return [];
  const newMatches = [];
  for (const [id, vote] of Object.entries(p1.swipes || {})) {
    if (vote === "r" && (p2.swipes || {})[id] === "r" && !room.matches.includes(id)) {
      room.matches.push(id);
      newMatches.push(id);
    }
  }
  return newMatches;
}

// Handle all /match/* routes. Called from the main handler below.
async function handleMatch(req, res, pathname) {
  const method = req.method || "GET";

  // POST /match/new — create a room
  if (method === "POST" && pathname === "/match/new") {
    let body = {};
    try {
      const raw = await new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => { data += c; });
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      if (raw) body = JSON.parse(raw);
    } catch (_) {}

    // Unique code (retry if collision)
    let code = genCode();
    for (let i = 0; i < 5; i++) {
      if (!(await getRoom(code))) break;
      code = genCode();
    }

    const deck = await fetchMatchDeck(body.tmdbKey);
    const room = {
      code,
      deck,
      deckVersion: 1,   // bumped by /fresh so both players pick up the new deck
      players: {},      // playerId → { name, swipes: { tmdbId: "r"|"l" } }
      matches: [],      // tmdbIds both swiped right
      createdAt: Date.now(),
      expiresAt: 0,     // set by setRoom
    };
    await setRoom(code, room);
    return send(res, 200, { code, deckSize: deck.length });
  }

  // POST /match/:room/fresh — new shuffled deck, clears swipes and matches for both players
  const freshMatch = pathname.match(/^\/match\/([A-Z0-9]{6})\/fresh$/i);
  if (method === "POST" && freshMatch) {
    const code = freshMatch[1].toUpperCase();
    const room = await getRoom(code);
    if (!room) return send(res, 404, { error: "Room not found or expired" });
    const deck = await fetchMatchDeck(process.env.TMDB_KEY);
    if (!deck.length) return send(res, 502, { error: "Couldn't load a new deck. Try again." });
    room.deck = deck;
    room.deckVersion = (room.deckVersion || 1) + 1;
    room.matches = [];
    for (const p of Object.values(room.players)) p.swipes = {};
    await setRoom(code, room);
    return send(res, 200, { deck, deckVersion: room.deckVersion });
  }

  // POST /match/:room/join
  const joinMatch = pathname.match(/^\/match\/([A-Z0-9]{6})\/join$/i);
  if (method === "POST" && joinMatch) {
    const code = joinMatch[1].toUpperCase();
    const room = await getRoom(code);
    if (!room) return send(res, 404, { error: "Room not found or expired" });
    if (Object.keys(room.players).length >= 2) return send(res, 409, { error: "Room is full" });

    let body = {};
    try {
      const raw = await new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => { data += c; });
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      if (raw) body = JSON.parse(raw);
    } catch (_) {}

    const playerId = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    room.players[playerId] = { name: String(body.name || "Player").slice(0, 30), swipes: {} };
    await setRoom(code, room);
    return send(res, 200, { playerId, deck: room.deck, deckVersion: room.deckVersion || 1, playerCount: Object.keys(room.players).length });
  }

  // POST /match/:room/swipe
  const swipeMatch = pathname.match(/^\/match\/([A-Z0-9]{6})\/swipe$/i);
  if (method === "POST" && swipeMatch) {
    const code = swipeMatch[1].toUpperCase();
    const room = await getRoom(code);
    if (!room) return send(res, 404, { error: "Room not found" });

    let body = {};
    try {
      const raw = await new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => { data += c; });
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      if (raw) body = JSON.parse(raw);
    } catch (_) {}

    const { playerId, tmdbId, vote } = body; // vote: "r" or "l"
    if (!playerId || !tmdbId || !["r", "l"].includes(vote)) {
      return send(res, 400, { error: "Need playerId, tmdbId, vote (r|l)" });
    }
    if (!room.players[playerId]) return send(res, 403, { error: "Unknown player" });

    room.players[playerId].swipes[String(tmdbId)] = vote;
    const newMatches = findNewMatches(room);
    await setRoom(code, room);

    const matchedItems = newMatches.map((id) => room.deck.find((d) => String(d.id) === id)).filter(Boolean);
    return send(res, 200, { ok: true, newMatches: matchedItems, totalMatches: room.matches.length });
  }

  // GET /match/:room/poll — long-poll for state updates
  const pollMatch = pathname.match(/^\/match\/([A-Z0-9]{6})\/poll$/i);
  if (method === "GET" && pollMatch) {
    const code = pollMatch[1].toUpperCase();
    const url = new URL(req.url, "http://localhost");
    const since = parseInt(url.searchParams.get("since") || "0", 10);
    const playerId = url.searchParams.get("playerId") || "";

    const POLL_TIMEOUT = 25000; // 25 s long poll
    const POLL_INTERVAL = 500;
    const deadline = Date.now() + POLL_TIMEOUT;

    const check = async () => {
      const room = await getRoom(code);
      if (!room) return { error: "Room not found", done: true };

      const playerCount = Object.keys(room.players).length;
      const mySwipes = room.players[playerId] ? Object.keys(room.players[playerId].swipes).length : 0;
      const matchedItems = room.matches.map((id) => room.deck.find((d) => String(d.id) === id)).filter(Boolean);
      const payload = {
        playerCount,
        mySwipes,
        matches: matchedItems,
        totalMatches: room.matches.length,
        deckVersion: room.deckVersion || 1,
        ts: Date.now(),
      };
      // Send the deck only when the caller doesn't have the current one (after a fresh deck).
      if (String(url.searchParams.get("v") || "") !== String(payload.deckVersion)) payload.deck = room.deck;

      // Return immediately if something changed since the caller's last ts
      if (payload.totalMatches > 0 || playerCount >= 2 || payload.ts - since > POLL_TIMEOUT) {
        return { ...payload, done: false };
      }
      return null; // keep waiting
    };

    // Poll loop
    const poll = () => new Promise((resolve) => {
      const tick = async () => {
        const result = await check();
        if (result) return resolve(result);
        if (Date.now() >= deadline) {
          const room = await getRoom(code);
          if (!room) return resolve({ error: "Room not found" });
          const playerCount = Object.keys(room.players).length;
          const matchedItems = room.matches.map((id) => room.deck.find((d) => String(d.id) === id)).filter(Boolean);
          const deckVersion = room.deckVersion || 1;
          const out = { playerCount, mySwipes: 0, matches: matchedItems, totalMatches: room.matches.length, deckVersion, ts: Date.now() };
          if (String(url.searchParams.get("v") || "") !== String(deckVersion)) out.deck = room.deck;
          return resolve(out);
        }
        setTimeout(tick, POLL_INTERVAL);
      };
      tick();
    });

    const result = await poll();
    return send(res, "error" in result && result.error === "Room not found" ? 404 : 200, result);
  }

  // GET /match/:room/pick — one title that is NOT in the deck, recommended from what the pair liked.
  // Seeds: titles both said yes to; else titles anyone in the room liked; else any deck title.
  const pickMatch = pathname.match(/^\/match\/([A-Z0-9]{6})\/pick$/i);
  if (method === "GET" && pickMatch) {
    const code = pickMatch[1].toUpperCase();
    const room = await getRoom(code);
    if (!room) return send(res, 404, { error: "Room not found or expired" });
    const key = String(process.env.TMDB_KEY || "").trim();
    if (!key) return send(res, 502, { error: "Recommendations need the site's TMDB key." });
    const url = new URL(req.url, "http://localhost");
    const shown = new Set((url.searchParams.get("exclude") || "").split(",").filter(Boolean));
    const inDeck = new Set(room.deck.map((d) => String(d.id)));
    const byId = (id) => room.deck.find((d) => String(d.id) === String(id));

    let seeds = room.matches.map(byId).filter(Boolean);
    if (!seeds.length) {
      const liked = new Set();
      for (const p of Object.values(room.players)) {
        for (const [id, v] of Object.entries(p.swipes || {})) if (v === "r") liked.add(id);
      }
      seeds = [...liked].map(byId).filter(Boolean);
    }
    if (!seeds.length) seeds = room.deck.slice();

    for (const seed of shuffle(seeds).slice(0, 3)) {
      try {
        const data = await tmdb(key, `/movie/${seed.id}/recommendations`);
        const cands = (data.results || []).filter(
          (r) => r.poster_path && !inDeck.has(String(r.id)) && !shown.has(String(r.id))
        );
        if (!cands.length) continue;
        const r = cands[Math.floor(Math.random() * Math.min(cands.length, 8))];
        return send(res, 200, {
          pick: {
            id: r.id,
            title: r.title || r.name || "?",
            year: (r.release_date || "").slice(0, 4) || null,
            poster: `https://image.tmdb.org/t/p/w500${r.poster_path}`,
            overview: (r.overview || "").slice(0, 220) || null,
            genres: [],
            kind: "movie",
          },
          because: seed.title,
        });
      } catch (e) {
        console.error("pick:", e.message);
      }
    }
    return send(res, 404, { error: "No new pick found. Try again." });
  }

  // GET /match/:room — room info (for QR / waiting screen)
  const infoMatch = pathname.match(/^\/match\/([A-Z0-9]{6})$/i);
  if (method === "GET" && infoMatch) {
    const code = infoMatch[1].toUpperCase();
    const room = await getRoom(code);
    if (!room) return send(res, 404, { error: "Room not found or expired" });
    return send(res, 200, {
      code,
      playerCount: Object.keys(room.players).length,
      deckSize: room.deck.length,
      totalMatches: room.matches.length,
    });
  }

  return null; // not a match route
}


// This project only serves /match/*.
module.exports = async (req, res) => {
  const pathname = (new URL(req.url, "http://localhost")).pathname.replace(/\/+$/, "") || "/";
  if (pathname.startsWith("/match")) {
    const result = await handleMatch(req, res, pathname);
    if (result !== null) return;
  }
  return send(res, 404, { error: "Not found" });
};
