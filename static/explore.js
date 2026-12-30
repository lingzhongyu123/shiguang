"use strict";

/* 视觉与时间探索模块：每篇固定封面 & 更换封面 + 胶片杂志浏览 + 双指缩放四尺度时间轴(篇/日/月/年) + 平行时间 + 写给未来自己的信。 */
var _logDisplayMode = "timeline"; // "timeline" | "filmstrip"
var _timelineZoom = 1;            // 0:单篇 1:每日 2:每月 3:每年
var _revisitTab = "anniversary";  // "anniversary" | "parallel"
var _coverEditEntryId = null;

var COVER_THEME_POOLS = {
  research: ["everest", "yading", "matterhorn", "meili", "siguniang", "grand-teton", "cuernos", "mt-fuji", "lauterbrunnen", "huangshan", "patagonia-fitzroy", "waterfall-valley"],
  turning: ["zhangjiajie", "dolomites", "grand-canyon", "monument-valley", "machu-picchu", "zhangye-danxia", "skye", "kirkjufell", "geiranger", "milford-sound", "swiss-alps-ridge", "alpine-dawn-peak", "wugong-mountain"],
  future: ["bromo", "aurora", "changbai", "sayram", "nam-tso", "qinghai-lake", "paradise-valley", "mt-fuji", "snowy-ridge", "patagonia-fitzroy"],
  calm: ["west-lake", "erhai", "li-river", "five-flower-lake", "moraine-lake", "lake-louise", "lugu-lake", "lake-bled", "hallstatt", "plitvice", "yosemite", "tian-shan", "lofoten", "crater-lake", "kanas-lake", "arashiyama-bamboo", "misty-pine-forest", "autumn-woodland", "emerald-woods", "mirror-alpine-lake", "twilight-lake"]
};

function entryCoverSlug(entry) {
  if (!entry) return "huangshan";
  if (entry.coverScenery) return entry.coverScenery;
  var src = String((entry.mode || "") + " " + (entry.polished || entry.raw || ""));
  var rules = [
    ["research", ["科研", "论文", "实验", "导师", "组会", "课题", "研究", "算法", "模型", "代码", "学习", "考试", "绩点", "项目"]],
    ["turning", ["转折", "决定", "选择", "方向", "放弃", "重新开始", "迷茫", "改变", "突破", "面试", "机会"]],
    ["future", ["未来", "期待", "希望", "目标", "计划", "梦想", "明年", "日出", "出发", "愿望"]]
  ];
  var pool = COVER_THEME_POOLS.calm;
  var best = 0;
  rules.forEach(function (pair) {
    var hits = pair[1].filter(function (kw) { return src.indexOf(kw) >= 0; }).length;
    if (hits > best) { best = hits; pool = COVER_THEME_POOLS[pair[0]]; }
  });
  var hash = (+entry.id || 0) * 31;
  var sample = src.slice(0, 60);
  for (var i = 0; i < sample.length; i++) hash = ((hash << 5) - hash + sample.charCodeAt(i)) | 0;
  return pool[Math.abs(hash) % pool.length];
}

function sceneryNameBySlug(slug) {
  var list = typeof SCENERY_LIST !== "undefined" ? SCENERY_LIST : [];
  var found = list.find(function (s) { return s.file === slug; });
  return found ? found.name : slug;
}

/* ---- 2. 更换日记封面 ---- */
function openCoverPicker(eid) {
  var entry = entryForReader(eid);
  if (!entry) return;
  if (typeof closeReaderPopups === "function") closeReaderPopups();
  _coverEditEntryId = entry.id;
  var dlg = $("coverPickerDialog");
  var grid = $("coverPickerGrid");
  if (!dlg || !grid) return;
  var cur = entryCoverSlug(entry);
  var list = typeof SCENERY_LIST !== "undefined" ? SCENERY_LIST : [];
  grid.innerHTML = list.map(function (sc) {
    return '<button type="button" class="cover-opt' + (sc.file === cur ? " is-active" : "") + '" data-pick-cover="' + esc(sc.file) + '">' +
      '<img src="/scenery/' + esc(sc.file) + '.webp" alt="' + esc(sc.name) + '" loading="lazy">' +
      '<span>' + esc(sc.name) + '</span>' +
    '</button>';
  }).join("");
  grid.querySelectorAll("[data-pick-cover]").forEach(function (btn) {
    btn.onclick = function () {
      var slug = btn.dataset.pickCover;
      api("PATCH", "/api/entries/" + _coverEditEntryId + "/cover", { coverScenery: slug }).then(function () {
        updateEntryCopies(_coverEditEntryId, { coverScenery: slug });
        closeCoverPicker();
        if (_logDisplayMode === "filmstrip") renderFilmstrip();
        else renderLog();
        toast("封面已更换为「" + sceneryNameBySlug(slug) + "」");
      }).catch(function (e) { toast(e.message); });
    };
  });
  if (dlg.showModal) dlg.showModal();
  else dlg.setAttribute("open", "");
  var activeOpt = grid.querySelector && grid.querySelector(".cover-opt.is-active");
  if (activeOpt && activeOpt.scrollIntoView) activeOpt.scrollIntoView({ block: "center" });
}

function closeCoverPicker() {
  var dlg = $("coverPickerDialog");
  if (!dlg || !dlg.open) return false;
  if (dlg.close) dlg.close();
  else dlg.removeAttribute("open");
  _coverEditEntryId = null;
  return true;
}

/* ---- 3. 胶片式日记浏览 ---- */
function setLogDisplayMode(mode) {
  if (typeof showJournalView === "function") showJournalView();
  _logDisplayMode = mode === "filmstrip" ? "filmstrip" : "timeline";
  var filmPanel = $("filmstripPanel");
  var logList = $("logList");
  var bTl = $("btnJournalView");
  var bFilm = $("btnFilmView");
  var bTopic = $("btnTopicView");
  if (bTl) bTl.setAttribute("aria-pressed", String(_logDisplayMode === "timeline"));
  if (bFilm) bFilm.setAttribute("aria-pressed", String(_logDisplayMode === "filmstrip"));
  if (bTopic) bTopic.setAttribute("aria-pressed", "false");
  if (filmPanel) filmPanel.hidden = _logDisplayMode !== "filmstrip";
  if (logList) logList.hidden = _logDisplayMode === "filmstrip" && !_readingMode;
  if (_logDisplayMode === "filmstrip") renderFilmstrip();
}

function renderFilmstrip() {
  var panel = $("filmstripPanel");
  if (!panel) return;
  var entries = sortTimelineEntries(state.entries || []);
  if (!entries.length) {
    panel.innerHTML = '<div class="card empty">还没有日记可制作胶片相册。</div>';
    return;
  }
  panel.innerHTML = entries.map(function (e) {
    var slug = entryCoverSlug(e);
    var dateKey = (e.date || "").slice(0, 10);
    var dm = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(dateKey);
    var mdLabel = dm ? ((+dm[2]) + "月" + (+dm[3]) + "日") : dateKey;
    var wd = dm ? ("星期" + ["日", "一", "二", "三", "四", "五", "六"][new Date(+dm[1], +dm[2] - 1, +dm[3]).getDay()]) : "";
    var mood = dateKey && state.moods[dateKey] ? (MOOD_EMOJI[state.moods[dateKey]] || "") : "";
    var prev = timelineCardPreview(e);
    var headline = prev.title || (prev.excerpt || "").slice(0, 26);
    return '<article class="film-frame" data-film-open="' + e.id + '">' +
      '<div class="film-photo" style="background-image:url(/scenery/' + esc(slug) + '.webp)">' +
        '<span class="film-scene-tag">' + esc(sceneryNameBySlug(slug)) + '</span>' +
        (mood ? '<span class="film-mood">' + esc(mood) + '</span>' : '') +
      '</div>' +
      '<div class="film-caption">' +
        '<div class="film-meta"><span>' + esc(mdLabel) + '</span><span>' + esc(wd) + '</span></div>' +
        '<h3 class="film-title">' + esc(headline) + '</h3>' +
        (prev.title && prev.excerpt ? '<p class="film-sub">' + esc(prev.excerpt.slice(0, 56) + (prev.excerpt.length > 56 ? "…" : "")) + '</p>' : '') +
      '</div>' +
    '</article>';
  }).join("");
  panel.querySelectorAll("[data-film-open]").forEach(function (card) {
    card.onclick = function () {
      var eid = +card.dataset.filmOpen;
      if ($("logList")) $("logList").hidden = false;
      selectTimelineEntry(eid, { scroll: false, animate: false });
      if (typeof openReaderWithFlip === "function") openReaderWithFlip(eid, card);
      else setReadingMode(true);
    };
  });
}

/* ---- 1. 双指缩放人生时间轴（单篇 0 ↔ 每日 1 ↔ 每月 2 ↔ 每年 3） ---- */
function setTimelineZoom(level, anchorDate) {
  var next = Math.max(0, Math.min(3, +level));
  if (next === 0) {
    _timelineZoom = 1;
    var targetId = _selectedEntryId || (_tlVisibleEntries[0] && _tlVisibleEntries[0].id);
    if (targetId && typeof openReaderWithFlip === "function") {
      var slotCard = document.querySelector('.tl-slot[data-eid="' + targetId + '"] .tl-card');
      openReaderWithFlip(targetId, slotCard);
    } else if (targetId) {
      setReadingMode(true);
    }
    return;
  }
  _timelineZoom = next;
  if (_readingMode) setReadingMode(false);
  renderZoomScaleOverlay(anchorDate);
}

function buildZoomScaleBarHtml() {
  var items = [[0, "篇"], [1, "日"], [2, "月"], [3, "年"]];
  return '<div class="tl-zoom-bar" role="group" aria-label="时间尺度缩放（支持双指缩放）">' +
    items.map(function (it) {
      var active = _timelineZoom === it[0];
      return '<button type="button" class="tl-zoom-btn' + (active ? " active" : "") + '" data-tl-zoom="' + it[0] + '" aria-pressed="' + active + '">' + it[1] + '</button>';
    }).join("") + '</div>';
}

function renderZoomScaleOverlay(anchorDate) {
  var wrap = $("tlZoomView");
  var tlShell = document.querySelector("#logList .tl-shell");
  var readerWrap = $("tlReaderWrap");
  if (!wrap) return;
  document.querySelectorAll("[data-tl-zoom]").forEach(function (b) {
    var active = +b.dataset.tlZoom === _timelineZoom;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  if (_timelineZoom === 1) {
    wrap.hidden = true;
    wrap.innerHTML = "";
    if (tlShell) tlShell.classList.remove("is-zoomed-out");
    if (readerWrap) readerWrap.hidden = false;
    return;
  }
  if (tlShell) tlShell.classList.add("is-zoomed-out");
  if (readerWrap) readerWrap.hidden = true;
  wrap.hidden = false;

  var all = sortTimelineEntries(state.entries || []);
  var moodMap = typeof computeMonthRepresentativeMoods === "function" ? computeMonthRepresentativeMoods() : {};

  if (_timelineZoom === 2) {
    // 每月视图
    var byMonth = {};
    all.forEach(function (e) {
      var ym = String(e.date || "").slice(0, 7);
      if (!ym) return;
      if (!byMonth[ym]) byMonth[ym] = [];
      byMonth[ym].push(e);
    });
    var months = Object.keys(byMonth).sort().reverse();
    if (!months.length) { wrap.innerHTML = '<div class="card empty">暂无按月汇总记录</div>'; return; }
    wrap.innerHTML = '<div class="zoom-grid">' + months.map(function (ym) {
      var arr = byMonth[ym];
      var mMood = moodMap[ym] ? moodMap[ym].emoji : "";
      var titles = arr.slice(0, 3).map(function (x) { return entryTitle(x); });
      var cover = entryCoverSlug(arr[0]);
      var anchored = anchorDate && anchorDate.slice(0, 7) === ym;
      return '<button type="button" class="card zoom-card' + (anchored ? " is-anchor" : "") + '" data-zoom-month="' + esc(ym) + '">' +
        '<div class="zoom-cover" style="background-image:url(/scenery/' + esc(cover) + '.webp)"></div>' +
        '<div class="zoom-body">' +
          '<div class="zoom-head"><strong>' + esc(ym.replace("-", " 年 ") + " 月") + '</strong><span>' + (mMood ? esc(mMood) + " " : "") + arr.length + ' 篇</span></div>' +
          '<ul class="zoom-lines">' + titles.map(function (t) { return '<li>' + esc(t.slice(0, 26)) + '</li>'; }).join("") + '</ul>' +
        '</div>' +
      '</button>';
    }).join("") + '</div>';
    wrap.querySelectorAll("[data-zoom-month]").forEach(function (btn) {
      btn.onclick = function () {
        _timelineZoom = 1;
        selectTimelineMonth(btn.dataset.zoomMonth);
      };
    });
    return;
  }

  // 每年视图
  var byYear = {};
  all.forEach(function (e) {
    var y = String(e.date || "").slice(0, 4);
    if (!y) return;
    if (!byYear[y]) byYear[y] = { entries: [], months: {} };
    byYear[y].entries.push(e);
    byYear[y].months[String(e.date).slice(0, 7)] = true;
  });
  var years = Object.keys(byYear).sort().reverse();
  var chapters = Array.isArray(state.chapters) ? state.chapters : [];
  wrap.innerHTML = '<div class="zoom-grid cols-1">' + years.map(function (y) {
    var info = byYear[y];
    var yChaps = chapters.filter(function (c) { return String(c.startDate || "").slice(0, 4) === y; });
    var cover = entryCoverSlug(info.entries[0]);
    return '<button type="button" class="card zoom-card is-year" data-zoom-year="' + esc(y) + '">' +
      '<div class="zoom-cover" style="background-image:url(/scenery/' + esc(cover) + '.webp)"></div>' +
      '<div class="zoom-body">' +
        '<div class="zoom-head"><strong>' + esc(y) + ' 年</strong><span>' + info.entries.length + ' 篇 · ' + Object.keys(info.months).length + ' 个月</span></div>' +
        (yChaps.length
          ? '<div class="zoom-chaps">' + yChaps.map(function (c) { return '<span class="chip">' + esc(c.title) + '</span>'; }).join("") + '</div>'
          : '<p class="hint" style="margin:6px 0 0">双指放大或点此进入月度视图，快速定位到每一天。</p>') +
      '</div>' +
    '</button>';
  }).join("") + '</div>';
  wrap.querySelectorAll("[data-zoom-year]").forEach(function (btn) {
    btn.onclick = function () {
      _tlNavYear = +btn.dataset.zoomYear;
      setTimelineZoom(2, btn.dataset.zoomYear + "-01");
    };
  });
}

function bindTimelinePinchZoom() {
  var box = $("logList");
  if (!box || box._pinchBound || !box.addEventListener) return;
  box._pinchBound = true;
  var startDist = 0;
  var pinched = false;
  function touchDist(t) {
    var dx = t[0].clientX - t[1].clientX;
    var dy = t[0].clientY - t[1].clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }
  box.addEventListener("touchstart", function (e) {
    if (e.touches && e.touches.length === 2) {
      startDist = touchDist(e.touches);
      pinched = false;
    }
  }, { passive: true });
  box.addEventListener("touchmove", function (e) {
    if (!startDist || pinched || !e.touches || e.touches.length !== 2) return;
    var cur = touchDist(e.touches);
    var delta = cur - startDist;
    if (Math.abs(delta) < 42) return;
    pinched = true;
    var curEntry = entryForReader(_selectedEntryId);
    var anchorDate = curEntry ? String(curEntry.date || "").slice(0, 10) : todayKey();
    if (delta < 0) {
      // 双指缩小：单篇 → 每日 → 每月 → 每年
      setTimelineZoom(_readingMode ? 1 : Math.min(3, _timelineZoom + 1), anchorDate);
    } else {
      // 双指放大：每年 → 每月 → 每日 → 单篇
      setTimelineZoom(_readingMode ? 0 : Math.max(0, _timelineZoom - 1), anchorDate);
    }
  }, { passive: true });
  box.addEventListener("touchend", function () { startDist = 0; pinched = false; }, { passive: true });
}

/* ---- 7. 此刻的平行时间 ---- */
function renderParallelMoments() {
  var box = $("parallelBody");
  var revWrap = $("revisitBodyWrap");
  var tabAnn = $("btnRevisitTabAnn");
  var tabPar = $("btnRevisitTabPar");
  if (tabAnn) tabAnn.setAttribute("aria-pressed", String(_revisitTab === "anniversary"));
  if (tabPar) tabPar.setAttribute("aria-pressed", String(_revisitTab === "parallel"));
  if (revWrap) revWrap.hidden = _revisitTab !== "anniversary";
  if (!box) return;
  box.hidden = _revisitTab !== "parallel";
  if (_revisitTab !== "parallel") return;
  var pm = state.parallelMoments;
  if (!pm || !pm.items || !pm.items.length) {
    box.innerHTML = '<p class="parallel-empty">' + esc((pm && pm.label) || "此刻的平行时间") + '：这个时段的历史记录还在积累中。</p>';
    return;
  }
  box.innerHTML = '<div class="parallel-label">' + esc(pm.label) + '</div>' +
    pm.items.map(function (it) {
      return '<button type="button" class="parallel-item source-link" data-source="' + esc(it.id) + '">' +
        '<span class="parallel-when">' + esc(it.daysAgo) + ' 天前的 ' + esc(it.time) + '</span>' +
        '<span class="parallel-tx">' + esc(it.excerpt) + '</span>' +
      '</button>';
    }).join("");
  bindSourceLinks(box);
}

/* ---- 16. 写给未来自己的信 ---- */
function renderFutureLettersUI() {
  var list = Array.isArray(state.futureLetters) ? state.futureLetters : [];
  var due = list.filter(function (l) { return l.canOpen && !l.openedAt; });
  var banner = $("dueLetterBanner");
  if (banner) {
    banner.hidden = !due.length;
    if (due.length) {
      $("dueLetterText").textContent = due.length > 1 ? "有 " + due.length + " 封信可以拆阅" :
        (due[0].title ? "来信 · " + due[0].title : "有一封写给今天的信");
      $("btnOpenDueLetter").onclick = function () { openFutureLettersDialog(due[0].id); };
    }
  }
  var countEl = $("profileLettersCount");
  if (countEl) {
    countEl.textContent = due.length ? (due.length + " 封已到期") : (list.length ? ("共 " + list.length + " 封") : "封存此刻");
  }
}

function futurePresetDate(kind) {
  var d = new Date();
  if (kind === "1m") d.setMonth(d.getMonth() + 1);
  else if (kind === "6m") d.setMonth(d.getMonth() + 6);
  else if (kind === "1y") d.setFullYear(d.getFullYear() + 1);
  else if (kind === "grad") { d.setFullYear(d.getFullYear() + 2); d.setMonth(5); d.setDate(20); }
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}

function openFutureLettersDialog(focusLetterId, sourceEntry) {
  var dlg = $("futureLettersDialog");
  if (!dlg) return;
  if (sourceEntry) {
    $("flSourceId").value = String(sourceEntry.id);
    $("flTitle").value = "来自 " + String(sourceEntry.date || "").slice(0, 10) + " 的信";
    $("flContent").value = bodyForCopy(splitJournalTitle(sourceEntry.polished).body) || sourceEntry.raw || "";
  } else {
    $("flSourceId").value = "";
  }
  if (!$("flOpenDate").value) $("flOpenDate").value = futurePresetDate("1m");
  var fold = $("flComposeFold");
  if (fold) {
    var hasLetters = Array.isArray(state.futureLetters) && state.futureLetters.length > 0;
    fold.open = !focusLetterId && (!!sourceEntry || !hasLetters);
  }
  renderFutureLettersList(focusLetterId);
  if (dlg.showModal) dlg.showModal();
  else dlg.setAttribute("open", "");
  if (focusLetterId && dlg.querySelector) {
    var focused = dlg.querySelector('[data-fl-id="' + focusLetterId + '"]');
    if (focused && focused.scrollIntoView) focused.scrollIntoView({ block: "start" });
  }
}

function closeFutureLettersDialog() {
  var dlg = $("futureLettersDialog");
  if (!dlg || !dlg.open) return false;
  if (dlg.close) dlg.close();
  else dlg.removeAttribute("open");
  return true;
}

function renderFutureLettersList(autoOpenId) {
  var box = $("flList");
  if (!box) return;
  var list = Array.isArray(state.futureLetters) ? state.futureLetters : [];
  if (!list.length) {
    box.innerHTML = '<p class="hint">还没有写给未来自己的信。封存此刻的一段话，到那天再拆开。</p>';
    return;
  }
  box.innerHTML = list.map(function (fl) {
    var locked = !fl.canOpen;
    return '<article class="fl-card" data-fl-id="' + fl.id + '">' +
      '<div class="fl-head"><strong>' + esc(fl.title) + '</strong>' +
        '<span class="chip' + (locked ? '' : ' acc') + '">' + (locked ? ("封存至 " + esc(fl.openDate)) : (fl.openedAt ? "已拆阅" : "今日可拆开")) + '</span></div>' +
      (locked
        ? '<p class="hint" style="margin:4px 0 0">写于 ' + esc((fl.createdAt || "").slice(0, 10)) + '，到期当天自动解封。</p>'
        : '<div class="fl-content">' + esc(fl.content) + '</div>' +
          '<div class="row" style="margin-top:8px;gap:6px">' +
            '<button type="button" class="btn ghost small" data-fl-compare="' + fl.id + '">AI 对照后来经历</button>' +
            '<button type="button" class="btn ghost small jot-del-btn" data-fl-del="' + fl.id + '">删除</button>' +
          '</div><div class="fl-compare-box" id="flCompare-' + fl.id + '" hidden></div>') +
      (locked ? '<div class="row" style="margin-top:6px;justify-content:flex-end"><button type="button" class="btn ghost small jot-del-btn" data-fl-del="' + fl.id + '">删除</button></div>' : '') +
    '</article>';
  }).join("");

  if (autoOpenId) {
    var target = list.find(function (x) { return x.id === autoOpenId && x.canOpen && !x.openedAt; });
    if (target) {
      api("POST", "/api/future-letters/" + target.id + "/open").then(function (opened) {
        target.openedAt = opened.openedAt;
        target.content = opened.content;
        renderFutureLettersUI();
        renderFutureLettersList(null);
      }).catch(function () {});
    }
  }

  box.querySelectorAll("[data-fl-compare]").forEach(function (btn) {
    btn.onclick = function () {
      var lid = +btn.dataset.flCompare;
      var out = $("flCompare-" + lid);
      if (!out) return;
      btn.disabled = true;
      out.hidden = false;
      out.innerHTML = '<span class="spin2"></span> 正在对照写信之后的真实记录…';
      api("POST", "/api/future-letters/" + lid + "/compare").then(function (res) {
        var html = '<p class="fl-comp-sum">' + esc(res.summary) + '</p>';
        (res.expectations || []).forEach(function (ex) {
          html += '<div class="fl-exp-row"><b>当时期待：</b>' + esc(ex.expected) + '<br><b>后来经历：</b>' + esc(ex.reality) + '</div>';
        });
        out.innerHTML = html;
      }).catch(function (e) {
        out.textContent = e.message || "对照失败";
      }).finally(function () { btn.disabled = false; });
    };
  });
  box.querySelectorAll("[data-fl-del]").forEach(function (btn) {
    btn.onclick = function () {
      var lid = +btn.dataset.flDel;
      if (!confirm("删除这封写给未来的信？")) return;
      api("DELETE", "/api/future-letters/" + lid).then(function () {
        state.futureLetters = (state.futureLetters || []).filter(function (x) { return x.id !== lid; });
        renderFutureLettersUI();
        renderFutureLettersList(null);
        toast("已删除信件");
      }).catch(function (e) { toast(e.message); });
    };
  });
}

(function initExplore() {
  if ($("btnFilmView")) $("btnFilmView").onclick = function () { setLogDisplayMode("filmstrip"); };
  if ($("btnRevisitTabAnn")) $("btnRevisitTabAnn").onclick = function () { _revisitTab = "anniversary"; renderParallelMoments(); };
  if ($("btnRevisitTabPar")) $("btnRevisitTabPar").onclick = function () { _revisitTab = "parallel"; renderParallelMoments(); };
  if ($("btnCloseCoverPicker")) $("btnCloseCoverPicker").onclick = closeCoverPicker;
  if ($("btnOpenFutureLetters")) $("btnOpenFutureLetters").onclick = function () { openFutureLettersDialog(null, null); };
  if ($("btnCloseFutureLetters")) $("btnCloseFutureLetters").onclick = closeFutureLettersDialog;
  document.querySelectorAll("[data-fl-preset]").forEach(function (btn) {
    btn.onclick = function () {
      if ($("flOpenDate")) $("flOpenDate").value = futurePresetDate(btn.dataset.flPreset);
    };
  });
  if ($("btnFlSave")) {
    $("btnFlSave").onclick = function () {
      var title = ($("flTitle").value || "").trim();
      var content = ($("flContent").value || "").trim();
      var openDate = ($("flOpenDate").value || "").trim();
      var srcId = $("flSourceId").value ? +$("flSourceId").value : null;
      if (!content) { toast("请先写下想对未来的自己说的话"); return; }
      if (!openDate) { toast("请选择开启日期"); return; }
      $("btnFlSave").disabled = true;
      api("POST", "/api/future-letters", { title: title, content: content, sourceEntryId: srcId, openDate: openDate })
        .then(function (created) {
          $("flTitle").value = "";
          $("flContent").value = "";
          $("flSourceId").value = "";
          state.futureLetters = [created].concat(state.futureLetters || []);
          renderFutureLettersUI();
          renderFutureLettersList(null);
          toast("已封存，将在 " + created.openDate + " 开启");
        }).catch(function (e) { toast(e.message); })
        .finally(function () { $("btnFlSave").disabled = false; });
    };
  }
})();
