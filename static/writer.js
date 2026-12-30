"use strict";

/* 备忘录式全屏写作器：顶栏返回/改日期/完成直提交 + 键盘上方工具栏 + 撤销重做 + 记光标/模式 + 粘贴识别标题。 */
var _writerHistory = [];
var _writerHistIdx = -1;
var _writerHistTimer = null;
var _writerApplyingHist = false;
var _pendingPasteTitle = null;
var _writerLayoutFrame = 0;
var _pasteRequest = 0;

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

function syncWriterChrome(length) {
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
    draftBrief.textContent = trimmed ? formatWriterDateLabel(dateEl.value) + " · " +
      (typeof length === "number" ? length : Array.from(raw).length) + " 字" : "";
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
  scheduleWriterLayout();
}

function scheduleWriterLayout() {
  if (_writerLayoutFrame || typeof requestAnimationFrame !== "function") return;
  _writerLayoutFrame = requestAnimationFrame(function () {
    _writerLayoutFrame = 0;
    var field = $("inRaw");
    if (!field || !field.clientHeight) return;
    var jumps = $("writerJumps");
    // 固定元数据行高度，避免按钮显隐反复改变输入区高度。
    jumps.hidden = !field.value || field.scrollHeight <= field.clientHeight + 3 || !$("modeHint").hidden;
    $("btnDraftStart").disabled = field.scrollTop <= 1 && field.selectionEnd === 0;
    $("btnDraftEnd").disabled = field.scrollTop + field.clientHeight >= field.scrollHeight - 1 && field.selectionStart === field.value.length;
  });
}

function moveWriterCaret(end) {
  var field = $("inRaw");
  var pos = end ? field.value.length : 0;
  field.focus({preventScroll:true});
  field.setSelectionRange(pos, pos);
  field.scrollTop = end ? field.scrollHeight : 0;
  saveWriterCursor();
  scheduleWriterLayout();
}

function resetWriterHistory() {
  clearTimeout(_writerHistTimer);
  _writerHistory = [];
  _writerHistIdx = -1;
  cancelWriterPaste();
  showPasteTitleBanner(null);
  pushWriterSnapshot(true);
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
  var snap = _writerHistory[_writerHistIdx];
  var dirty = snap && snap.value !== $("inRaw").value;
  if (undoBtn) undoBtn.disabled = !dirty && _writerHistIdx <= 0;
  if (redoBtn) redoBtn.disabled = !!dirty || _writerHistIdx < 0 || _writerHistIdx >= _writerHistory.length - 1;
}

function applyWriterHistory(delta) {
  clearTimeout(_writerHistTimer);
  pushWriterSnapshot(true);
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
  showPasteTitleBanner(null);
  saveDraft();
  saveWriterCursor();
  field.focus({ preventScroll: true });
  return true;
}

function saveWriterCursor() {
  var field = $("inRaw");
  if (!field || field.clientHeight === 0) return;
  try {
    var start = typeof field.selectionStart === "number" ? field.selectionStart : field.value.length;
    var end = typeof field.selectionEnd === "number" ? field.selectionEnd : start;
    localStorage.setItem("sg_draft_cursor", JSON.stringify({ start: start, end: end, len: field.value.length, y: field.scrollTop }));
  } catch (e) {}
}

function restoreWriterCursor() {
  var field = $("inRaw");
  if (!field) return;
  try {
    var cur = JSON.parse(localStorage.getItem("sg_draft_cursor") || "null");
    if (cur && typeof cur.start === "number" && cur.len === field.value.length) {
      field.setSelectionRange(cur.start, typeof cur.end === "number" ? cur.end : cur.start);
      if (typeof cur.y === "number") field.scrollTop = cur.y;
      return;
    }
    var end = field.value.length;
    field.setSelectionRange(end, end);
  } catch (e) {}
}

function detectPastedTitle(text) {
  var source = String(text || "");
  var line = /^(\s*)([^\r\n]+)(\r\n?|\n)/.exec(source);
  if (!line || source.trim().length < 40) return null;
  var first = line[2].trim();
  if (!first || first.length > 28 || /^#+\s/.test(first) || /[。！？!?，,;；:：]$/.test(first)) return null;
  var rest = source.slice(line[0].length);
  if (rest.trim().length < 20) return null;
  var gap = /^[ \t]*(?:\r\n?|\n)/.test(rest) ? "" : line[3];
  return { title:first, formatted:line[1] + "# " + line[2] + line[3] + gap + rest };
}

function showPasteTitleBanner(candidate) {
  var bar = $("pasteAssistBar");
  var textEl = $("pasteAssistText");
  if (!bar || !textEl) return;
  _pendingPasteTitle = candidate && candidate.title;
  if (!candidate) {
    bar.hidden = true;
    return;
  }
  textEl.textContent = "首行 · " + candidate.title;
  bar.hidden = false;
}

function cancelWriterPaste() {
  ++_pasteRequest;
  if ($("btnWriterPaste")) $("btnWriterPaste").disabled = false;
}

function appendWriterText(text) {
  var field = $("inRaw");
  var empty = !field.value.trim();
  clearTimeout(_writerHistTimer);
  pushWriterSnapshot(true);
  field.value += (field.value ? "\n\n" : "") + text;
  if (empty) showPasteTitleBanner(detectPastedTitle(field.value));
  moveWriterCaret(true);
  pushWriterSnapshot(true);
  saveDraft();
}

async function pasteIntoWriter() {
  var field = $("inRaw");
  var button = $("btnWriterPaste");
  var ticket = ++_pasteRequest;
  button.disabled = true;
  try {
    var text = await navigator.clipboard.readText();
    if (ticket !== _pasteRequest) return;
    if (!text.trim()) { toast("剪贴板里没有文字"); return; }
    var append = !!field.value;
    appendWriterText(text);
    if (append) toast("已追加到末尾，可撤销");
  } catch (e) {
    if (ticket !== _pasteRequest) return;
    moveWriterCaret(true);
    toast("请长按输入框，选择「粘贴」");
  } finally {
    if (ticket === _pasteRequest) button.disabled = false;
  }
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
    var pastePending = false;
    field.addEventListener("input", function (e) {
      if (_writerApplyingHist) return;
      clearTimeout(_writerHistTimer);
      if (pastePending && (!e.inputType || e.inputType === "insertFromPaste")) {
        showPasteTitleBanner(detectPastedTitle(field.value));
        pushWriterSnapshot(true);
      } else {
        _writerHistTimer = setTimeout(function () { pushWriterSnapshot(true); }, 320);
      }
      pastePending = false;
      if (_pendingPasteTitle && field.value.trimStart().split("\n", 1)[0].trim() !== _pendingPasteTitle) {
        showPasteTitleBanner(null);
      }
      saveWriterCursor();
    });
    field.addEventListener("scroll", scheduleWriterLayout, {passive:true});
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(scheduleWriterLayout).observe(field);
    ["keyup", "click", "select", "blur"].forEach(function (ev) {
      field.addEventListener(ev, function () { saveWriterCursor(); scheduleWriterLayout(); });
    });
    if (document.addEventListener) document.addEventListener("visibilitychange", function () {
      if (document.hidden) saveWriterCursor();
    });
    if (window.addEventListener) window.addEventListener("pagehide", saveWriterCursor);
    field.addEventListener("paste", function () {
      pushWriterSnapshot(true);
      pastePending = !field.value.trim();
    });
  }
  $("btnWriterPaste").onclick = pasteIntoWriter;
  $("btnDraftStart").onclick = function () { moveWriterCaret(false); };
  $("btnDraftEnd").onclick = function () { moveWriterCaret(true); };

  if (modeEl) {
    modeEl.addEventListener("change", function () {
      rememberLastMode(modeEl.value);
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
      var current = detectPastedTitle(field.value);
      if (!current || current.title !== _pendingPasteTitle) {
        showPasteTitleBanner(null);
        return;
      }
      var y = field.scrollTop;
      var pos = field.selectionStart;
      var before = field.value;
      pushWriterSnapshot(true);
      field.value = current.formatted;
      var offset = pos > before.indexOf("\n", before.indexOf(current.title)) ?
        field.value.length - before.length : (pos >= before.indexOf(current.title) ? 2 : 0);
      field.focus({preventScroll:true});
      field.setSelectionRange(pos + offset, pos + offset);
      field.scrollTop = y;
      pushWriterSnapshot(true);
      saveDraft();
      saveWriterCursor();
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
