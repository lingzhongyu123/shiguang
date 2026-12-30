"use strict";

/* 备忘录式全屏写作器：顶栏返回/改日期/完成直提交 + 键盘上方工具栏 + 撤销重做 + 记光标/模式 + 粘贴识别标题。 */
var _writerHistory = [];
var _writerHistIdx = -1;
var _writerHistTimer = null;
var _writerApplyingHist = false;
var _pendingPasteTitle = null;

var MODE_SHORT_LABELS = {
  "": "日常复盘",
  "/只润色": "只润色",
  "/快速": "快速整理",
  "/深度复盘": "深度复盘",
  "/更新记忆": "更新记忆",
  "/整理计划": "整理计划",
  "/周总结": "周总结",
  "/月总结": "月总结",
  "/查看画像": "查看画像"
};

function formatWriterDateLabel(ymd) {
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(ymd || "");
  if (!m) return "今天";
  var now = new Date();
  var label = +m[2] + "月" + +m[3] + "日";
  if (+m[1] !== now.getFullYear()) label = m[1] + "年" + label;
  return label;
}

function syncWriterChrome() {
  var rawEl = $("inRaw");
  var dateEl = $("inDate");
  var modeEl = $("inMode");
  var raw = rawEl ? rawEl.value : "";

  var dateLabel = $("writerDateLabel");
  if (dateLabel && dateEl) {
    dateLabel.textContent = formatWriterDateLabel(dateEl.value || todayKey());
  }
  var modeChip = $("writerModeLabel");
  if (modeChip && modeEl) {
    modeChip.textContent = MODE_SHORT_LABELS[modeEl.value] || modeEl.value || "日常复盘";
  }

  // 同步首页轻量写作触发卡文案（无草稿显示引导语，有草稿显示两行预览）
  var promptTitle = $("writerPromptTitle");
  var promptPreview = $("writerPromptPreview");
  var trimmed = raw.trim();
  var draftBrief = $("draftBrief");
  if (draftBrief) {
    draftBrief.hidden = !trimmed;
    draftBrief.textContent = trimmed ? formatWriterDateLabel(dateEl.value) + " · " + Array.from(raw).length + " 字" : "";
  }
  var action = $("btnWriteFocus");
  var actionLabel = action && action.querySelector("span");
  if (actionLabel) {
    actionLabel.textContent = trimmed ? "继续写" : "写日记";
    if (action.getAttribute("aria-pressed") !== "true") {
      action.title = trimmed ? "继续写这篇日记" : "全屏写作";
      action.setAttribute("aria-label", action.title);
    }
  }
  if (promptTitle && promptPreview) {
    if (trimmed) {
      promptTitle.textContent = "继续未完成的记录";
      promptPreview.textContent = trimmed.replace(/\s+/g, " ").slice(0, 84);
      promptPreview.hidden = false;
    } else {
      promptTitle.textContent = "今天，想记住什么？";
      promptPreview.textContent = "";
      promptPreview.hidden = true;
    }
  }
  syncUndoRedoButtons();
}

function pushWriterSnapshot(force) {
  if (_writerApplyingHist) return;
  var field = $("inRaw");
  if (!field) return;
  var val = field.value;
  var pos = typeof field.selectionStart === "number" ? field.selectionStart : val.length;
  var cur = _writerHistory[_writerHistIdx];
  if (cur && cur.value === val) {
    cur.pos = pos;
    return;
  }
  if (!force && cur && Math.abs(val.length - cur.value.length) < 1) return;
  if (_writerHistIdx < _writerHistory.length - 1) {
    _writerHistory = _writerHistory.slice(0, _writerHistIdx + 1);
  }
  _writerHistory.push({ value: val, pos: pos });
  if (_writerHistory.length > 60) _writerHistory.shift();
  _writerHistIdx = _writerHistory.length - 1;
  syncUndoRedoButtons();
}

function syncUndoRedoButtons() {
  var undoBtn = $("btnWriteUndo");
  var redoBtn = $("btnWriteRedo");
  if (undoBtn) undoBtn.disabled = _writerHistIdx <= 0;
  if (redoBtn) redoBtn.disabled = _writerHistIdx < 0 || _writerHistIdx >= _writerHistory.length - 1;
}

function applyWriterHistory(delta) {
  var next = _writerHistIdx + delta;
  if (next < 0 || next >= _writerHistory.length) return false;
  var field = $("inRaw");
  if (!field) return false;
  _writerHistIdx = next;
  var snap = _writerHistory[next];
  _writerApplyingHist = true;
  field.value = snap.value;
  try {
    var pos = Math.min(snap.pos, snap.value.length);
    field.setSelectionRange(pos, pos);
  } catch (e) {}
  _writerApplyingHist = false;
  saveDraft();
  syncWriterChrome();
  field.focus({ preventScroll: true });
  return true;
}

function saveWriterCursor() {
  var field = $("inRaw");
  if (!field) return;
  try {
    var start = typeof field.selectionStart === "number" ? field.selectionStart : field.value.length;
    var end = typeof field.selectionEnd === "number" ? field.selectionEnd : start;
    localStorage.setItem("sg_draft_cursor", JSON.stringify({ start: start, end: end, len: field.value.length }));
  } catch (e) {}
}

function restoreWriterCursor() {
  var field = $("inRaw");
  if (!field) return;
  try {
    var cur = JSON.parse(localStorage.getItem("sg_draft_cursor") || "null");
    if (cur && typeof cur.start === "number" && cur.len === field.value.length) {
      field.setSelectionRange(cur.start, typeof cur.end === "number" ? cur.end : cur.start);
      return;
    }
    var end = field.value.length;
    field.setSelectionRange(end, end);
  } catch (e) {}
}

function detectPastedTitle(text) {
  var cleaned = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (cleaned.length < 40) return null;
  var lines = cleaned.split("\n").map(function (l) { return l.trim(); });
  if (lines.length < 2) return null;
  var first = lines[0];
  if (!first || first.length > 28 || /^#+\s/.test(first) || /[。！？!?，,;；:：]$/.test(first)) return null;
  var rest = lines.slice(1).join("\n").trim();
  if (rest.length < 20) return null;
  return { title: first, formatted: "# " + first + "\n\n" + rest };
}

function showPasteTitleBanner(candidate) {
  var bar = $("pasteAssistBar");
  var textEl = $("pasteAssistText");
  if (!bar || !textEl) return;
  _pendingPasteTitle = candidate;
  if (!candidate) {
    bar.hidden = true;
    return;
  }
  textEl.textContent = "识别到首行标题「" + candidate.title + "」";
  bar.hidden = false;
}

function rememberLastMode(mode) {
  try { localStorage.setItem("sg_last_mode", String(mode || "")); } catch (e) {}
}

function restoreLastModeIfNoDraft() {
  try {
    if (localStorage.getItem("sg_draft")) return;
    var last = localStorage.getItem("sg_last_mode");
    if (last !== null && $("inMode")) {
      $("inMode").value = last;
      updateModeHint();
    }
  } catch (e) {}
}

function syncWriterSubmitState(submitting) {
  var submitBtn = $("btnWriteSubmit");
  if (!submitBtn) return;
  submitBtn.disabled = !!submitting;
  if (submitting) {
    submitBtn.innerHTML = '<span class="spin"></span>保存中';
  } else {
    submitBtn.textContent = "完成";
  }
}

function flashWriterSuccess() {
  var submitBtn = $("btnWriteSubmit");
  if (!submitBtn) return;
  submitBtn.classList.add("is-success");
  submitBtn.innerHTML = '<svg class="check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';
  setTimeout(function () {
    submitBtn.classList.remove("is-success");
    // 上篇还在整理时允许接着写，不显示一个点了没反应的「完成」。
    var waiting = !!$("btnProcess").disabled;
    submitBtn.disabled = waiting;
    submitBtn.textContent = waiting ? "上篇整理中" : "完成";
  }, 550);
}

(function initHuaweiNotesWriter() {
  var field = $("inRaw");
  var dateEl = $("inDate");
  var modeEl = $("inMode");

  if (field) {
    pushWriterSnapshot(true);
    field.addEventListener("input", function () {
      if (_writerApplyingHist) return;
      clearTimeout(_writerHistTimer);
      _writerHistTimer = setTimeout(function () { pushWriterSnapshot(true); }, 320);
      saveWriterCursor();
      syncWriterChrome();
    });
    ["keyup", "click", "select", "blur"].forEach(function (ev) {
      field.addEventListener(ev, saveWriterCursor);
    });
    field.addEventListener("paste", function (e) {
      var clip = e.clipboardData && e.clipboardData.getData ? e.clipboardData.getData("text/plain") : "";
      if (!clip) return;
      // 如果当前为空或即将粘贴一整段外部文字，顺便识别首行标题（不擅自改动原文，由用户一键决定）
      if (!field.value.trim()) {
        var normalized = clip.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        var cand = detectPastedTitle(normalized);
        if (cand) setTimeout(function () { showPasteTitleBanner(cand); }, 60);
      }
      setTimeout(function () { pushWriterSnapshot(true); syncWriterChrome(); }, 30);
    });
  }

  if (dateEl) {
    dateEl.addEventListener("change", syncWriterChrome);
  }
  if (modeEl) {
    modeEl.addEventListener("change", function () {
      rememberLastMode(modeEl.value);
      syncWriterChrome();
    });
  }

  var openTrigger = $("btnWriteOpen");
  if (openTrigger) {
    openTrigger.onclick = function () {
      if (typeof setFocusWriter === "function") setFocusWriter(true);
    };
  }

  var quickVoice = $("btnQuickVoice");
  if (quickVoice) {
    quickVoice.onclick = function () {
      if (typeof setFocusWriter === "function") setFocusWriter(true);
      setTimeout(function () {
        if ($("btnVoice")) $("btnVoice").click();
      }, 90);
    };
  }

  var writerImport = $("btnWriterImport");
  if (writerImport) {
    writerImport.onclick = function () {
      if ($("fileNoteImport")) $("fileNoteImport").click();
    };
  }
  if ($("fileNoteImport")) {
    $("fileNoteImport").addEventListener("change", function () {
      if (this.files && this.files.length && typeof setFocusWriter === "function") {
        setFocusWriter(false);
      }
    });
  }

  var undoBtn = $("btnWriteUndo");
  if (undoBtn) undoBtn.onclick = function () { applyWriterHistory(-1); };
  var redoBtn = $("btnWriteRedo");
  if (redoBtn) redoBtn.onclick = function () { applyWriterHistory(1); };

  var submitBtn = $("btnWriteSubmit");
  if (submitBtn) {
    submitBtn.onclick = function () {
      if ($("btnProcess") && !$("btnProcess").disabled) $("btnProcess").click();
    };
  }

  var applyTitleBtn = $("btnPasteApplyTitle");
  if (applyTitleBtn) {
    applyTitleBtn.onclick = function () {
      if (!_pendingPasteTitle || !field) return;
      pushWriterSnapshot(true);
      field.value = _pendingPasteTitle.formatted;
      pushWriterSnapshot(true);
      saveDraft();
      syncWriterChrome();
      showPasteTitleBanner(null);
      toast("已将首行设为标题");
    };
  }
  var dismissTitleBtn = $("btnPasteDismiss");
  if (dismissTitleBtn) {
    dismissTitleBtn.onclick = function () { showPasteTitleBanner(null); };
  }

  // 当通过日期胶囊点击日期选择器时，兼容不支持 showPicker 的移动端浏览器
  var dateBtn = $("btnWriteDate");
  if (dateBtn && dateEl) {
    dateBtn.onclick = function (e) {
      if (e.target === dateEl) return;
      if (typeof dateEl.showPicker === "function") {
        try { dateEl.showPicker(); return; } catch (err) {}
      }
      dateEl.focus();
      dateEl.click();
    };
  }

  restoreLastModeIfNoDraft();
  syncWriterChrome();
})();
