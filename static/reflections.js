"use strict";

/* 思想演变三合一视图：想法的来路（时间轴）/ AI 建议后续验证 / AI 主动修正对你的理解。 */
var reflectionRequest = null;
var _reflectionMode = "story"; // "story" | "advice" | "correction"

function showJournalView() {
  if (reflectionRequest) clearInterval(reflectionRequest.timer);
  if (reflectionRequest && reflectionRequest.controller) reflectionRequest.controller.abort();
  reflectionRequest = null;
  if ($("storyDirectory") && $("storyDirectory").open) $("storyDirectory").close();
  if (typeof _logDisplayMode !== "undefined") _logDisplayMode = "timeline";
  $("pane-log").classList.remove("story-mode");
  $("storyPanel").hidden = true;
  $("storyPanel").textContent = "";
  if ($("filmstripPanel")) $("filmstripPanel").hidden = true;
  if ($("logList")) $("logList").hidden = false;
  if ($("btnFilmView")) $("btnFilmView").setAttribute("aria-pressed", "false");
  $("btnJournalView").setAttribute("aria-pressed", "true");
  $("btnTopicView").setAttribute("aria-pressed", "false");
  alignVisibleTimeline();
  if (_archiveRefresh) setTimeout(refreshArchiveWhenIdle, 0);
}

function openStoryView(entryId, fromRecord, mode) {
  if (typeof window._openReflectionPanel === "function") {
    window._openReflectionPanel(entryId || null, !!fromRecord, mode || "story");
  }
}

(function initStories() {
  var panel = $("storyPanel");
  var labels = {raw: "原始记录", edited: "修订正文", polished: "整理稿摘录"};

  var tabs = [
      ["story", "想法来路"],
      ["chapters", "人生章节"],
      ["past-self", "过去怎么想"],
      ["mind-map", "认知地图"],
      ["predictions", "预测对照"],
      ["value-shifts", "观点变化"],
      ["loops", "循环模式"],
      ["advice", "建议验证"],
      ["correction", "理解修正"],
      ["milestones", "微小改变"]
  ];
  var directory = $("storyDirectory");
  function renderSubtabs(activeMode) {
    var menu = directory && directory.showModal
      ? '<button id="openDirectory" type="button" aria-label="全部专题" aria-haspopup="dialog" aria-controls="storyDirectory">' +
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2" aria-hidden="true"><path d="M3 5h.1M3 12h.1M3 19h.1M8 5h13M8 12h13M8 19h13"/></svg>全部</button>' : "";
    return '<div class="topic-picker"><div class="reflect-subtabs is-scroll" role="group" aria-label="成长洞察维度">' +
      tabs.map(function (t) {
        return '<button type="button" data-ref-mode="' + t[0] + '" aria-pressed="' + (activeMode === t[0]) + '">' + t[1] + '</button>';
      }).join("") + '</div>' + menu + '</div>';
  }

  function openDirectory() {
    var sections = [
      ["回看经历", ["story", "chapters", "past-self", "milestones"]],
      ["理解自己", ["mind-map", "value-shifts", "loops", "correction"]],
      ["验证想法", ["predictions", "advice"]]
    ];
    var links = $("directoryLinks");
    links.innerHTML = sections.map(function (section) {
      return '<h3>' + section[0] + '</h3><div>' + section[1].map(function (key) {
        var label = tabs.find(function (t) { return t[0] === key; })[1];
        return '<button type="button" data-topic="' + key + '" aria-pressed="' + (key === _reflectionMode) + '">' +
          label + '</button>';
      }).join("") + '</div>';
    }).join("");
    links.querySelectorAll("button").forEach(function (btn) {
      btn.onclick = function () {
        directory.close();
        if (btn.dataset.topic !== _reflectionMode) openPanel(null, false, btn.dataset.topic);
      };
    });
    $("closeDirectory").onclick = function () { directory.close(); };
    directory.showModal();
    directory.scrollTop = 0;
  }

  function bindSubtabs() {
    if ($("openDirectory")) $("openDirectory").onclick = openDirectory;
    var current = panel.querySelector('[data-ref-mode][aria-pressed="true"]');
    if (current) {
      var rail = current.parentElement;
      rail.scrollLeft = current.offsetLeft - (rail.clientWidth - current.offsetWidth) / 2;
    }
    panel.querySelectorAll("[data-ref-mode]").forEach(function (btn) {
      btn.onclick = function () {
        var m = btn.dataset.refMode;
        if (m === _reflectionMode && reflectionRequest && !reflectionRequest.entryId) return;
        openPanel(null, false, m);
      };
    });
  }

  function displayThread(thread) {
    var group = document.createElement("article");
    group.className = "story-thread";
    group.innerHTML = '<header><h3>' + esc(thread.title) + '</h3>' +
      '<div class="story-nav"><button type="button" aria-label="上一个日期">‹</button>' +
      '<button type="button" aria-label="下一个日期">›</button></div></header>' +
      '<div class="story-track" role="group" aria-label="按日期查看引文"></div>' +
      '<div class="story-source" hidden></div>' +
      '<p class="story-insight"><strong>拾光的理解</strong>' + esc(thread.insight) + '</p>';
    var track = group.querySelector(".story-track");
    var detail = group.querySelector(".story-source");
    var nav = group.querySelectorAll(".story-nav button");
    var selected = null;
    var cards = thread.points.map(function (point, idx) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "story-point";
      button.setAttribute("aria-expanded", "false");
      var stepTag = ("0" + (idx + 1)).slice(-2);
      var stageLabel = idx === 0 ? "最初记录" : (idx === thread.points.length - 1 ? "新的认识" : "中途变化");
      button.innerHTML = '<span class="story-date"><span class="story-step-num">' + stepTag + '</span>' + esc(fmtTimelineDate(point.date)) +
        '<span class="story-stage">' + stageLabel + '</span></span>' +
        '<span class="story-quote">' + esc(point.quote) + '</span>' +
        '<span class="story-kind">' + esc(labels[point.kind]) + ' · 展开上下文</span>';
      button.onclick = function () {
        if (selected) selected.setAttribute("aria-expanded", "false");
        if (selected === button) {
          selected = null;
          detail.hidden = true;
          return;
        }
        selected = button;
        button.setAttribute("aria-expanded", "true");
        detail.hidden = false;
        detail.textContent = "正在打开这篇日记…";
        api("GET", "/api/entries/" + point.id).then(function (entry) {
          if (selected !== button || !group.isConnected) return;
          var text = (point.kind === "raw" ? entry.raw : entry.polished) || "";
          var at = text.indexOf(point.quote);
          if (at < 0 || entry.date !== point.date ||
              (point.kind === "raw" && (entry.derivedStale || entry.contentVersion > 1))) {
            detail.textContent = "这篇日记已修订，请重新回看。";
            return;
          }
          var end = at + point.quote.length;
          var before = (at > 120 ? "…" : "") + text.slice(Math.max(0, at - 120), at);
          var after = text.slice(end, end + 120) + (end + 120 < text.length ? "…" : "");
          detail.innerHTML = '<div class="row"><b>' + esc(point.date) + '</b>' +
            '<button class="btn ghost small" type="button">打开完整日志</button></div>' +
            '<p>' + esc(before) + '<mark>' + esc(point.quote) + '</mark>' + esc(after) + '</p>';
          detail.querySelector("button").onclick = function () { viewJournalSource(point.id, point); };
        }).catch(function (err) {
          if (selected === button) detail.textContent = err.message;
        });
      };
      track.appendChild(button);
      return button;
    });
    function move(direction) {
      var step = cards[1].offsetLeft - cards[0].offsetLeft;
      track.scrollBy({left: direction * step, behavior: prefersReducedMotion() ? "auto" : "smooth"});
    }
    nav[0].onclick = function () { move(-1); };
    nav[1].onclick = function () { move(1); };
    function updateNav() {
      nav[0].disabled = track.scrollLeft <= 1;
      nav[1].disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 1;
    }
    track.addEventListener("scroll", updateNav, {passive: true});
    track.syncStoryNav = updateNav;
    panel.appendChild(group);
    updateNav();
  }

  function renderAdviceAudit(items) {
    var statusMap = {
      helped: { cls: "is-helped", text: "✓ 后续显示有帮助" },
      limited: { cls: "is-limited", text: "△ 存在局限 / 与建议不符" },
      unverified: { cls: "is-unverified", text: "○ 尚无记录可以验证" }
    };
    items.forEach(function (it) {
      var st = statusMap[it.status] || statusMap.unverified;
      var card = document.createElement("article");
      card.className = "audit-card";
      var followHtml = (it.followup && it.followup.length)
        ? it.followup.map(function (f) {
            return '<button type="button" class="audit-quote-btn" data-open-eid="' + esc(f.id) + '">' +
              '<b>' + esc(f.date) + '</b>：' + esc(f.quote) + '</button>';
          }).join("")
        : '<span class="hint">尚无记录可以验证</span>';
      card.innerHTML = '<div class="audit-head">' +
          '<span class="audit-badge ' + st.cls + '">' + st.text + '</span>' +
          '<button type="button" class="btn ghost small" data-open-eid="' + esc(it.entryId) + '">' + esc(it.entryDate) + ' 原日记</button>' +
        '</div>' +
        '<table class="audit-table"><tbody>' +
          '<tr><th>当时的困惑</th><td>' + esc(it.concern) + '</td></tr>' +
          '<tr><th>当时的建议</th><td>' + esc(it.advice) + '</td></tr>' +
          '<tr><th>后来的记录</th><td>' + followHtml + '</td></tr>' +
          '<tr><th>实际结果</th><td>' + esc(it.outcome) + '</td></tr>' +
          '<tr><th>重新判断</th><td><b>' + esc(it.reassessment) + '</b></td></tr>' +
        '</tbody></table>';
      card.querySelectorAll("[data-open-eid]").forEach(function (b) {
        b.onclick = function () { viewJournalSource(+b.dataset.openEid); };
      });
      panel.appendChild(card);
    });
  }

  function renderSelfCorrection(revisions) {
    revisions.forEach(function (rev) {
      var card = document.createElement("article");
      card.className = "corr-card";
      function quoteList(arr, title) {
        if (!arr || !arr.length) return "";
        return '<div class="corr-ev-group"><div class="corr-ev-title">' + title + '</div>' +
          arr.map(function (p) {
            return '<button type="button" class="audit-quote-btn" data-open-eid="' + esc(p.id) + '">' +
              '<b>' + esc(p.date) + '</b>：' + esc(p.quote) + '</button>';
          }).join("") + '</div>';
      }
      card.innerHTML = '<div class="corr-head">' +
          '<h3 style="margin:0;font-size:17px">' + esc(rev.topic) + '</h3>' +
          (rev.archiveId ? '<button type="button" class="btn ghost small" data-goto-profile="1">去画像核对</button>' : '') +
        '</div>' +
        '<div class="corr-prior"><b>之前的理解：</b>' + esc(rev.priorUnderstanding) + '</div>' +
        '<div class="corr-revised"><b>修正后的理解：</b>' + esc(rev.revisedUnderstanding) + '</div>' +
        quoteList(rev.supporting, "曾支持旧判断的记录") +
        quoteList(rev.challenging, "促成这次修正的新记录");
      card.querySelectorAll("[data-open-eid]").forEach(function (b) {
        b.onclick = function () { viewJournalSource(+b.dataset.openEid); };
      });
      var gp = card.querySelector("[data-goto-profile]");
      if (gp) gp.onclick = function () { switchPane("profile"); };
      panel.appendChild(card);
    });
  }

  function showPreview(data, entryId) {
    var box = document.createElement("section");
    box.className = "story-preview";
    var heading = document.createElement("h3");
    heading.textContent = entryId ? "回到那一天" : "先翻翻不同日期的记录";
    box.appendChild(heading);
    data.records.forEach(function (record) {
      var row = document.createElement("button");
      row.type = "button";
      var label = entryId && record.id !== entryId ? " · 用词相近，待核对" : "";
      row.innerHTML = '<span>' + esc(record.date) + ' · ' + esc(labels[record.kind]) + label +
        '</span><span>' + esc(record.text) + (record.truncated ? "…" : "") + '</span>';
      row.onclick = function () { viewJournalSource(record.id, record); };
      box.appendChild(row);
    });
    panel.appendChild(box);
    return box;
  }

  function openPanel(entryId, fromRecord, mode) {
    if (_editingEntry !== null) { toast("先保存或取消正文编辑，再查看思想变化"); return; }
    mode = mode || "story";
    _reflectionMode = mode;
    var fromReader = entryId && _readingMode && _selectedEntryId === entryId;
    if (fromReader) saveReaderScrollPos(entryId);
    if (fromRecord || document.body.dataset.pane !== "log") switchPane("log");
    if (typeof setLogPanel === "function") setLogPanel(null);
    setReadingMode(false);
    showJournalView();
    var request = {entryId: entryId, mode: mode, controller: typeof AbortController === "function" ? new AbortController() : null};
    reflectionRequest = request;
    request.syncNav = function () {
      panel.querySelectorAll(".story-track").forEach(function (track) { track.syncStoryNav(); });
    };
    $("pane-log").classList.add("story-mode");
    $("btnJournalView").setAttribute("aria-pressed", "false");
    $("btnTopicView").setAttribute("aria-pressed", "true");
    panel.hidden = false;

    var titleMap = {
      story: entryId ? "后来呢" : "想法的来路",
      chapters: "人生章节",
      "past-self": "过去的我会怎么想",
      "mind-map": "个人认知地图",
      predictions: "预测与现实对照",
      "value-shifts": "观点矛盾与价值观变化",
      loops: "反复陷入的循环",
      advice: "AI 建议的后续验证",
      correction: "拾光的理解修正",
      milestones: "微小的改变"
    };
    var subMap = {
      story: entryId ? "沿着后续日期，看看这件事后来的走向" : "沿着时间，看一个想法如何慢慢松动、反复或清晰",
      chapters: "把真实日记按阶段整理成一本可编辑的个人自传",
      "past-self": "严格区分当时原话与 AI 推测，不以今日结果倒推过去",
      "mind-map": "将反复思考的主题织成可拖动、可缩放的认知树",
      predictions: "核对曾经的担忧与预判，证据不足保持未知、不算虚假准确率",
      "value-shifts": "对照不同时期的观点与关注点，同时保留情境不同的可能",
      loops: "识别多次重复的循环环节，并呈现跳出循环的反例",
      advice: "对照过去建议与后续真实记录，没有后续则诚实标明尚无记录可验证",
      correction: "结合近期真实行动，主动检查并修正过去可能过于简单的理解",
      milestones: "只呈现日记里有据可查的「第一次」与静默进步，不打分不催促"
    };
    var loadingMap = {
      story: entryId ? "正在找这件事的后续记录…" : "正在对照不同日期写下的想法…",
      chapters: "正在读取人生章节…",
      "past-self": "",
      "mind-map": "正在绘制你的个人认知地图…",
      predictions: "正在核对历史预测与后续真实结果…",
      "value-shifts": "正在对照跨时期观点与价值观张力…",
      loops: "正在寻找多次反复出现的循环与反例…",
      advice: "正在用后续日记自动核验过去的建议…",
      correction: "正在重读你的档案与近期记录，核查理解偏差…",
      milestones: "正在梳理那些容易被忽视的微小改变…"
    };

    panel.innerHTML = '<div class="story-heading"><div><h2>' + titleMap[mode] + '</h2>' +
      '<p class="story-sub">' + subMap[mode] + '</p></div>' +
      '<button class="btn ghost small" type="button" id="btnStoryBack">' +
      (fromRecord ? "回到那年今日" : entryId ? "回到这篇日记" : "回到日志") + '</button></div>' +
      (entryId ? "" : renderSubtabs(mode)) +
      '<p class="story-status" role="status"><span class="spin2"></span> ' + loadingMap[mode] + '</p>';
    bindSubtabs();
    $("btnStoryBack").onclick = function () {
      showJournalView();
      if (fromReader && entryForReader(entryId)) {
        openReaderWithFlip(entryId, null);
        return;
      }
      if (fromRecord) { switchPane("record"); return; }
      var target = entryId ? $("tlReader") : $("journalViews");
      if (target) target.scrollIntoView({block:"start"});
    };
    window.scrollTo(0, 0);
    var status = panel.querySelector(".story-status");
    var signal = request.controller && request.controller.signal;

    if (mode === "chapters" && typeof renderChaptersView === "function") {
      renderChaptersView(panel, status);
      return;
    }
    if (mode === "past-self" && typeof renderPastSelfView === "function") {
      renderPastSelfView(panel, status);
      return;
    }
    if (mode === "mind-map") {
      api("POST", "/api/reflections/mind-map", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        status.textContent = "已梳理 " + (data.examinedEntries || 0) + " 篇记录中的长期思考主题：";
        var box = document.createElement("div");
        var det = document.createElement("div");
        det.className = "mm-detail";
        det.hidden = true;
        panel.appendChild(box);
        panel.appendChild(det);
        if (typeof renderMindMapSVG === "function") renderMindMapSVG(box, data, det);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "暂时无法生成认知地图", function () { openPanel(null, false, "mind-map"); });
      });
      return;
    }
    if (mode === "predictions") {
      api("POST", "/api/reflections/predictions", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        if (!data.items || !data.items.length) {
          status.textContent = "目前日记里还没找到足够清晰的预测可供对照。";
          return;
        }
        status.textContent = "从 " + (data.examinedEntries || 0) + " 篇日记中核对了 " + data.items.length + " 条预测：";
        if (typeof renderPredictionsView === "function") renderPredictionsView(panel, data);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "预测对照失败", function () { openPanel(null, false, "predictions"); });
      });
      return;
    }
    if (mode === "value-shifts") {
      api("POST", "/api/reflections/value-shifts", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        if (!data.shifts || !data.shifts.length) {
          status.textContent = "对照了 " + (data.examinedEntries || 0) + " 篇记录，暂未发现明显的跨时期观点转向。";
          return;
        }
        status.textContent = "对照了 " + data.examinedEntries + " 篇记录，找到 " + data.shifts.length + " 组值得回看的观点变化：";
        if (typeof renderValueShiftsView === "function") renderValueShiftsView(panel, data.shifts);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "观点变化分析失败", function () { openPanel(null, false, "value-shifts"); });
      });
      return;
    }
    if (mode === "loops") {
      api("POST", "/api/reflections/loops", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        if (!data.loops || !data.loops.length) {
          status.textContent = "对照了 " + (data.examinedEntries || 0) + " 篇记录，暂未发现跨多次出现的明显循环模式。";
          return;
        }
        status.textContent = "对照了 " + data.examinedEntries + " 篇记录，识别出 " + data.loops.length + " 个可能反复出现的循环：";
        if (typeof renderLoopsView === "function") renderLoopsView(panel, data.loops);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "循环分析失败", function () { openPanel(null, false, "loops"); });
      });
      return;
    }
    if (mode === "milestones") {
      api("POST", "/api/reflections/milestones", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        if (!data.milestones || !data.milestones.length) {
          status.textContent = "目前记录还在积累中，等写下更多经历后，这里会替你记住那些静默的进步。";
          return;
        }
        status.textContent = "从 " + (data.examinedEntries || 0) + " 篇真实日记中，整理出 " + data.milestones.length + " 个值得被看见的微小改变：";
        if (typeof renderMilestonesView === "function") renderMilestonesView(panel, data.milestones);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "整理失败", function () { openPanel(null, false, "milestones"); });
      });
      return;
    }

    if (mode === "advice") {
      api("POST", "/api/reflections/advice-audit", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        var items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
          status.textContent = "目前还没有包含 AI 建议的正式日记可供核验。";
          return;
        }
        status.textContent = "已核验 " + data.examinedAdvice + " 条历史建议与 " + data.examinedLater + " 篇后续记录：";
        renderAdviceAudit(items);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "暂时无法完成验证", function () { openPanel(null, false, "advice"); });
      });
      return;
    }

    if (mode === "correction") {
      api("POST", "/api/reflections/self-correction", {}, signal).then(function (data) {
        if (reflectionRequest !== request) return;
        var revs = Array.isArray(data.revisions) ? data.revisions : [];
        if (!revs.length) {
          status.textContent = "对照了 " + (data.examinedEntries || 0) + " 篇记录与 " + (data.examinedArchive || 0) + " 条档案，暂未发现明显需要修正的旧判断。";
          return;
        }
        status.textContent = "对照了 " + data.examinedEntries + " 篇记录与 " + data.examinedArchive + " 条档案，发现 " + revs.length + " 处值得重新理解的地方：";
        renderSelfCorrection(revs);
      }).catch(function (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "暂时无法完成理解修正", function () { openPanel(null, false, "correction"); });
      });
      return;
    }

    var streaming = typeof postEventStream === "function" && typeof TextDecoder === "function" &&
      typeof ReadableStream === "function" && typeof Response === "function" && "body" in Response.prototype;
    var controls = document.createElement("div");
    controls.className = "story-controls";
    controls.hidden = true;
    status.before(controls);
    var displayed = null;
    var busy = false;

    function actions(deep) {
      controls.hidden = false;
      controls.innerHTML = '<strong>' + (deep ? "深度结果" : "快速结果") + '</strong>' +
        '<button class="btn ghost small story-refresh" type="button">重新分析</button>' +
        '<button class="btn small story-switch" type="button">' +
        (deep ? "查看快速版" : "深度重算") + '</button>';
      controls.querySelector(".story-refresh").onclick = function () { loadStory(deep, true); };
      controls.querySelector(".story-switch").onclick = function () { loadStory(!deep, false); };
    }

    async function loadStory(deep, force) {
      if (busy || reflectionRequest !== request) return;
      busy = true;
      var body = {deep:deep};
      if (entryId) body.entryId = entryId;
      if (force) body.refresh = true;
      var started = Date.now();
      var preview;
      var label = deep ? "正在深度分析" : "正在快速分析";
      controls.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      status.innerHTML = '<span class="spin2"></span> ' + label + '… ';
      var progress = document.createElement("span");
      status.appendChild(progress);
      request.timer = setInterval(function () {
        var seconds = Math.floor((Date.now() - started) / 1000);
        progress.textContent = seconds + " 秒" + (seconds >= 8 ? " · 可以先离开，稍后回来查看" : "");
      }, 1000);
      function onPreview(data) {
        if (reflectionRequest !== request || !data.records || preview) return;
        status.innerHTML = '<span class="spin2"></span> ' + label + ' ' + Number(data.examinedCount) + ' 篇摘录… ';
        status.appendChild(progress);
        // 升级分析时保留当前版的时间轴和已展开的原文。
        if (displayed === null) preview = showPreview(data, entryId);
      }
      try {
        if (streaming) body.stream = true;
        var data = await (streaming ? postEventStream("/api/reflections", body, signal, onPreview)
          : api("POST", "/api/reflections", body, signal));
        if (reflectionRequest !== request) return;
        if (!Array.isArray(data.threads)) throw new Error("回看格式异常");
        panel.querySelectorAll(".story-thread").forEach(function (el) { el.remove(); });
        var coverage = data.examinedCount ? "已对照 " + data.examinedCount + " / " + data.totalCount + " 篇日记的摘录。" : "";
        if (!data.threads.length) {
          status.textContent = !data.examinedCount
            ? (entryId ? "这篇之后还没有其他日期的日记。" : "有两个不同日期的记录后，就可以回看了。")
            : coverage + (entryId ? "这次没找到足够明确的后文。" : "这次没有找到足够的前后记录。");
        } else {
          status.textContent = coverage + "点引文可看上下文。";
          data.threads.forEach(displayThread);
        }
        displayed = deep;
        if (data.examinedCount) actions(deep);
        else controls.hidden = true;
      } catch (err) {
        if (reflectionRequest !== request) return;
        renderRetry(status, err.message || "暂时无法回看", function () { loadStory(deep, false); });
        if (displayed === null && !deep) {
          var fallback = document.createElement("button");
          fallback.type = "button";
          fallback.className = "btn ghost small";
          fallback.textContent = "深度重算";
          fallback.onclick = function () { loadStory(true, false); };
          status.appendChild(fallback);
        }
      } finally {
        clearInterval(request.timer);
        if (preview) preview.remove();
        controls.querySelectorAll("button").forEach(function (b) { b.disabled = false; });
        busy = false;
      }
    }
    loadStory(false, false);
  }

  function renderRetry(statusEl, msg, retryFn) {
    statusEl.textContent = msg + " ";
    var retry = document.createElement("button");
    retry.className = "btn ghost small";
    retry.type = "button";
    retry.textContent = "重试";
    retry.onclick = retryFn;
    statusEl.appendChild(retry);
  }

  window._openReflectionPanel = openPanel;

  $("btnJournalView").onclick = showJournalView;
  $("btnTopicView").onclick = function () {
    if (reflectionRequest && !reflectionRequest.entryId) return;
    openPanel(null, false, "story");
  };
  $("btnRevisitLater").onclick = function () {
    var id = Number($("btnRevisitOpen").dataset.source);
    if (id) openPanel(id, true, "story");
  };
  $("logList").addEventListener("click", function (event) {
    var button = event.target.closest("[data-follow-story]");
    if (button) openPanel(Number(button.dataset.followStory), false, "story");
  });
  var profCheck = $("btnProfileSelfCheck");
  if (profCheck) {
    profCheck.onclick = function () { openPanel(null, false, "correction"); };
  }
})();
