// Injected into the ws-scrcpy page by the workflow.
//
// Does four things:
//   1. opens the stream itself, preferring the WebCodecs player (hardware
//      decode in Chrome = the lowest-delay path) and falling back to H264;
//   2. turns WASD / arrows into a finger on Roblox's thumbstick, and space
//      into a finger on its jump button -- both sent through the stream's own
//      touch channel, so there is no extra network hop and no adb process per
//      key press, and the two fingers are independent (move and jump at once);
//   3. falls back to the phone-side key bridge whenever the page has no stream
//      to touch yet;
//   4. turns the mouse wheel into a two-finger pinch inside a Roblox game.
//
// window.__KEYURL / __DEVW / __DEVH are prepended by the workflow.
(function () {
  // Relative (empty) when __KEYURL is unset: same-origin fetches work even if
  // window.location.origin is unusable, and both bridge and stream now share one port.
  var base = window.__KEYURL || '';

  // ---- 0. never touch the game while a text field is being typed into -----
  // Typing in Roblox's chat puts a keyboard on the phone's screen, and every
  // letter typed on this keyboard also used to drag the thumbstick and tap the
  // jump button. The phone-side bridge answers "is a keyboard up?" (the window
  // manager's own keyboard window, which is cheap to read) and the keys below
  // are ignored while it says yes. 400ms is the page's share of the delay; the
  // phone answers every 500ms, so the worst case is under a second.
  var phoneTyping = false;
  var inGame = false; // a Roblox game is on the screen (see keyd.js)
  // Second, page-side guard for the same problem. The phone's answer takes up
  // to a second to arrive, and while it is stale a W press would put a finger
  // down on the on-screen keyboard - which is exactly how typing gained extra
  // letters. So any key that is not one of the four movement keys or space
  // means a text field is being used: hold the game controls off for 1.5s.
  // Movement keys never set this, so walking never pauses itself.
  var typedAt = 0;
  var TYPING_HOLD = 1500;
  // When the phone stops answering (it ended, or the line dropped) the asks
  // slow down - 0.4s, 0.8s, 1.6s ... up to 15s - instead of failing twice a
  // second, and a 404 (the site says this phone is no longer yours) ends them.
  var typingFails = 0;
  function askTyping() {
    fetch(base + '/typing', { cache: 'no-store' })
      .then(function (r) {
        if (r.status === 404) throw 'gone';
        if (!r.ok) throw 'down';
        return r.text().then(function (t) { try { return JSON.parse(t); } catch (e) { return null; } });
      })
      .then(function (d) {
        typingFails = 0;
        var t = !!(d && d.typing);
        if (t && !phoneTyping) releaseStick(), releaseJump();
        phoneTyping = t;
        inGame = !!(d && d.game);
        if (!inGame) endPinch();
        setTimeout(askTyping, 400);
      })
      .catch(function (why) {
        if (why === 'gone') return;
        typingFails = Math.min(typingFails + 1, 6);
        phoneTyping = false;
        setTimeout(askTyping, Math.min(15000, 400 * Math.pow(2, typingFails)));
      });
  }
  setTimeout(askTyping, 400);

  // ---- 1. auto-open the stream -------------------------------------------
  var opened = false;
  function autoOpen() {
    if (opened || (location.hash && location.hash.indexOf('action=stream') !== -1)) return;
    var links = document.querySelectorAll('a[href*="action=stream"]');
    if (!links.length) return;
    var want = typeof window.VideoDecoder === 'function' ? 'player=webcodecs' : 'player=mse';
    for (var i = 0; i < links.length; i++) {
      if (links[i].href.indexOf(want) !== -1) {
        opened = true;
        location.href = links[i].href;
        return;
      }
    }
  }
  setInterval(autoOpen, 2000);

  // ---- plumbing -----------------------------------------------------------
  var map = {
    KeyW: 'w',
    KeyA: 'a',
    KeyS: 's',
    KeyD: 'd',
    ArrowUp: 'w',
    ArrowLeft: 'a',
    ArrowDown: 's',
    ArrowRight: 'd',
    Space: 'jump',
  };
  var held = Object.create(null);

  function send(k, down) {
    try {
      fetch(base + '/k?key=' + k + '&down=' + (down ? 1 : 0), {
        mode: 'no-cors',
        keepalive: true,
      });
    } catch (e) {}
  }

  function isTextKey(e) {
    var k = e.key;
    if (!k) return false;
    if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta' || k === 'CapsLock') return false;
    return k.length === 1 || k === 'Backspace' || k === 'Enter' || k === 'Delete';
  }

  function controlsPaused() {
    return phoneTyping || window.__launcherOpen || Date.now() - typedAt < TYPING_HOLD;
  }

  function typing(t) {
    if (!t || !t.tagName) return false;
    var n = t.tagName.toLowerCase();
    if (n === 'input' || n === 'textarea' || n === 'select' || t.isContentEditable) return true;
    return !!(t.closest && t.closest('.xterm'));
  }

  function devSize() {
    var c = document.querySelector('canvas.video-layer');
    if (c && c.width > 100 && c.height > 100) return { w: c.width, h: c.height };
    var v = document.querySelector('video.video-layer');
    if (v && v.videoWidth > 100 && v.videoHeight > 100) return { w: v.videoWidth, h: v.videoHeight };
    if (window.__DEVW > 100 && window.__DEVH > 100) return { w: window.__DEVW, h: window.__DEVH };
    return null;
  }

  // ws-scrcpy listens on document.body and ignores any event whose target is
  // not its touch canvas, so everything is dispatched straight at that canvas.
  function canvasEl() {
    if (typeof window.Touch !== 'function' || typeof window.TouchEvent !== 'function') return null;
    var el = document.querySelector('canvas.touch-layer');
    if (!el || !el.getBoundingClientRect) return null;
    var r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 40 ? el : null;
  }

  // Escape hatch: add &keys=bridge to the stream URL to go back to the
  // phone-side bridge without a new run.
  function forcedBridge() {
    return /(?:[?&#]|^)keys=bridge/.test((location.search || '') + (location.hash || ''));
  }

  function pageTouchOk() {
    return !forcedBridge() && !!(canvasEl() && devSize());
  }

  // Roblox sizes its touch controls off the short edge (<= 500px = phone
  // layout) and pins them to the corners with pixel offsets, not fractions:
  //   stick  70px at (25, h-90)      or 72px at (64, h-136) with abilities
  //   jump   70px at (w-95, h-90)    or 72px at (w-136, h-136) with abilities
  // The points below sit inside both variants, so one finger is enough.
  function layout(w, h) {
    if (Math.min(w, h) <= 500) {
      return { stick: { x: 80, y: h - 77, r: 35 }, jump: { x: w - 80, y: h - 77 } };
    }
    return { stick: { x: 140, y: h - 161, r: 60 }, jump: { x: w - 135, y: h - 161 } };
  }

  // ws-scrcpy letterboxes the video inside the canvas and removes that
  // letterbox from client coordinates itself, so aim at the content box.
  function toClient(el, w, h, x, y) {
    var rect = el.getBoundingClientRect();
    var cw = el.clientWidth || rect.width;
    var ch = el.clientHeight || rect.height;
    var ratio = w / h;
    var boxW = cw;
    var boxH = ch;
    var left = 0;
    var top = 0;
    if (Math.round(1e5 * ratio) > Math.round((1e5 * cw) / ch)) {
      boxH = Math.ceil(cw / ratio);
      top = (ch - boxH) / 2;
    } else if (Math.round(1e5 * ratio) < Math.round((1e5 * cw) / ch)) {
      boxW = Math.ceil(ch * ratio);
      left = (cw - boxW) / 2;
    }
    return {
      x: rect.left + left + (x / w) * boxW,
      y: rect.top + top + (y / h) * boxH,
    };
  }

  // ws-scrcpy numbers fingers from 0 and also calls the mouse finger 0, so the
  // first finger sent here used to BE the mouse: dragging to look around while
  // walking threw the thumbstick's finger across the screen. A touch outside
  // the picture takes number 0 without anything being sent to the phone, which
  // leaves it to the mouse. It is never lifted, and repeating it is harmless.
  var MOUSE_FINGER = 499;

  function fire(el, type, id, cx, cy) {
    if (type === 'touchstart' && id !== MOUSE_FINGER) {
      var rect = el.getBoundingClientRect();
      fire(el, 'touchstart', MOUSE_FINGER, rect.left - 100, rect.top - 100);
    }
    try {
      var t = new window.Touch({
        identifier: id,
        target: el,
        clientX: cx,
        clientY: cy,
        pageX: cx,
        pageY: cy,
        screenX: cx,
        screenY: cy,
        radiusX: 8,
        radiusY: 8,
        rotationAngle: 0,
        force: type === 'touchend' ? 0 : 1,
      });
      el.dispatchEvent(
        new window.TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          touches: type === 'touchend' ? [] : [t],
          targetTouches: type === 'touchend' ? [] : [t],
          changedTouches: [t],
        }),
      );
    } catch (e) {}
  }

  // ---- 2. movement: one finger on the thumbstick --------------------------
  var stick = null;
  var stickSeq = 500;
  var stickMode = null; // 'page' while the stream can take touches, else 'bridge'

  function releaseStick() {
    if (!stick) return;
    fire(stick.el, 'touchend', stick.id, stick.cx, stick.cy);
    stick = null;
  }

  function updateStick() {
    var dx = (held.d ? 1 : 0) - (held.a ? 1 : 0);
    var dy = (held.s ? 1 : 0) - (held.w ? 1 : 0);
    if (!dx && !dy) {
      releaseStick();
      return;
    }
    var el = canvasEl();
    var size = devSize();
    if (!el || !size) {
      releaseStick();
      return;
    }
    var L = layout(size.w, size.h);
    var len = Math.sqrt(dx * dx + dy * dy);
    var to = toClient(el, size.w, size.h, L.stick.x + (dx / len) * L.stick.r, L.stick.y + (dy / len) * L.stick.r);
    if (!stick) {
      var at = toClient(el, size.w, size.h, L.stick.x, L.stick.y);
      stick = { id: stickSeq++, el: el, cx: at.x, cy: at.y };
      fire(el, 'touchstart', stick.id, at.x, at.y);
    }
    fire(el, 'touchmove', stick.id, to.x, to.y);
    stick.cx = to.x;
    stick.cy = to.y;
  }

  function pressMove(k) {
    if (held[k]) return;
    held[k] = 1;
    if (stickMode === null) stickMode = pageTouchOk() ? 'page' : 'bridge';
    if (stickMode === 'page') updateStick();
    else send(k, 1);
  }

  function releaseMove(k) {
    if (!held[k]) return;
    delete held[k];
    if (stickMode === 'page') {
      updateStick();
    } else {
      send(k, 0);
    }
    if (!held.w && !held.a && !held.s && !held.d) {
      releaseStick();
      stickMode = null;
    }
  }

  // ---- 3. space: its own finger on the jump button ------------------------
  var jumpTouch = null;
  var jumpPulse = null;
  var jumpBridge = false;
  var jumpSeq = 1;

  function pressJump() {
    var el = canvasEl();
    var size = devSize();
    if (el && size && !forcedBridge()) {
      releaseJump();
      var L = layout(size.w, size.h);
      var at = toClient(el, size.w, size.h, L.jump.x, L.jump.y);
      jumpTouch = { id: jumpSeq++, el: el, cx: at.x, cy: at.y };
      fire(el, 'touchstart', jumpTouch.id, at.x, at.y);
      // Roblox keeps jumping on landing while the button is held; the pulses
      // cover client versions that only jump on a fresh press.
      jumpPulse = setInterval(function () {
        if (!jumpTouch) return;
        fire(jumpTouch.el, 'touchend', jumpTouch.id, jumpTouch.cx, jumpTouch.cy);
        fire(jumpTouch.el, 'touchstart', jumpTouch.id, jumpTouch.cx, jumpTouch.cy);
      }, 250);
      return;
    }
    // No stream on this page (yet): let the phone-side bridge tap for us.
    jumpBridge = true;
    send('jump', 1);
    jumpPulse = setInterval(function () {
      if (!jumpBridge) return;
      send('jump', 0);
      setTimeout(function () {
        if (jumpBridge) send('jump', 1);
      }, 80);
    }, 350);
  }

  function releaseJump() {
    if (jumpPulse) {
      clearInterval(jumpPulse);
      jumpPulse = null;
    }
    if (jumpTouch) {
      fire(jumpTouch.el, 'touchend', jumpTouch.id, jumpTouch.cx, jumpTouch.cy);
      jumpTouch = null;
    }
    if (jumpBridge) {
      jumpBridge = false;
      send('jump', 0);
    }
  }

  // ---- 4. wheel: a pinch on Roblox's camera ------------------------------
  // ws-scrcpy sends a wheel notch as a mouse event. In a Roblox game that
  // flips the client from touch to mouse controls and back, which resets its
  // camera; a trackpad's tiny steps each count as a full notch; and Android
  // drops the notch altogether while a finger (the thumbstick) is down. A
  // pinch is what the touch camera expects: it zooms smoothly and works while
  // walking, because Roblox leaves the thumbstick's finger out of it.
  // The fingers stay between the thumbstick's side and the jump button.
  var PINCH_STEP = 25; // px between the fingers per notch = Roblox's own wheel step
  var PINCH_MOST = 100; // px still to go: a hard spin stops soon after the hand does
  var PINCH_SPEED = 9; // px per tick
  var pinch = null;
  var pinchLeft = 0; // px still to spread (+, zoom in) or close (-, zoom out)
  var pinchTimer = null;
  var pinchIdle = 0;
  var pinchSeq = 900;

  function pinchPoint(p, side) {
    return toClient(p.el, p.w, p.h, p.w * 0.6, p.h * 0.45 + (side * p.gap) / 2);
  }

  function firePinch(type, p) {
    var a = pinchPoint(p, -1);
    var b = pinchPoint(p, 1);
    fire(p.el, type, p.id, a.x, a.y);
    fire(p.el, type, p.id + 1, b.x, b.y);
  }

  function liftPinch() {
    if (!pinch) return;
    var old = pinch;
    pinch = null;
    firePinch('touchend', old);
  }

  function endPinch() {
    if (pinchTimer) clearInterval(pinchTimer);
    pinchTimer = null;
    pinchLeft = 0;
    liftPinch();
  }

  function stepPinch() {
    if (!pinchLeft) {
      pinchIdle += 1;
      if (pinchIdle > 12) endPinch();
      return;
    }
    pinchIdle = 0;
    var el = canvasEl();
    var size = devSize();
    if (!el || !size || (pinch && (pinch.w !== size.w || pinch.h !== size.h || pinch.el !== el))) return endPinch();
    var least = size.h * 0.16;
    var most = size.h * 0.56;
    var move = Math.max(-PINCH_SPEED, Math.min(PINCH_SPEED, pinchLeft));
    // Out of room: lift both fingers and start again from the other end.
    if (pinch && (move > 0 ? pinch.gap + move > most : pinch.gap + move < least)) liftPinch();
    if (!pinch) {
      pinch = { id: pinchSeq, el: el, w: size.w, h: size.h, gap: move > 0 ? least : most };
      pinchSeq += 2;
      firePinch('touchstart', pinch);
      return;
    }
    pinch.gap += move;
    pinchLeft -= move;
    if (Math.abs(pinchLeft) < 0.5) pinchLeft = 0;
    firePinch('touchmove', pinch);
  }

  window.addEventListener(
    'wheel',
    function (e) {
      if (!inGame || phoneTyping || window.__launcherOpen) return;
      var el = canvasEl();
      if (!el || e.target !== el || !devSize()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // The mouse is already a finger turning the camera; a pinch on top of it
      // would be three fingers.
      if (e.buttons) return;
      var unit = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 1 : 1 / 100;
      var notches = Math.max(-2, Math.min(2, -e.deltaY * unit));
      if (!notches) return;
      if (pinchLeft && notches > 0 !== pinchLeft > 0) pinchLeft = 0;
      pinchLeft = Math.max(-PINCH_MOST, Math.min(PINCH_MOST, pinchLeft + notches * PINCH_STEP));
      if (!pinchTimer) pinchTimer = setInterval(stepPinch, 16);
    },
    { capture: true, passive: false },
  );
  window.addEventListener('mousedown', endPinch, true);

  // ---- keys ---------------------------------------------------------------
  window.addEventListener(
    'keydown',
    function (e) {
      var k = map[e.code];
      if (!k) {
        if (isTextKey(e)) typedAt = Date.now();
        return;
      }
      if (typing(e.target) || controlsPaused()) return;
      e.preventDefault();
      if (k === 'jump') {
        if (held.jump) return;
        held.jump = 1;
        pressJump();
        return;
      }
      pressMove(k);
    },
    true,
  );
  window.addEventListener(
    'keyup',
    function (e) {
      var k = map[e.code];
      if (!k) return;
      if (k === 'jump') {
        if (!held.jump) return;
        delete held.jump;
        releaseJump();
        return;
      }
      releaseMove(k);
    },
    true,
  );
  window.addEventListener('blur', function () {
    var moving = stickMode === 'bridge';
    Object.keys(held).forEach(function (k) {
      delete held[k];
    });
    if (moving) {
      send('w', 0);
      send('a', 0);
      send('s', 0);
      send('d', 0);
    }
    releaseStick();
    releaseJump();
    endPinch();
    stickMode = null;
  });
})();
