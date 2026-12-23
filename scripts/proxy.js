// Reverse proxy: one public port (8000) for everything.
//
// The phone used to expose two ports: 8000 (ws-scrcpy, the stream) and 8001
// (keyd, the keyboard/app bridge). Each needed its own tunnel, and the second
// tunnel often never came up (rate limits, SSH fallbacks), so the browser
// could not reach keyd and every app tile said "Could not reach the phone."
//
// Now ws-scrcpy listens on 8002 and keyd on 8001, and this proxy on 8000
// routes the bridge paths to keyd and everything else (pages, assets, the
// WebSocket stream) to ws-scrcpy. One tunnel on 8000 covers both, so the
// bridge is reachable whenever the stream is.
const http = require('http');
const net = require('net');
const crypto = require('crypto');

// Set by the workflow when Nolune started this phone: every request must
// carry it, so the tunnel link alone opens nothing.
const PHONE_KEY = process.env.PHONE_KEY || '';

function allowed(req) {
  if (!PHONE_KEY) return true;
  const got = Buffer.from(String(req.headers['x-nolune-key'] || ''));
  const want = Buffer.from(PHONE_KEY);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const KEYD_PORT = 8001;
const WSSCRCPY_PORT = 8002;
const AUDIO_PORT = 8003;

function isBridgePath(pathname) {
  return pathname === '/k' || pathname === '/typing' || pathname === '/apps' ||
    pathname === '/launch' || pathname === '/state' || pathname === '/health' || pathname === '/end' ||
    pathname === '/dark';
}

// The phone's sound rides the same tunnel as the picture: the page asks this
// origin for /audio.mp3, and this proxy hands the request to the audio server.
function isAudioPath(pathname) {
  return pathname === '/audio.mp3' || pathname === '/audio' || pathname === '/audio/health';
}

function proxyHttp(req, res, port) {
  const upstream = http.request(
    { hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers },
    (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }
  );
  upstream.on('error', (e) => {
    res.statusCode = 502;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, message: 'phone bridge unreachable: ' + String(e.message).slice(0, 80) }));
  });
  req.pipe(upstream);
}

function proxyUpgrade(req, socket, head, port) {
  socket.setNoDelay(true);
  const upstream = net.connect(port, '127.0.0.1', () => {
    upstream.setNoDelay(true);
    let raw = req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n';
    for (const k in req.headers) raw += k + ': ' + req.headers[k] + '\r\n';
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

const server = http.createServer((req, res) => {
  if (!allowed(req)) {
    res.statusCode = 403;
    return res.end();
  }
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}
  if (pathname === '/health') {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ ok: true, proxy: true }));
  }
  const port = isBridgePath(pathname) ? KEYD_PORT : (isAudioPath(pathname) ? AUDIO_PORT : WSSCRCPY_PORT);
  proxyHttp(req, res, port);
});
server.on('upgrade', (req, socket, head) => {
  if (!allowed(req)) return socket.destroy();
  // /audio carries the phone's sound and the visitor's microphone.
  const audio = String(req.url || '').split('?')[0] === '/audio';
  proxyUpgrade(req, socket, head, audio ? AUDIO_PORT : WSSCRCPY_PORT);
});
server.listen(8000, '0.0.0.0', () => console.log('proxy listening on 8000 (bridge + stream)'));
server.on('error', (e) => { console.error('proxy failed to bind:', e.message); process.exit(1); });
