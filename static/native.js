"use strict";

/* 鸿蒙 HarmonyOS 7 / 手机原生交互增强：
   1. 浏览器/系统返回手势分级拦截（History 哨兵栈 + popstate 衔接 __sgHandleBack）；
   2. 五大页签滚动位置各自保留；
   3. 顶部下拉刷新（Record / Log 页顶触发同步与离线队列刷新）；
   4. 长按/右键时间轴或胶片卡片呼出快捷操作面板。 */
var _paneScrollY = { record: 0, log: 0, chat: 0, mem: 0, profile: 0 };
var _activeCardSheetEntryId = null;
var _historyGuardArmed = false;

function rememberPaneScroll(paneName) {
  if (!paneName || typeof window === "undefined") return;
  _paneScrollY[paneName] = window.scrollY || 0;
}

function restorePaneScroll(paneName) {
  if (!paneName || typeof window === "undefined" || !window.scrollTo) return;
  var y = _paneScrollY[paneName] || 0;
  window.scrollTo(0, y);
}

/* ---- 卡片长按快捷操作面板 ---- */
function openCardActionSheet(eid) {
  var entry = entryForReader(eid);
  if (!entry) return;
  var sheet = $("cardActionSheet");
  if (!sheet) return;
  _activeCardSheetEntryId = entry.id;
  if ($("cardSheetTitle")) {
    $("cardSheetTitle").textContent = String(entry.date || "").slice(0, 10) + " · " + entryTitle(entry).slice(0, 22);
  }
  sheet.hidden = false;
  if ($("cardActionScrim")) $("cardActionScrim").hidden = false;
  if (typeof sgHaptic === "function") sgHaptic(14);
}

function closeCardActionSheet() {
  var sheet = $("cardActionSheet");
  if (!sheet || sheet.hidden) return false;
  sheet.hidden = true;
  if ($("cardActionScrim")) $("cardActionScrim").hidden = true;
  _activeCardSheetEntryId = null;
  return true;
}

function bindCardLongPress() {
  var host = $("pane-log");
  if (!host || host._lpBound || !host.addEventListener) return;
  host._lpBound = true;
  var timer = null;
  var startX = 0, startY = 0;

  function cardEntryIdFromTarget(target) {
    if (!target || !target.closest) return null;
    var film = target.closest("[data-film-open]");
    if (film) return +film.dataset.filmOpen;
    var tl = target.closest(".tl-card[data-tl-select]");
    if (tl) return +tl.dataset.tlSelect;
    return null;
  }

  host.addEventListener("touchstart", function (e) {
    if (!e.touches || e.touches.length !== 1) return;
    var eid = cardEntryIdFromTarget(e.target);
    if (!eid) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      openCardActionSheet(eid);
    }, 480);
  }, { passive: true });
  host.addEventListener("touchmove", function (e) {
    if (!timer || !e.touches || !e.touches.length) return;
    if (Math.abs(e.touches[0].clientX - startX) > 12 || Math.abs(e.touches[0].clientY - startY) > 12) {
      clearTimeout(timer);
      timer = null;
    }
  }, { passive: true });
  host.addEventListener("touchend", function () { clearTimeout(timer); timer = null; }, { passive: true });
  host.addEventListener("touchcancel", function () { clearTimeout(timer); timer = null; }, { passive: true });
  host.addEventListener("contextmenu", function (e) {
    var eid = cardEntryIdFromTarget(e.target);
    if (!eid) return;
    e.preventDefault();
    openCardActionSheet(eid);
  });
}

/* ---- 顶部下拉刷新 ---- */
function initPullToRefresh() {
  if (typeof window === "undefined" || !window.addEventListener) return;
  var pill = $("ptrPill");
  if (!pill) return;
  var startY = 0, startX = 0;
  var pulling = false;
  var dist = 0;
  var refreshing = false;
  function cancelPull() {
    if (!pulling) return;
    pulling = false;
    dist = 0;
    pill.classList.remove("is-visible");
    pill.style.transform = "translate(-50%, -60px)";
  }

  function canPull(target) {
    if (!_authenticated || refreshing || document.body.classList.contains("pure-scenery")) return false;
    if ((window.scrollY || 0) > 2) return false;
    var pane = document.body && document.body.dataset ? document.body.dataset.pane : "";
    if (pane !== "record" && pane !== "log") return false;
    if (document.body.classList.contains("writing-open") || document.body.classList.contains("reading-open") || document.body.classList.contains("almanac-open")) return false;
    if (target && target.closest && target.closest(".tl-track, .mrail-track, .story-track, .reflect-subtabs, dialog[open], textarea, input")) return false;
    return true;
  }

  document.addEventListener("touchstart", function (e) {
    if (!e.touches || e.touches.length !== 1 || !canPull(e.target)) { cancelPull(); return; }
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    pulling = true;
    dist = 0;
  }, { passive: true });

  document.addEventListener("touchcancel", cancelPull, { passive: true });
  document.addEventListener("touchmove", function (e) {
    if (!pulling || !e.touches || e.touches.length !== 1) return;
    var dy = e.touches[0].clientY - startY;
    var dx = Math.abs(e.touches[0].clientX - startX);
    if (dy < -6 || (dx > 8 && dx >= dy)) { cancelPull(); return; }
    if (dy <= 6) {
      dist = 0;
      pill.classList.remove("is-visible");
      pill.style.transform = "translate(-50%, -60px)";
      return;
    }
    dist = Math.min(110, dy * 0.55);
    pill.classList.add("is-visible");
    pill.style.transform = "translate(-50%, " + Math.round(dist - 48) + "px)";
    pill.textContent = dist >= 56 ? "松开刷新拾光" : "下拉刷新";
  }, { passive: true });

  document.addEventListener("touchend", function () {
    if (!pulling) return;
    pulling = false;
    if (dist >= 56) {
      refreshing = true;
      pill.textContent = "正在同步…";
      pill.style.transform = "translate(-50%, 6px)";
      if (typeof sgHaptic === "function") sgHaptic(10);
      var p = typeof refreshAll === "function" ? refreshAll() : Promise.resolve();
      Promise.resolve(p).then(function () {
        if (typeof flushOfflineOutbox === "function") return flushOfflineOutbox(false);
      }).finally(function () {
        setTimeout(function () {
          refreshing = false;
          pill.classList.remove("is-visible");
          pill.style.transform = "translate(-50%, -60px)";
        }, 320);
      });
    } else {
      pill.classList.remove("is-visible");
      pill.style.transform = "translate(-50%, -60px)";
    }
    dist = 0;
  }, { passive: true });
}

/* ---- 系统返回手势分级接入（HarmonyOS / Android 浏览器） ---- */
function pushBackSentinel() {
  if (typeof history === "undefined" || !history.pushState) return;
  try {
    if (!history.state || !history.state.sgGuard) {
      history.pushState({ sgGuard: 1 }, "");
      _historyGuardArmed = true;
    }
  } catch (e) {}
}

(function initNativePolish() {
  bindCardLongPress();
  initPullToRefresh();

  if ($("btnCardSheetClose")) $("btnCardSheetClose").onclick = closeCardActionSheet;
  if ($("cardActionScrim")) {
    $("cardActionScrim").onclick = function () {
      if (typeof closeCardActionSheet === "function") closeCardActionSheet();
      if (typeof closeSentenceSheet === "function") closeSentenceSheet();
    };
  }
  if ($("btnCardSheetRead")) {
    $("btnCardSheetRead").onclick = function () {
      var id = _activeCardSheetEntryId;
      closeCardActionSheet();
      if (id) {
        selectTimelineEntry(id, { scroll: false, animate: false });
        if (typeof openReaderWithFlip === "function") openReaderWithFlip(id, null);
        else setReadingMode(true);
      }
    };
  }
  if ($("btnCardSheetCopy")) {
    $("btnCardSheetCopy").onclick = function () {
      var entry = entryForReader(_activeCardSheetEntryId);
      closeCardActionSheet();
      if (entry) copyText(journalCopyText(entry)).then(function (ok) { toast(ok ? "已复制正文与建议" : "复制失败"); });
    };
  }
  if ($("btnCardSheetCover")) {
    $("btnCardSheetCover").onclick = function () {
      var id = _activeCardSheetEntryId;
      closeCardActionSheet();
      if (id && typeof openCoverPicker === "function") openCoverPicker(id);
    };
  }
  if ($("btnCardSheetLetter")) {
    $("btnCardSheetLetter").onclick = function () {
      var entry = entryForReader(_activeCardSheetEntryId);
      closeCardActionSheet();
      if (entry && typeof openFutureLettersDialog === "function") openFutureLettersDialog(null, entry);
    };
  }
  if ($("btnCardSheetDelete")) {
    $("btnCardSheetDelete").onclick = function () {
      var id = _activeCardSheetEntryId;
      closeCardActionSheet();
      if (!id || !confirm("确认永久删除这篇日记？（原文与复盘将一并删除）")) return;
      api("DELETE", "/api/entries/" + id).then(function () {
        renderRevisitCard(null);
        loadRevisit(false);
        state.entries = (state.entries || []).filter(function (x) { return x.id !== id; });
        if (_selectedEntryId === id) _selectedEntryId = state.entries[0] ? state.entries[0].id : null;
        renderLog();
        if (typeof renderFilmstrip === "function" && _logDisplayMode === "filmstrip") renderFilmstrip();
        toast("已删除这篇日记");
      }).catch(function (e) { toast(e.message || "删除失败"); });
    };
  }

  // 系统返回手势监听（仅当页面处于已认证交互态时分级回退）
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("popstate", function () {
      if (!_authenticated) return;
      if (typeof window.__sgHandleBack === "function" && window.__sgHandleBack()) {
        // 消费掉这次返回后补回一个哨兵，保证继续左滑还能逐级返回
        try { history.pushState({ sgGuard: 1 }, ""); } catch (e) {}
      }
    });
  }
})();
