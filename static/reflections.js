"use strict";

/* 回看只在用户点开时请求。引文、解读、原文片段仅保留在当前视图。 */
var reflectionRequest = null;

function showJournalView() {
  if (reflectionRequest && reflectionRequest.controller) reflectionRequest.controller.abort();
  reflectionRequest = null;
  $("pane-log").classList.remove("story-mode");
  $("storyPanel").hidden = true;
  $("storyPanel").textContent = "";
  $("btnJournalView").setAttribute("aria-pressed", "true");
  $("btnTopicView").setAttribute("aria-pressed", "false");
}

(function initStories() {
  var panel = $("storyPanel");
  var labels = {raw: "原始记录", edited: "修订正文", polished: "整理稿摘录"};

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
    var cards = thread.points.map(function (point) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "story-point";
      button.setAttribute("aria-expanded", "false");
      button.innerHTML = '<span class="story-date">' + esc(fmtTimelineDate(point.date)) + '</span>' +
        '<span class="story-quote">' + esc(point.quote) + '</span>' +
        '<span class="story-kind">' + esc(labels[point.kind]) + ' · 查看上下文</span>';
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
          detail.querySelector("button").onclick = function () { openEntryById(point.id); };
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
    panel.appendChild(group);
    updateNav();
  }

  function openStory(entryId, fromRecord) {
    if (_editingEntry !== null) { toast("先保存或取消正文编辑，再查看思想变化"); return; }
    if (fromRecord) switchPane("log");
    if (typeof setLogPanel === "function") setLogPanel(null);
    setReadingMode(false);
    showJournalView();
    var request = {entryId: entryId, controller: typeof AbortController === "function" ? new AbortController() : null};
    reflectionRequest = request;
    $("pane-log").classList.add("story-mode");
    $("btnJournalView").setAttribute("aria-pressed", "false");
    $("btnTopicView").setAttribute("aria-pressed", "true");
    panel.hidden = false;
    panel.innerHTML = '<div class="story-heading"><h2>' + (entryId ? "后来呢" : "想法的来路") + '</h2>' +
      '<button class="btn ghost small" type="button" id="btnStoryBack">' +
      (fromRecord ? "回到那年今日" : entryId ? "回到这篇日记" : "回到日志") + '</button></div>' +
      '<p class="story-status" role="status"><span class="spin2"></span> ' +
      (entryId ? "正在找这件事的后续记录…" : "正在对照不同日期写下的想法…") + '</p>';
    $("btnStoryBack").onclick = function () {
      showJournalView();
      if (fromRecord) switchPane("record");
      var target = fromRecord ? $("revisitCard") : entryId ? $("tlReader") : $("journalViews");
      if (target) target.scrollIntoView({block:"start"});
    };
    window.scrollTo(0, 0);
    var status = panel.querySelector(".story-status");
    var body = entryId ? {entryId: entryId} : {};
    api("POST", "/api/reflections", body, request.controller && request.controller.signal)
      .then(function (data) {
        if (reflectionRequest !== request) return;
        var coverage = data.examinedCount ? "本次对照了 " + data.examinedCount + " / " + data.totalCount + " 篇日记的摘录。" : "";
        if (!data.threads.length) {
          status.textContent = !data.examinedCount
            ? (entryId ? "这篇之后还没有其他日期的日记。" : "有两个不同日期的记录后，就可以回看了。")
            : coverage + (entryId ? "这次没找到足够明确的后文。" : "这次没有找到足够的前后记录。");
          return;
        }
        status.textContent = coverage + "点引文可看上下文。";
        data.threads.forEach(displayThread);
      })
      .catch(function (err) {
        if (reflectionRequest !== request) return;
        status.textContent = (err.message || "暂时无法回看") + " ";
        var retry = document.createElement("button");
        retry.className = "btn ghost small";
        retry.type = "button";
        retry.textContent = "重试";
        retry.onclick = function () { openStory(entryId, fromRecord); };
        status.appendChild(retry);
      });
  }

  $("btnJournalView").onclick = showJournalView;
  $("btnTopicView").onclick = function () {
    if (reflectionRequest && !reflectionRequest.entryId) return;
    openStory(null, false);
  };
  $("btnRevisitLater").onclick = function () {
    var id = Number($("btnRevisitOpen").dataset.source);
    if (id) openStory(id, true);
  };
  $("logList").addEventListener("click", function (event) {
    var button = event.target.closest("[data-follow-story]");
    if (button) openStory(Number(button.dataset.followStory), false);
  });
})();
