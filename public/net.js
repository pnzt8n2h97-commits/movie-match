/* Movie Match live link: one direct phone-to-phone connection (WebRTC through PeerJS' free pairing broker), same idea as Rail Dash's co-op.
   It only carries instant events (a swipe, a new deck). The server stays the source of truth and the game keeps polling it,
   so if this link never forms (strict network, broker down) the game still works, just a second or two slower.
   Both phones must present the room's pairing key (handed out by the server on join) before any message is accepted.
   `?netlocal` swaps in a BroadcastChannel link between two tabs of the same browser, for testing without a network. */
(function () {
  const LOCAL = /[?&]netlocal/.test(location.search);
  const ICE = { iceServers: [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:global.stun.twilio.com:3478", "stun:stun.cloudflare.com:3478"] },
    { urls: ["turn:openrelay.metered.ca:80", "turn:openrelay.metered.ca:443", "turns:openrelay.metered.ca:443?transport=tcp"], username: "openrelayproject", credential: "openrelayproject" }
  ] };
  const KINDS = { swipe: 1, fresh: 1, done: 1 };   // fresh/done carry no data: they just tell the other phone to check the server now

  // Only plain, expected shapes get through
  function clean(m) {
    if (!m || typeof m !== "object" || !KINDS[m.k]) return null;
    if (m.k === "swipe") {
      if (!["r", "l"].includes(m.vote) || !/^\d{1,12}$/.test(String(m.id))) return null;
      return { k: "swipe", id: String(m.id), vote: m.vote, n: Math.max(0, Math.min(1000, parseInt(m.n, 10) || 0)) };
    }
    return { k: m.k };
  }

  const loadPeer = () => new Promise((res, rej) => {
    if (window.Peer) return res();
    const s = document.createElement("script"); s.src = "/vendor/peerjs.min.js"; s.onload = res; s.onerror = () => rej(new Error("no peerjs")); document.head.appendChild(s);
  });

  // ---- same-browser transport, for tests ----
  function localLink(o) {
    const ch = new BroadcastChannel("mm-" + o.code); let open = false, dead = false, timer = null;
    const me = o.host ? "host" : "guest", other = o.host ? "guest" : "host";
    const post = (d) => { try { ch.postMessage(Object.assign({ to: other, pk: o.pk }, d)); } catch (e) {} };
    const up = () => { if (!open) { open = true; o.onOpen && o.onOpen(); } };
    ch.onmessage = (e) => {
      const d = e.data; if (!d || d.to !== me || d.pk !== o.pk) return;
      if (d.hi) { post({ welcome: 1 }); up(); }
      else if (d.welcome) up();
      else if (d.bye) { if (open) { open = false; o.onClose && o.onClose(); } }
      else if (d.m) { const m = clean(d.m); if (m && open) o.onMsg && o.onMsg(m); }
    };
    if (!o.host) { const hi = () => { if (dead || open) return; post({ hi: 1 }); timer = setTimeout(hi, 1000); }; hi(); }
    return { send: (m) => { if (open) post({ m }); }, stop: () => { dead = true; clearTimeout(timer); post({ bye: 1 }); try { ch.close(); } catch (e) {} }, isOpen: () => open };
  }

  // ---- WebRTC transport: the room's creator is the host (peer id "mm-CODE"); the other phone dials it, and keeps redialling if the link drops ----
  function rtcLink(o) {
    let peer = null, conn = null, open = false, dead = false, tries = 0, redial = null;
    const api = { send: (m) => { try { if (open && conn) conn.send(m); } catch (e) {} }, stop, isOpen: () => open };
    function stop() { dead = true; clearTimeout(redial); try { conn && conn.close(); } catch (e) {} try { peer && peer.destroy(); } catch (e) {} }
    function closed(c) { if (conn !== c) return; conn = null; if (open) { open = false; o.onClose && o.onClose(); } if (!o.host) schedule(); }
    function adopt(c, handshakeDone) {
      let ok = handshakeDone;
      conn = c;
      c.on("open", () => { if (!o.host) { try { c.send({ hi: 1, pk: o.pk }); } catch (e) {} } });
      c.on("data", (d) => {
        if (!d || typeof d !== "object") return;
        if (!ok) {                                           // host: the first message must carry the pairing key
          if (d.hi && d.pk === o.pk) { ok = true; try { c.send({ welcome: 1, pk: o.pk }); } catch (e) {} open = true; o.onOpen && o.onOpen(); }
          else c.close();
          return;
        }
        if (d.welcome && !o.host) { if (d.pk === o.pk && !open) { open = true; tries = 0; clearTimeout(redial); o.onOpen && o.onOpen(); } return; }
        const m = clean(d); if (m && open) o.onMsg && o.onMsg(m);
      });
      c.on("close", () => closed(c));
      c.on("error", () => closed(c));
    }
    // guest: dial, and if the link isn't up after a few seconds (or drops later) dial again, backing off a little
    function dial() {
      clearTimeout(redial);
      if (dead || open || !peer || peer.destroyed) return;
      if (conn) { try { conn.close(); } catch (e) {} conn = null; }
      adopt(peer.connect("mm-" + o.code, { reliable: true, serialization: "json" }), true);   // the guest checks the host by its welcome message instead
      redial = setTimeout(dial, Math.min(4000 + tries++ * 1000, 10000));
    }
    function schedule() { if (dead || o.host) return; clearTimeout(redial); redial = setTimeout(dial, 2000); }
    function start() {
      loadPeer().then(() => {
        if (dead) return;
        peer = o.host ? new window.Peer("mm-" + o.code, { config: ICE }) : new window.Peer(undefined, { config: ICE });
        peer.on("disconnected", () => { if (!dead) try { peer.reconnect(); } catch (e) {} });
        if (o.host) {
          peer.on("connection", (c) => { if (conn && open) { c.close(); return; } if (conn) { try { conn.close(); } catch (e) {} } adopt(c, false); });
          // after a refresh the old registration can linger for a few seconds: retry the same id
          peer.on("error", (e) => { if (e && e.type === "unavailable-id" && !dead && tries++ < 10) { try { peer.destroy(); } catch (x) {} setTimeout(start, 2500); } });
        } else {
          peer.on("open", dial);
          peer.on("error", () => { if (!open) schedule(); });
        }
      }).catch(() => {});
    }
    start();
    return api;
  }

  // o: { code, pk, host, onOpen(), onClose(), onMsg(m) }
  window.MMNet = { open: (o) => (LOCAL ? localLink(o) : rtcLink(o)) };
})();
