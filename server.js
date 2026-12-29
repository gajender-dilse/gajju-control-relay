// Gajju Control relay — zero dependencies.
// Android app screen frames bhejti hai, iPhone browser viewer leta hai,
// touch commands viewer se Android tak jaate hain. Sab memory mein, kuch save nahi hota.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8788;
const viewerHtml = fs.readFileSync(path.join(__dirname, 'public', 'viewer.html'));

// code -> session
const sessions = new Map();
const SESSION_TTL_MS = 120000; // host 2 minute chup rahe tabhi session khatam (flicker rokne ke liye lamba rakha)
const MAX_FRAME_BYTES = 600 * 1024;

// galat code try karne walon ko rokna: ip -> {fails, until}
const attempts = new Map();

function now() { return Date.now(); }
function token() { return crypto.randomBytes(18).toString('hex'); }

function cleanup() {
  const t = now();
  for (const [code, s] of sessions) {
    if (t - s.hostSeen > SESSION_TTL_MS) { sessions.delete(code); continue; }
    for (const [tok, seen] of s.viewers) if (t - seen > 90000) s.viewers.delete(tok);
  }
  for (const [ip, a] of attempts) {
    if (a.until && t > a.until && t - a.last > 10 * 60 * 1000) attempts.delete(ip);
  }
}
setInterval(cleanup, 15000).unref();

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 64 * 1024);
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { return {}; }
}

function wake(list) {
  const waiters = list.splice(0, list.length);
  for (const w of waiters) { clearTimeout(w.timer); w.fn(); }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const route = url.pathname;
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

    if (route === '/' || route === '/viewer') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(viewerHtml);
    }
    if (route === '/api/health') return sendJson(res, 200, { ok: true, sessions: sessions.size });
    if (route === '/download') {
      const apk = fs.readFileSync(path.join(__dirname, 'Gajju-Control.apk'));
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': apk.length, 'Content-Disposition': 'attachment; filename="Gajju-Control.apk"' });
      return res.end(apk);
    }

    // ---- Android host ----
    if (route === '/api/host/hello' && req.method === 'POST') {
      const { code } = await readJson(req);
      if (!/^\d{6}$/.test(code || '')) return sendJson(res, 400, { error: 'code 6 digit ka hona chahiye' });
      let s = sessions.get(code);
      if (s) {
        // App dobara connect ho rahi hai (connection toota tha) — purana session hi
        // aage badhao taaki viewer ki screen na kate. Sirf hostKey naya do.
        s.hostKey = token();
        s.hostSeen = now();
      } else {
        s = {
          code, hostKey: token(), hostSeen: now(),
          frame: null, frameSeq: 0, frameWaiters: [],
          commands: [], cmdSeq: 0, cmdWaiters: [],
          viewers: new Map(), // token -> last seen; kai viewer ek saath chal sakte hain
        };
        sessions.set(code, s);
      }
      return sendJson(res, 200, { ok: true, hostKey: s.hostKey });
    }

    if (route === '/api/host/frame' && req.method === 'POST') {
      const s = sessions.get(url.searchParams.get('code') || '');
      if (!s || s.hostKey !== url.searchParams.get('key')) return sendJson(res, 403, { error: 'galat code/key' });
      const buf = await readBody(req, MAX_FRAME_BYTES);
      if (buf.length < 100) return sendJson(res, 400, { error: 'frame khaali hai' });
      s.frame = buf;
      s.frameSeq += 1;
      s.hostSeen = now();
      wake(s.frameWaiters);
      return sendJson(res, 200, { ok: true, seq: s.frameSeq, viewer: [...s.viewers.values()].some((seen) => now() - seen < 20000) });
    }

    if (route === '/api/host/commands' && req.method === 'GET') {
      const s = sessions.get(url.searchParams.get('code') || '');
      if (!s || s.hostKey !== url.searchParams.get('key')) return sendJson(res, 403, { error: 'galat code/key' });
      s.hostSeen = now();
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const reply = () => {
        const cmds = s.commands.filter((c) => c.seq > since);
        sendJson(res, 200, { ok: true, seq: s.cmdSeq, commands: cmds });
      };
      if (s.cmdSeq > since) return reply();
      const waiter = { fn: reply, timer: setTimeout(reply, 25000) };
      s.cmdWaiters.push(waiter);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const i = s.cmdWaiters.indexOf(waiter);
        if (i >= 0) s.cmdWaiters.splice(i, 1);
      });
      return;
    }

    if (route === '/api/host/bye' && req.method === 'POST') {
      const { code, key } = await readJson(req);
      const s = sessions.get(code || '');
      if (s && s.hostKey === key) sessions.delete(code);
      return sendJson(res, 200, { ok: true });
    }

    // ---- iPhone viewer (bina code: sabse latest active host se auto-connect) ----
    if (route === '/api/viewer/join' && req.method === 'POST') {
      const { code } = await readJson(req);
      let s = null;
      if (/^\d{6}$/.test(code || '')) {
        const cand = sessions.get(code);
        if (cand && now() - cand.hostSeen <= SESSION_TTL_MS) s = cand;
      } else {
        for (const cand of sessions.values()) {
          if (now() - cand.hostSeen <= SESSION_TTL_MS && (!s || cand.hostSeen > s.hostSeen)) s = cand;
        }
      }
      if (!s) {
        return sendJson(res, 404, { error: 'Android par app ON karo, screen apne aap aa jayegi' });
      }
      // Kai viewer ek saath: naya viewer purane ko nahi hatata.
      // (Pehle hatata tha — Android + iPhone dono par page khula ho to dono
      //  baari-baari ek dusre ko hata kar screen flicker karte the.)
      const vt = token();
      s.viewers.set(vt, now());
      if (s.viewers.size > 8) { // bahut purane idle token saaf karo
        for (const [tok, seen] of s.viewers) if (now() - seen > 30000) s.viewers.delete(tok);
      }
      return sendJson(res, 200, { ok: true, viewerToken: vt, seq: s.frameSeq });
    }

    function viewerSession(tok) {
      const t = tok || url.searchParams.get('token') || '';
      for (const s of sessions.values()) {
        if (s.viewers.has(t)) { s.viewers.set(t, now()); return s; }
      }
      return null;
    }

    if (route === '/api/viewer/frame' && req.method === 'GET') {
      const s = viewerSession();
      if (!s) return sendJson(res, 403, { error: 'session khatam ho gaya' });
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const reply = () => {
        if (!s.frame || s.frameSeq <= since) return sendJson(res, 200, { ok: true, seq: s.frameSeq, empty: true });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': s.frame.length,
          'Cache-Control': 'no-store',
          'X-Frame-Seq': String(s.frameSeq),
        });
        res.end(s.frame);
      };
      if (s.frame && s.frameSeq > since) return reply();
      const waiter = { fn: reply, timer: setTimeout(reply, 20000) };
      s.frameWaiters.push(waiter);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const i = s.frameWaiters.indexOf(waiter);
        if (i >= 0) s.frameWaiters.splice(i, 1);
      });
      return;
    }

    if (route === '/api/viewer/cmd' && req.method === 'POST') {
      const body = await readJson(req);
      const s = viewerSession(body.token);
      if (!s) return sendJson(res, 403, { error: 'session khatam ho gaya' });
      const type = body.type;
      if (!['tap', 'swipe', 'key'].includes(type)) return sendJson(res, 400, { error: 'galat command' });
      const cmd = { seq: ++s.cmdSeq, type };
      for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2']) {
        if (body[k] !== undefined) cmd[k] = Math.min(1, Math.max(0, Number(body[k]) || 0));
      }
      if (type === 'key') cmd.action = ['back', 'home', 'recents'].includes(body.action) ? body.action : 'back';
      s.commands.push(cmd);
      if (s.commands.length > 50) s.commands.splice(0, s.commands.length - 50);
      wake(s.cmdWaiters);
      return sendJson(res, 200, { ok: true, seq: cmd.seq });
    }

    return sendJson(res, 404, { error: 'nahi mila' });
  } catch (e) {
    try { sendJson(res, 500, { error: 'server gadbad' }); } catch {}
  }
});

server.listen(PORT, () => console.log('gajju-control-relay listening on', PORT));
