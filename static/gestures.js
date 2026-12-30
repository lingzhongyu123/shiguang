"use strict";

var MAIN_TAB_ORDER = ["record", "log", "chat", "mem", "profile"];
var MAIN_TAB_LABELS = { record: "记录", log: "日志", chat: "对话", mem: "记忆", profile: "画像" };
var SYSTEM_BACK_EDGE_PX = 22;
var _readerGestureSuppressClickUntil = 0;

var _readerGesture = {
  active: false,
  mode: "",
  startX: 0,
  startY: 0,
  startT: 0,
  startScroll: 0,
  vw: 390,
  vh: 844,
  lastDx: 0,
  lastDy: 0,
  detentFired: false,
  timers: []
};

var _tabGesture = {
  active: false,
  mode: "",
  startX: 0,
  startY: 0,
  startT: 0,
  vw: 390,
  lastDx: 0,
  curPaneName: "",
  curPaneEl: null,
  detentFired: false,
  timers: []
};

function _scheduleGestureTimer(ctrl, fn, ms) {
  var id = setTimeout(function () {
    var idx = ctrl.timers.indexOf(id);
    if (idx >= 0) ctrl.timers.splice(idx, 1);
    fn();
  }, ms);
  ctrl.timers.push(id);
  return id;
}

function _clearGestureTimers(ctrl) {
  while (ctrl.timers.length) {
    clearTimeout(ctrl.timers.pop());
  }
}

function _setTabSwipingClass(on) {
  var method = on ? "add" : "remove";
  if (typeof document !== "undefined") {
    if (document.documentElement && document.documentElement.classList) {
      document.documentElement.classList[method]("is-tab-swiping");
    }
    if (document.body && document.body.classList) {
      document.body.classList[method]("is-tab-swiping");
    }
  }
}

function gestureRubberBand(delta, maxPull) {
  var d = Number(delta) || 0;
  var limit = Math.max(40, Number(maxPull) || 220);
  var abs = Math.abs(d);
  var damped = (abs * 0.34) / (1 + abs / limit);
  return d < 0 ? -damped : damped;
}

function gestureLockAxis(dx, dy, threshold, ratio) {
  var th = threshold || 10;
  var r = ratio || 1.25;
  var ax = Math.abs(dx);
  var ay = Math.abs(dy);
  if (ax < th && ay < th) return "";
  if (ax >= th && ax > ay * r) return "x";
  if (ay >= th && ay >= ax) return "y";
  return "";
}

function gestureClassifyReader(dx, dy, startX, startScroll) {
  var ddx = Number(dx) || 0;
  var ddy = Number(dy) || 0;
  var sx = Number(startX) || 0;
  var sc = Number(startScroll) || 0;
  if (Math.hypot(ddx, ddy) < 10) return "";
  if (sx <= 28 && ddx >= 10 && ddx > Math.abs(ddy) * 1.15) return "dismiss-edge";
  if (sc <= 2 && ddy >= 10 && ddy > Math.abs(ddx) * 1.15) return "dismiss-pull";
  if (Math.abs(ddx) >= 10 && Math.abs(ddx) > Math.abs(ddy) * 1.25) return "page";
  if (Math.abs(ddy) >= 10 && Math.abs(ddy) >= Math.abs(ddx)) return "ignore";
  return "";
}

function gestureDismissTransform(dx, dy, mode, vw, vh) {
  var w = Math.max(240, Number(vw) || 390);
  var h = Math.max(400, Number(vh) || 844);
  var progress = 0;
  var tx = 0;
  var ty = 0;
  if (mode === "edge") {
    var posX = Math.max(0, Number(dx) || 0);
    progress = Math.max(0, Math.min(1, posX / (w * 0.52)));
    tx = posX * 0.72;
    ty = (Number(dy) || 0) * 0.16;
  } else {
    var posY = Math.max(0, Number(dy) || 0);
    progress = Math.max(0, Math.min(1, posY / (h * 0.36)));
    tx = (Number(dx) || 0) * 0.24;
    ty = posY * 0.68;
  }
  return {
    progress: progress,
    scale: Math.max(0.82, 1 - progress * 0.16),
    tx: tx,
    ty: ty,
    radius: Math.round(progress * 28)
  };
}

function gestureInterpolateIndicator(curRect, nextRect, progress) {
  var p = Math.max(0, Math.min(1, Number(progress) || 0));
  var x1 = (curRect && curRect.x) || 0;
  var w1 = (curRect && curRect.w) || 0;
  var x2 = (nextRect && nextRect.x) || x1;
  var w2 = (nextRect && nextRect.w) || w1;
  return {
    x: x1 + (x2 - x1) * p,
    w: w1 + (w2 - w1) * p
  };
}

function gestureTabSwipeAllowed(target) {
  if (typeof _authenticated !== "undefined" && !_authenticated) return false;
  if (typeof _editingEntry !== "undefined" && _editingEntry !== null) return false;
  if (typeof _readingMode !== "undefined" && _readingMode) return false;
  if (typeof _almanacOpen !== "undefined" && _almanacOpen) return false;
  var curPane = (document.body && document.body.dataset && document.body.dataset.pane) || "";
  if (typeof _chatSidebarOpen !== "undefined" && _chatSidebarOpen && curPane === "chat") return false;
  var askCard = typeof $ === "function" ? $("askCard") : null;
  if (askCard && askCard.classList && typeof askCard.classList.contains === "function" && askCard.classList.contains("keyboard-up")) return false;
  if (document.body && document.body.classList) {
    if (document.body.classList.contains("writing-open") ||
        document.body.classList.contains("reading-open") ||
        document.body.classList.contains("pure-scenery") ||
        document.body.classList.contains("almanac-open")) return false;
  }
  if (document.querySelector && document.querySelector("dialog[open]")) return false;
  if (target && target.closest) {
    var blocked = target.closest(
      ".tl-track, .mrail-track, .story-track, .reflect-subtabs, .ap-fav-strip, " +
      ".almanac-track, .almanac-deck, #revisitCard, .cal-grid, #calendarCard, .mm-viewport, .film-frame, " +
      "input, textarea, select, pre, table, [contenteditable], .sheet-handle, " +
      ".card-action-sheet, .sentence-sheet, .chat-sidebar"
    );
    if (blocked) return false;
  }
  return true;
}

function _readerHasOpenPopup() {
  var ids = ["readerIndex", "readerPrefsPanel", "readerMoreMenu", "readerCopySheet", "sentenceActionSheet"];
  for (var i = 0; i < ids.length; i++) {
    var el = $(ids[i]);
    if (el && !el.hidden) return true;
  }
  return !!(document.querySelector && document.querySelector("dialog[open]"));
}

function _hideReaderEdgePeek() {
  var peek = $("readerEdgePeek");
  if (!peek) return;
  peek.hidden = true;
  if (peek.style) {
    peek.style.opacity = "";
    peek.style.transform = "";
  }
  if (peek.classList) peek.classList.remove("is-left", "is-right", "is-ready");
}

function _hideReaderDismissPill() {
  var pill = $("readerDismissPill");
  if (!pill) return;
  if (pill.classList) pill.classList.remove("is-visible", "is-ready");
  pill.hidden = true;
}

function _hideTabSwipeHint() {
  var hint = $("tabSwipeHint");
  if (!hint) return;
  hint.hidden = true;
  if (hint.style) {
    hint.style.opacity = "";
    hint.style.transform = "";
  }
  if (hint.classList) hint.classList.remove("is-left", "is-right", "is-ready");
}

function cancelReaderGesture() {
  if (_readerGesture.mode && _readerGesture.mode !== "ignore") {
    _readerGestureSuppressClickUntil = Date.now() + 250;
  }
  _clearGestureTimers(_readerGesture);
  _readerGesture.active = false;
  _readerGesture.mode = "";
  _readerGesture.detentFired = false;
  _readerGesture.lastDx = 0;
  _readerGesture.lastDy = 0;

  var box = typeof $ === "function" ? $("logList") : null;
  if (box) {
    if (box.classList) box.classList.remove("is-dismissing");
    if (box.style) {
      box.style.transition = "";
      box.style.transform = "";
      box.style.borderRadius = "";
      box.style.opacity = "";
    }
  }
  var wrap = typeof $ === "function" ? $("tlReaderWrap") : null;
  if (wrap) {
    if (wrap.dataset) delete wrap.dataset.dragging;
    if (wrap.style) {
      wrap.style.transition = "";
      wrap.style.transform = "";
      wrap.style.transformOrigin = "";
      wrap.style.opacity = "";
    }
  }
  _hideReaderEdgePeek();
  _hideReaderDismissPill();
}

function cancelTabGesture() {
  var hadWork = _tabGesture.active || _tabGesture.timers.length > 0;
  _clearGestureTimers(_tabGesture);
  _tabGesture.active = false;
  _tabGesture.mode = "";
  _tabGesture.curPaneName = "";
  _tabGesture.curPaneEl = null;
  _tabGesture.detentFired = false;
  _tabGesture.lastDx = 0;
  _setTabSwipingClass(false);

  MAIN_TAB_ORDER.forEach(function (id) {
    var pane = typeof $ === "function" ? $("pane-" + id) : null;
    if (!pane) return;
    if (pane.classList && typeof pane.classList.contains === "function" && pane.classList.contains("is-swipe-dragging")) {
      pane.classList.remove("is-swipe-dragging");
      hadWork = true;
    }
    if (pane.style && (pane.style.transform || pane.style.opacity || pane.style.transition || pane.style.animation)) {
      pane.style.transition = "";
      pane.style.transform = "";
      pane.style.opacity = "";
      pane.style.animation = "";
      hadWork = true;
    }
  });
  _hideTabSwipeHint();
  var ind = typeof $ === "function" ? $("navIndicator") : null;
  if (ind && ind.style && ind.style.transition === "none") {
    ind.style.transition = "";
    hadWork = true;
  }
  if (hadWork && typeof updateNavIndicator === "function") {
    updateNavIndicator(true);
  }
}

if (typeof window !== "undefined") {
  window.cancelReaderGesture = cancelReaderGesture;
  window.cancelTabGesture = cancelTabGesture;
}

function initReaderPhysicsGestures() {
  var box = $("logList");
  if (!box || box._physicsBound || !box.addEventListener) return;
  box._physicsBound = true;

  function showEdgePeek(dir, neighbor, ratio, ready) {
    var peek = $("readerEdgePeek");
    if (!peek) return;
    peek.hidden = false;
    peek.classList.remove("is-left", "is-right", "is-ready");
    peek.classList.add(dir > 0 ? "is-right" : "is-left");
    if (ready && neighbor) peek.classList.add("is-ready");
    var dirEl = peek.querySelector(".reader-edge-peek-dir");
    var dateEl = peek.querySelector(".reader-edge-peek-date");
    var titleEl = peek.querySelector(".reader-edge-peek-title");
    if (neighbor) {
      if (dirEl) dirEl.textContent = dir > 0 ? (ready ? "松手翻到下一篇 ›" : "下一篇 ›") : (ready ? "‹ 松手翻到上一篇" : "‹ 上一篇");
      if (dateEl) dateEl.textContent = String(neighbor.date || "").slice(0, 10);
      if (titleEl) titleEl.textContent = typeof entryTitle === "function" ? entryTitle(neighbor) : (neighbor.summary || "");
    } else {
      if (dirEl) dirEl.textContent = dir > 0 ? "已是最早一篇" : "已是最新一篇";
      if (dateEl) dateEl.textContent = "";
      if (titleEl) titleEl.textContent = "";
    }
    var r = Math.max(0, Math.min(1, ratio));
    var slideX = (dir > 0 ? 1 : -1) * Math.round((1 - r) * 28);
    peek.style.opacity = String(Math.min(1, r * 1.15).toFixed(3));
    peek.style.transform = "translate3d(" + slideX + "px, -50%, 0) scale(" + (0.94 + r * 0.06).toFixed(3) + ")";
  }

  function showDismissPill(ready) {
    var pill = $("readerDismissPill");
    if (!pill) return;
    pill.hidden = false;
    pill.textContent = ready ? "松手返回时间轴" : "继续拉动返回";
    pill.classList.add("is-visible");
    if (ready) pill.classList.add("is-ready"); else pill.classList.remove("is-ready");
  }

  function findNeighbor(dir) {
    if (typeof _tlVisibleEntries === "undefined" || !Array.isArray(_tlVisibleEntries)) return null;
    var idx = _tlVisibleEntries.findIndex(function (e) { return e.id === _selectedEntryId; });
    if (idx < 0) return null;
    return _tlVisibleEntries[idx + dir] || null;
  }

  box.addEventListener("touchstart", function (e) {
    if (!e.touches || e.touches.length !== 1) {
      cancelReaderGesture();
      return;
    }
    if (!_readingMode || _editingEntry !== null || _readerHasOpenPopup()) {
      if (_readerGesture.active || _readerGesture.timers.length) cancelReaderGesture();
      return;
    }
    if (e.target && e.target.closest && e.target.closest("textarea, input, select, [contenteditable]")) {
      return;
    }
    cancelReaderGesture();
    var t = e.touches[0];
    _readerGesture.startX = t.clientX;
    _readerGesture.startY = t.clientY;
    _readerGesture.startT = Date.now();
    _readerGesture.startScroll = box.scrollTop || 0;
    _readerGesture.vw = window.innerWidth || 390;
    _readerGesture.vh = window.innerHeight || 844;
    _readerGesture.lastDx = 0;
    _readerGesture.lastDy = 0;
    _readerGesture.detentFired = false;
    _readerGesture.mode = "";
    _readerGesture.active = true;
  }, { passive: true });

  box.addEventListener("touchmove", function (e) {
    if (!_readerGesture.active) return;
    if (!_readingMode || !e.touches || e.touches.length !== 1) {
      cancelReaderGesture();
      return;
    }
    var t = e.touches[0];
    var dx = t.clientX - _readerGesture.startX;
    var dy = t.clientY - _readerGesture.startY;
    _readerGesture.lastDx = dx;
    _readerGesture.lastDy = dy;

    if (!_readerGesture.mode) {
      _readerGesture.mode = gestureClassifyReader(dx, dy, _readerGesture.startX, _readerGesture.startScroll);
    }
    if (!_readerGesture.mode || _readerGesture.mode === "ignore") return;
    if (e.cancelable) e.preventDefault();

    var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();

    if (_readerGesture.mode === "page") {
      var wrap = $("tlReaderWrap");
      if (!wrap) return;
      var dir = dx < 0 ? 1 : -1;
      var neighbor = findNeighbor(dir);
      var offsetX = neighbor ? dx : gestureRubberBand(dx, 180);
      var commitDist = Math.min(88, _readerGesture.vw * 0.23);
      var ratio = Math.min(1, Math.abs(dx) / commitDist);
      var ready = !!neighbor && Math.abs(dx) >= commitDist;
      if (ready && !_readerGesture.detentFired) {
        _readerGesture.detentFired = true;
        if (typeof sgHaptic === "function") sgHaptic(6);
      } else if (!ready) {
        _readerGesture.detentFired = false;
      }
      if (!reduced) {
        if (wrap.dataset) wrap.dataset.dragging = "1";
        wrap.style.transition = "none";
        wrap.style.transform = "translate3d(" + offsetX.toFixed(1) + "px, 0, 0)";
      }
      showEdgePeek(dir, neighbor, ratio, ready);
      return;
    }

    if (_readerGesture.mode === "dismiss-edge" || _readerGesture.mode === "dismiss-pull") {
      var tf = gestureDismissTransform(dx, dy, _readerGesture.mode === "dismiss-edge" ? "edge" : "pull", _readerGesture.vw, _readerGesture.vh);
      var readyBack = tf.progress >= 0.30;
      if (readyBack && !_readerGesture.detentFired) {
        _readerGesture.detentFired = true;
        if (typeof sgHaptic === "function") sgHaptic(6);
      } else if (!readyBack) {
        _readerGesture.detentFired = false;
      }
      box.classList.add("is-dismissing");
      if (!reduced) {
        box.style.transition = "none";
        box.style.transform = "translate3d(" + tf.tx.toFixed(1) + "px, " + tf.ty.toFixed(1) + "px, 0) scale(" + tf.scale.toFixed(3) + ")";
        box.style.borderRadius = tf.radius + "px";
      }
      showDismissPill(readyBack);
    }
  }, { passive: false });

  function finishReaderGesture(cancelled) {
    if (!_readerGesture.active) return;
    var curMode = _readerGesture.mode;
    var dx = _readerGesture.lastDx;
    var dy = _readerGesture.lastDy;
    var dt = Math.max(16, Date.now() - _readerGesture.startT);
    var vx = dx / dt;
    var vy = dy / dt;
    var vw = _readerGesture.vw;
    var vh = _readerGesture.vh;
    _readerGesture.active = false;
    _readerGesture.mode = "";
    _readerGesture.detentFired = false;

    if (curMode && curMode !== "ignore") {
      _readerGestureSuppressClickUntil = Date.now() + 250;
    }

    var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();

    if (curMode === "page") {
      _hideReaderEdgePeek();
      var wrap = $("tlReaderWrap");
      var dir = dx < 0 ? 1 : -1;
      var neighbor = findNeighbor(dir);
      var commitDist = Math.min(88, vw * 0.23);
      var commit = !cancelled && !!neighbor && (Math.abs(dx) >= commitDist || (Math.abs(vx) >= 0.45 && Math.abs(dx) >= 28));
      if (commit) {
        if (wrap && wrap.dataset) delete wrap.dataset.dragging;
        if (typeof sgHaptic === "function") sgHaptic(8);
        if (reduced || !wrap) {
          if (wrap) {
            wrap.style.transition = "";
            wrap.style.transform = "";
            wrap.style.opacity = "";
          }
          stepTimeline(dir);
          return;
        }
        var outX = dir > 0 ? -Math.round(vw * 0.42) : Math.round(vw * 0.42);
        wrap.style.transition = "transform 160ms cubic-bezier(.4, 0, .2, 1), opacity 140ms ease";
        wrap.style.transform = "translate3d(" + outX + "px, 0, 0)";
        wrap.style.opacity = "0";
        _scheduleGestureTimer(_readerGesture, function () {
          wrap.style.transition = "";
          wrap.style.transform = "";
          wrap.style.opacity = "";
          if (!_readingMode) return;
          stepTimeline(dir);
          var nextWrap = $("tlReaderWrap");
          if (nextWrap) {
            var inX = dir > 0 ? 46 : -46;
            nextWrap.style.transition = "none";
            nextWrap.style.transform = "translate3d(" + inX + "px, 0, 0)";
            nextWrap.style.opacity = "0.25";
            void nextWrap.offsetWidth;
            nextWrap.style.transition = "transform 220ms cubic-bezier(.22, 1, .36, 1), opacity 200ms ease";
            nextWrap.style.transform = "translate3d(0, 0, 0)";
            nextWrap.style.opacity = "1";
            _scheduleGestureTimer(_readerGesture, function () {
              nextWrap.style.transition = "";
              nextWrap.style.transform = "";
              nextWrap.style.opacity = "";
            }, 240);
          }
        }, 155);
      } else if (wrap) {
        if (wrap.dataset) delete wrap.dataset.dragging;
        if (reduced) {
          wrap.style.transition = "";
          wrap.style.transform = "";
          wrap.style.opacity = "";
        } else {
          wrap.style.transition = "transform 220ms cubic-bezier(.22, 1, .36, 1)";
          wrap.style.transform = "translate3d(0, 0, 0)";
          _scheduleGestureTimer(_readerGesture, function () {
            wrap.style.transition = "";
            wrap.style.transform = "";
          }, 230);
        }
      }
      return;
    }

    if (curMode === "dismiss-edge" || curMode === "dismiss-pull") {
      _hideReaderDismissPill();
      var tf = gestureDismissTransform(dx, dy, curMode === "dismiss-edge" ? "edge" : "pull", vw, vh);
      var vel = curMode === "dismiss-edge" ? vx : vy;
      var shouldClose = !cancelled && (tf.progress >= 0.30 || (vel >= 0.52 && tf.progress >= 0.12));
      if (shouldClose) {
        if (typeof sgHaptic === "function") sgHaptic(10);
        if (typeof saveReaderScrollPos === "function") saveReaderScrollPos(_selectedEntryId);
        if (typeof closeReaderPopups === "function") closeReaderPopups();
        if (typeof setReaderChromeHidden === "function") setReaderChromeHidden(false);
        if (reduced) {
          box.classList.remove("is-dismissing");
          box.style.transition = "";
          box.style.transform = "";
          box.style.borderRadius = "";
          box.style.opacity = "";
          setReadingMode(false);
          if (typeof _logDisplayMode !== "undefined" && _logDisplayMode === "filmstrip") box.hidden = true;
          return;
        }
        box.style.transition = "transform 180ms cubic-bezier(.4, 0, .2, 1), opacity 170ms ease, border-radius 180ms ease";
        box.style.transform = "translate3d(" + (tf.tx * 1.15).toFixed(1) + "px, " + (tf.ty + 28).toFixed(1) + "px, 0) scale(0.80)";
        box.style.opacity = "0";
        _scheduleGestureTimer(_readerGesture, function () {
          box.classList.remove("is-dismissing");
          box.style.transition = "";
          box.style.transform = "";
          box.style.borderRadius = "";
          box.style.opacity = "";
          setReadingMode(false);
          if (typeof _logDisplayMode !== "undefined" && _logDisplayMode === "filmstrip") box.hidden = true;
        }, 185);
      } else {
        if (reduced) {
          box.classList.remove("is-dismissing");
          box.style.transition = "";
          box.style.transform = "";
          box.style.borderRadius = "";
          box.style.opacity = "";
        } else {
          box.style.transition = "transform 220ms cubic-bezier(.22, 1, .36, 1), border-radius 220ms ease";
          box.style.transform = "translate3d(0, 0, 0) scale(1)";
          box.style.borderRadius = "0px";
          _scheduleGestureTimer(_readerGesture, function () {
            box.classList.remove("is-dismissing");
            box.style.transition = "";
            box.style.transform = "";
            box.style.borderRadius = "";
          }, 230);
        }
      }
    }
  }

  box.addEventListener("touchend", function () { finishReaderGesture(false); }, { passive: true });
  box.addEventListener("touchcancel", function () { finishReaderGesture(true); }, { passive: true });
}

function initMainTabSwipe() {
  var app = $("app");
  if (!app || app._tabSwipeBound || !app.addEventListener) return;
  app._tabSwipeBound = true;

  function showTabHint(dir, nextPane, ratio, ready) {
    var hint = $("tabSwipeHint");
    if (!hint) return;
    if (!nextPane) { hint.hidden = true; return; }
    hint.hidden = false;
    hint.classList.remove("is-left", "is-right", "is-ready");
    hint.classList.add(dir > 0 ? "is-right" : "is-left");
    if (ready) hint.classList.add("is-ready");
    var lbl = MAIN_TAB_LABELS[nextPane] || nextPane;
    hint.textContent = dir > 0 ? (lbl + " →") : ("← " + lbl);
    var r = Math.max(0, Math.min(1, ratio));
    hint.style.opacity = String(Math.min(1, r * 1.2).toFixed(3));
    hint.style.transform = "translate3d(0, -50%, 0) scale(" + (0.92 + r * 0.08).toFixed(3) + ")";
  }

  function syncNavIndicatorDuringDrag(curPane, nextPane, progress) {
    var nav = $("navTabs");
    var ind = $("navIndicator");
    if (!nav || nav.hidden || !ind || !nextPane) return;
    var curBtn = nav.querySelector('button[data-pane="' + curPane + '"]');
    var nextBtn = nav.querySelector('button[data-pane="' + nextPane + '"]');
    if (!curBtn || !nextBtn) return;
    var pos = gestureInterpolateIndicator(
      { x: curBtn.offsetLeft || 0, w: curBtn.offsetWidth || 0 },
      { x: nextBtn.offsetLeft || 0, w: nextBtn.offsetWidth || 0 },
      progress
    );
    if (!pos.w) return;
    ind.style.transition = "none";
    ind.style.width = pos.w.toFixed(1) + "px";
    ind.style.transform = "translate3d(" + pos.x.toFixed(1) + "px, 0, 0)";
  }

  app.addEventListener("touchstart", function (e) {
    if (!e.touches || e.touches.length !== 1) {
      cancelTabGesture();
      return;
    }
    if (!gestureTabSwipeAllowed(e.target)) {
      if (_tabGesture.active) cancelTabGesture();
      return;
    }
    var t = e.touches[0];
    if (t.clientX < SYSTEM_BACK_EDGE_PX || t.clientX > (window.innerWidth || 390) - 12) return;
    cancelTabGesture();
    var paneName = (document.body && document.body.dataset && document.body.dataset.pane) || "record";
    var paneEl = $("pane-" + paneName);
    if (!paneEl) return;
    _tabGesture.startX = t.clientX;
    _tabGesture.startY = t.clientY;
    _tabGesture.startT = Date.now();
    _tabGesture.vw = window.innerWidth || 390;
    _tabGesture.lastDx = 0;
    _tabGesture.curPaneName = paneName;
    _tabGesture.curPaneEl = paneEl;
    _tabGesture.detentFired = false;
    _tabGesture.mode = "";
    _tabGesture.active = true;
  }, { passive: true });

  app.addEventListener("touchmove", function (e) {
    if (!_tabGesture.active) return;
    if (!e.touches || e.touches.length !== 1) {
      cancelTabGesture();
      return;
    }
    var t = e.touches[0];
    var dx = t.clientX - _tabGesture.startX;
    var dy = t.clientY - _tabGesture.startY;
    _tabGesture.lastDx = dx;
    if (!_tabGesture.mode) {
      var axis = gestureLockAxis(dx, dy, 14, 1.45);
      if (axis === "x") _tabGesture.mode = "tab";
      else if (axis === "y") _tabGesture.mode = "ignore";
    }
    if (_tabGesture.mode !== "tab") return;
    if (e.cancelable) e.preventDefault();

    var curIdx = MAIN_TAB_ORDER.indexOf(_tabGesture.curPaneName);
    var dir = dx < 0 ? 1 : -1;
    var nextPane = MAIN_TAB_ORDER[curIdx + dir] || "";
    var commitDist = Math.min(82, _tabGesture.vw * 0.22);
    var ratio = Math.min(1, Math.abs(dx) / commitDist);
    var ready = !!nextPane && Math.abs(dx) >= commitDist;
    var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();

    if (ready && !_tabGesture.detentFired) {
      _tabGesture.detentFired = true;
      if (typeof sgHaptic === "function") sgHaptic(5);
    } else if (!ready) {
      _tabGesture.detentFired = false;
    }

    if (!reduced && _tabGesture.curPaneEl) {
      _setTabSwipingClass(true);
      var offset = nextPane ? (dx * 0.44) : gestureRubberBand(dx, 140);
      _tabGesture.curPaneEl.classList.add("is-swipe-dragging");
      _tabGesture.curPaneEl.style.transition = "none";
      _tabGesture.curPaneEl.style.transform = "translate3d(" + offset.toFixed(1) + "px, 0, 0)";
      _tabGesture.curPaneEl.style.opacity = String((1 - Math.min(0.18, ratio * 0.14)).toFixed(3));
    }
    if (nextPane) {
      var navRatio = Math.min(1, Math.abs(dx) / Math.max(115, _tabGesture.vw * 0.38));
      syncNavIndicatorDuringDrag(_tabGesture.curPaneName, nextPane, navRatio);
    }
    showTabHint(dir, nextPane, ratio, ready);
  }, { passive: false });

  function finishTabSwipe(cancelled) {
    if (!_tabGesture.active) return;
    var wasTab = _tabGesture.mode === "tab";
    var dx = _tabGesture.lastDx;
    var dt = Math.max(16, Date.now() - _tabGesture.startT);
    var vx = dx / dt;
    var vw = _tabGesture.vw;
    var paneEl = _tabGesture.curPaneEl;
    var paneName = _tabGesture.curPaneName;
    _tabGesture.active = false;
    _tabGesture.mode = "";
    _tabGesture.curPaneEl = null;
    _tabGesture.detentFired = false;

    if (!wasTab) return;
    _hideTabSwipeHint();
    var ind = $("navIndicator");
    if (ind) ind.style.transition = "";

    var curIdx = MAIN_TAB_ORDER.indexOf(paneName);
    var dir = dx < 0 ? 1 : -1;
    var nextPane = MAIN_TAB_ORDER[curIdx + dir] || "";
    var commitDist = Math.min(82, vw * 0.22);
    var commit = !cancelled && !!nextPane && (Math.abs(dx) >= commitDist || (Math.abs(vx) >= 0.45 && Math.abs(dx) >= 32));
    var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();

    if (commit) {
      if (paneEl) {
        paneEl.classList.remove("is-swipe-dragging");
        paneEl.style.transition = "";
        paneEl.style.transform = "";
        paneEl.style.opacity = "";
      }
      _setTabSwipingClass(false);
      switchPane(nextPane, true);
      var targetEl = $("pane-" + nextPane);
      if (targetEl && !reduced) {
        _setTabSwipingClass(true);
        targetEl.style.animation = "none";
        targetEl.style.transition = "none";
        targetEl.style.transform = "translate3d(" + (dir * 28) + "px, 0, 0)";
        targetEl.style.opacity = "0.55";
        void targetEl.offsetWidth;
        targetEl.style.transition = "transform 220ms cubic-bezier(.22, 1, .36, 1), opacity 200ms ease";
        targetEl.style.transform = "translate3d(0, 0, 0)";
        targetEl.style.opacity = "1";
        _scheduleGestureTimer(_tabGesture, function () {
          targetEl.style.transition = "";
          targetEl.style.transform = "";
          targetEl.style.opacity = "";
          targetEl.style.animation = "";
          _setTabSwipingClass(false);
        }, 235);
      }
    } else {
      if (typeof updateNavIndicator === "function") updateNavIndicator(reduced);
      if (paneEl) {
        if (reduced) {
          paneEl.classList.remove("is-swipe-dragging");
          paneEl.style.transition = "";
          paneEl.style.transform = "";
          paneEl.style.opacity = "";
          _setTabSwipingClass(false);
        } else {
          paneEl.style.transition = "transform 200ms cubic-bezier(.22, 1, .36, 1), opacity 180ms ease";
          paneEl.style.transform = "translate3d(0, 0, 0)";
          paneEl.style.opacity = "1";
          _scheduleGestureTimer(_tabGesture, function () {
            paneEl.classList.remove("is-swipe-dragging");
            paneEl.style.transition = "";
            paneEl.style.transform = "";
            paneEl.style.opacity = "";
            _setTabSwipingClass(false);
          }, 210);
        }
      } else {
        _setTabSwipingClass(false);
      }
    }
  }

  app.addEventListener("touchend", function () { finishTabSwipe(false); }, { passive: true });
  app.addEventListener("touchcancel", function () { finishTabSwipe(true); }, { passive: true });
}

(function initNativeGestures() {
  initReaderPhysicsGestures();
  initMainTabSwipe();
})();
