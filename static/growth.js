"use strict";

/* 自我迭代深度洞察引擎 UI：人生章节 / 过去的我会怎么想 / 可拖动缩放个人认知地图 / 预测对照 / 观点矛盾与价值观变化 / 反复循环 / 微小的改变。 */
var _mmScale = 1;
var _mmPanX = 0;
var _mmPanY = 0;
var _mmCollapsed = {};
var _mmData = null;

function renderQuoteChips(refs, emptyText) {
  if (!refs || !refs.length) return emptyText ? '<p class="hint" style="margin:4px 0">' + esc(emptyText) + '</p>' : "";
  return refs.map(function (r) {
    return '<button type="button" class="audit-quote-btn" data-open-eid="' + esc(r.id) + '">' +
      '<b>' + esc(r.date) + '</b>：' + esc(r.quote) + '</button>';
  }).join("");
}

function bindOpenEidButtons(root) {
  if (!root) return;
  root.querySelectorAll("[data-open-eid]").forEach(function (b) {
    b.onclick = function () { viewJournalSource(+b.dataset.openEid); };
  });
}

/* ---- 8. 人生章节自动划分 ---- */
function renderChaptersView(panel, statusEl) {
  var chapters = Array.isArray(state.chapters) ? state.chapters : [];
  statusEl.innerHTML = '<span>仅补充未划分的日期，保留已有章节。</span> ' +
    '<button type="button" class="btn small" id="btnGenChapters" style="margin-left:6px">' + (chapters.length ? '补充未划分时段' : '自动划分人生章节') + '</button>';

  $("btnGenChapters").onclick = function () {
    var b = $("btnGenChapters");
    b.disabled = true;
    b.textContent = "正在梳理阶段…";
    api("POST", "/api/chapters/generate").then(function (res) {
      state.chapters = res.chapters || [];
      if (res.message) toast(res.message);
      if (typeof window._openReflectionPanel === "function") window._openReflectionPanel(null, false, "chapters");
    }).catch(function (e) {
      toast(e.message || "章节生成失败");
      b.disabled = false;
      b.textContent = "自动划分人生章节";
    });
  };

  if (!chapters.length) {
    var empty = document.createElement("div");
    empty.className = "audit-card";
    empty.innerHTML = '<p class="hint" style="margin:0">点击上方「自动划分人生章节」，拾光会根据日记跨度为你梳理像自传一样的阶段目录。</p>';
    panel.appendChild(empty);
    return;
  }

  var yearHeading = document.createElement("div");
  yearHeading.className = "chap-book-head";
  var y0 = (chapters[0].startDate || "").slice(0, 4);
  var y1 = (chapters[chapters.length - 1].endDate || "").slice(0, 4);
  yearHeading.textContent = y0 === y1 ? ("我的 " + y0) : ("我的 " + y0 + " — " + y1);
  panel.appendChild(yearHeading);

  var cnNums = ["一", "二", "三", "四", "五", "六", "七", "八"];
  chapters.forEach(function (ch, idx) {
    var card = document.createElement("details");
    card.className = "chap-card";
    if (idx === chapters.length - 1) card.open = true;
    var range = (ch.startDate || "").slice(5).replace("-", ".") + " — " + (idx === chapters.length - 1 ? "至今" : (ch.endDate || "").slice(5).replace("-", "."));
    function secList(title, arr) {
      if (!arr || !arr.length) return "";
      return '<div class="chap-sec"><h4>' + title + '</h4><ul>' + arr.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join("") + '</ul></div>';
    }
    var reps = (ch.representativeIds || []).map(function (eid) {
      var en = entryForReader(eid);
      var lbl = en ? (String(en.date || "").slice(0, 10) + " " + entryTitle(en).slice(0, 18)) : ("日志 #" + eid);
      return '<button type="button" class="btn ghost small" data-open-eid="' + esc(eid) + '">' + esc(lbl) + '</button>';
    }).join("");
    card.innerHTML = '<summary class="chap-sum">' +
        '<span class="chap-num">第' + (cnNums[idx] || (idx + 1)) + '章</span>' +
        '<div class="chap-sum-main"><strong>' + esc(ch.title) + '</strong><span class="chap-range">' + esc(range) + '</span></div>' +
      '</summary>' +
      '<div class="chap-body">' +
        (ch.summary ? '<p class="chap-summary">' + esc(ch.summary) + '</p>' : '') +
        secList("重要事情", ch.keyEvents) +
        secList("反复出现的困惑", ch.recurringConfusions) +
        secList("最关心的人和事", ch.keyPeople) +
        (ch.shifts ? '<div class="chap-sec"><h4>思想和判断的变化</h4><p>' + esc(ch.shifts) + '</p></div>' : '') +
        secList("至今仍未解决的问题", ch.openQuestions) +
        (reps ? '<div class="chap-sec"><h4>代表性日记</h4><div class="row" style="gap:6px">' + reps + '</div></div>' : '') +
        '<div class="row chap-ops" style="margin-top:10px;gap:6px">' +
          '<button type="button" class="btn ghost small" data-chap-rename="' + ch.id + '">重命名</button>' +
          (idx < chapters.length - 1 ? '<button type="button" class="btn ghost small" data-chap-merge="' + ch.id + '" data-chap-next="' + chapters[idx + 1].id + '">与下一章合并</button>' : '') +
          '<button type="button" class="btn ghost small jot-del-btn" data-chap-del="' + ch.id + '">取消此章</button>' +
        '</div>' +
      '</div>';
    bindOpenEidButtons(card);
    var renBtn = card.querySelector("[data-chap-rename]");
    if (renBtn) renBtn.onclick = function () {
      var name = prompt("新的章节名称：", ch.title);
      if (!name || !name.trim()) return;
      api("PATCH", "/api/chapters/" + ch.id, { title: name.trim() }).then(function (updated) {
        state.chapters[idx] = updated;
        window._openReflectionPanel(null, false, "chapters");
        toast("章节已重命名");
      }).catch(function (e) { toast(e.message); });
    };
    var merBtn = card.querySelector("[data-chap-merge]");
    if (merBtn) merBtn.onclick = function () {
      var nextCh = chapters[idx + 1];
      var name = prompt("合并后的章节名：", ch.title);
      if (name === null) return;
      api("POST", "/api/chapters/merge", { firstId: ch.id, secondId: nextCh.id, title: name.trim() }).then(function () {
        return api("GET", "/api/chapters");
      }).then(function (list) {
        state.chapters = list;
        window._openReflectionPanel(null, false, "chapters");
        toast("章节已合并");
      }).catch(function (e) { toast(e.message); });
    };
    var delBtn = card.querySelector("[data-chap-del]");
    if (delBtn) delBtn.onclick = function () {
      if (!confirm("取消划分章节「" + ch.title + "」？（不会删除任何日记）")) return;
      api("DELETE", "/api/chapters/" + ch.id).then(function () {
        state.chapters = state.chapters.filter(function (x) { return x.id !== ch.id; });
        window._openReflectionPanel(null, false, "chapters");
        toast("已取消此章节");
      }).catch(function (e) { toast(e.message); });
    };
    panel.appendChild(card);
  });
}

/* ---- 9. 过去的我会怎么想 ---- */
function renderPastSelfView(panel, statusEl) {
  statusEl.textContent = "输入你正在思考的问题，对照不同时期的你可能会怎样看（严格区分原文依据与 AI 推测）。";
  var form = document.createElement("div");
  form.className = "audit-card";
  form.innerHTML = '<div class="quick-jot-form">' +
      '<input type="text" id="pastSelfInput" maxlength="240" placeholder="例如：要不要主动争取一个暂时没有把握的机会？">' +
      '<button type="button" class="btn small" id="btnPastSelfRun">问问过去的我</button>' +
    '</div>' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn ghost small" data-ps-chip="要不要主动争取一个自己暂时没有把握的机会？">争取没把握的机会</button>' +
      '<button type="button" class="btn ghost small" data-ps-chip="面对科研或学习推进缓慢时，该坚持还是调整方向？">推进缓慢怎么办</button>' +
    '</div>' +
    '<div id="pastSelfResult" style="margin-top:12px"></div>';
  panel.appendChild(form);

  function runPastSelf(q) {
    var inp = $("pastSelfInput");
    var out = $("pastSelfResult");
    var text = (q || (inp && inp.value) || "").trim();
    if (text.length < 2) { toast("请输入一个具体问题"); return; }
    if (inp) inp.value = text;
    out.innerHTML = '<p class="hint"><span class="spin2"></span> 正在翻阅不同时期的记录…</p>';
    api("POST", "/api/reflections/past-self", { question: text }).then(function (data) {
      var list = data.perspectives || [];
      if (!list.length) {
        out.innerHTML = '<p class="hint">' + esc(data.contrastNote || "暂无足够记录") + '</p>';
        return;
      }
      var html = (data.contrastNote ? '<div class="corr-revised" style="margin-bottom:10px"><b>跨期对照：</b>' + esc(data.contrastNote) + '</div>' : '');
      html += list.map(function (p) {
        return '<div class="ps-period">' +
          '<div class="ps-head"><strong>' + esc(p.periodLabel) + '</strong><span class="chip">' + (p.grounded ? 'AI 基于当时记录推测' : '依据不足') + '</span></div>' +
          '<p class="ps-spec">' + esc(p.speculation) + '</p>' +
          '<div class="corr-ev-title">当时真实写下的原文依据</div>' +
          renderQuoteChips(p.quotes, "该时期无直接对应原文") +
        '</div>';
      }).join("");
      out.innerHTML = html;
      bindOpenEidButtons(out);
    }).catch(function (e) { out.innerHTML = '<p class="hint">' + esc(e.message || "生成失败") + '</p>'; });
  }
  $("btnPastSelfRun").onclick = function () { runPastSelf(); };
  form.querySelectorAll("[data-ps-chip]").forEach(function (b) {
    b.onclick = function () { runPastSelf(b.dataset.psChip); };
  });
}

/* ---- 10. 可拖动/缩放/展开个人认知地图 ---- */
function renderMindMapSVG(container, data, detailBox) {
  _mmData = data;
  var branches = data.branches || [];
  if (!branches.length) {
    container.innerHTML = '<p class="hint" style="padding:14px">目前日记还不够丰富，积累几篇思考后即可生成个人认知地图。</p>';
    return;
  }
  var rootX = 76, rootY = 175;
  var nodesHtml = "";
  var edgesHtml = "";
  var topicClickMap = {};
  var totalSlots = 0;
  branches.forEach(function (br, bi) {
    var open = !_mmCollapsed[bi];
    totalSlots += open ? Math.max(1, br.topics.length) : 1;
  });
  var svgH = Math.max(340, totalSlots * 62 + 60);
  rootY = Math.round(svgH / 2);
  var curRow = 0;
  branches.forEach(function (br, bi) {
    var open = !_mmCollapsed[bi];
    var span = open ? Math.max(1, br.topics.length) : 1;
    var bx = 225;
    var by = Math.round((curRow + (span - 1) / 2) * 62 + 46);
    edgesHtml += '<path class="mm-edge" d="M' + (rootX + 46) + ',' + rootY + ' C' + (rootX + 100) + ',' + rootY + ' ' + (bx - 55) + ',' + by + ' ' + (bx - 48) + ',' + by + '"/>';
    nodesHtml += '<g class="mm-node mm-branch" data-mm-branch="' + bi + '" transform="translate(' + bx + ',' + by + ')">' +
      '<rect x="-50" y="-18" width="100" height="36" rx="18"/>' +
      '<text y="5">' + esc(br.name) + (open ? ' −' : ' +') + '</text></g>';
    if (open) {
      br.topics.forEach(function (tp, ti) {
        var tx = 395;
        var ty = Math.round((curRow + ti) * 62 + 46);
        var key = bi + ":" + ti;
        topicClickMap[key] = tp;
        edgesHtml += '<path class="mm-edge is-sub" d="M' + (bx + 50) + ',' + by + ' C' + (bx + 90) + ',' + by + ' ' + (tx - 78) + ',' + ty + ' ' + (tx - 64) + ',' + ty + '"/>';
        nodesHtml += '<g class="mm-node mm-topic" data-mm-topic="' + key + '" transform="translate(' + tx + ',' + ty + ')">' +
          '<rect x="-64" y="-17" width="128" height="34" rx="12"/>' +
          '<text y="5">' + esc(tp.name) + '</text></g>';
      });
    }
    curRow += span;
  });

  nodesHtml += '<g class="mm-node mm-root" transform="translate(' + rootX + ',' + rootY + ')">' +
    '<rect x="-46" y="-20" width="92" height="40" rx="20"/>' +
    '<text y="5">' + esc(data.root || "自我认知") + '</text></g>';

  container.innerHTML = '<div class="mm-controls">' +
      '<button type="button" class="btn ghost small" id="btnMmZoomOut">−</button>' +
      '<button type="button" class="btn ghost small" id="btnMmReset">重置视角</button>' +
      '<button type="button" class="btn ghost small" id="btnMmZoomIn">＋</button>' +
      '<span class="hint" style="margin:0 0 0 auto">可拖动/缩放 · 点节点展开详情</span>' +
    '</div>' +
    '<div class="mm-viewport" id="mmViewport">' +
      '<svg class="mm-svg" id="mmSvg" width="520" height="' + svgH + '" viewBox="0 0 520 ' + svgH + '">' +
        '<g id="mmTransform">' + edgesHtml + nodesHtml + '</g>' +
      '</svg>' +
    '</div>';

  function applyTransform() {
    var g = $("mmTransform");
    if (g) g.setAttribute("transform", "translate(" + _mmPanX.toFixed(1) + "," + _mmPanY.toFixed(1) + ") scale(" + _mmScale.toFixed(2) + ")");
  }
  applyTransform();

  var vp = $("mmViewport");
  if (vp) {
    var dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    vp.addEventListener("pointerdown", function (e) {
      if (e.target.closest && e.target.closest(".mm-node")) return;
      dragging = true; sx = e.clientX; sy = e.clientY; ox = _mmPanX; oy = _mmPanY;
    });
    vp.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      _mmPanX = ox + (e.clientX - sx);
      _mmPanY = oy + (e.clientY - sy);
      applyTransform();
    });
    vp.addEventListener("pointerup", function () { dragging = false; });
    vp.addEventListener("pointercancel", function () { dragging = false; });
  }
  if ($("btnMmZoomIn")) $("btnMmZoomIn").onclick = function () { _mmScale = Math.min(1.8, _mmScale + 0.18); applyTransform(); };
  if ($("btnMmZoomOut")) $("btnMmZoomOut").onclick = function () { _mmScale = Math.max(0.6, _mmScale - 0.18); applyTransform(); };
  if ($("btnMmReset")) $("btnMmReset").onclick = function () { _mmScale = 1; _mmPanX = 0; _mmPanY = 0; applyTransform(); };

  container.querySelectorAll("[data-mm-branch]").forEach(function (g) {
    g.onclick = function () {
      var bi = +g.getAttribute("data-mm-branch");
      _mmCollapsed[bi] = !_mmCollapsed[bi];
      renderMindMapSVG(container, data, detailBox);
    };
  });
  container.querySelectorAll("[data-mm-topic]").forEach(function (g) {
    g.onclick = function () {
      var tp = topicClickMap[g.getAttribute("data-mm-topic")];
      if (!tp || !detailBox) return;
      detailBox.hidden = false;
      detailBox.innerHTML = '<h4 style="margin:0 0 8px;font-size:16px">' + esc(tp.name) + '</h4>' +
        '<table class="audit-table"><tbody>' +
          '<tr><th>首次思考</th><td>' + esc(tp.firstThoughtDate) + '</td></tr>' +
          '<tr><th>后来经历</th><td>' + esc(tp.journey) + '</td></tr>' +
          '<tr><th>认识转折</th><td>' + esc(tp.turningExperience) + '</td></tr>' +
          '<tr><th>尚存分歧</th><td>' + esc(tp.tensions) + '</td></tr>' +
          '<tr><th>最近理解</th><td><b>' + esc(tp.latestUnderstanding) + '</b></td></tr>' +
        '</tbody></table>' +
        '<div class="corr-ev-title" style="margin-top:8px">相关日记原话</div>' +
        renderQuoteChips(tp.refs, "");
      bindOpenEidButtons(detailBox);
    };
  });
}

/* ---- 11. 预测与现实对照 ---- */
function renderPredictionsView(panel, data) {
  var catLabels = {
    overestimated_difficulty: { cls: "is-helped", txt: "高估了困难 / 低估好事" },
    underestimated_cost: { cls: "is-limited", txt: "低估了时间或成本" },
    accurate: { cls: "is-helped", txt: "判断较为准确" },
    unfounded_worry: { cls: "is-helped", txt: "担忧最终未发生" },
    unknown: { cls: "is-unverified", txt: "尚无后续记录 · 保持未知" }
  };
  if (data.patternNote) {
    var note = document.createElement("div");
    note.className = "corr-revised";
    note.innerHTML = '<b>整体校准观察：</b>' + esc(data.patternNote);
    panel.appendChild(note);
  }
  (data.items || []).forEach(function (it) {
    var badge = catLabels[it.category] || catLabels.unknown;
    var card = document.createElement("article");
    card.className = "audit-card";
    card.innerHTML = '<div class="audit-head"><span class="audit-badge ' + badge.cls + '">' + badge.txt + '</span>' +
      '<button type="button" class="btn ghost small" data-open-eid="' + esc(it.sourceId) + '">' + esc(it.sourceDate) + ' 原判断</button></div>' +
      '<table class="audit-table"><tbody>' +
        '<tr><th>当时的判断</th><td>“' + esc(it.predictionQuote) + '”</td></tr>' +
        '<tr><th>后来的记录</th><td>' + renderQuoteChips(it.outcomeRefs, it.outcomeSummary) + '</td></tr>' +
        '<tr><th>回顾</th><td><b>' + esc(it.review) + '</b></td></tr>' +
      '</tbody></table>';
    bindOpenEidButtons(card);
    panel.appendChild(card);
  });
}

/* ---- 12. 观点矛盾与价值观变化 ---- */
function renderValueShiftsView(panel, shifts) {
  shifts.forEach(function (s) {
    var card = document.createElement("article");
    card.className = "corr-card";
    card.innerHTML = '<div class="corr-head"><h3 style="margin:0;font-size:17px">' + esc(s.topic) + '</h3><span class="chip acc">' + esc(s.shiftType) + '</span></div>' +
      '<div class="vs-compare">' +
        '<button type="button" class="audit-quote-btn" data-open-eid="' + esc(s.earlier.id) + '"><b>' + esc(s.earlier.date) + ' 的你：</b>' + esc(s.earlier.quote) + '</button>' +
        '<div class="vs-arrow" aria-hidden="true">↓</div>' +
        '<button type="button" class="audit-quote-btn is-later" data-open-eid="' + esc(s.later.id) + '"><b>' + esc(s.later.date) + ' 的你：</b>' + esc(s.later.quote) + '</button>' +
      '</div>' +
      '<div class="corr-revised" style="margin-top:10px"><b>变化背景：</b>' + esc(s.contextAnalysis) + '</div>' +
      '<div class="corr-prior" style="margin-top:8px;margin-bottom:0"><b>另一种可能：</b>' + esc(s.alternativeExplanation) + '</div>';
    bindOpenEidButtons(card);
    panel.appendChild(card);
  });
}

/* ---- 13. 发现自己反复陷入的循环 ---- */
function renderLoopsView(panel, loops) {
  loops.forEach(function (lp) {
    var card = document.createElement("article");
    card.className = "corr-card";
    var chain = '<div class="loop-flow">' +
      lp.steps.map(function (st, idx) {
        return '<div class="loop-step">' + esc(st) + '</div>' + (idx < lp.steps.length - 1 ? '<div class="loop-arrow">↓</div>' : '<div class="loop-arrow is-back">↺ 再次回到起点</div>');
      }).join("") + '</div>';
    card.innerHTML = '<div class="corr-head"><h3 style="margin:0;font-size:17px">' + esc(lp.title) + '</h3><span class="chip">已见 ' + lp.matchedRefs.length + ' 次记录</span></div>' +
      chain +
      (lp.leveragePoint ? '<div class="corr-revised" style="margin-top:10px"><b>最适合调整的环节：</b>' + esc(lp.leveragePoint) + '</div>' : '') +
      '<div class="corr-ev-group"><div class="corr-ev-title">符合循环的真实经历</div>' + renderQuoteChips(lp.matchedRefs, "") + '</div>' +
      '<div class="corr-ev-group"><div class="corr-ev-title">未发生或成功跳出的反例</div>' +
        (lp.breakoutNote ? '<p class="hint" style="margin:4px 0 6px">' + esc(lp.breakoutNote) + '</p>' : '') +
        renderQuoteChips(lp.counterRefs, "暂未检索到明确反例") + '</div>';
    bindOpenEidButtons(card);
    panel.appendChild(card);
  });
}

/* ---- 15. 微小的改变 ---- */
function renderMilestonesView(panel, list) {
  list.forEach(function (m) {
    var card = document.createElement("article");
    card.className = "ms-card";
    card.innerHTML = '<div class="ms-head"><span class="ms-dot" aria-hidden="true"></span><strong>' + esc(m.title) + '</strong><span class="hint">' + esc(m.date) + '</span></div>' +
      (m.note ? '<p class="ms-note">' + esc(m.note) + '</p>' : '') +
      '<button type="button" class="audit-quote-btn" data-open-eid="' + esc(m.id) + '">“' + esc(m.quote) + '”</button>';
    bindOpenEidButtons(card);
    panel.appendChild(card);
  });
}
