"use strict";

var _almanac = {
  open: false,
  slideIndex: 0,
  slides: [],
  closeTimer: null,
  autoAdvanceTimer: null,
  scrollTimer: null,
  genToken: 0,
  busy: false,
  cancelPull: null
};

(function bindAlmanacAliases(g) {
  if (!g || !Object.defineProperties) return;
  Object.defineProperties(g, {
    _almanacOpen: {
      configurable: true,
      get: function () { return _almanac.open; },
      set: function (v) { _almanac.open = !!v; }
    },
    _almanacSlideIndex: {
      configurable: true,
      get: function () { return _almanac.slideIndex; },
      set: function (v) { _almanac.slideIndex = Number(v) || 0; }
    },
    _almanacBusy: {
      configurable: true,
      get: function () { return _almanac.busy; },
      set: function (v) { _almanac.busy = !!v; }
    }
  });
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : null));

function cancelAlmanacTimers() {
  if (_almanac.closeTimer) { clearTimeout(_almanac.closeTimer); _almanac.closeTimer = null; }
  if (_almanac.autoAdvanceTimer) { clearTimeout(_almanac.autoAdvanceTimer); _almanac.autoAdvanceTimer = null; }
  if (_almanac.scrollTimer) { clearTimeout(_almanac.scrollTimer); _almanac.scrollTimer = null; }
}

function clearAlmanacDeckStyles(deck) {
  if (!deck || !deck.style) return;
  deck.style.transition = "";
  deck.style.transform = "";
  deck.style.opacity = "";
  deck.style.borderRadius = "";
}

var ALMANAC_MOOD_COLORS = {
  "兴奋": "#f0b377",
  "愉快": "#8dd3b8",
  "平静": "#9ac4e2",
  "烦躁": "#e29886",
  "低落": "#9ea9c2"
};

function almanacFallbackData() {
  var entries = (typeof state !== "undefined" && Array.isArray(state.entries)) ? state.entries : [];
  var dates = entries.map(function (e) { return String(e.date || "").slice(0, 10); }).filter(Boolean).sort();
  var spanDays = 0;
  if (dates.length >= 2) {
    var d1 = new Date(dates[0] + "T00:00:00").getTime();
    var d2 = new Date(dates[dates.length - 1] + "T00:00:00").getTime();
    if (!isNaN(d1) && !isNaN(d2)) spanDays = Math.max(1, Math.round((d2 - d1) / 86400000) + 1);
  } else if (dates.length === 1) {
    spanDays = 1;
  }
  return {
    generated: false,
    generatedAt: "",
    headline: "",
    cards: [],
    stale: false,
    newEntriesSince: entries.length,
    stats: {
      totalEntries: entries.length,
      firstDate: dates[0] || "",
      latestDate: dates[dates.length - 1] || "",
      spanDays: spanDays,
      totalChars: 0,
      topMood: "",
      moodCounts: {},
      chapterCount: (state && Array.isArray(state.chapters)) ? state.chapters.length : 0,
      highlightCount: (state && Array.isArray(state.highlights)) ? state.highlights.length : 0
    },
    recentHighlights: [],
    chapterBriefs: []
  };
}

function currentAlmanac() {
  if (typeof state !== "undefined" && state.almanac && typeof state.almanac === "object") {
    return state.almanac;
  }
  return almanacFallbackData();
}

function almanacYearLabel(stats) {
  var f = String((stats && stats.firstDate) || "").slice(0, 4);
  var l = String((stats && stats.latestDate) || "").slice(0, 4);
  var cur = String(new Date().getFullYear());
  if (f && l && f !== l) return f + " — " + l + " · 成长年鉴";
  return (l || f || cur) + " · 成长年鉴";
}

function buildAlmanacSlidesModel(data) {
  data = data || currentAlmanac();
  var stats = data.stats || {};
  var slides = [{ type: "cover", accent: "mountain", data: data }];
  if (data.generated && Array.isArray(data.cards) && data.cards.length) {
    data.cards.forEach(function (card, idx) {
      slides.push({
        type: "insight",
        index: idx + 1,
        accent: card.accent || "mountain",
        card: card
      });
    });
  } else {
    if (Array.isArray(data.chapterBriefs) && data.chapterBriefs.length) {
      slides.push({ type: "chapters", accent: "mountain", chapters: data.chapterBriefs });
    }
    if (Array.isArray(data.recentHighlights) && data.recentHighlights.length) {
      slides.push({ type: "highlights", accent: "lake", highlights: data.recentHighlights });
    }
  }
  slides.push({ type: "closing", accent: "forest", data: data });
  return slides;
}

function renderAlmanacMoodBarHtml(moodCounts) {
  if (!moodCounts || typeof moodCounts !== "object") return "";
  var order = ["兴奋", "愉快", "平静", "烦躁", "低落"];
  var total = 0;
  order.forEach(function (k) { total += Number(moodCounts[k] || 0); });
  if (!total) return "";
  var segs = [];
  var legend = [];
  order.forEach(function (k) {
    var n = Number(moodCounts[k] || 0);
    if (!n) return;
    var pct = Math.max(4, Math.round((n / total) * 100));
    var emoji = (typeof MOOD_EMOJI !== "undefined" && MOOD_EMOJI[k]) ? MOOD_EMOJI[k] : "";
    segs.push('<span class="almanac-mood-seg" style="flex:' + pct + ';background:' + (ALMANAC_MOOD_COLORS[k] || "#9ac4e2") + '"></span>');
    legend.push('<span>' + esc(emoji + " " + k + " " + n) + '</span>');
  });
  return '<div class="almanac-mood-wrap">' +
    '<div class="almanac-mood-label">心情分布（共 ' + total + ' 天自评）</div>' +
    '<div class="almanac-mood-bar" aria-hidden="true">' + segs.join("") + '</div>' +
    '<div class="almanac-mood-legend">' + legend.join("") + '</div>' +
  '</div>';
}

function renderAlmanacSlideHtml(slide, idx, totalSlides) {
  if (slide.type === "cover") {
    var d = slide.data;
    var st = d.stats || {};
    var topMoodEmoji = (st.topMood && typeof MOOD_EMOJI !== "undefined" && MOOD_EMOJI[st.topMood])
      ? (MOOD_EMOJI[st.topMood] + " " + st.topMood)
      : (st.topMood || "平静记录");
    var headline = d.headline || (st.totalEntries > 0 ? "一路走来的思想轨迹" : "等你的第一篇日记落笔");
    var subText = d.generated
      ? ("已整理 " + (d.cards || []).length + " 张成长洞察卡片" + (d.stale && d.newEntriesSince > 0 ? " · 又有 " + d.newEntriesSince + " 篇新记录" : " · 持久保存，随时秒开"))
      : (st.totalEntries > 0
          ? "把反复卡住的循环、没发生的担忧、悄悄完成的第一次，一次整理成可翻阅的私人画册。"
          : "写下几篇日记后，拾光会帮你把成长脉络编撰成随时可翻阅的卡片画册。");
    var ctaHtml = (!d.generated && st.totalEntries > 0)
      ? '<button type="button" class="almanac-primary-btn" id="btnAlmanacGenerateCover"' + (_almanac.busy ? " disabled" : "") + '>' +
          (_almanac.busy ? "正在为你编撰成长年鉴…" : "✦ 一键编撰我的成长年鉴") +
        '</button>'
      : "";
    var cueHtml = totalSlides > 1
      ? '<div class="almanac-swipe-cue">' + (d.generated ? ("向左滑动，翻阅 " + d.cards.length + " 张思想卡片 →") : "向左滑动浏览现有摘录与专题 →") + '</div>'
      : "";
    return '<div class="almanac-slide" data-slide-idx="' + idx + '">' +
      '<article class="almanac-card kind-cover">' +
        '<div class="almanac-kicker-row"><span class="almanac-kicker">' + esc(almanacYearLabel(st)) + '</span></div>' +
        '<h2 class="almanac-title almanac-cover-title">' + esc(headline) + '</h2>' +
        '<p class="almanac-body">' + esc(subText) + '</p>' +
        '<div class="almanac-kpis">' +
          '<div class="almanac-kpi"><strong>' + esc(String(st.totalEntries || 0)) + '</strong><span>篇记录</span></div>' +
          '<div class="almanac-kpi"><strong>' + esc(st.spanDays ? (st.spanDays + " 天") : "—") + '</strong><span>时间跨度</span></div>' +
          '<div class="almanac-kpi"><strong>' + esc(topMoodEmoji) + '</strong><span>最常心情</span></div>' +
        '</div>' +
        renderAlmanacMoodBarHtml(st.moodCounts) +
        ctaHtml +
        cueHtml +
      '</article>' +
    '</div>';
  }

  if (slide.type === "insight") {
    var c = slide.card;
    var num = ("0" + slide.index).slice(-2);
    var visualHtml = "";
    if (Array.isArray(c.steps) && c.steps.length >= 2) {
      visualHtml += '<div class="almanac-steps">' + c.steps.map(function (step, i) {
        return '<span class="almanac-step-item">' +
          (i > 0 ? '<span class="almanac-step-arrow" aria-hidden="true">→</span>' : "") +
          '<span class="almanac-step-pill">' + esc(step) + '</span>' +
        '</span>';
      }).join("") + '</div>';
    }
    if (c.before || c.after) {
      var lblBefore = c.kind === "prediction" ? "当时担忧" : "过去以为";
      var lblAfter = c.kind === "prediction" ? "后来现实" : "现在认识";
      visualHtml += '<div class="almanac-contrast">' +
        (c.before ? '<div class="almanac-contrast-box"><small>' + lblBefore + '</small><p>' + esc(c.before) + '</p></div>' : "") +
        (c.after ? '<div class="almanac-contrast-box is-after"><small>' + lblAfter + '</small><p>' + esc(c.after) + '</p></div>' : "") +
      '</div>';
    }
    var quotesHtml = "";
    if (Array.isArray(c.refs) && c.refs.length) {
      quotesHtml = '<div class="almanac-quotes">' + c.refs.map(function (r) {
        return '<button type="button" class="almanac-quote-btn" data-almanac-ref-id="' + esc(String(r.id)) +
          '" data-almanac-ref-date="' + esc(r.date || "") +
          '" data-almanac-ref-quote="' + esc(r.quote || "") +
          '" data-almanac-ref-kind="' + esc(r.kind || "") + '">' +
          '<span class="almanac-quote-text">「' + esc(r.quote || "") + '」</span>' +
          '<span class="almanac-quote-meta"><span>' + esc(r.date || "") + '</span><span>查证原文 ›</span></span>' +
        '</button>';
      }).join("") + '</div>';
    }
    return '<div class="almanac-slide" data-slide-idx="' + idx + '">' +
      '<article class="almanac-card kind-' + esc(c.kind || "chapter") + '">' +
        '<div class="almanac-kicker-row">' +
          '<span class="almanac-num">' + num + '</span>' +
          '<span class="almanac-kicker">' + esc(c.kicker || "成长洞察") + '</span>' +
        '</div>' +
        '<h2 class="almanac-title">' + esc(c.title || "") + '</h2>' +
        visualHtml +
        '<p class="almanac-body">' + esc(c.body || "") + '</p>' +
        quotesHtml +
      '</article>' +
    '</div>';
  }

  if (slide.type === "chapters") {
    return '<div class="almanac-slide" data-slide-idx="' + idx + '">' +
      '<article class="almanac-card kind-chapter">' +
        '<div class="almanac-kicker-row"><span class="almanac-kicker">已划分的人生阶段</span></div>' +
        '<h2 class="almanac-title">你的时间章节</h2>' +
        '<div class="almanac-mini-list">' + slide.chapters.map(function (ch) {
          return '<div class="almanac-mini-item"><strong>' + esc(ch.title) + '</strong>' +
            '<small>' + esc((ch.startDate || "") + " — " + (ch.endDate || "")) +
            (ch.summary ? (" · " + esc(ch.summary)) : "") + '</small></div>';
        }).join("") + '</div>' +
      '</article>' +
    '</div>';
  }

  if (slide.type === "highlights") {
    return '<div class="almanac-slide" data-slide-idx="' + idx + '">' +
      '<article class="almanac-card kind-milestone">' +
        '<div class="almanac-kicker-row"><span class="almanac-kicker">留存下来的句子</span></div>' +
        '<h2 class="almanac-title">你亲手收藏的片段</h2>' +
        '<div class="almanac-quotes">' + slide.highlights.map(function (h) {
          if (h.entryId) {
            return '<button type="button" class="almanac-quote-btn" data-almanac-ref-id="' + esc(String(h.entryId)) +
              '" data-almanac-ref-date="' + esc(h.entryDate || "") +
              '" data-almanac-ref-quote="' + esc(h.quote || "") +
              '" data-almanac-ref-kind="' + esc(h.kind || "") + '">' +
              '<span class="almanac-quote-text">「' + esc(h.quote || "") + '」</span>' +
              '<span class="almanac-quote-meta"><span>' + esc(h.entryDate || "") + '</span><span>打开原文 ›</span></span>' +
            '</button>';
          }
          return '<div class="almanac-mini-item"><strong>「' + esc(h.quote || "") + '」</strong>' +
            (h.entryDate ? '<small>' + esc(h.entryDate) + '</small>' : "") + '</div>';
        }).join("") + '</div>' +
      '</article>' +
    '</div>';
  }

  var hasEntries = ((slide.data && slide.data.stats && slide.data.stats.totalEntries) || 0) > 0;
  return '<div class="almanac-slide" data-slide-idx="' + idx + '">' +
    '<article class="almanac-card kind-closing">' +
      '<div class="almanac-kicker-row"><span class="almanac-kicker">继续深挖</span></div>' +
      '<h2 class="almanac-title">想按单个专题细看？</h2>' +
      '<p class="almanac-body">年鉴帮你把近期最重要的线索放在眼前。如果想针对「预测与现实」「认知地图」「过去的我会怎么想」等 10 个专题逐项深查，随时可以展开目录。</p>' +
      '<button type="button" class="almanac-primary-btn" id="btnAlmanacExploreAll">展开全部 10 个深度洞察专题 →</button>' +
      (hasEntries
        ? '<button type="button" class="almanac-secondary-btn" id="btnAlmanacRefreshEnd"' + (_almanac.busy ? " disabled" : "") + '>' +
            (_almanac.busy ? "正在重新编撰…" : (slide.data && slide.data.generated ? "结合最新日记更新年鉴" : "立即编撰我的成长年鉴")) +
          '</button>'
        : "") +
    '</article>' +
  '</div>';
}

function renderAlmanacEntryPoints() {
  var data = currentAlmanac();
  var st = data.stats || {};
  var hero = $("almanacHeroCard");
  if (hero) {
    var titleEl = $("almanacHeroTitle");
    var metaEl = $("almanacHeroMeta");
    var badgeEl = $("almanacHeroBadge");
    if (titleEl) {
      titleEl.textContent = data.headline || (st.totalEntries > 0 ? "翻开你的成长年鉴画册" : "写下日记，开启你的成长年鉴");
    }
    if (metaEl) {
      var parts = [];
      if (st.totalEntries > 0) parts.push("共 " + st.totalEntries + " 篇日记");
      if (st.spanDays > 0) parts.push("横跨 " + st.spanDays + " 天");
      if (data.generated && data.cards && data.cards.length) parts.push(data.cards.length + " 张思想卡片");
      metaEl.textContent = parts.length ? parts.join(" · ") : "一屏一件事，随时秒开翻阅";
    }
    if (badgeEl) {
      if (data.stale && data.newEntriesSince > 0) {
        badgeEl.textContent = "新添 " + data.newEntriesSince + " 篇可更新";
        badgeEl.classList.add("is-stale");
      } else if (data.generated) {
        badgeEl.textContent = "已存画册 · 秒开";
        badgeEl.classList.remove("is-stale");
      } else {
        badgeEl.textContent = "轻点翻阅";
        badgeEl.classList.remove("is-stale");
      }
    }
  }
  var navBtn = $("btnAlmanacView");
  if (navBtn && navBtn.classList) {
    if (data.stale && data.newEntriesSince > 0) navBtn.classList.add("has-stale");
    else navBtn.classList.remove("has-stale");
  }
}

function syncAlmanacSlideChrome(idx) {
  var total = _almanac.slides.length || 1;
  _almanac.slideIndex = Math.max(0, Math.min(total - 1, idx));
  var deck = $("almanacDeck");
  var slide = _almanac.slides[_almanac.slideIndex];
  if (deck && deck.dataset && slide) {
    deck.dataset.accent = slide.accent || "mountain";
  }
  var bars = $("almanacBars");
  if (bars && bars.querySelectorAll) {
    bars.querySelectorAll(".almanac-bar").forEach(function (b, i) {
      if (b.classList) {
        if (i < _almanac.slideIndex) b.classList.add("is-done"); else b.classList.remove("is-done");
        if (i === _almanac.slideIndex) b.classList.add("is-active"); else b.classList.remove("is-active");
      }
      b.setAttribute("aria-current", i === _almanac.slideIndex ? "true" : "false");
    });
  }
  var counter = $("almanacCounter");
  if (counter) counter.textContent = (_almanac.slideIndex + 1) + " / " + total;
  var prev = $("btnAlmanacPrev");
  var next = $("btnAlmanacNext");
  if (prev) prev.disabled = _almanac.slideIndex <= 0;
  if (next) next.disabled = _almanac.slideIndex >= total - 1;
}

function goAlmanacSlide(idx, instant) {
  var track = $("almanacTrack");
  var total = _almanac.slides.length;
  if (!track || !total) return;
  var clamped = Math.max(0, Math.min(total - 1, idx));
  syncAlmanacSlideChrome(clamped);
  var w = track.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 390);
  var targetLeft = clamped * w;
  var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();
  if (instant || reduced) {
    if (typeof track.scrollTo === "function") {
      track.scrollTo({ left: targetLeft, behavior: "instant" });
    }
    track.scrollLeft = targetLeft;
  } else if (typeof track.scrollTo === "function") {
    track.scrollTo({ left: targetLeft, behavior: "smooth" });
  } else {
    track.scrollLeft = targetLeft;
  }
}

function renderAlmanacDeck(keepSlideIdx, explicitIndex) {
  var data = currentAlmanac();
  _almanac.slides = buildAlmanacSlidesModel(data);
  var total = _almanac.slides.length;

  var sub = $("almanacUpdatedAt");
  if (sub) {
    sub.textContent = data.generatedAt
      ? ("更新于 " + String(data.generatedAt).slice(5, 16) + (data.stale ? " · 有新日记" : ""))
      : "随时翻阅 · 可一键编撰";
  }
  var refreshBtn = $("btnAlmanacRefresh");
  if (refreshBtn) {
    refreshBtn.disabled = _almanac.busy || ((data.stats && data.stats.totalEntries) || 0) === 0;
    refreshBtn.textContent = _almanac.busy ? "编撰中…" : (data.generated ? (data.stale ? "更新年鉴" : "重新编撰") : "一键编撰");
    if (refreshBtn.classList) {
      if (data.stale && !_almanac.busy) refreshBtn.classList.add("is-stale");
      else refreshBtn.classList.remove("is-stale");
    }
  }

  var bars = $("almanacBars");
  if (bars) {
    bars.innerHTML = _almanac.slides.map(function (_s, i) {
      return '<button type="button" class="almanac-bar" data-almanac-bar="' + i + '" aria-label="第 ' + (i + 1) + ' 张卡片"></button>';
    }).join("");
    if (bars.querySelectorAll) {
      bars.querySelectorAll("[data-almanac-bar]").forEach(function (b) {
        b.onclick = function () { goAlmanacSlide(+b.dataset.almanacBar, false); };
      });
    }
  }

  var track = $("almanacTrack");
  if (track) {
    track.innerHTML = _almanac.slides.map(function (s, i) {
      return renderAlmanacSlideHtml(s, i, total);
    }).join("");
    if (track.querySelectorAll) {
      track.querySelectorAll("[data-almanac-ref-id]").forEach(function (btn) {
        btn.onclick = function () {
          var eid = +btn.dataset.almanacRefId;
          if (!eid) return;
          var point = {
            date: btn.dataset.almanacRefDate || "",
            quote: btn.dataset.almanacRefQuote || "",
            kind: btn.dataset.almanacRefKind || ""
          };
          if (typeof window !== "undefined" && typeof window.previewJournalSource === "function") {
            window.previewJournalSource(eid, point);
          } else if (typeof openEntryById === "function") {
            closeAlmanacDeck(true);
            openEntryById(eid);
          }
        };
      });
    }
  }

  var genCover = $("btnAlmanacGenerateCover");
  if (genCover) genCover.onclick = function () { triggerAlmanacGenerate(); };
  var refreshEnd = $("btnAlmanacRefreshEnd");
  if (refreshEnd) refreshEnd.onclick = function () { triggerAlmanacGenerate(); };
  var exploreAll = $("btnAlmanacExploreAll");
  if (exploreAll) {
    exploreAll.onclick = function () {
      closeAlmanacDeck(true);
      if (typeof switchPane === "function") switchPane("log", true);
      if (typeof openStoryView === "function") openStoryView(null, false, "story");
      setTimeout(function () {
        var dirBtn = $("openDirectory");
        if (dirBtn && dirBtn.click) dirBtn.click();
      }, 60);
    };
  }

  var targetIdx = typeof explicitIndex === "number"
    ? explicitIndex
    : (keepSlideIdx ? Math.min(_almanac.slideIndex, total - 1) : 0);
  goAlmanacSlide(targetIdx, true);
}

function triggerAlmanacGenerate() {
  if (_almanac.busy) return Promise.resolve();
  var token = ++_almanac.genToken;
  var sess = typeof _sessionGeneration !== "undefined" ? _sessionGeneration : 0;
  function isStale() {
    return token !== _almanac.genToken ||
      (typeof _sessionGeneration !== "undefined" && sess !== _sessionGeneration);
  }
  _almanac.busy = true;
  renderAlmanacDeck(true);
  return api("POST", "/api/almanac/generate").then(function (data) {
    if (isStale()) return;
    _almanac.busy = false;
    if (typeof state !== "undefined") state.almanac = data;
    if (typeof patchOfflineVault === "function") patchOfflineVault({ almanac: data });
    renderAlmanacEntryPoints();
    renderAlmanacDeck(false);
    if (typeof sgHaptic === "function") sgHaptic(10);
    if (data && data.cards && data.cards.length) {
      toast("成长年鉴已更新（" + data.cards.length + " 张卡片）");
      if (_almanac.open && _almanac.slides.length > 1) {
        clearTimeout(_almanac.autoAdvanceTimer);
        _almanac.autoAdvanceTimer = setTimeout(function () {
          _almanac.autoAdvanceTimer = null;
          if (!isStale() && _almanac.open) goAlmanacSlide(1, false);
        }, 260);
      }
    }
  }).catch(function (err) {
    if (isStale()) return;
    _almanac.busy = false;
    renderAlmanacDeck(true);
    toast((err && err.message) || "成长年鉴编撰失败，请稍后重试");
  });
}

function openAlmanacDeck(startIndex) {
  var deck = $("almanacDeck");
  if (!deck) return;
  cancelAlmanacTimers();
  if (typeof _almanac.cancelPull === "function") _almanac.cancelPull();
  if (typeof setPureScenery === "function") setPureScenery(false);
  if (typeof closeCardActionSheet === "function") closeCardActionSheet();
  clearAlmanacDeckStyles(deck);
  if (deck.classList) deck.classList.remove("is-entering");
  var wasHidden = !!deck.hidden;
  _almanac.open = true;
  deck.hidden = false;
  if (document.body && document.body.classList) document.body.classList.add("almanac-open");
  var targetIdx = (typeof startIndex === "number" && startIndex >= 0) ? startIndex : 0;
  renderAlmanacDeck(false, targetIdx);
  if (typeof pushBackSentinel === "function") pushBackSentinel();
  if (typeof sgHaptic === "function") sgHaptic(8);
  var reduced = typeof prefersReducedMotion === "function" && prefersReducedMotion();
  if (!reduced && wasHidden && deck.classList) {
    deck.classList.add("is-entering");
    void deck.offsetWidth;
    deck.classList.remove("is-entering");
  }
}

function closeAlmanacDeck(immediate) {
  var deck = $("almanacDeck");
  if (!deck) return false;
  var wasOpen = _almanac.open;
  if (!wasOpen && !(immediate && (_almanac.closeTimer || !deck.hidden))) return false;
  cancelAlmanacTimers();
  if (typeof _almanac.cancelPull === "function") _almanac.cancelPull();
  _almanac.open = false;
  if (document.body && document.body.classList) document.body.classList.remove("almanac-open");
  if (deck.classList) deck.classList.remove("is-entering");
  var reduced = immediate || (typeof prefersReducedMotion === "function" && prefersReducedMotion());
  if (reduced) {
    clearAlmanacDeckStyles(deck);
    deck.hidden = true;
    return wasOpen;
  }
  deck.style.transition = "";
  deck.style.transform = "translate3d(0, 26px, 0) scale(.96)";
  deck.style.opacity = "0";
  _almanac.closeTimer = setTimeout(function () {
    _almanac.closeTimer = null;
    if (_almanac.open) return;
    deck.hidden = true;
    clearAlmanacDeckStyles(deck);
  }, 210);
  return wasOpen;
}

function resetAlmanacSession() {
  cancelAlmanacTimers();
  _almanac.genToken++;
  _almanac.busy = false;
  _almanac.slideIndex = 0;
  _almanac.slides = [];
  closeAlmanacDeck(true);
  if (typeof state !== "undefined") state.almanac = null;
  var track = $("almanacTrack");
  if (track) track.innerHTML = "";
  var bars = $("almanacBars");
  if (bars) bars.innerHTML = "";
  var counter = $("almanacCounter");
  if (counter) counter.textContent = "1 / 1";
  var updatedAt = $("almanacUpdatedAt");
  if (updatedAt) updatedAt.textContent = "随时翻阅 · 可一键编撰";
  renderAlmanacEntryPoints();
}

(function initAlmanacUI() {
  var openProfile = $("almanacHeroCard");
  if (openProfile) openProfile.onclick = function () { openAlmanacDeck(0); };
  var openLog = $("btnAlmanacView");
  if (openLog) openLog.onclick = function () { openAlmanacDeck(0); };
  var closeBtn = $("btnAlmanacClose");
  if (closeBtn) closeBtn.onclick = function () { closeAlmanacDeck(false); };
  var refreshBtn = $("btnAlmanacRefresh");
  if (refreshBtn) refreshBtn.onclick = function () { triggerAlmanacGenerate(); };
  var prevBtn = $("btnAlmanacPrev");
  if (prevBtn) prevBtn.onclick = function () { goAlmanacSlide(_almanac.slideIndex - 1, false); };
  var nextBtn = $("btnAlmanacNext");
  if (nextBtn) nextBtn.onclick = function () { goAlmanacSlide(_almanac.slideIndex + 1, false); };

  var track = $("almanacTrack");
  if (track && track.addEventListener) {
    track.addEventListener("scroll", function () {
      clearTimeout(_almanac.scrollTimer);
      _almanac.scrollTimer = setTimeout(function () {
        _almanac.scrollTimer = null;
        if (!_almanac.open) return;
        var w = track.clientWidth || 390;
        var idx = Math.round((track.scrollLeft || 0) / Math.max(1, w));
        if (idx !== _almanac.slideIndex) syncAlmanacSlideChrome(idx);
      }, 45);
    }, { passive: true });
  }

  var deck = $("almanacDeck");
  if (deck && deck.addEventListener) {
    var sx = 0, sy = 0, active = false, pulling = false;
    function cancelDeckPull() {
      if (!active && !pulling) return;
      active = false;
      pulling = false;
      clearAlmanacDeckStyles(deck);
    }
    _almanac.cancelPull = cancelDeckPull;
    deck.addEventListener("touchstart", function (e) {
      if (!_almanac.open || !e.touches || e.touches.length !== 1) {
        cancelDeckPull();
        return;
      }
      var card = e.target && e.target.closest ? e.target.closest(".almanac-card") : null;
      if (card && (card.scrollTop || 0) > 2) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      active = true;
      pulling = false;
    }, { passive: true });
    deck.addEventListener("touchmove", function (e) {
      if (!active) return;
      if (!e.touches || e.touches.length !== 1) {
        cancelDeckPull();
        return;
      }
      var dx = e.touches[0].clientX - sx;
      var dy = e.touches[0].clientY - sy;
      if (!pulling) {
        if (dy > 14 && dy > Math.abs(dx) * 1.4) {
          pulling = true;
          deck.style.transition = "none";
        } else if (Math.abs(dx) > 12 || dy < -8) {
          active = false;
          return;
        } else {
          return;
        }
      }
      if (pulling && dy > 0) {
        if (e.cancelable) e.preventDefault();
        var p = Math.min(1, dy / 280);
        var s = (1 - p * 0.14).toFixed(3);
        deck.style.transform = "translate3d(" + (dx * 0.2).toFixed(1) + "px, " + (dy * 0.72).toFixed(1) + "px, 0) scale(" + s + ")";
        deck.style.borderRadius = Math.round(p * 26) + "px";
        deck.style.opacity = String((1 - p * 0.35).toFixed(3));
      }
    }, { passive: false });
    function finishDeckPull(e, cancelled) {
      if (!active) return;
      var dy = (!cancelled && pulling && e.changedTouches && e.changedTouches[0]) ? (e.changedTouches[0].clientY - sy) : 0;
      var wasPulling = pulling;
      active = false;
      pulling = false;
      deck.style.transition = "";
      if (!cancelled && wasPulling && dy > 105) {
        if (typeof sgHaptic === "function") sgHaptic(8);
        closeAlmanacDeck(false);
      } else if (wasPulling) {
        clearAlmanacDeckStyles(deck);
      }
    }
    deck.addEventListener("touchend", function (e) { finishDeckPull(e, false); }, { passive: true });
    deck.addEventListener("touchcancel", function (e) { finishDeckPull(e, true); }, { passive: true });
  }

  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("keydown", function (e) {
      if (!_almanac.open) return;
      if (typeof _privacyCurtainOpen !== "undefined" && _privacyCurtainOpen) return;
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
        closeAlmanacDeck(false);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goAlmanacSlide(_almanac.slideIndex - 1, false);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goAlmanacSlide(_almanac.slideIndex + 1, false);
      }
    });
  }
})();
