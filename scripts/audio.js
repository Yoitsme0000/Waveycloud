// Phone sound out, visitor microphone in.
//
// ws-scrcpy sends video only, so sound has its own path. scripts/phone-audio.jar
// runs inside the phone as root (source: scripts/phone-audio/PhoneAudio.java):
// it writes the phone's sound to stdout and feeds whatever arrives on stdin to
// every Android app that records from the microphone. adb carries both.
//
//   WebSocket /audio    phone -> page: one Opus packet per message (48 kHz
//                       stereo, 20 ms). page -> phone: the microphone, 24 kHz
//                       mono s16le. Text messages are JSON status:
//                       { sound, mic }.
//   GET /audio.mp3      the same sound as an endless MP3, for pages without a
//                       WebCodecs audio decoder.
//   GET /health         counters, for the workflow's log.
//
// The encoders run only while somebody listens. If anything here fails, the
// picture is untouched: this is a separate process on a separate port.
const { spawn, execFile } = require('child_process');
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.AUDIO_PORT || 8003);
const SERIAL = process.env.ADB_SERIAL || 'localhost:5555';
const JAR = '/data/local/tmp/phone-audio.jar';
const HELPER = process.env.AUDIO_HELPER
  ? JSON.parse(process.env.AUDIO_HELPER)
  : ['adb', '-s', SERIAL, 'shell', '-T', `CLASSPATH=${JAR} exec app_process / PhoneAudio`];
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const MAX_BACKLOG = 32 * 1024;   // ~2.5 s of Opus: a page this far behind skips ahead
const MIC_BACKLOG = 64 * 1024;

const listeners = new Set();     // WebSockets
const mp3Listeners = new Set();  // HTTP responses
let helper = null;
let helperTries = 0;
const ready = { sound: false, mic: false };
const count = { pcm: 0, loudest: 0, packets: 0, mp3Bytes: 0, micBytes: 0 };

function log(...parts) {
  console.log('[audio]', ...parts);
}

function announce() {
  const text = JSON.stringify(ready);
  for (const ws of listeners) if (ws.readyState === 1) ws.send(text);
}

// ---- the phone's own volume ----------------------------------------------
// The recording comes after Android's media volume, so a phone turned down is
// quiet (or silent) here whatever the page's slider says. It is kept at full
// and the page's slider does the rest. Android remembers a volume per output,
// so this only counts once the recording is running. 15 is Android's usual top
// step; a phone with another one names its range in the answer.
const VOLUME = process.env.AUDIO_VOLUME_CMD
  ? JSON.parse(process.env.AUDIO_VOLUME_CMD)
  : ['adb', '-s', SERIAL, 'shell', 'cmd', 'media_session', 'volume'];
let volumeBusy = false;

function fullVolume(step = 15, last = false) {
  if (volumeBusy) return;
  volumeBusy = true;
  execFile(VOLUME[0], [...VOLUME.slice(1), '--stream', '3', '--set', String(step), '--get'], { timeout: 10000 }, (error, out, err) => {
    volumeBusy = false;
    const text = `${out || ''} ${err || ''}`.trim();
    const top = Number((/\[\d+\.\.(\d+)\]/.exec(text) || [])[1]) || step;
    if (top !== step && !last) return fullVolume(top, true);
    if (error || /error/i.test(text)) log('could not set the phone volume:', (text || error.message).slice(0, 200));
    else log(`phone volume set to ${step}`);
  });
}

// ---- the helper inside the phone -----------------------------------------
function startHelper() {
  helperTries += 1;
  log(`starting the phone's audio helper, try ${helperTries}`);
  const child = spawn(HELPER[0], HELPER.slice(1));
  helper = child;
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk) => {
    count.pcm += chunk.length;
    if (!count.loudest) {
      for (let i = 0; i + 1 < chunk.length; i += 2) {
        const level = Math.abs(chunk.readInt16LE(i));
        if (level > 32) { count.loudest = level; log('the phone is making sound'); break; }
      }
    }
    opus.feed(chunk);
    mp3.feed(chunk);
  });
  let line = '';
  child.stderr.on('data', (chunk) => {
    line += chunk;
    const lines = line.split('\n');
    line = lines.pop().slice(-500);
    for (const raw of lines) {
      const text = raw.trim();
      if (!text) continue;
      log('phone:', text.slice(0, 300));
      if (text === 'sound ready') { ready.sound = true; announce(); fullVolume(); setTimeout(fullVolume, 4000); }
      if (text === 'mic ready') { ready.mic = true; announce(); }
      if (text.startsWith('mic off')) { ready.mic = false; announce(); }
    }
  });
  let done = false;
  const finish = (why) => {
    if (done) return;
    done = true;
    helper = null;
    ready.sound = false;
    ready.mic = false;
    announce();
    log(`the phone's audio helper stopped (${why}) - restarting`);
    setTimeout(startHelper, 3000);
  };
  child.on('exit', (code) => finish(`exit ${code}`));
  child.on('error', (e) => finish(e.message));
}

// ---- encoders ------------------------------------------------------------
// ffmpeg reads PCM on stdin; it is started by the first listener and closed
// when the last one leaves.
function encoder(name, args, wanted, onData) {
  let child = null;
  let lastStart = 0;
  return {
    feed(chunk) {
      if (!wanted()) return this.stop();
      if (!child) {
        if (Date.now() - lastStart < 2000) return;
        lastStart = Date.now();
        const mine = spawn(FFMPEG, [
          '-hide_banner', '-loglevel', 'error',
          '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0',
          '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
          ...args, '-flush_packets', '1', 'pipe:1',
        ]);
        child = mine;
        const take = onData();
        mine.stdout.on('data', take);
        mine.stdin.on('error', () => {});
        mine.stderr.on('data', (b) => log(`${name}:`, String(b).trim().slice(0, 300)));
        const gone = (why) => {
          if (child !== mine) return;
          child = null;
          log(`${name} encoder stopped (${why})`);
        };
        mine.on('exit', (code) => gone(`exit ${code}`));
        mine.on('error', (e) => gone(e.message));
      }
      if (child.stdin.writableLength < 192000) child.stdin.write(chunk);
    },
    stop() {
      if (!child) return;
      const old = child;
      child = null;
      old.kill('SIGKILL');
    },
  };
}

// Splits an Ogg stream back into Opus packets (RFC 3533 pages and lacing).
function oggPackets(onPacket) {
  let held = Buffer.alloc(0);
  let part = [];
  return (chunk) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    while (held.length >= 27) {
      if (held.toString('latin1', 0, 4) !== 'OggS') {
        const next = held.indexOf('OggS', 1, 'latin1');
        held = next < 0 ? held.subarray(-3) : held.subarray(next);
        part = [];
        if (next < 0) return;
        continue;
      }
      const segments = held[26];
      const start = 27 + segments;
      if (held.length < start) return;
      let size = 0;
      for (let i = 0; i < segments; i++) size += held[27 + i];
      if (held.length < start + size) return;
      let at = start;
      for (let i = 0; i < segments; i++) {
        const lace = held[27 + i];
        if (lace) part.push(held.subarray(at, at + lace));
        at += lace;
        if (lace < 255) {
          const packet = Buffer.concat(part);
          part = [];
          const head = packet.toString('latin1', 0, 8);
          if (packet.length && head !== 'OpusHead' && head !== 'OpusTags') onPacket(packet);
        }
      }
      held = held.subarray(start + size);
    }
  };
}

const opus = encoder(
  'opus',
  ['-c:a', 'libopus', '-b:a', '96k', '-application', 'lowdelay', '-frame_duration', '20', '-page_duration', '20000', '-f', 'ogg'],
  () => listeners.size > 0,
  () => oggPackets((packet) => {
    count.packets += 1;
    for (const ws of listeners) {
      if (ws.readyState === 1 && ws.bufferedAmount < MAX_BACKLOG) ws.send(packet, { binary: true });
    }
  }),
);

const mp3 = encoder(
  'mp3',
  ['-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-f', 'mp3'],
  () => mp3Listeners.size > 0,
  () => (chunk) => {
    count.mp3Bytes += chunk.length;
    for (const res of mp3Listeners) if (res.writableLength < 128 * 1024) res.write(chunk);
  },
);

// ---- serving ---------------------------------------------------------------
const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/health' || path === '/audio/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, ...ready, listeners: listeners.size + mp3Listeners.size, ...count }));
  }
  if (path === '/audio.mp3' || path === '/audio') {
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'cache-control': 'no-store, no-cache, must-revalidate',
      'x-accel-buffering': 'no',
    });
    if (req.method === 'HEAD') return res.end();
    res.flushHeaders();
    mp3Listeners.add(res);
    const drop = () => mp3Listeners.delete(res);
    res.on('close', drop);
    res.on('error', drop);
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});

const sockets = new WebSocketServer({ server, path: '/audio', maxPayload: 16 * 1024, perMessageDeflate: false });
sockets.on('connection', (ws) => {
  ws.alive = true;
  listeners.add(ws);
  log(`page joined (${listeners.size} now)`);
  ws.send(JSON.stringify(ready));
  if (ready.sound) fullVolume();
  ws.on('message', (data, binary) => {
    if (!binary || !helper || !ready.mic || data.length % 2) return;
    if (!count.micBytes) log('microphone sound is arriving');
    count.micBytes += data.length;
    if (helper.stdin.writableLength < MIC_BACKLOG) helper.stdin.write(data);
  });
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => {
    listeners.delete(ws);
    log(`page left (${listeners.size} now)`);
  });
});

// A page that vanished without closing (laptop lid, lost wifi) is dropped.
setInterval(() => {
  for (const ws of listeners) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000).unref();

server.listen(PORT, '127.0.0.1', () => {
  log(`listening on ${PORT}`);
  startHelper();
});
server.on('error', (e) => {
  log('failed to bind:', e.message);
  process.exit(1);
});
process.on('exit', () => {
  opus.stop();
  mp3.stop();
  if (helper) helper.kill();
});
