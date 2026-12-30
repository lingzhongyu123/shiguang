"use strict";

// 顶部工具、原生菜单和底栏复用原来的单页路由与状态。
function closeAppMenu() {
  var menu = $("appMenu");
  if (!menu.open) return false;
  if (menu.close) menu.close();
  else menu.removeAttribute("open");
  return true;
}

function setLogPanel(id) {
  var wasOpen = !$("calendarCard").hidden || !$("searchCard").hidden;
  ["btnCalendarPanel", "btnSearchPanel"].forEach(function (key) {
    var button = $(key);
    var panel = $(button.getAttribute("aria-controls"));
    panel.hidden = panel.id !== id;
    button.setAttribute("aria-expanded", String(!panel.hidden));
  });
  if (id) window.scrollTo({top:0, behavior:"instant"});
  if (id === "searchCard") $("searchQuery").focus({preventScroll:true});
  return wasOpen;
}

function updateAppShell(name) {
  var titles = {record:"拾光", log:"日志", chat:"对话", mem:"记忆", profile:"画像"};
  document.body.dataset.pane = name;
  $("pageTitle").textContent = titles[name];
  setLogPanel(null);
}

// 全屏写作始终使用同一个输入框，保留草稿、选区、语音转写和撤销栈。
function setFocusWriter(enabled) {
  var body = document.body;
  if (body.classList.contains("writing-open") === enabled) return false;
  if (enabled && typeof cancelTabGesture === "function") cancelTabGesture();
  if (enabled && typeof setPureScenery === "function") setPureScenery(false);
  var field = $("inRaw");
  var toggle = $("btnWriteFocus");
  var label = enabled ? "退出全屏写作" : "全屏写作";
  // 隐藏后 textarea.scrollTop 会变成 0，先保存当前阅读位置。
  if (!enabled && typeof saveWriterCursor === "function") saveWriterCursor();
  body.classList.toggle("writing-open", enabled);
  if (toggle) {
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
  try {
    if (enabled) sessionStorage.setItem("sg_writing_open", "1");
    else sessionStorage.removeItem("sg_writing_open");
  } catch (e) {}
  if (enabled) {
    if (typeof pushBackSentinel === "function") pushBackSentinel();
    sizeWriter();
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", sizeWriter);
      window.visualViewport.addEventListener("scroll", sizeWriter);
    }
    saveDraft();
    if (typeof syncWriterChrome === "function") syncWriterChrome();
    if (typeof pushWriterSnapshot === "function") pushWriterSnapshot(true);
    field.focus({preventScroll:true});
    if (typeof restoreWriterCursor === "function") restoreWriterCursor();
  } else {
    if (typeof cancelWriterPaste === "function") cancelWriterPaste();
    if (typeof showPasteTitleBanner === "function") showPasteTitleBanner(null);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener("resize", sizeWriter);
      window.visualViewport.removeEventListener("scroll", sizeWriter);
    }
    field.blur();
    if (typeof syncWriterChrome === "function") syncWriterChrome();
    var opener = $("btnWriteOpen") || toggle;
    if (opener && opener.focus) opener.focus({preventScroll:true});
  }
  if (typeof syncAmbientMotionState === "function") syncAmbientMotionState();
  return true;
}

function sizeWriter() {
  var view = window.visualViewport;
  if (!view) return;
  var style = document.body.style;
  style.setProperty("--writer-height", view.height + "px");
  style.setProperty("--writer-top", view.offsetTop + "px");
  document.body.classList.toggle("writer-compact", view.height < 480);
}

(function initShell() {
  var paths = {
    record:"M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6 M9 15l1-4 8-8a2.1 2.1 0 0 1 3 3l-8 8z",
    log:"M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
    chat:"M21 11.5a9 8.5 0 0 1-9 8.5q-2 0-4-.8L3 21l1.3-5a9 8.5 0 1 1 16.7-4.5z M8 11.5h.1 m3.9 0h.1m3.9 0h.1",
    mem:"M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5",
    profile:"M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0z M4 21a8 7 0 0 1 16 0",
    btnScenery:"M6 4h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V7q0-3 3-3z M3 16l5-5 5 5 3-3 5 5 M15 8.5h.1",
    btnFavScenery:"M12 20.5s-7.5-4.7-9.2-9.2C1.6 8 3.7 5 6.8 5c2 0 3.7 1.1 5.2 2.8C13.5 6.1 15.2 5 17.2 5c3.1 0 5.2 3 4 6.3-1.7 4.5-9.2 9.2-9.2 9.2z",
    btnCalendarPanel:"M6 5h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V8q0-3 3-3z M8 3v4m8-4v4 M3 10h18 M8 14h.1m3.9 0h.1m3.9 0h.1M8 17h.1m3.9 0h.1",
    btnSearchPanel:"M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0z M16 16l5 5",
    btnSettings:"M5 12h.1 M12 12h.1 M19 12h.1",
    btnCloseMenu:"M6 6l12 12 M6 18 18 6",
    btnRevisitLater:"M4 12h16m-6-6 6 6-6 6",
    btnVoice:"M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4",
    btnQuickVoice:"M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4",
    btnQuickJot:"M13 2 4 14h7l-1 8 9-12h-7z",
    btnWriteFocus:"M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
    btnNoteImport:"M20 11 11 20A5.7 5.7 0 0 1 3 12L12 3a4.2 4.2 0 0 1 6 6l-9 9a2.1 2.1 0 0 1-3-3l8-8",
    btnWriterImport:"M20 11 11 20A5.7 5.7 0 0 1 3 12L12 3a4.2 4.2 0 0 1 6 6l-9 9a2.1 2.1 0 0 1-3-3l8-8",
    btnWriteUndo:"M9 14 4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
    btnWriteRedo:"M15 14l5-5-5-5 M20 9H9.5a5.5 5.5 0 0 0 0 11H13"
  };
  Object.keys(paths).forEach(function (key) {
    var button = $(key) || document.querySelector('#navTabs [data-pane="' + key + '"]');
    if (!button) return;
    var icon = '<svg class="app-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="' +
      (key === "btnSettings" ? 3.3 : 1.8) + '"><path d="' + paths[key] + '"/></svg>';
    button.insertAdjacentHTML(key === "btnRevisitLater" ? "beforeend" : "afterbegin", icon);
  });
  var menu = $("appMenu");
  if ($("btnWriteFocus")) {
    $("btnWriteFocus").onclick = function () {
      setFocusWriter(this.getAttribute("aria-pressed") !== "true");
    };
  }
  if ($("btnWriteDone")) $("btnWriteDone").onclick = function () { setFocusWriter(false); };
  if (typeof updateNavIndicator === "function") setTimeout(function () { updateNavIndicator(true); }, 0);
  $("btnSettings").onclick = function () {
    if (menu.showModal) menu.showModal();
    else menu.setAttribute("open", "");
  };
  $("btnCloseMenu").onclick = closeAppMenu;
  menu.addEventListener("click", function (e) {
    if (e.target === menu) {
      var box = menu.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) closeAppMenu();
    } else if (e.target.closest(".menu-items")) closeAppMenu();
  });
  ["btnCalendarPanel", "btnSearchPanel"].forEach(function (key) {
    $(key).onclick = function () {
      var id = this.getAttribute("aria-controls");
      if (typeof showJournalView === "function") showJournalView();
      setLogPanel($(id).hidden ? id : null);
    };
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || menu.open || document.querySelector("dialog[open]")) return;
    if (typeof _privacyCurtainOpen !== "undefined" && _privacyCurtainOpen) return;
    if (setFocusWriter(false)) { e.preventDefault(); return; }
    if (!_readingMode && setLogPanel(null)) {
      e.preventDefault();
    }
  });
})();
