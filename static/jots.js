"use strict";

/* 随手记（零等待即时记录 + 并入今日日记且保留原记录）& 我的摘录（长按句子的 6 项操作 + 摘录列表）。 */
var _pendingMergedJotIds = [];
var _activeSentenceCtx = null;

function fmtJotTime(qn) {
  var ca = String((qn && qn.createdAt) || "");
  var today = todayKey();
  var d = (qn && qn.date) || ca.slice(0, 10);
  var hm = ca.length >= 16 ? ca.slice(11, 16) : "";
  if (d === today) return hm ? ("今天 " + hm) : "今天";
  return (d ? fmtTimelineDate(d) : "") + (hm ? (" " + hm) : "");
}

function renderQuickNotes() {
  var list = Array.isArray(state.quickNotes) ? state.quickNotes : [];
  var today = todayKey();
  var todayUnmerged = list.filter(function (q) { return q.date === today && !q.mergedEntryId; });

  var brief = $("quickNotesBrief");
  if (brief) {
    brief.textContent = todayUnmerged.length
      ? ("今天 " + todayUnmerged.length + " 条")
      : (list.length ? ("共 " + list.length + " 条") : "灵感闪现");
  }

  // 全屏写作页顶部「并入今日随手记」轻条
  var writerBar = $("writerJotsBar");
  var writerBarText = $("writerJotsText");
  if (writerBar && writerBarText) {
    if (todayUnmerged.length) {
      writerBar.hidden = false;
      writerBarText.textContent = "今天有 " + todayUnmerged.length + " 条随手记";
    } else {
      writerBar.hidden = true;
    }
  }

  var box = $("quickNotesList");
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<p class="hint" style="margin:6px 0 0">突然冒出的一句话想法，不必写标题也不用等 AI，随时记下来。</p>';
    return;
  }
  box.innerHTML = list.slice(0, 20).map(function (qn) {
    return '<div class="jot-item" data-jot-id="' + qn.id + '">' +
      '<div class="jot-head">' +
        '<span class="jot-time">' + esc(fmtJotTime(qn)) + '</span>' +
        (qn.mergedEntryId ? '<span class="chip">已并入日记</span>' : '') +
      '</div>' +
      '<div class="jot-text">' + esc(qn.content) + '</div>' +
      '<div class="jot-actions">' +
        '<button type="button" class="btn ghost small" data-jot-merge="' + qn.id + '">并入今日日记</button>' +
        '<button type="button" class="btn ghost small jot-del-btn" data-jot-del="' + qn.id + '" aria-label="删除随手记">删除</button>' +
      '</div>' +
    '</div>';
  }).join("");

  box.querySelectorAll("[data-jot-merge]").forEach(function (btn) {
    btn.onclick = function () {
      var qid = +btn.dataset.jotMerge;
      var qn = list.find(function (x) { return x.id === qid; });
      if (qn) mergeQuickNotesIntoWriter([qn]);
    };
  });
  box.querySelectorAll("[data-jot-del]").forEach(function (btn) {
    btn.onclick = function () {
      var qid = +btn.dataset.jotDel;
      if (!confirm("删除这条随手记？")) return;
      api("DELETE", "/api/quick-notes/" + qid).then(function () {
        state.quickNotes = (state.quickNotes || []).filter(function (x) { return x.id !== qid; });
        renderQuickNotes();
        toast("已删除随手记");
      }).catch(function (e) { toast(e.message); });
    };
  });
}

function mergeQuickNotesIntoWriter(notes) {
  var field = $("inRaw");
  if (!field || !notes || !notes.length) return;
  var blocks = notes.map(function (qn) {
    var ca = String(qn.createdAt || "");
    var hm = ca.length >= 16 ? ca.slice(11, 16) : "";
    return (hm ? ("[" + hm + " 随手记] ") : "[随手记] ") + qn.content;
  }).join("\n\n");
  field.value = field.value.trim() ? (field.value.trimEnd() + "\n\n" + blocks) : blocks;
  notes.forEach(function (qn) {
    if (_pendingMergedJotIds.indexOf(qn.id) < 0) _pendingMergedJotIds.push(qn.id);
  });
  saveDraft();
  if (typeof pushWriterSnapshot === "function") pushWriterSnapshot(true);
  if (typeof setFocusWriter === "function") setFocusWriter(true);
  toast("已并入写作框（原始随手记已保留）");
}

function markPendingMergedJots(entryId) {
  if (!entryId || !_pendingMergedJotIds.length) return;
  var ids = _pendingMergedJotIds.slice();
  _pendingMergedJotIds = [];
  ids.forEach(function (qid) {
    api("PATCH", "/api/quick-notes/" + qid, { mergedEntryId: entryId }).then(function (updated) {
      var list = state.quickNotes || [];
      var idx = list.findIndex(function (x) { return x.id === qid; });
      if (idx >= 0) list[idx] = updated;
      renderQuickNotes();
    }).catch(function () {});
  });
}

function submitQuickJot() {
  var inp = $("quickJotInput");
  var btn = $("btnQuickJotSave");
  if (!inp) return;
  var text = inp.value.trim();
  if (!text) { toast("先写一句想法吧"); inp.focus(); return; }
  if (btn) btn.disabled = true;
  api("POST", "/api/quick-notes", { content: text, date: todayKey() }).then(function (created) {
    inp.value = "";
    state.quickNotes = [created].concat(state.quickNotes || []);
    renderQuickNotes();
    toast("已记下随手记");
  }).catch(function (e) {
    toast(e.message || "保存失败");
  }).finally(function () {
    if (btn) btn.disabled = false;
  });
}

/* ---- 我的摘录（Highlights） ---- */
function renderHighlights() {
  var list = Array.isArray(state.highlights) ? state.highlights : [];
  var countEl = $("highlightsCount");
  if (countEl) countEl.textContent = list.length ? ("共 " + list.length + " 条") : "";
  var box = $("highlightsList");
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<p class="hint" style="margin:6px 0 0">在日记阅读器中长按任意一句话，即可收藏到这里并添加批注。</p>';
    return;
  }
  box.innerHTML = list.map(function (hl) {
    return '<article class="hl-item" data-hl-id="' + hl.id + '">' +
      '<blockquote class="hl-quote">“' + esc(hl.quote) + '”</blockquote>' +
      (hl.note ? '<div class="hl-note"><b>批注：</b>' + esc(hl.note) + '</div>' : '') +
      '<div class="hl-foot">' +
        '<span class="hint">' + esc(hl.entryDate || (hl.createdAt || "").slice(0, 10)) + '</span>' +
        '<div class="hl-actions">' +
          (hl.entryId ? '<button type="button" class="btn ghost small source-link" data-source="' + esc(hl.entryId) + '">原日记</button>' : '') +
          '<button type="button" class="btn ghost small" data-hl-chat="' + hl.id + '">聊这句</button>' +
          '<button type="button" class="btn ghost small" data-hl-note="' + hl.id + '">' + (hl.note ? '改批注' : '加批注') + '</button>' +
          '<button type="button" class="btn ghost small jot-del-btn" data-hl-del="' + hl.id + '">删除</button>' +
        '</div>' +
      '</div>' +
    '</article>';
  }).join("");

  bindSourceLinks(box);
  box.querySelectorAll("[data-hl-chat]").forEach(function (btn) {
    btn.onclick = function () {
      var hl = list.find(function (x) { return x.id === +btn.dataset.hlChat; });
      if (hl) openChatWithQuote(hl.quote, hl.entryDate);
    };
  });
  box.querySelectorAll("[data-hl-note]").forEach(function (btn) {
    btn.onclick = function () {
      var hl = list.find(function (x) { return x.id === +btn.dataset.hlNote; });
      if (!hl) return;
      var next = prompt("为这句话写下批注：", hl.note || "");
      if (next === null) return;
      api("PATCH", "/api/highlights/" + hl.id, { note: next.trim() }).then(function (updated) {
        hl.note = updated.note;
        renderHighlights();
        toast("批注已更新");
      }).catch(function (e) { toast(e.message); });
    };
  });
  box.querySelectorAll("[data-hl-del]").forEach(function (btn) {
    btn.onclick = function () {
      var hid = +btn.dataset.hlDel;
      if (!confirm("从「我的摘录」移除这句话？")) return;
      api("DELETE", "/api/highlights/" + hid).then(function () {
        state.highlights = (state.highlights || []).filter(function (x) { return x.id !== hid; });
        renderHighlights();
        toast("已移除摘录");
      }).catch(function (e) { toast(e.message); });
    };
  });
}

function openChatWithQuote(quote, dateStr) {
  if (typeof closeReaderPopups === "function") closeReaderPopups();
  if (typeof _readingMode !== "undefined" && _readingMode) setReadingMode(false);
  if (typeof switchPane === "function") switchPane("chat");
  var q = $("askQuestion");
  if (!q) return;
  var when = dateStr ? ("我在 " + dateStr + " 写下过这句话：") : "我日记里写过这句话：";
  q.value = when + "「" + quote + "」\n结合你对我的了解，你怎么看？";
  if (q.focus) q.focus();
  toast("已带入对话输入框");
}

function extractSearchKeywordsFromSentence(quote) {
  var clean = String(quote || "").replace(/[，。！？、；：“”‘’（）()\[\]\s]+/g, " ").trim();
  var tokens = clean.split(" ").filter(function (t) { return t.length >= 2; });
  if (!tokens.length) return clean.slice(0, 12);
  tokens.sort(function (a, b) { return b.length - a.length; });
  return tokens.slice(0, 2).map(function (t) { return t.slice(0, 6); }).join(" ");
}

function searchSimilarForQuote(quote) {
  if (typeof closeReaderPopups === "function") closeReaderPopups();
  if (typeof _readingMode !== "undefined" && _readingMode) setReadingMode(false);
  if (typeof switchPane === "function") switchPane("log");
  if (typeof setLogPanel === "function") setLogPanel("searchCard");
  var sq = $("searchQuery");
  if (sq) {
    sq.value = extractSearchKeywordsFromSentence(quote);
    if ($("btnSearch")) $("btnSearch").click();
  }
}

/* ---- 阅读器长按句子的 6 项操作面板 ---- */
function splitHtmlIntoSentences(html) {
  // 仅在纯文本片段中按中文/英文句末切分，不破坏内部 HTML 标签
  var parts = String(html || "").split(/(<[^>]+>)/g);
  var idx = 0;
  var inTag = 0;
  return parts.map(function (part) {
    if (!part) return "";
    if (part[0] === "<") {
      if (/^<(?:button|a|code)\b/i.test(part)) inTag++;
      else if (/^<\/(?:button|a|code)>/i.test(part)) inTag = Math.max(0, inTag - 1);
      return part;
    }
    if (inTag > 0) return part;
    return part.replace(/([^\n。！？!?]+[。！？!?]*)/g, function (seg) {
      if (!seg.trim()) return seg;
      return '<span class="reader-sent" data-sent-idx="' + (idx++) + '">' + seg + '</span>';
    });
  }).join("");
}

function closeSentenceSheet() {
  var sheet = $("sentenceActionSheet");
  if (!sheet || sheet.hidden) return false;
  sheet.hidden = true;
  if ($("cardActionScrim") && (!$("cardActionSheet") || $("cardActionSheet").hidden)) {
    $("cardActionScrim").hidden = true;
  }
  _activeSentenceCtx = null;
  document.querySelectorAll(".reader-sent.is-picked").forEach(function (el) { el.classList.remove("is-picked"); });
  var noteWrap = $("sentNoteWrap");
  if (noteWrap) noteWrap.hidden = true;
  return true;
}

function openSentenceSheet(quote, entry, sentEl) {
  var clean = String(quote || "").trim();
  if (!clean) return;
  if (typeof closeReaderPopups === "function") closeReaderPopups();
  document.querySelectorAll(".reader-sent.is-picked").forEach(function (el) { el.classList.remove("is-picked"); });
  if (sentEl && sentEl.classList) sentEl.classList.add("is-picked");
  _activeSentenceCtx = { quote: clean, entry: entry };
  var sheet = $("sentenceActionSheet");
  if (!sheet) return;
  var prev = $("sentSheetQuote");
  if (prev) prev.textContent = "“" + (clean.length > 90 ? clean.slice(0, 90) + "…" : clean) + "”";
  var noteWrap = $("sentNoteWrap");
  if (noteWrap) noteWrap.hidden = true;
  var noteInp = $("sentNoteInput");
  if (noteInp) noteInp.value = "";
  var laterBtn = $("btnSentLater");
  if (laterBtn) {
    var mode = entry && entry.mode;
    laterBtn.hidden = !entry || !entry.id || mode === "/周总结" || mode === "/月总结" || mode === "/查看画像";
  }
  sheet.hidden = false;
  if ($("cardActionScrim")) $("cardActionScrim").hidden = false;
}

(function initJotsAndHighlights() {
  var quickBtn = $("btnQuickJot");
  if (quickBtn) {
    quickBtn.onclick = function () {
      var fold = $("quickNotesFold");
      if (fold) fold.open = true;
      var inp = $("quickJotInput");
      if (inp) {
        if (inp.scrollIntoView) inp.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
        inp.focus();
      }
    };
  }
  var saveJotBtn = $("btnQuickJotSave");
  if (saveJotBtn) saveJotBtn.onclick = submitQuickJot;
  var jotInput = $("quickJotInput");
  if (jotInput) {
    jotInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitQuickJot();
      }
    });
  }
  var mergeAllBtn = $("btnWriterMergeJots");
  if (mergeAllBtn) {
    mergeAllBtn.onclick = function () {
      var today = todayKey();
      var notes = (state.quickNotes || []).filter(function (q) { return q.date === today && !q.mergedEntryId; });
      if (notes.length) mergeQuickNotesIntoWriter(notes.slice().reverse());
    };
  }

  // 句子 6 项操作绑定
  if ($("btnSentCopy")) {
    $("btnSentCopy").onclick = function () {
      if (!_activeSentenceCtx) return;
      var q = _activeSentenceCtx.quote;
      closeSentenceSheet();
      copyText(q).then(function (ok) { toast(ok ? "这句话已复制" : "复制失败"); });
    };
  }
  if ($("btnSentSave")) {
    $("btnSentSave").onclick = function () {
      if (!_activeSentenceCtx) return;
      var ctx = _activeSentenceCtx;
      api("POST", "/api/highlights", {
        quote: ctx.quote,
        entryId: ctx.entry ? ctx.entry.id : null,
        entryDate: ctx.entry ? String(ctx.entry.date || "").slice(0, 10) : ""
      }).then(function (saved) {
        state.highlights = [saved].concat((state.highlights || []).filter(function (x) { return x.id !== saved.id; }));
        renderHighlights();
        closeSentenceSheet();
        toast("已收藏到「我的摘录」");
      }).catch(function (e) { toast(e.message); });
    };
  }
  if ($("btnSentNoteToggle")) {
    $("btnSentNoteToggle").onclick = function () {
      var wrap = $("sentNoteWrap");
      if (wrap) {
        wrap.hidden = false;
        if ($("sentNoteInput")) $("sentNoteInput").focus();
      }
    };
  }
  if ($("btnSentNoteSave")) {
    $("btnSentNoteSave").onclick = function () {
      if (!_activeSentenceCtx) return;
      var ctx = _activeSentenceCtx;
      var note = ($("sentNoteInput") ? $("sentNoteInput").value : "").trim();
      api("POST", "/api/highlights", {
        quote: ctx.quote,
        entryId: ctx.entry ? ctx.entry.id : null,
        entryDate: ctx.entry ? String(ctx.entry.date || "").slice(0, 10) : "",
        note: note
      }).then(function (saved) {
        state.highlights = [saved].concat((state.highlights || []).filter(function (x) { return x.id !== saved.id; }));
        renderHighlights();
        closeSentenceSheet();
        toast("已保存摘录与批注");
      }).catch(function (e) { toast(e.message); });
    };
  }
  if ($("btnSentChat")) {
    $("btnSentChat").onclick = function () {
      if (!_activeSentenceCtx) return;
      var q = _activeSentenceCtx.quote;
      var d = _activeSentenceCtx.entry ? String(_activeSentenceCtx.entry.date || "").slice(0, 10) : "";
      closeSentenceSheet();
      openChatWithQuote(q, d);
    };
  }
  if ($("btnSentSimilar")) {
    $("btnSentSimilar").onclick = function () {
      if (!_activeSentenceCtx) return;
      var q = _activeSentenceCtx.quote;
      closeSentenceSheet();
      searchSimilarForQuote(q);
    };
  }
  if ($("btnSentLater")) {
    $("btnSentLater").onclick = function () {
      if (!_activeSentenceCtx || !_activeSentenceCtx.entry) return;
      var eid = _activeSentenceCtx.entry.id;
      closeSentenceSheet();
      if (typeof openStoryView === "function") openStoryView(eid, false);
    };
  }
  if ($("btnSentClose")) {
    $("btnSentClose").onclick = closeSentenceSheet;
  }
})();
