// App selector over the stream page, in the style of a cloud-gaming launcher.
//
// ws-scrcpy's stream page is only a mirror: it has no app drawer. The list of
// apps lives in scripts/apps.json, the workflow copies it into __APPS, and the
// phone-side bridge (keyd.js) says which of them really installed and starts
// one when it is picked. Adding a game is one entry in that file.
//
// An entry with "kind": "link" has no package: it opens its "url" in a new tab
// instead of starting something on the phone (Fortnite is the one that needs
// this - its app is arm64-only and it refuses to run on this phone).
//
  // window.__KEYURL / __APPS are prepended by the workflow. When the key
  // bridge is proxied onto the same origin as the stream page (the current
  // setup), __KEYURL is empty and the page falls back to its own origin, so
  // the bridge is still reachable.
  (function () {
  var base = window.__KEYURL || window.location.origin || '';
  var apps = Array.isArray(window.__APPS) ? window.__APPS : [];
  if (!apps.length) return;
  if ((location.hash || '').indexOf('action=stream') === -1) return;

  var installed = null; // { "pkg": true|false }, or null while unknown
  var tiles = [];
  var wrap = null;
  var pill = null;
  var endPill = null;

  var css = [
    '.wx-wrap{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;',
    'background:radial-gradient(120% 120% at 20% 0%,rgba(56,32,120,.97) 0%,rgba(16,8,38,.98) 55%,rgba(7,3,15,.99) 100%);',
    "font-family:ui-rounded,'SF Pro Rounded','Segoe UI',system-ui,-apple-system,sans-serif;color:#f7f5ff}",
    '.wx-wrap[hidden]{display:none}',
    '.wx-box{width:min(800px,92vw);text-align:center;padding:0 4px}',
    '.wx-title{margin:0 0 6px;font-size:clamp(22px,3.4vw,32px);font-weight:800;letter-spacing:-.02em}',
    '.wx-sub{margin:0 0 22px;color:#b9b2d8;font-size:14.5px}',
    '.wx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px}',
    '.wx-tile{appearance:none;border:1px solid rgba(255,255,255,.16);border-radius:20px;padding:18px 14px;cursor:pointer;',
    'background:linear-gradient(180deg,rgba(255,255,255,.10),rgba(255,255,255,.03));color:inherit;font:inherit;',
    'display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;',
    'transition:transform .12s ease,border-color .12s ease,box-shadow .12s ease}',
    '.wx-tile:hover{transform:translateY(-2px);border-color:rgba(255,255,255,.34);box-shadow:0 18px 40px rgba(0,0,0,.45)}',
    '.wx-tile:disabled{cursor:default;opacity:.5;transform:none;box-shadow:none}',
    '.wx-tile.wx-off .wx-note{color:#ffb3c9}',
    '.wx-icon{width:64px;height:64px;border-radius:18px;display:grid;place-items:center;overflow:hidden;',
    'font-size:30px;font-weight:800;color:#fff;box-shadow:0 10px 26px rgba(0,0,0,.45)}',
    '.wx-icon img{width:100%;height:100%;object-fit:cover;display:block}',
    '.wx-name{font-weight:750;font-size:16px}',
    '.wx-tag{font-size:12.5px;color:#b9b2d8;min-height:16px}',
    '.wx-note{font-size:12px;color:#ffd2e4;min-height:15px;line-height:1.35}',
    '.wx-x{position:absolute;top:14px;right:16px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18);',
    'color:#efeaff;border-radius:999px;padding:6px 12px;font:inherit;font-size:13px;cursor:pointer}',
    '.wx-pill{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147482999;',
    'background:rgba(12,6,26,.66);border:1px solid rgba(255,255,255,.16);color:#efeaff;border-radius:999px;',
    'padding:5px 12px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;opacity:.5}',
    '.wx-pill:hover{opacity:1}',
    '.wx-pill[hidden]{display:none}',
    '.wx-end{position:fixed;top:8px;right:12px;z-index:2147482999;',
    'background:rgba(12,6,26,.66);border:1px solid rgba(255,255,255,.16);color:#ffe0e6;border-radius:999px;',
    'padding:5px 12px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;opacity:.7}',
    '.wx-end:hover{opacity:1}',
    '.wx-end[hidden]{display:none}',
    '.wx-foot{margin:18px 0 0;color:#8d86ab;font-size:12px}',
  ].join('');

  function make(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function note(tile, text) {
    tile.querySelector('.wx-note').textContent = text || '';
  }

  function busy(tile, on) {
    tile.disabled = !!on;
    var tag = tile.querySelector('.wx-tag');
    if (on) {
      tile.dataset.saved = tile.dataset.saved || tag.textContent;
      tag.textContent = 'Opening…';
    } else if (tile.dataset.saved) {
      tag.textContent = tile.dataset.saved;
    }
  }

  function applyInstalled() {
    tiles.forEach(function (tile) {
      var pkg = tile.dataset.pkg;
      if (!pkg) return; // a link tile: nothing is installed on the phone
      var state = installed ? installed[pkg] : undefined;
      if (state === false) {
        tile.disabled = true;
        note(tile, 'This app wasn\'t installed due to a glitch, please make a new session');
      } else if (state === true) {
        tile.disabled = false;
        note(tile, '');
      }
    });
  }

  function readJson(r) {
    return r.text().then(function (t) {
      try { return JSON.parse(t); }
      catch (e) { throw new Error('HTTP ' + r.status + ': ' + String(t).slice(0, 80)); }
    });
  }
  function originBase() {
    try { return window.location.origin || ''; } catch (e) { return ''; }
  }
  function bridgeBases() {
    // Relative (same origin) first: it never depends on a stringified host and
    // works whenever the page and the bridge share an origin, which is the
    // normal case now that both ride on one port.
    var out = [''];
    if (base && out.indexOf(base) === -1) out.push(base);
    var o = originBase();
    if (o && out.indexOf(o) === -1) out.push(o);
    return out;
  }
  // Try every base in turn, and retry once, so a transient failure or a
  // downed tunnel does not immediately become "Could not reach the phone."
  function fetchBridge(path, retries) {
    retries = (retries === undefined) ? 1 : retries;
    function run() {
      var bases = bridgeBases();
      var lastErr = null;
      function step(idx) {
        if (idx >= bases.length) return Promise.reject(lastErr || new Error('bridge unreachable'));
        return fetch(bases[idx] + path, { cache: 'no-store' })
          .then(readJson)
          .catch(function (e) { lastErr = e; return step(idx + 1); });
      }
      return step(0);
    }
    function attempt(n) {
      return run().catch(function (e) {
        if (n > 0) return new Promise(function (res) { setTimeout(res, 800); }).then(function () { return attempt(n - 1); });
        throw e;
      });
    }
    return attempt(retries);
  }
  function refresh() {
    if (!bridgeBases().length) return;
    fetchBridge('/apps')
      .then(function (d) {
        var map = {};
        ((d && d.apps) || []).forEach(function (a) {
          map[a.package] = a.installed;
        });
        installed = map;
        applyInstalled();
      })
      .catch(function () {});
  }

  function close() {
    window.__launcherOpen = false;
    if (wrap) wrap.hidden = true;
    if (pill) pill.hidden = false;
  }

  function open() {
    window.__launcherOpen = true;
    if (wrap) wrap.hidden = false;
    if (pill) pill.hidden = true;
    refresh();
  }

  function endSession() {
    if (!endPill) return;
    endPill.disabled = true;
    endPill.textContent = 'Ending…';
    // Inside a site that holds the phone (Nolune), tell the page first so it
    // stops the session and takes the phone off the screen at once.
    try {
      if (window.parent !== window) window.parent.postMessage({ nolune: 'end' }, location.origin);
    } catch (e) {}
    fetchBridge('/end')
      .catch(function () {})
      .then(function () {
        // The run is stopping; nothing more to do here.
      });
  }

  function launch(tile, app) {
    if (app.disabled) return;
    if (app.kind === 'link') {
      // Runs somewhere else entirely: the phone has nothing to start.
      window.open(app.url, '_blank', 'noopener');
      close();
      return;
    }
    note(tile, '');
    busy(tile, true);
    if (!bridgeBases().length) {
      busy(tile, false);
      return note(tile, 'The phone bridge is offline - reload the page.');
    }
    fetchBridge('/launch?pkg=' + encodeURIComponent(app.package))
      .then(function (d) {
        busy(tile, false);
        if (d && d.ok) return close();
        if (d && d.installed === false) {
          tile.disabled = true;
          return note(tile, d.message || 'Not available on this phone');
        }
        note(tile, (d && (d.message || d.detail)) || 'The phone could not open it.');
      })
      .catch(function (e) {
        busy(tile, false);
        var msg = String(e && e.message ? e.message : e).slice(0, 80);
        console.error('launcher: bridge fetch failed, bases=', bridgeBases(), 'err=', msg);
        note(tile, 'Could not reach the phone: ' + msg);
      });
  }

  function build() {
    var style = make('style');
    style.textContent = css;
    document.head.appendChild(style);

    wrap = make('div', 'wx-wrap');
    wrap.hidden = false;

    var box = make('div', 'wx-box');
    box.appendChild(make('div', 'wx-title', 'Choose what to open'));
    box.appendChild(make('div', 'wx-sub', 'This phone is yours alone. Pick an app and it opens on the screen.'));

    var grid = make('div', 'wx-grid');
    apps.forEach(function (app) {
      if (!app || !app.name) return;
      if (!app.package && app.kind !== 'link' && !app.disabled) return;
      var tile = make('button', 'wx-tile');
      tile.type = 'button';
      if (app.package) tile.dataset.pkg = app.package;
      // A game that cannot run on this phone stays visible, greyed out, with
      // the reason under it - a missing tile just looks like a bug.
      if (app.disabled) {
        tile.disabled = true;
        tile.classList.add('wx-off');
      }

      // The app's own logo, not a letter on a colour.
      var icon = make('div', 'wx-icon');
      icon.style.background = app.color || '#8b5cf6';
      if (app.icon) {
        var img = document.createElement('img');
        img.src = app.icon;
        img.alt = '';
        if (app.iconPad) {
          icon.style.padding = app.iconPad;
          img.style.objectFit = 'contain';
        }
        icon.appendChild(img);
      } else {
        icon.textContent = (app.name || '?').charAt(0);
      }
      tile.appendChild(icon);
      tile.appendChild(make('div', 'wx-name', app.name));
      tile.appendChild(make('div', 'wx-tag', app.tagline || ''));
      tile.appendChild(make('div', 'wx-note', app.note || ''));

      tile.addEventListener('click', function () {
        launch(tile, app);
      });
      tiles.push(tile);
      grid.appendChild(tile);
    });
    box.appendChild(grid);
    box.appendChild(make('div', 'wx-foot', 'Make a suggestion in the discord'));

    var x = make('button', 'wx-x', 'Back to phone');
    x.type = 'button';
    x.addEventListener('click', close);
    wrap.appendChild(x);
    wrap.appendChild(box);
    document.body.appendChild(wrap);

    pill = make('button', 'wx-pill', 'Apps');
    pill.type = 'button';
    pill.hidden = true;
    pill.addEventListener('click', open);
    document.body.appendChild(pill);

    endPill = make('button', 'wx-end', 'End session');
    endPill.type = 'button';
    endPill.addEventListener('click', endSession);
    document.body.appendChild(endPill);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      build();
      open();
    });
  } else {
    build();
    open();
  }
})();
