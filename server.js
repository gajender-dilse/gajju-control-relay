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
const SESSION_TTL_MS = 45000; // host 45s chup rahe to session khatam
const MAX_FRAME_BYTES = 600 * 1024;

// galat code try karne walon ko rokna: ip -> {fails, until}
const attempts = new Map();

function now() { return Date.now(); }
function token() { return crypto.randomBytes(18).toString('hex'); }

function cleanup() {
  const t = now();
  for (const [code, s] of sessions) {
    if (t - s.hostSeen > SESSION_TTL_MS) sessions.delete(code);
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
    if (route === '/api/health') return sendJson(res, 200, { ok: true, sessions: sessions.size });     if (route === '/download' && req.method === 'GET') {       const apk = fs.readFileSync(path.join(__dirname, 'Gajju-Control.apk'));       res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="Gajju-Control.apk"', 'Content-Length': apk.length });       return res.end(apk);     }

    // ---- Android host ----
    if (route === '/api/host/hello' && req.method === 'POST') {
      const { code } = await readJson(req);
      if (!/^\d{6}$/.test(code || '')) return sendJson(res, 400, { error: 'code 6 digit ka hona chahiye' });
      const existing = sessions.get(code);
      if (existing && now() - existing.hostSeen < SESSION_TTL_MS) {
        return sendJson(res, 409, { error: 'ye code pehle se chal raha hai, app band karke dobara ON karo' });
      }
      const s = {
        code, hostKey: token(), hostSeen: now(),
        frame: null, frameSeq: 0, frameWaiters: [],
        commands: [], cmdSeq: 0, cmdWaiters: [],
        viewerToken: null, viewerSeen: 0,
      };
      sessions.set(code, s);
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
      return sendJson(res, 200, { ok: true, seq: s.frameSeq, viewer: !!(s.viewerToken && now() - s.viewerSeen < 20000) });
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

    // ---- iPhone viewer ----
    if (route === '/api/viewer/join' && req.method === 'POST') {
      const a = attempts.get(ip) || { fails: 0, until: 0, last: 0 };
      if (a.until && now() < a.until) {
        return sendJson(res, 429, { error: 'bahut baar galat code dala, 5 minute ruk kar try karo' });
      }
      const { code } = await readJson(req);
      const s = /^\d{6}$/.test(code || '') ? sessions.get(code) : null;
      if (!s || now() - s.hostSeen > SESSION_TTL_MS) {
        a.fails += 1; a.last = now();
        if (a.fails >= 10) { a.until = now() + 5 * 60 * 1000; a.fails = 0; }
        attempts.set(ip, a);
        return sendJson(res, 404, { error: 'code galat hai ya Android par Control ON nahi hai' });
      }
      attempts.delete(ip);
      // Ek samay par ek hi viewer — naya viewer purane ko hata deta hai
      s.viewerToken = token();
      s.viewerSeen = now();
      return sendJson(res, 200, { ok: true, viewerToken: s.viewerToken, seq: s.frameSeq });
    }

    function viewerSession() {
      const t = url.searchParams.get('token') || '';
      for (const s of sessions.values()) {
        if (s.viewerToken && s.viewerToken === t) return s;
      }
      return null;
    }

    if (route === '/api/viewer/frame' && req.method === 'GET') {
      const s = viewerSession();
      if (!s) return sendJson(res, 403, { error: 'session khatam, code dobara daalo' });
      s.viewerSeen = now();
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const reply = () => {
        if (!s.frame) return sendJson(res, 200, { ok: true, seq: s.frameSeq, empty: true });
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
      let s = null;
      for (const sess of sessions.values()) {
        if (sess.viewerToken && sess.viewerToken === body.token) s = sess;
      }
      if (!s) return sendJson(res, 403, { error: 'session khatam, code dobara daalo' });
      s.viewerSeen = now();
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
