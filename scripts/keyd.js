// WASD -> Roblox's on-screen thumbstick, via adb `input motionevent`.
//
// Roblox ignores scrcpy's injected key codes (it only enables keyboard controls
// when Android reports a hardware keyboard), so the stick is dragged with real
// touches instead, and space taps the on-screen jump button the same way. The device boots landscape, but Roblox can still rotate it,
// so the screen size is derived from the live SurfaceOrientation rather than
// assumed -- that mismatch is what made earlier builds do nothing.
//
// This bridge also answers two questions the page cannot answer itself:
//   /typing  is a text field taking input right now? (Android's keyboard window)
//   /apps    which of scripts/apps.json is installed?  /launch?pkg= opens one.
// The typing answer is the fix for "typing in chat also presses buttons": while
// the keyboard window is up, every touch this bridge would send is refused.
const http = require('http');
const { spawn, exec } = require('child_process');

const BASE_W = parseInt(process.env.DEV_W || '640', 10);
const BASE_H = parseInt(process.env.DEV_H || '360', 10);
const APP_PACKAGES = (process.env.APP_PACKAGES || '')
  .trim()
  .split(/\s+/)
  .filter(Boolean);

const sh = spawn('adb', ['-s', 'localhost:5555', 'shell']);
sh.stdout.resume();
sh.stderr.resume();
sh.on('error', (e) => {
  lastError = 'adb missing: ' + String(e.message).slice(0, 80);
});
sh.on('exit', () => process.exit(0));

let rotation = 0;
let lastError = '';
let lastCommand = '';

function readRotation() {
  exec('adb -s localhost:5555 shell dumpsys input | grep -m1 -i SurfaceOrientation', (err, out) => {
    if (err) {
      lastError = String(err.message).slice(0, 120);
      return;
    }
    const m = /SurfaceOrientation:\s*(\d)/.exec(out || '');
    if (m) rotation = parseInt(m[1], 10) % 4;
  });
}
readRotation();
setInterval(readRotation, 5000).unref();

function screen() {
  return rotation === 1 || rotation === 3 ? { w: BASE_H, h: BASE_W } : { w: BASE_W, h: BASE_H };
}

// Roblox's touch controls move with the screen: TouchThumbstick and TouchJump
// size themselves off the short edge (<= 500px = phone layout) and sit in the
// corners at fixed pixel offsets, not fractions. These are those offsets, so a
// press lands on the control at any resolution we boot.
function layout() {
  const { w, h } = screen();
  if (Math.min(w, h) <= 500) {
    return {
      // phone: stick 70px at (25, h-90) or, with avatar abilities, 72px at (64, h-136)
      stick: { x: 80, y: h - 77, r: 35 },
      // phone: jump 72px at (w-136, h-136) or, classic, 70px at (w-95, h-90).
      // (w-80, h-77) is inside both, so one tap always hits the button.
      jump: [{ x: w - 80, y: h - 77 }],
    };
  }
  return {
    // tablet: stick 120px at (60, h-210) or, with avatar abilities, at (100, h-232)
    stick: { x: 140, y: h - 161, r: 60 },
    // tablet: jump 120px at (w-220, h-232) or, classic, at (w-170, h-210)
    jump: [{ x: w - 135, y: h - 161 }],
  };
}

function anchor() {
  const { w, h } = screen();
  return { ...layout().stick, w, h };
}

function cmd(c) {
  lastCommand = c;
  try {
    sh.stdin.write(c + '\n');
  } catch (e) {
    lastError = 'adb stdin closed: ' + String(e.message).slice(0, 80);
  }
}

const held = Object.create(null);
let touching = false;

function release() {
  const a = anchor();
  cmd('input motionevent MOVE ' + a.x + ' ' + a.y);
  cmd('input motionevent UP ' + a.x + ' ' + a.y);
  touching = false;
}

function update() {
  const a = anchor();
  const dx = (held.d ? 1 : 0) - (held.a ? 1 : 0);
  const dy = (held.s ? 1 : 0) - (held.w ? 1 : 0);
  if (dx || dy) {
    const len = Math.hypot(dx, dy);
    const x = Math.round(a.x + (dx / len) * a.r);
    const y = Math.round(a.y + (dy / len) * a.r);
    if (!touching) {
      cmd('input motionevent DOWN ' + a.x + ' ' + a.y);
      touching = true;
    }
    cmd('input motionevent MOVE ' + x + ' ' + y);
  } else if (touching) {
    release();
  }
}

// Spacebar, phone-side fallback path (the page normally sends its own touch,
// which is what makes jump-while-moving and hold-to-jump work). One tap on the
// corner spot above. JUMP_X / JUMP_Y (screen fractions) override it.
function jumpPoints() {
  const { w, h } = screen();
  const fx = parseFloat(process.env.JUMP_X || '');
  const fy = parseFloat(process.env.JUMP_Y || '');
  if (!isNaN(fx) && !isNaN(fy)) return [{ x: Math.round(w * fx), y: Math.round(h * fy) }];
  return layout().jump;
}

function jump() {
  // `input` only ever injects pointer 0, so the stick and the jump button
  // cannot be pressed at the same time. End the stick gesture, tap jump, then
  // grab the stick again: a jump while running keeps running, because Roblox
  // keeps the character's momentum through the jump.
  const wasTouching = touching;
  if (wasTouching) release();
  for (const p of jumpPoints()) {
    cmd('input motionevent DOWN ' + p.x + ' ' + p.y);
    cmd('input motionevent UP ' + p.x + ' ' + p.y);
  }
  if (wasTouching) update();
}

/* ------------------------------------------------------- is a keyboard up? */
// `dumpsys input_method` also dumps the keyboard app and takes over a second,
// which is far too slow to poll while a game runs. The window manager's own
// line for the keyboard window is small and is what UiAutomator-based tools
// read for the same question. The poll runs on its own adb shell so a slow
// dump can never sit in front of a movement command.
const IME_MARK = '__ime__';
let imeRaw = '';
let imeVisible = false;
let imeSamples = 0;
let imeSeen = '';

const imeShell = spawn('adb', ['-s', 'localhost:5555', 'shell']);
imeShell.stderr.resume();
imeShell.on('error', () => {});
imeShell.on('exit', () => {
  imeVisible = false;
});

function forgetKeys() {
  let had = false;
  for (const k of Object.keys(held)) {
    delete held[k];
    had = true;
  }
  if (had) update();
}

imeShell.stdout.on('data', (d) => {
  imeRaw += d.toString();
  if (imeRaw.length > 65536) imeRaw = imeRaw.slice(-8192);
  let at;
  while ((at = imeRaw.indexOf(IME_MARK)) !== -1) {
    const chunk = imeRaw.slice(0, at);
    imeRaw = imeRaw.slice(at + IME_MARK.length);
    const visible = /(?:isVisible|isOnScreen)=true/.test(chunk);
    imeSamples += 1;
    imeSeen = chunk.trim().slice(-160);
    if (visible && !imeVisible) {
      // A keyboard just opened. Let go of everything, so the key that opened a
      // text field cannot also be a finger on the thumbstick or jump button.
      forgetKeys();
      release();
      console.log('typing: keyboard opened - game touches paused');
    } else if (!visible && imeVisible) {
      console.log('typing: keyboard closed - game touches back on');
    }
    imeVisible = visible;
  }
});

setInterval(() => {
  try {
    imeShell.stdin.write(
      "dumpsys window InputMethod | grep -E 'isVisible=|isOnScreen='; echo " + IME_MARK + '\n',
    );
  } catch (e) {
    lastError = 'ime shell closed: ' + String(e.message).slice(0, 80);
  }
}, 500).unref();

/* ------------------------------------------------- is a Roblox game on? */
// The page turns the mouse wheel into a pinch inside a Roblox game (see
// keys.js), but Roblox's own menus and every other app need a real scroll.
// Roblox writes joining and leaving a game to its log; the last such line says
// where the visitor is. No log at all counts as "in a game", because a wrong
// guess there only costs scrolling in the menus.
const GAME_MARK = '__game__';
const ROBLOX = 'com.roblox.client';
const GAME_ON = ['! Joining game', '[FLog::Network] serverId:'];
const GAME_OFF = ['Time to disconnect replication data', 'leaveUGCGameInternal'];
const GAME_QUERY =
  "F=$(dumpsys window displays | grep -m1 mCurrentFocus); echo \"$F\"; case \"$F\" in *" + ROBLOX + '*) ' +
  'L=$(find /data/data/' + ROBLOX + "/ -name '*.log' -path '*logs*' 2>/dev/null | xargs -r ls -t 2>/dev/null | head -n 1); " +
  '[ -n "$L" ] && echo LOG && grep -F ' +
  [...GAME_ON, ...GAME_OFF].map((text) => "-e '" + text + "'").join(' ') +
  ' "$L" | tail -n 1 ;; esac; echo ' + GAME_MARK + '\n';
let gameRaw = '';
let inGame = false;
let gameWaiting = 0;

function readGame(text) {
  if (!text.includes(ROBLOX)) return false;
  if (!/^LOG\r?$/m.test(text)) return true;
  return GAME_ON.some((line) => text.includes(line));
}

const gameShell = spawn('adb', ['-s', 'localhost:5555', 'shell']);
gameShell.stderr.resume();
gameShell.stdin.on('error', () => {});
gameShell.on('error', () => {});
gameShell.on('exit', () => {
  inGame = false;
});
gameShell.stdout.on('data', (d) => {
  gameRaw = (gameRaw + d).slice(-16384);
  let at;
  while ((at = gameRaw.indexOf(GAME_MARK)) !== -1) {
    const now = readGame(gameRaw.slice(0, at));
    gameRaw = gameRaw.slice(at + GAME_MARK.length);
    gameWaiting = 0;
    if (now !== inGame) console.log('wheel: ' + (now ? 'zooms the Roblox camera' : 'scrolls'));
    inGame = now;
  }
});
setInterval(() => {
  // One question at a time: a slow phone must not collect a queue of them.
  if (gameWaiting && Date.now() - gameWaiting < 15000) return;
  gameWaiting = Date.now();
  gameShell.stdin.write(GAME_QUERY);
}, 1500).unref();

/* ------------------------------------------------------------ app launching */
let installed = null;

function refreshInstalled() {
  if (!APP_PACKAGES.length) {
    installed = new Set();
    return;
  }
  exec('adb -s localhost:5555 shell pm list packages', { maxBuffer: 1 << 22 }, (err, out) => {
    if (err) return;
    const set = new Set();
    String(out)
      .split('\n')
      .forEach((line) => {
        const m = /^package:(\S+)/.exec(line.trim());
        if (m) set.add(m[1]);
      });
    installed = set;
  });
}
refreshInstalled();
setInterval(refreshInstalled, 15000).unref();

// Frame-time jitter is mostly scheduling: an app's render threads, the encoder
// and Android's own services share four cores. Lift the app's threads above the
// encoder's default priority as soon as it is up, which is why this lives here
// and not in the workflow: the app starts when the visitor picks it.
function niceApp(pkg) {
  const inner =
    'for p in $(pidof ' + pkg + '); do for t in /proc/$p/task/*; do renice -n -8 -p ${t##*/} >/dev/null 2>&1; done; done';
  exec("adb -s localhost:5555 shell '" + inner + "'", () => {});
}

// `am start` with only the package resolves the launcher activity itself, so a
// renamed activity cannot break it; monkey is the fallback for images where
// that intent is refused. Some apps (Block Blast, Brawl Stars) ship several
// launcher activities and the package-only intent is ambiguous, so they get an
// explicit component first.
const LAUNCH_COMPONENTS = {
  'com.block.juggle': 'com.block.juggle/org.cocos2dx.javascript.AppActivity.Default',
  'com.supercell.brawlstars': 'com.supercell.brawlstars/.GameApp',
};

function tryAmStart(pkg, done) {
  const comp = LAUNCH_COMPONENTS[pkg];
  const cmd = comp
    ? `adb -s localhost:5555 shell am start -n ${comp}`
    : `adb -s localhost:5555 shell am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`;
  exec(cmd, (err, out) => {
    const text = String(out || '');
    if (!err && /Starting:|Activity:/i.test(text)) {
      niceApp(pkg);
      return done(true, 'am start');
    }
    done(false, text.trim().slice(0, 200));
  });
}

function startApp(pkg, done) {
  tryAmStart(pkg, (ok, detail) => {
    if (ok) return done(true, detail);
    exec(
      `adb -s localhost:5555 shell am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`,
      (err, out) => {
        const first = String(out || '');
        if (!err && /Starting:|Activity:/i.test(first)) {
          niceApp(pkg);
          return done(true, 'am start');
        }
        exec(
          `adb -s localhost:5555 shell monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`,
          (err2, out2) => {
            const second = String(out2 || '');
            if (!err2 && !/No activities found|monkey aborted/i.test(second)) {
              niceApp(pkg);
              return done(true, 'monkey');
            }
            const why = (first || second || String((err2 || err || {}).message || '')).trim();
            done(false, why.slice(0, 200) || 'the phone refused to start it');
          },
        );
      },
    );
  });
}

/* ------------------------------------------------------------ dark mode */
// One switch for the whole phone: Android's own dark theme, forced dark for
// apps that have none, and Chrome darkening web pages. Chrome reads its flags
// from this file at start (redroid is a debug build, so it is honoured); the
// same file also skips Chrome's welcome screens.
const CHROME_FLAGS_FILE = '/data/local/tmp/chrome-command-line';
const CHROME_FLAGS = '_ --disable-fre --no-default-browser-check --no-first-run';

exec(
  'adb -s localhost:5555 shell "[ -f ' + CHROME_FLAGS_FILE + " ] || echo '" + CHROME_FLAGS + "' > " + CHROME_FLAGS_FILE + '"',
  () => {},
);

function setDark(on, done) {
  const flags = on ? CHROME_FLAGS + ' --enable-features=WebContentsForceDark' : CHROME_FLAGS;
  const cmds = [
    'cmd uimode night ' + (on ? 'yes' : 'no'),
    'setprop debug.hwui.force_dark ' + (on ? 'true' : 'false'),
    "echo '" + flags + "' > " + CHROME_FLAGS_FILE,
    'chmod 644 ' + CHROME_FLAGS_FILE,
  ].join('; ');
  exec('adb -s localhost:5555 shell "' + cmds + '"', (err) => {
    exec('adb -s localhost:5555 shell pidof com.android.chrome', (err2, out) => {
      if (!err2 && String(out || '').trim()) {
        exec('adb -s localhost:5555 shell am force-stop com.android.chrome', () => startApp('com.android.chrome', () => {}));
      }
      done(!err);
    });
  });
}

http
  .createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/k') {
      // The user is typing in a text field on the phone: a touch here would
      // land on the keyboard they are aiming at, so it is dropped instead.
      if (imeVisible) return res.end('typing');
      const k = (u.searchParams.get('key') || '').toLowerCase();
      const down = u.searchParams.get('down') === '1';
      if (k === 'jump') {
        if (down && !held.jump) {
          held.jump = 1;
          jump();
        } else if (!down) {
          delete held.jump;
        }
      } else if (k.length === 1 && 'wasd'.indexOf(k) !== -1) {
        if (down) held[k] = 1;
        else delete held[k];
        update();
      }
    } else if (u.pathname === '/typing') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ typing: imeVisible, game: inGame, samples: imeSamples, seen: imeSeen }));
    } else if (u.pathname === '/apps') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify({
          apps: APP_PACKAGES.map((pkg) => ({
            package: pkg,
            installed: installed ? installed.has(pkg) : null,
          })),
        }),
      );
    } else if (u.pathname === '/launch') {
      res.setHeader('Content-Type', 'application/json');
      const pkg = (u.searchParams.get('pkg') || '').trim();
      if (!/^[A-Za-z0-9._]+$/.test(pkg)) {
        return res.end(JSON.stringify({ ok: false, message: 'bad package name' }));
      }
      if (installed && !installed.has(pkg)) {
        return res.end(
          JSON.stringify({
            ok: false,
            installed: false,
            message: 'This app did not install on this phone - see the run log.',
          }),
        );
      }
      startApp(pkg, (ok, detail) => res.end(JSON.stringify({ ok, installed: true, detail })));
      return;
    } else if (u.pathname === '/dark') {
      res.setHeader('Content-Type', 'application/json');
      const on = u.searchParams.get('on') === '1';
      setDark(on, (ok) => res.end(JSON.stringify({ ok, dark: on })));
      return;
    } else if (u.pathname === '/end') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => {
        try { exec('pkill -f "sleep 20000" || true'); } catch (e) {}
      }, 100);
      return;
    } else if (u.pathname === '/state') {
      // Open this in a tab if WASD stops working: it says what was sent and why.
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          rotation,
          screen: screen(),
          anchor: anchor(),
          jump: jumpPoints(),
          held: Object.keys(held),
          touching,
          typing: imeVisible,
          game: inGame,
          imeSamples,
          imeSeen,
          installed: installed ? [...installed] : null,
          lastCommand,
          lastError,
        }),
      );
      return;
    }
    res.end('ok');
  })
  .listen(8001, '0.0.0.0', () => console.log('keyd listening on 8001'));
