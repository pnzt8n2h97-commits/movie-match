"use strict";

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  try {
    const raw = await new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (c) => { data += c; });
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

// A browser language tag like "de", "pt-BR" or "zh-CN"; anything else falls back to English
const langOf = (l) => (/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(String(l || "")) ? String(l) : "en-US");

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
//
// Storage is a small set of Redis keys per room, so two players swiping at the
// same instant never overwrite each other (each player owns their own hash):
//   match:CODE:deck       the deck (JSON)
//   match:CODE:ver        deck version, bumped by /fresh
//   match:CODE:seen       set of every title already dealt in this room, so "play again" never repeats one
//   match:CODE:done       hash  playerId → 1, for players who finished the deck (or tapped Done)
//   match:CODE:pickn      number of the current "Watch this tonight" pick (1, 2, ...)
//   match:CODE:pick:N     pick number N, written once (first writer wins) so both phones get the same title
//   match:CODE:pk         pairing key: proves a phone is in the room when two phones link up directly
//   match:CODE:players    hash  playerId → name
//   match:CODE:sw:PID     hash  tmdbId → "r" | "l"
// Matches are never stored: they are the titles both players swiped right on.
//
// With no Redis configured (local dev) an in-memory store with the same shape is used.
// ─────────────────────────────────────────────
const ROOM_TTL = 7200; // 2 hours in seconds

const GENRES = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary",
  18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
  9648: "Mystery", 10749: "Romance", 878: "Sci-Fi", 10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western",
};
const genreNames = (ids) => (ids || []).map((g) => GENRES[g]).filter(Boolean).slice(0, 3);

function redisStore(redis) {
  const k = (code, part) => `match:${code}:${part}`;
  const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);
  return {
    // false if the code is already taken
    async create(code, deck, pk) {
      const ok = await redis.set(k(code, "deck"), JSON.stringify(deck), { ex: ROOM_TTL, nx: true });
      if (!ok) return false;
      await redis.set(k(code, "ver"), 1, { ex: ROOM_TTL });
      await redis.set(k(code, "pk"), pk, { ex: ROOM_TTL });
      return true;
    },
    async getPk(code) { return String(await redis.get(k(code, "pk")) || ""); },
    async exists(code) { return Boolean(await redis.exists(k(code, "deck"))); },
    async getDeck(code) {
      const d = await redis.get(k(code, "deck"));
      return d ? parse(d) : null;
    },
    async addSeen(code, ids) {
      if (!ids.length) return;
      await redis.sadd(k(code, "seen"), ...ids.map(String));
      await redis.expire(k(code, "seen"), ROOM_TTL);
    },
    async getSeen(code) { return new Set(((await redis.smembers(k(code, "seen"))) || []).map(String)); },
    async setDone(code, id) { await redis.hset(k(code, "done"), { [id]: 1 }); await redis.expire(k(code, "done"), ROOM_TTL); },
    async getDone(code) { const h = await redis.hgetall(k(code, "done")); return Object.fromEntries(Object.keys(h || {}).map((id) => [id, 1])); },
    async getVer(code) { return Number(await redis.get(k(code, "ver"))) || 1; },
    async players(code) {
      const h = await redis.hgetall(k(code, "players"));
      const out = {};
      for (const [id, name] of Object.entries(h || {})) out[id] = String(name);
      return out;
    },
    // returns the player count after joining, or -1 if the room was already full
    async addPlayer(code, id, name) {
      const key = k(code, "players");
      await redis.hset(key, { [id]: name });
      await redis.expire(key, ROOM_TTL);
      const n = await redis.hlen(key);
      if (n > 2) { await redis.hdel(key, id); return -1; }
      return n;
    },
    async swipe(code, id, tmdbId, vote) {
      const key = k(code, `sw:${id}`);
      await redis.hset(key, { [tmdbId]: vote });
      await redis.expire(key, ROOM_TTL);
    },
    async swipes(code, id) {
      const h = await redis.hgetall(k(code, `sw:${id}`));
      const out = {};
      for (const [t, v] of Object.entries(h || {})) out[t] = String(v);
      return out;
    },
    async pickN(code) { return Number(await redis.get(k(code, "pickn"))) || 0; },
    async setPickN(code, n) { await redis.set(k(code, "pickn"), n, { ex: ROOM_TTL }); },
    async getPick(code, n) { const v = await redis.get(k(code, `pick:${n}`)); return v ? parse(v) : null; },
    // true if this call wrote it, false if someone else got there first
    async putPick(code, n, pick) { return Boolean(await redis.set(k(code, `pick:${n}`), JSON.stringify(pick), { ex: ROOM_TTL, nx: true })); },
    async reset(code, deck) {
      const ids = Object.keys(await this.players(code));
      const pn = await this.pickN(code);
      await redis.del(k(code, "done"));
      if (pn) await redis.del(k(code, "pickn"), ...Array.from({ length: pn }, (_, i) => k(code, `pick:${i + 1}`)));
      await redis.set(k(code, "deck"), JSON.stringify(deck), { ex: ROOM_TTL });
      const ver = await redis.incr(k(code, "ver"));
      await redis.expire(k(code, "ver"), ROOM_TTL);
      if (ids.length) await redis.del(...ids.map((id) => k(code, `sw:${id}`)));
      return ver;
    },
  };
}

function memoryStore() {
  const rooms = new Map();
  const live = (code) => {
    const r = rooms.get(code);
    if (!r) return null;
    if (Date.now() > r.expiresAt) { rooms.delete(code); return null; }
    r.expiresAt = Date.now() + ROOM_TTL * 1000;
    return r;
  };
  return {
    async create(code, deck, pk) {
      if (live(code)) return false;
      rooms.set(code, { deck, ver: 1, pk, players: {}, sw: {}, expiresAt: Date.now() + ROOM_TTL * 1000 });
      return true;
    },
    async getPk(code) { const r = live(code); return r ? r.pk : ""; },
    async exists(code) { return Boolean(live(code)); },
    async getDeck(code) { const r = live(code); return r ? r.deck : null; },
    async addSeen(code, ids) { const r = live(code); if (r) { r.seen = r.seen || new Set(); ids.forEach((i) => r.seen.add(String(i))); } },
    async getSeen(code) { const r = live(code); return new Set(r && r.seen || []); },
    async setDone(code, id) { const r = live(code); if (r) (r.done = r.done || {})[id] = 1; },
    async getDone(code) { const r = live(code); return { ...(r && r.done || {}) }; },
    async getVer(code) { const r = live(code); return r ? r.ver : 1; },
    async players(code) { const r = live(code); return r ? { ...r.players } : {}; },
    async addPlayer(code, id, name) {
      const r = live(code);
      if (!r) return -1;
      if (Object.keys(r.players).length >= 2) return -1;
      r.players[id] = name; r.sw[id] = {};
      return Object.keys(r.players).length;
    },
    async swipe(code, id, tmdbId, vote) { const r = live(code); if (r) (r.sw[id] = r.sw[id] || {})[tmdbId] = vote; },
    async swipes(code, id) { const r = live(code); return r ? { ...(r.sw[id] || {}) } : {}; },
    async pickN(code) { const r = live(code); return r && r.pickn || 0; },
    async setPickN(code, n) { const r = live(code); if (r) r.pickn = n; },
    async getPick(code, n) { const r = live(code); return r && r.picks && r.picks[n] || null; },
    async putPick(code, n, pick) { const r = live(code); if (!r) return false; r.picks = r.picks || {}; if (r.picks[n]) return false; r.picks[n] = pick; return true; },
    async reset(code, deck) {
      const r = live(code);
      r.picks = {}; r.pickn = 0; r.done = {};
      r.deck = deck; r.ver += 1;
      for (const id of Object.keys(r.players)) r.sw[id] = {};
      return r.ver;
    },
  };
}

let store = null;
function getStore() {
  if (store) return store;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    const { Redis } = require("@upstash/redis");
    store = redisStore(new Redis({ url, token }));
  } else {
    store = memoryStore();
  }
  return store;
}

function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function newPlayerId() {
  return "p" + require("crypto").randomBytes(9).toString("hex");
}

const toCard = (item, desc = 200) => ({
  id: item.id,
  title: item.title || item.name || "?",
  year: (item.release_date || item.first_air_date || "").slice(0, 4) || null,
  poster: `https://image.tmdb.org/t/p/w500${item.poster_path}`,
  overview: (item.overview || "").slice(0, desc) || null,
  genres: genreNames(item.genre_ids),
  kind: "movie",
});

// Fetch a deck suitable for the match game.
// Mixes current hits with older favourites (so not everyone needs to be up to date). Each list is read from two random pages
// out of the first eight, everything is pooled and shuffled, and titles already dealt in this room (`exclude`) are skipped,
// so every fresh deck is in a different order with different titles.
async function fetchMatchDeck(lang, exclude = new Set()) {
  const key = String(process.env.TMDB_KEY || "").trim();
  if (!key) return [];
  const pages = () => { const a = 1 + Math.floor(Math.random() * 8); return [a, ((a + Math.floor(Math.random() * 7)) % 8) + 1]; };   // two different pages of 1..8
  try {
    const language = langOf(lang);
    const older = { "primary_release_date.lte": "2016-12-31", "vote_count.gte": "1000", sort_by: "vote_average.desc" };
    const sources = [["/trending/movie/week", {}], ["/movie/popular", {}], ["/movie/top_rated", {}], ["/discover/movie", older]];
    const calls = sources.flatMap(([path, extra]) => [...new Set(pages())].map((page) => tmdb(key, path, { ...extra, page, language })));
    const results = await Promise.allSettled(calls);
    const pool = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value.results || []);
    const seen = new Set();
    const fresh = [], repeats = [];
    for (const item of shuffle(pool)) {
      if (seen.has(item.id) || !item.poster_path) continue;
      seen.add(item.id);
      (exclude.has(String(item.id)) ? repeats : fresh).push(toCard(item));
    }
    // a small pool (or a very long game) can run out of unseen titles: top up with repeats rather than deal a short deck
    return shuffle(fresh.concat(fresh.length < 30 ? repeats : []).slice(0, 40));
  } catch (e) {
    console.error("fetchMatchDeck:", e.message);
    return [];
  }
}

// What a player needs to know about the room. Matches are the titles every player swiped right on.
async function roomState(s, code, playerId) {
  const players = await s.players(code);
  const ids = Object.keys(players);
  const swipes = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await s.swipes(code, id)])));
  const liked = (id) => new Set(Object.entries(swipes[id] || {}).filter(([, v]) => v === "r").map(([t]) => t));
  let matches = [];
  if (ids.length === 2) {
    const [a, b] = ids.map(liked);
    matches = [...a].filter((t) => b.has(t));
  }
  const partner = ids.find((id) => id !== playerId);
  const done = await s.getDone(code);
  return {
    players, swipes, matches,
    meDone: Boolean(players[playerId] && done[playerId]),
    partnerDone: Boolean(partner && done[partner]),
    playerCount: ids.length,
    partnerName: partner ? players[partner] : null,
    partnerSwipes: partner ? Object.keys(swipes[partner] || {}).length : 0,
    mySwiped: players[playerId] ? Object.keys(swipes[playerId] || {}) : [],
    myLiked: players[playerId] ? [...liked(playerId)] : [],
  };
}

// Handle all /match/* routes. Called from the main handler below.
async function handleMatch(req, res, pathname) {
  const method = req.method || "GET";
  const s = getStore();
  const route = pathname.match(/^\/match\/([A-Z0-9]{6})(?:\/(join|swipe|poll|fresh|pick|title|done))?$/i);
  const code = route ? route[1].toUpperCase() : "";
  const action = route ? route[2] || "" : "";

  // POST /match/new — create a room
  if (method === "POST" && pathname === "/match/new") {
    const deck = await fetchMatchDeck((await readBody(req)).lang);
    if (!deck.length) return send(res, 502, { error: "This site has no movie deck set up yet (TMDB key missing or rejected)." });
    let made = "";
    const pk = require("crypto").randomBytes(9).toString("hex");
    for (let i = 0; i < 8 && !made; i++) {
      const c = genCode();
      if (await s.create(c, deck, pk)) made = c;
    }
    if (!made) return send(res, 503, { error: "Couldn't make a room. Try again." });
    await s.addSeen(made, deck.map((d) => d.id));
    return send(res, 200, { code: made, deckSize: deck.length });
  }

  if (!route) return null;

  // POST /match/:room/fresh — new shuffled deck, clears swipes and matches for both players
  if (method === "POST" && action === "fresh") {
    if (!(await s.exists(code))) return send(res, 404, { error: "Room not found or expired" });
    const deck = await fetchMatchDeck((await readBody(req)).lang, await s.getSeen(code));
    if (!deck.length) return send(res, 502, { error: "Couldn't load a new deck. Try again." });
    const deckVersion = await s.reset(code, deck);
    await s.addSeen(code, deck.map((d) => d.id));
    return send(res, 200, { deck, deckVersion });
  }

  // POST /match/:room/join
  if (method === "POST" && action === "join") {
    const deck = await s.getDeck(code);
    if (!deck) return send(res, 404, { error: "Room not found or expired" });
    const body = await readBody(req);
    const playerId = newPlayerId();
    const count = await s.addPlayer(code, playerId, Array.from(String(body.name || "Player")).slice(0, 30).join(""));
    if (count < 0) return send(res, 409, { error: "Room is full" });
    const state = await roomState(s, code, playerId);
    return send(res, 200, { playerId, pk: await s.getPk(code), deck, deckVersion: await s.getVer(code), playerCount: count, partnerName: state.partnerName });
  }

  // POST /match/:room/swipe
  if (method === "POST" && action === "swipe") {
    if (!(await s.exists(code))) return send(res, 404, { error: "Room not found" });
    const { playerId, tmdbId, vote } = await readBody(req); // vote: "r" or "l"
    if (!playerId || !tmdbId || !["r", "l"].includes(vote)) {
      return send(res, 400, { error: "Need playerId, tmdbId, vote (r|l)" });
    }
    const players = await s.players(code);
    if (!players[playerId]) return send(res, 403, { error: "Unknown player" });

    await s.swipe(code, playerId, String(tmdbId), vote);
    // Written first, then read back: if the partner swiped right at the same moment, one of the two of you sees the match.
    let matched = false;
    if (vote === "r") {
      const partner = Object.keys(players).find((id) => id !== playerId);
      if (partner) matched = (await s.swipes(code, partner))[String(tmdbId)] === "r";
    }
    return send(res, 200, { ok: true, matched });
  }

  // POST /match/:room/done — this player has finished the deck (or tapped Done)
  if (method === "POST" && action === "done") {
    if (!(await s.exists(code))) return send(res, 404, { error: "Room not found" });
    const { playerId } = await readBody(req);
    if (!playerId || !(await s.players(code))[playerId]) return send(res, 403, { error: "Unknown player" });
    await s.setDone(code, playerId);
    return send(res, 200, { ok: true });
  }

  // GET /match/:room/poll — current room state; the deck is sent only when the caller's version is stale
  if (method === "GET" && action === "poll") {
    const url = new URL(req.url, "http://localhost");
    const playerId = url.searchParams.get("playerId") || "";
    if (!(await s.exists(code))) return send(res, 404, { error: "Room not found" });
    const deckVersion = await s.getVer(code);
    const st = await roomState(s, code, playerId);
    const out = {
      playerCount: st.playerCount,
      partnerName: st.partnerName,
      partnerSwipes: st.partnerSwipes,
      mySwiped: st.mySwiped,
      myLiked: st.myLiked,
      meDone: st.meDone,
      partnerDone: st.partnerDone,
      matches: st.matches,
      deckVersion,
      pickN: await s.pickN(code),
      known: Boolean(st.players[playerId]),
      ts: Date.now(),
    };
    if (out.known) out.pk = await s.getPk(code);
    if (String(url.searchParams.get("v") || "") !== String(deckVersion)) out.deck = await s.getDeck(code);
    return send(res, 200, out);
  }

  // GET /match/:room/pick?n=K — the pair's "Watch this tonight" title, NOT in the deck, recommended from what they liked.
  // Pick number N is made once per room and stored, so both phones always see the same title; without n you get the current one.
  // Seeds: titles both said yes to; else titles anyone in the room liked; else any deck title.
  if (method === "GET" && action === "pick") {
    const deck = await s.getDeck(code);
    if (!deck) return send(res, 404, { error: "Room not found or expired" });
    const key = String(process.env.TMDB_KEY || "").trim();
    if (!key) return send(res, 502, { error: "Recommendations need the site's TMDB key." });
    const url = new URL(req.url, "http://localhost");
    const want = Math.max(1, Math.min(50, parseInt(url.searchParams.get("n"), 10) || (await s.pickN(code)) || 1));
    let item = await s.getPick(code, want);
    if (!item) {
      const shown = new Set();
      for (let i = 1; i < want; i++) { const prev = await s.getPick(code, i); if (prev) shown.add(String(prev.pick.id)); }
      const inDeck = new Set(deck.map((d) => String(d.id)));
      const byId = (id) => deck.find((d) => String(d.id) === String(id));

      const st = await roomState(s, code, "");
      let seeds = st.matches.map(byId).filter(Boolean);
      if (!seeds.length) {
        const liked = new Set();
        for (const sw of Object.values(st.swipes)) for (const [id, v] of Object.entries(sw)) if (v === "r") liked.add(id);
        seeds = [...liked].map(byId).filter(Boolean);
      }
      if (!seeds.length) seeds = deck.slice();

      for (const seed of shuffle(seeds).slice(0, 3)) {
        try {
          const data = await tmdb(key, `/movie/${seed.id}/recommendations`, { language: langOf(url.searchParams.get("lang")) });
          const cands = (data.results || []).filter(
            (r) => r.poster_path && !inDeck.has(String(r.id)) && !shown.has(String(r.id))
          );
          if (!cands.length) continue;
          item = { pick: toCard(cands[Math.floor(Math.random() * Math.min(cands.length, 8))], 220), because: seed.title };
          break;
        } catch (e) {
          console.error("pick:", e.message);
        }
      }
      if (!item) return send(res, 404, { error: "No new pick found. Try again." });
      // two phones can ask at the same moment: whoever writes first wins, the other reads that one back
      if (await s.putPick(code, want, item)) await s.setPickN(code, want);
      else item = await s.getPick(code, want);
    }
    return send(res, 200, { pick: item.pick, because: item.because, n: want });
  }

  // GET /match/:room/title?id=TMDB_ID&region=XX — where to watch one title (streaming/rent/buy in the player's country) plus its IMDb id.
  // Availability data comes from TMDB's watch-provider feed, which is supplied by JustWatch.
  if (method === "GET" && action === "title") {
    if (!(await s.getDeck(code))) return send(res, 404, { error: "Room not found or expired" });
    const key = String(process.env.TMDB_KEY || "").trim();
    if (!key) return send(res, 502, { error: "Needs the site's TMDB key." });
    const url = new URL(req.url, "http://localhost");
    const id = String(url.searchParams.get("id") || "");
    if (!/^\d{1,9}$/.test(id)) return send(res, 400, { error: "Need a title id" });
    const region = /^[A-Z]{2}$/.test(url.searchParams.get("region") || "") ? url.searchParams.get("region") : "US";
    try {
      const d = await tmdb(key, `/movie/${id}`, { append_to_response: "watch/providers" });
      const wp = (((d["watch/providers"] || {}).results) || {})[region] || {};
      const names = (list) => (list || []).map((p) => ({ name: p.provider_name, logo: p.logo_path ? `https://image.tmdb.org/t/p/w92${p.logo_path}` : null }));
      return send(res, 200, {
        id: d.id, title: d.title, imdb: /^tt\d+$/.test(d.imdb_id || "") ? d.imdb_id : null, region,
        link: wp.link || null, stream: names(wp.flatrate), free: names([...(wp.free || []), ...(wp.ads || [])]), rent: names(wp.rent), buy: names(wp.buy),
      });
    } catch (e) {
      console.error("title:", e.message);
      return send(res, 502, { error: "Couldn't look that up. Try again." });
    }
  }

  // GET /match/:room — room info
  if (method === "GET" && !action) {
    const deck = await s.getDeck(code);
    if (!deck) return send(res, 404, { error: "Room not found or expired" });
    const st = await roomState(s, code, "");
    return send(res, 200, { code, playerCount: st.playerCount, deckSize: deck.length, totalMatches: st.matches.length });
  }

  return null; // not a match route
}


// This project only serves /match/*.
module.exports = async (req, res) => {
  const pathname = (new URL(req.url, "http://localhost")).pathname.replace(/\/+$/, "") || "/";
  if (pathname.startsWith("/match")) {
    try {
      const result = await handleMatch(req, res, pathname);
      if (result !== null) return;
    } catch (e) {
      console.error("match:", e);
      return send(res, 500, { error: "Something went wrong. Try again." });
    }
  }
  return send(res, 404, { error: "Not found" });
};
