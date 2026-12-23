// Sound for the stream page.
//
// The video comes from ws-scrcpy, which sends no audio. scripts/audio.js on the
// runner captures the phone's sound and serves it as an endless MP3 on the same
// origin as the page, so this file only has to play it.
//
// Two things it must get right:
// 1. Browsers refuse to play sound until the visitor touches the page. The
//    visitor always clicks an app tile, so that click starts the sound. The
//    speaker button is there for anyone who wants it off and on again.
// 2. A live MP3 stream drifts behind. When the browser has buffered more than
//    about a second, jump to the live edge, so the bang in the game arrives
//    with the picture instead of seconds after it.
(function () {
  if ((location.hash || '').indexOf('action=stream') === -1) return;
  // Nolune plays the sound itself, with its own volume and microphone controls.
  // The phone stays at full volume (see audio.js) and Nolune's slider is the
  // only control, so the toolbar's volume buttons go, and the visitor's own
  // volume keys change their computer and not the phone.
  if (window.name === 'nolune-phone') {
    var style = document.createElement('style');
    style.textContent = '.control-button[title="Volume up"],.control-button[title="Volume down"]{display:none!important}';
    (document.head || document.documentElement).appendChild(style);
    ['keydown', 'keyup'].forEach(function (type) {
      window.addEventListener(type, function (e) {
        if (/^(Audio)?Volume(Up|Down|Mute)$/.test(e.code || e.key || '')) e.stopImmediatePropagation();
      }, true);
    });
    return;
  }
  if (window.__waveySound) return;
  window.__waveySound = true;

  var SRC = '/audio.mp3';
  var audio = new Audio();
  audio.src = SRC;
  audio.preload = 'auto';
  audio.volume = 1;
  audio.crossOrigin = 'anonymous';

  var wanted = true;     // the visitor wants sound
  var started = false;   // play() has been accepted once
  var btn = null;

  function label() {
    if (!btn) return;
    if (!started) btn.textContent = 'Sound: tap';
    else if (audio.paused || audio.muted || !wanted) btn.textContent = 'Sound: off';
    else btn.textContent = 'Sound: on';
  }

  function tryPlay() {
    if (!wanted) return;
    var p = audio.play();
    if (p && p.then) {
      p.then(function () { started = true; label(); }).catch(function () { label(); });
    } else {
      started = true;
      label();
    }
  }
  audio.addEventListener('playing', function () { started = true; label(); });
  audio.addEventListener('pause', label);
  audio.addEventListener('error', function () { started = false; label(); });
  // A dropped stream (a restart on the runner) recovers by itself.
  audio.addEventListener('stalled', function () { setTimeout(tryPlay, 1500); });
  audio.addEventListener('ended', function () { setTimeout(tryPlay, 1000); });

  // Keep the sound near the picture instead of seconds behind it.
  setInterval(function () {
    if (audio.paused || !audio.buffered || !audio.buffered.length) return;
    var end = audio.buffered.end(audio.buffered.length - 1);
    if (end - audio.currentTime > 1.2) {
      try { audio.currentTime = Math.max(0, end - 0.25); } catch (e) {}
    }
  }, 2000);

  function makeButton() {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Sound: tap';
    btn.style.cssText = [
      'position:fixed', 'top:8px', 'left:12px', 'z-index:2147482999',
      'background:rgba(12,6,26,.66)', 'border:1px solid rgba(255,255,255,.16)',
      'color:#efeaff', 'border-radius:999px', 'padding:5px 12px',
      "font-family:ui-rounded,'SF Pro Rounded','Segoe UI',system-ui,sans-serif",
      'font-size:12px', 'font-weight:600', 'cursor:pointer',
    ].join(';');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      wanted = !wanted;
      if (wanted) { audio.muted = false; tryPlay(); }
      else { audio.pause(); }
      label();
    });
    document.body.appendChild(btn);
  }

  function arm() {
    // The first gesture anywhere is the one that unblocks playback.
    function once() {
      document.removeEventListener('pointerdown', once, true);
      document.removeEventListener('keydown', once, true);
      document.removeEventListener('touchstart', once, true);
      tryPlay();
    }
    document.addEventListener('pointerdown', once, true);
    document.addEventListener('keydown', once, true);
    document.addEventListener('touchstart', once, true);
  }

  function boot() {
    makeButton();
    arm();
    label();
    // Some browsers allow it straight away (the visitor clicked before).
    tryPlay();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
