"use strict";

/* Phase 2：独立电子书阅读器 + FLIP 350ms 卡片放大/缩回 + 阅读排版设置 + 手势 + 进度记忆 + 横向年月心情导航条。 */
var READER_PREFS_KEY = "sg_reader_prefs";
var READER_SCROLL_KEY = "sg_reader_scroll";
var _readerPrefs = { size: 18, lh: 2.0, font: "serif", theme: "auto" };
var _tlNavYear = null;
var _tlRailMonth = "";
var _readerChromeHidden = false;
var _readerLastTap = 0;
var _readerLongTimer = null;
var _readerCopyMenuOpen = false;
var _readerPrefsOpen = false;
var _readerMoreOpen = false;
var _readerFlipTimer = null;

function cancelReaderFlipTimer() {
  if (_readerFlipTimer) {
    clearTimeout(_readerFlipTimer);
    _readerFlipTimer = null;
  }
}

function loadReaderPrefs() {
  try {
    var saved = JSON.parse(localStorage.getItem(READER_PREFS_KEY) || "null");
    if (saved && typeof saved === "object") {
      if ([16, 18, 20, 22].indexOf(+saved.size) >= 0) _readerPrefs.size = +saved.size;
      if ([1.75, 2.0, 2.25].indexOf(+saved.lh) >= 0) _readerPrefs.lh = +saved.lh;
      if (["serif", "sans", "system"].indexOf(saved.font) >= 0) _readerPrefs.font = saved.font;
      if (["auto", "warm", "pure", "night"].indexOf(saved.theme) >= 0) _readerPrefs.theme = saved.theme;
    }
  } catch (e) {}
  applyReaderPrefs();
}

function saveReaderPrefs(patch) {
  if (patch && typeof patch === "object") {
    Object.keys(patch).forEach(function (k) { _readerPrefs[k] = patch[k]; });
  }
  try { localStorage.setItem(READER_PREFS_KEY, JSON.stringify(_readerPrefs)); } catch (e) {}
  applyReaderPrefs();
  syncReaderPrefsUI();
}

function applyReaderPrefs() {
  var box = $("logList");
  if (!box || !box.style) return;
  if (typeof box.style.setProperty === "function") {
    box.style.setProperty("--reader-size", _readerPrefs.size + "px");
    box.style.setProperty("--reader-lh", String(_readerPrefs.lh));
  }
  if (box.dataset) {
    box.dataset.readerFont = _readerPrefs.font;
    box.dataset.readerTheme = _readerPrefs.theme;
  }
}

function syncReaderPrefsUI() {
  var panel = $("readerPrefsPanel");
  if (!panel || !panel.querySelectorAll) return;
  panel.querySelectorAll("[data-rp-key]").forEach(function (btn) {
    var k = btn.dataset.rpKey;
    var v = btn.dataset.rpVal;
    var active = String(_readerPrefs[k]) === String(v);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function entryTimeDistanceText(dateStr) {
  if (typeof daysAgoFromToday !== "function") return "";
  var diff = daysAgoFromToday(dateStr);
  if (diff === null || diff < 0) return "";
  if (diff === 0) return "这是今天写下的文字";
  if (diff === 1) return "这是昨天写下的文字";
  return "这是 " + diff + " 天前的你写下的文字";
}

function entryDaysShort(dateStr) {
  if (typeof daysAgoFromToday !== "function") return "";
  var diff = daysAgoFromToday(dateStr);
  if (diff === null || diff < 0) return "";
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  return diff + " 天前";
}

/* ---- 阅读位置记忆 & 顶部极细进度条 ---- */
function saveReaderScrollPos(eid) {
  var box = $("logList");
  if (!box || !eid || !_readingMode) return;
  var maxScroll = Math.max(0, (box.scrollHeight || 0) - (box.clientHeight || 0));
  if (maxScroll <= 20) return;
  var ratio = Math.max(0, Math.min(1, (box.scrollTop || 0) / maxScroll));
  try {
    var map = JSON.parse(sessionStorage.getItem(READER_SCROLL_KEY) || "{}");
    map[String(eid)] = Math.round(ratio * 1000) / 1000;
    sessionStorage.setItem(READER_SCROLL_KEY, JSON.stringify(map));
  } catch (e) {}
}

function restoreReaderScrollPos(eid) {
  var box = $("logList");
  if (!box || !eid || !_readingMode) return;
  var ratio = 0;
  try {
    var map = JSON.parse(sessionStorage.getItem(READER_SCROLL_KEY) || "{}");
    ratio = Number(map[String(eid)]) || 0;
  } catch (e) {}
  if (ratio > 0.02) {
    setTimeout(function () {
      if (!_readingMode || _selectedEntryId !== eid || _editingEntry !== null) return;
      var maxScroll = Math.max(0, (box.scrollHeight || 0) - (box.clientHeight || 0));
      if (maxScroll > 20) box.scrollTop = Math.round(maxScroll * ratio);
      updateReaderProgressBar();
    }, 30);
  } else {
    box.scrollTop = 0;
    updateReaderProgressBar();
  }
}

function updateReaderProgressBar() {
  var fill = $("readerProgressFill");
  var box = $("logList");
  if (!fill || !box) return;
  var maxScroll = Math.max(0, (box.scrollHeight || 0) - (box.clientHeight || 0));
  var pct = maxScroll > 0 ? Math.max(0, Math.min(100, ((box.scrollTop || 0) / maxScroll) * 100)) : 100;
  fill.style.width = pct.toFixed(1) + "%";
}

function closeReaderPopups() {
  var closed = false;
  var index = $("readerIndex");
  if (index && !index.hidden) {
    index.hidden = true;
    $("btnReaderIndex").setAttribute("aria-expanded", "false");
    closed = true;
  }
  var prefs = $("readerPrefsPanel");
  if (prefs && !prefs.hidden) { prefs.hidden = true; _readerPrefsOpen = false; closed = true; }
  var more = $("readerMoreMenu");
  if (more && !more.hidden) { more.hidden = true; _readerMoreOpen = false; closed = true; }
  var copyPop = $("readerCopySheet");
  if (copyPop && !copyPop.hidden) { copyPop.hidden = true; _readerCopyMenuOpen = false; closed = true; }
  if (typeof closeSentenceSheet === "function" && closeSentenceSheet()) closed = true;
  var btnPrefs = $("btnReaderPrefs");
  if (btnPrefs) btnPrefs.setAttribute("aria-expanded", "false");
  var btnMore = $("btnReaderMore");
  if (btnMore) btnMore.setAttribute("aria-expanded", "false");
  return closed;
}

function setReaderChromeHidden(hidden) {
  _readerChromeHidden = !!hidden;
  var box = $("logList");
  if (box && box.classList) box.classList.toggle("reader-chrome-hidden", _readerChromeHidden);
}

/* ---- FLIP 350ms 卡片放大进独立阅读器 & 缩回原卡 ---- */
function openReaderWithFlip(eid, sourceEl) {
  if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
  cancelReaderFlipTimer();
  if (typeof cancelReaderGesture === "function") cancelReaderGesture();
  if (typeof cancelTabGesture === "function") cancelTabGesture();
  var rect = null;
  if (sourceEl && typeof sourceEl.getBoundingClientRect === "function" && !prefersReducedMotion()) {
    rect = sourceEl.getBoundingClientRect();
  }
  if (eid !== undefined && eid !== null && eid !== _selectedEntryId) {
    selectTimelineEntry(eid, { scroll: false, animate: false });
  }
  setReaderChromeHidden(false);
  closeReaderPopups();
  setReadingMode(true);
  applyReaderPrefs();
  restoreReaderScrollPos(_selectedEntryId);

  var wrap = $("tlReaderWrap");
  if (rect && rect.width > 0 && wrap && typeof wrap.getBoundingClientRect === "function" && !prefersReducedMotion()) {
    var target = wrap.getBoundingClientRect();
    var dx = rect.left - target.left;
    var dy = rect.top - target.top;
    var sx = Math.max(0.55, Math.min(1, rect.width / Math.max(1, target.width)));
    var sy = Math.max(0.25, Math.min(1, rect.height / Math.max(1, target.height || 400)));
    wrap.style.transition = "none";
    wrap.style.transformOrigin = "top left";
    wrap.style.transform = "translate3d(" + dx.toFixed(1) + "px, " + dy.toFixed(1) + "px, 0) scale(" + sx.toFixed(3) + ", " + sy.toFixed(3) + ")";
    wrap.style.opacity = "0.72";
    void wrap.offsetWidth;
    wrap.style.transition = "transform var(--dur-expand, 350ms) cubic-bezier(.22, 1, .36, 1), opacity 220ms ease";
    wrap.style.transform = "translate3d(0, 0, 0) scale(1, 1)";
    wrap.style.opacity = "1";
    _readerFlipTimer = setTimeout(function () {
      _readerFlipTimer = null;
      if (wrap.dataset && wrap.dataset.dragging) return;
      wrap.style.transition = "";
      wrap.style.transform = "";
      wrap.style.transformOrigin = "";
      wrap.style.opacity = "";
    }, 380);
  }
}

function closeReaderWithFlip() {
  if (!_readingMode) return false;
  cancelReaderFlipTimer();
  if (typeof cancelReaderGesture === "function") cancelReaderGesture();
  if (typeof cancelTabGesture === "function") cancelTabGesture();
  saveReaderScrollPos(_selectedEntryId);
  closeReaderPopups();
  setReaderChromeHidden(false);
  var wrap = $("tlReaderWrap");
  if (wrap && !prefersReducedMotion()) {
    wrap.style.transition = "transform 220ms cubic-bezier(.4, 0, .2, 1), opacity 200ms ease";
    wrap.style.transform = "translate3d(0, 18px, 0) scale(.96)";
    wrap.style.opacity = "0";
    _readerFlipTimer = setTimeout(function () {
      _readerFlipTimer = null;
      wrap.style.transition = "";
      wrap.style.transform = "";
      wrap.style.opacity = "";
      setReadingMode(false);
      if (typeof _logDisplayMode !== "undefined" && _logDisplayMode === "filmstrip" && $("logList")) {
        $("logList").hidden = true;
      }
    }, 200);
    return true;
  }
  setReadingMode(false);
  if (typeof _logDisplayMode !== "undefined" && _logDisplayMode === "filmstrip" && $("logList")) {
    $("logList").hidden = true;
  }
  return true;
}

/* ---- 横向年份 + 月份圆点 + 当月代表心情 Emoji 导航条 ---- */
function computeMonthRepresentativeMoods() {
  var counts = {};
  Object.keys(state.moods || {}).forEach(function (dateKey) {
    var ym = String(dateKey).slice(0, 7);
    var mood = state.moods[dateKey];
    if (!ym || !mood) return;
    if (!counts[ym]) counts[ym] = {};
    counts[ym][mood] = (counts[ym][mood] || 0) + 1;
  });
  var out = {};
  Object.keys(counts).forEach(function (ym) {
    var best = "", bestN = -1;
    Object.keys(counts[ym]).forEach(function (m) {
      if (counts[ym][m] > bestN) { bestN = counts[ym][m]; best = m; }
    });
    if (best && MOOD_EMOJI[best]) out[ym] = { mood: best, emoji: MOOD_EMOJI[best] };
  });
  return out;
}

function collectAvailableYears() {
  var years = {};
  var curY = new Date().getFullYear();
  years[curY] = true;
  (state.entries || []).forEach(function (e) {
    var y = parseInt(String(e.date || "").slice(0, 4), 10);
    if (y >= 2015 && y <= 2035) years[y] = true;
  });
  Object.keys(state.moods || {}).forEach(function (d) {
    var y = parseInt(String(d).slice(0, 4), 10);
    if (y >= 2015 && y <= 2035) years[y] = true;
  });
  if (state.selectedMonth) {
    var sy = parseInt(state.selectedMonth.slice(0, 4), 10);
    if (sy >= 2015 && sy <= 2035) years[sy] = true;
  }
  return Object.keys(years).map(Number).sort(function (a, b) { return b - a; });
}

function buildMonthRailHtml(activeYm) {
  // 在同一篇下允许独立浏览其他年份；换月后重新跟随正文。
  if (_tlRailMonth !== activeYm) _tlNavYear = null;
  _tlRailMonth = activeYm;
  var now = new Date();
  var curYear = now.getFullYear();
  var curMonth = now.getMonth() + 1;
  var years = collectAvailableYears();
  var targetYear = _tlNavYear || parseInt((activeYm || "").slice(0, 4), 10) || curYear;
  if (years.indexOf(targetYear) < 0) years.push(targetYear);
  years.sort(function (a, b) { return b - a; });
  _tlNavYear = targetYear;

  var monthMoods = computeMonthRepresentativeMoods();
  var entryMonths = {};
  (state.entries || []).concat(_scopeEntries || []).forEach(function (e) {
    var ym = String(e.date || "").slice(0, 7);
    if (ym) entryMonths[ym] = true;
  });
  var maxM = targetYear === curYear ? curMonth : 12;
  var nodes = [];
  for (var m = 1; m <= maxM; m++) {
    var ym = targetYear + "-" + ("0" + m).slice(-2);
    var selected = state.selectedMonth === ym;
    var current = !state.selectedMonth && activeYm === ym;
    var hasData = !!entryMonths[ym] || !!monthMoods[ym];
    var moodObj = monthMoods[ym];
    nodes.push(
      '<button type="button" class="mrail-node' +
        (selected ? " is-selected" : "") +
        (current ? " is-current" : "") +
        (hasData ? " has-data" : "") +
        '" data-mrail-ym="' + ym + '"' + (current ? ' aria-current="true"' : '') +
        ' aria-pressed="' + (selected ? "true" : "false") + '">' +
        '<span class="mrail-label">' + m + '月</span>' +
        '<span class="mrail-dot" aria-hidden="true"></span>' +
        '<span class="mrail-emoji" aria-hidden="true">' + (moodObj ? esc(moodObj.emoji) : "&nbsp;") + '</span>' +
      '</button>'
    );
  }
  var yearCtrl = years.length > 1
    ? '<button type="button" class="mrail-year-btn" id="btnMonthRailYear" title="切换年份">' + targetYear + ' 年 ▾</button>'
    : '<span class="mrail-year-static">' + targetYear + ' 年</span>';

  return '<div class="tl-month-rail card" id="tlMonthRail">' +
    '<div class="mrail-head">' +
      yearCtrl +
      '<div class="mrail-actions">' +
        (state.selectedMonth ? '<button type="button" class="btn ghost small" id="btnMonthRailAll">全部</button>' : '') +
        '<span class="hint" id="tlMonthStatus" role="status"></span>' +
      '</div>' +
    '</div>' +
    '<div class="mrail-track" id="mrailTrack" role="group" aria-label="按月份跳转">' + nodes.join("") + '</div>' +
    '<div class="tl-month-tools" hidden>' +
      '<input type="month" id="tlMonth" value="' + esc(state.selectedMonth || activeYm || todayKey().slice(0, 7)) + '">' +
      '<button type="button" id="btnJumpMonth">查看</button>' +
    '</div>' +
  '</div>';
}

function syncMonthRail(entry) {
  if (state.selectedDate || state.selectedMonth || !entry.date) return;
  var rail = $("tlMonthRail");
  if (!rail || _tlRailMonth === entry.date.slice(0, 7)) return;
  // 只更新月份栏，保留横向滚动位置和当前卡片焦点。
  rail.outerHTML = timelinePickerHtml(entry);
  bindMonthTools();
  bindMonthRailEvents();
}

function bindMonthRailEvents() {
  var rail = $("tlMonthRail");
  if (!rail) return;
  var yearBtn = $("btnMonthRailYear");
  if (yearBtn) {
    yearBtn.onclick = function () {
      var years = collectAvailableYears();
      if (years.length < 2) return;
      var idx = years.indexOf(_tlNavYear);
      _tlNavYear = years[(idx + 1) % years.length];
      renderLog();
    };
  }
  var allBtn = $("btnMonthRailAll");
  if (allBtn) {
    allBtn.onclick = function () { selectCalendarDate(""); };
  }
  rail.querySelectorAll("[data-mrail-ym]").forEach(function (btn) {
    btn.onclick = function () {
      var ym = btn.dataset.mrailYm;
      if (state.selectedMonth === ym) {
        selectCalendarDate("");
      } else {
        selectTimelineMonth(ym);
      }
    };
  });
  var track = $("mrailTrack");
  if (track) {
    var activeNode = track.querySelector(".is-selected, .is-current");
    if (activeNode && typeof track.scrollLeft === "number") {
      track.scrollLeft = Math.max(0, (activeNode.offsetLeft || 0) - Math.max(0, (track.clientWidth || 300) / 2 - 28));
    }
  }
}

/* ---- 独立阅读器内部事件（顶部菜单、Aa 排版、单击隐栏、双击编辑、长按复制） ---- */
function bindStandaloneReaderUI(root, entry) {
  if (!root || !entry) return;
  applyReaderPrefs();
  syncReaderPrefsUI();

  // 打开阅读器按钮（来自下方摘要预览卡）
  root.querySelectorAll("[data-open-reader]").forEach(function (btn) {
    btn.onclick = function () {
      var slotCard = document.querySelector('.tl-slot[data-eid="' + entry.id + '"] .tl-card') || btn.closest(".tl-outline-card");
      openReaderWithFlip(entry.id, slotCard);
    };
  });

  // 阅读器顶栏返回按钮
  var backBtn = $("btnReaderBack");
  if (backBtn) {
    backBtn.onclick = function () {
      if (_editingEntry !== null) window.__sgHandleBack();
      else closeReaderWithFlip();
    };
  }

  // 阅读器底部上下篇
  var prevBtn = $("btnReaderPrev");
  if (prevBtn) prevBtn.onclick = function () { saveReaderScrollPos(entry.id); stepTimeline(-1); };
  var nextBtn = $("btnReaderNext");
  if (nextBtn) nextBtn.onclick = function () { saveReaderScrollPos(entry.id); stepTimeline(1); };

  // Aa 排版面板切换
  var prefsBtn = $("btnReaderPrefs");
  var prefsPanel = $("readerPrefsPanel");
  if (prefsBtn && prefsPanel) {
    prefsBtn.onclick = function (ev) {
      ev.stopPropagation();
      var opening = prefsPanel.hidden;
      closeReaderPopups();
      prefsPanel.hidden = !opening;
      _readerPrefsOpen = opening;
      prefsBtn.setAttribute("aria-expanded", String(opening));
      if (opening) syncReaderPrefsUI();
    };
    prefsPanel.querySelectorAll("[data-rp-key]").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var k = b.dataset.rpKey;
        var v = b.dataset.rpVal;
        var patch = {};
        patch[k] = (k === "size" || k === "lh") ? Number(v) : v;
        saveReaderPrefs(patch);
      };
    });
  }

  // 右上角 ··· 更多菜单
  var moreBtn = $("btnReaderMore");
  var moreMenu = $("readerMoreMenu");
  if (moreBtn && moreMenu) {
    moreBtn.onclick = function (ev) {
      ev.stopPropagation();
      var opening = moreMenu.hidden;
      closeReaderPopups();
      moreMenu.hidden = !opening;
      _readerMoreOpen = opening;
      moreBtn.setAttribute("aria-expanded", String(opening));
    };
  }

  // 菜单内快捷切换复盘/记忆/画像/原始口述
  root.querySelectorAll("[data-reader-tab]").forEach(function (b) {
    b.onclick = function () {
      var tab = b.dataset.readerTab;
      closeReaderPopups();
      var card = $("tlReader");
      if (!card) return;
      _activeTab[entry.id] = tab;
      card.querySelectorAll(".etabs button").forEach(function (x) { x.classList.toggle("active", x.dataset.et === tab); });
      card.querySelectorAll(".ebody").forEach(function (x) { x.hidden = x.dataset.eb !== tab; });
      if (tab !== "整理") {
        var box = $("logList");
        if (box) box.scrollTop = 0;
      }
    };
  });

  // 目录只移动阅读位置，正文和回应始终在同一页。先从其他页签恢复正文。
  function jumpToPart(key) {
    closeReaderPopups();
    if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
    var text = root.querySelector('.ebody[data-eb="整理"]');
    if (text && text.hidden) {
      var tab = root.querySelector('[data-reader-tab="整理"]');
      if (tab) tab.click();
    }
    var box = $("logList");
    var top = 0;
    var target = key === "raw" ? root.querySelector(".reader-raw-details") :
      root.querySelector('[data-part="' + key + '"]');
    if (target) {
      if (key === "raw") target.open = true;
      top = box.scrollTop + target.getBoundingClientRect().top - box.getBoundingClientRect().top -
        root.querySelector(".reader-topbar").offsetHeight - 12;
    }
    if ($("btnReaderIndex")) $("btnReaderIndex").focus({preventScroll:true});
    box.scrollTo({top: Math.max(0, top), behavior:prefersReducedMotion() ? "instant" : "smooth"});
  }
  var indexBtn = $("btnReaderIndex");
  if (indexBtn) {
    indexBtn.onclick = function () {
      if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
      var panel = $("readerIndex");
      var opening = panel.hidden;
      closeReaderPopups();
      panel.hidden = !opening;
      indexBtn.setAttribute("aria-expanded", String(opening));
    };
    root.querySelectorAll("[data-reader-jump]").forEach(function (b) {
      b.onclick = function () { jumpToPart(b.dataset.readerJump); };
    });
  }
  var rawToggle = $("btnReaderOpenRaw");
  if (rawToggle) rawToggle.onclick = function () { jumpToPart("raw"); };
  root.querySelectorAll("[data-change-cover]").forEach(function (b) {
    b.onclick = function () { if (typeof openCoverPicker === "function") openCoverPicker(+b.dataset.changeCover); };
  });
  root.querySelectorAll("[data-seal-letter]").forEach(function (b) {
    b.onclick = function () {
      closeReaderPopups();
      var e = entryForReader(+b.dataset.sealLetter);
      if (e && typeof openFutureLettersDialog === "function") openFutureLettersDialog(null, e);
    };
  });

  // 长按标题直接复制标题
  var titleEl = root.querySelector(".reader-ebook-title");
  if (titleEl && titleEl.addEventListener) {
    var titleTimer = null;
    titleEl.addEventListener("touchstart", function () {
      clearTimeout(titleTimer);
      titleTimer = setTimeout(function () {
        var t = splitJournalTitle(entry.polished).title;
        if (!t) return;
        copyText(t).then(function (ok) { toast(ok ? "标题已复制" : "请手动长按复制标题"); });
      }, 480);
    }, { passive: true });
    ["touchend", "touchmove", "touchcancel"].forEach(function (ev) {
      titleEl.addEventListener(ev, function () { clearTimeout(titleTimer); }, { passive: true });
    });
  }

  // 正文手势：单击显隐操作栏 / 双击进编辑 / 长按弹复制面板
  var bodyEl = root.querySelector(".reader-full-shell .journal-text");
  if (bodyEl && bodyEl.addEventListener) {
    var moved = false;
    var tapTimer = null;
    bodyEl.addEventListener("touchstart", function (e) {
      if (!_readingMode || _editingEntry !== null) return;
      if (e.target && e.target.closest && e.target.closest("button, a")) return;
      moved = false;
      var sentEl = e.target && e.target.closest ? e.target.closest(".reader-sent") : null;
      clearTimeout(_readerLongTimer);
      _readerLongTimer = setTimeout(function () {
        if (moved) return;
        if (sentEl && typeof openSentenceSheet === "function" && sentEl.textContent.trim()) {
          openSentenceSheet(sentEl.textContent, entry, sentEl);
          return;
        }
        var sheet = $("readerCopySheet");
        if (sheet) {
          closeReaderPopups();
          sheet.hidden = false;
          _readerCopyMenuOpen = true;
        }
      }, 480);
    }, { passive: true });
    bodyEl.addEventListener("contextmenu", function (e) {
      if (!_readingMode || _editingEntry !== null) return;
      var sentEl = e.target && e.target.closest ? e.target.closest(".reader-sent") : null;
      if (sentEl && typeof openSentenceSheet === "function" && sentEl.textContent.trim()) {
        e.preventDefault();
        openSentenceSheet(sentEl.textContent, entry, sentEl);
      }
    });
    bodyEl.addEventListener("touchmove", function () {
      moved = true;
      clearTimeout(_readerLongTimer);
    }, { passive: true });
    ["touchend", "touchcancel"].forEach(function (ev) {
      bodyEl.addEventListener(ev, function () { clearTimeout(_readerLongTimer); }, { passive: true });
    });
    bodyEl.addEventListener("click", function (e) {
      if (!_readingMode || _editingEntry !== null) return;
      if (e.target && e.target.closest && e.target.closest("button, a")) return;
      if (typeof _readerGestureSuppressClickUntil !== "undefined" && Date.now() < _readerGestureSuppressClickUntil) return;
      if (closeReaderPopups()) return;
      var now = Date.now();
      if (now - _readerLastTap < 280) {
        clearTimeout(tapTimer);
        _readerLastTap = 0;
        var card = $("tlReader");
        if (card) {
          setReaderChromeHidden(false);
          editArchiveEntry(entry, card.querySelector('.ebody[data-eb="整理"]'));
        }
        return;
      }
      _readerLastTap = now;
      tapTimer = setTimeout(function () {
        setReaderChromeHidden(!_readerChromeHidden);
      }, 290);
    });
  }

  // 长按正文复制选项面板按钮
  var copyBodyOnly = $("btnReaderCopyPlain");
  if (copyBodyOnly) {
    copyBodyOnly.onclick = function () {
      closeReaderPopups();
      var txt = bodyForCopy(splitJournalTitle(entry.polished).body);
      if (!txt) { toast("没有可复制的正文"); return; }
      copyText(txt).then(function (ok) { toast(ok ? "纯正文已复制" : "复制失败"); });
    };
  }
  var copyClose = $("btnReaderCopyCancel");
  if (copyClose) copyClose.onclick = function () { closeReaderPopups(); };

  // 阅读器滚动进度条与位置记忆
  var box = $("logList");
  if (box && !box._readerScrollBound && box.addEventListener) {
    box._readerScrollBound = true;
    var saveTimer = null;
    box.addEventListener("scroll", function () {
      if (!_readingMode) return;
      updateReaderProgressBar();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(function () { saveReaderScrollPos(_selectedEntryId); }, 180);
    }, { passive: true });
  }
}

loadReaderPrefs();
