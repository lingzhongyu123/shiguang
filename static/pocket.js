"use strict";

/* 移动端的模式选择、面板手势和软键盘适配，不改变提交协议。 */
(function () {
  var icons = {
    tea: "M3 9h14v6a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z M17 10h2a3 3 0 0 1 0 6h-2M7 3v2m5-3v3",
    compass: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0 M16 8l-2.6 5.4L8 16l2.6-5.4z",
    trail: "m3 17 6-6 4 4 8-9m-7 0h7v7",
    wave: "M2 12h5l3-8 4 16 3-8h5",
    send: "M12 20V4m-7 7 7-7 7 7",
    sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0 M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
    book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
    save: "M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4M12 3v12m-5-5 5 5 5-5",
    import: "M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4M12 15V3m-5 5 5-5 5 5",
    exit: "M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m-1-8h12m-5-5 5 5-5 5",
    check: "m5 12 5 5L20 6",
    history: "M4 6h16M4 12h11M4 18h8",
    plus: "M12 4v16M4 12h16"
  };
  function icon(name) {
    return '<svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
  }
  document.querySelectorAll("[data-icon]").forEach(function (el) {
    if (icons[el.dataset.icon]) el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon));
  });
  $("btnChatSidebar").innerHTML = icon("history");
  $("btnChatNewQuick").innerHTML = icon("plus");

  // 不支持 dialog 的浏览器仍然直接打开系统选择器。
  var sheet = $("writerModes");
  var mode = $("inMode");
  if (typeof sheet.showModal === "function") {
    var label = mode.closest("label");
    var trigger = document.createElement("button");
    trigger.id = "chooseMode";
    trigger.type = "button";
    trigger.className = "writer-mode-pill";
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-controls", sheet.id);
    trigger.appendChild($("writerModeLabel"));
    label.before(trigger);
    label.hidden = true;

    var descriptions = {
      "": "整理正文，附上理解和建议",
      "/只润色": "保留原意，只整理文字",
      "/快速": "整理、摘要和一条建议",
      "/深度复盘": "结合过去的记录，深入分析",
      "/更新记忆": "提炼值得长期保留的内容",
      "/整理计划": "梳理目标和下一步行动",
      "/周总结": "以所选日期为截止日，回看一周",
      "/月总结": "以所选日期为截止日，回看一个月",
      "/查看画像": "查看个人档案与近期变化"
    };
    var groups = { "": "写日记", "/更新记忆": "梳理想法", "/周总结": "回顾 · 可以不填正文" };
    var group;
    Array.from(mode.options).forEach(function (option) {
      if (groups[option.value] || !group) {
        var title = document.createElement("h3");
        title.textContent = groups[option.value] || "其他";
        group = document.createElement("div");
        group.className = "mode-group";
        $("modeChoices").append(title, group);
      }
      var row = document.createElement("button");
      row.type = "button";
      row.dataset.modeValue = option.value;
      row.innerHTML = "<span><strong></strong><small></small></span>" + icon("check");
      row.querySelector("strong").textContent = MODE_SHORT_LABELS[option.value] || option.text;
      row.querySelector("small").textContent = descriptions[option.value] || option.text;
      row.onclick = function () {
        mode.value = option.value;
        mode.dispatchEvent(new Event("change", { bubbles: true }));
        sgHaptic(8);
        sheet.close();
      };
      group.appendChild(row);
    });
    trigger.onclick = function () {
      sheet.querySelectorAll("[data-mode-value]").forEach(function (row) {
        row.setAttribute("aria-pressed", String(row.dataset.modeValue === mode.value));
      });
      sheet.showModal();
      sheet.querySelector('[aria-pressed="true"]').scrollIntoView({ block: "nearest" });
    };
    $("cancelMode").onclick = function () { sheet.close(); };
  }

  // 查证引文时不销毁分析页，也不改时间轴筛选、对话位置或未保存的文字。
  var source = $("sourceSheet");
  var content = $("sourceContent");
  var sourceRequest;
  function clearSource() {
    if (sourceRequest && sourceRequest.ctrl) sourceRequest.ctrl.abort();
    sourceRequest = null;
    content.textContent = "";
    $("sourceTimeline").onclick = null;
  }
  function renderSource(entry, point) {
    var parts = splitJournalTitle(entry.polished);
    var journal = journalCopyText(entry);
    var raw = entry.raw || "";
    var original = point && point.kind === "raw";
    var quote = point && point.quote;
    var verified = quote && entry.date === point.date &&
      !(original && (entry.derivedStale || entry.contentVersion > 1)) &&
      (original ? raw : entry.polished || "").indexOf(quote) !== -1;
    content.innerHTML = '<div class="source-meta"><time></time><div role="group" aria-label="阅读版本">' +
      '<button type="button">正文</button><button type="button">原始口述</button></div></div>' +
      '<h2></h2><p class="source-warning" hidden></p><div class="source-prose"></div>';
    content.querySelector("time").textContent = entry.date;
    var title = content.querySelector("h2");
    title.textContent = parts.title;
    title.hidden = !parts.title;
    if (quote && !verified) {
      var notice = content.querySelector(".source-warning");
      notice.hidden = false;
      notice.textContent = "引文与当前日记不一致，请返回重新分析。";
    }
    var prose = content.querySelector(".source-prose");
    var buttons = content.querySelectorAll("button");
    buttons[0].textContent = entry.derivedStale || entry.contentVersion > 1 ? "修订正文" : "整理正文";
    buttons[0].hidden = !journal;
    buttons[1].hidden = !raw;
    function read(showRaw) {
      buttons[0].setAttribute("aria-pressed", String(!showRaw));
      buttons[1].setAttribute("aria-pressed", String(showRaw));
      var text = showRaw ? raw : journal;
      var locate = verified && showRaw === original;
      // 引文可能包含原来的标题、换行或标记，不能用清理后的近似文字作定位。
      if (locate && !showRaw && bodyForCopy(parts.body).indexOf(quote) < 0) text = entry.polished;
      var at = locate ? text.indexOf(quote) : -1;
      prose.textContent = at < 0 ? (text || "这篇日记没有正文。") : text.slice(0, at);
      content.scrollTop = 0;
      if (at < 0) return;
      var mark = document.createElement("mark");
      mark.textContent = quote;
      prose.append(mark, text.slice(at + quote.length));
      var top = mark.getBoundingClientRect().top - content.getBoundingClientRect().top;
      if (top > content.clientHeight * .55) content.scrollTop = top - Math.max(96, content.clientHeight * .27);
    }
    buttons[0].onclick = function () { read(false); };
    buttons[1].onclick = function () { read(true); };
    read(!!raw && (!journal || !!original));
  }
  if (source && typeof source.showModal === "function") {
    $("sourceReturn").onclick = function () { source.close(); };
    source.addEventListener("close", function () { if (!source.open) clearSource(); });
    window.previewJournalSource = function (id, point) {
      clearSource();
      var request = sourceRequest = { ctrl: typeof AbortController === "function" ? new AbortController() : null };
      var from = { chat:"对话", mem:"记忆", profile:"画像", record:"记录", log:"日志" }[document.body.dataset.pane];
      if (typeof _almanacOpen !== "undefined" && _almanacOpen) from = "成长年鉴";
      else if (document.body.dataset.pane === "log" && reflectionRequest) from = reflectionRequest.entryId ? "后来呢" : "思想演变";
      else if (_readingMode) from = "阅读";
      else if (!$("searchCard").hidden) from = "搜索";
      $("sourceReturn").querySelector("span").textContent = "返回" + (from || "");
      $("sourceTimeline").disabled = true;
      content.innerHTML = '<p role="status"><span class="spin2"></span> 正在打开日记…</p>';
      if (!source.open) source.showModal();
      function current() { return source.open && sourceRequest === request; }
      return api("GET", "/api/entries/" + encodeURIComponent(id), undefined, request.ctrl && request.ctrl.signal)
        .then(function (entry) {
          if (!current()) return;
          renderSource(entry, point);
          $("sourceTimeline").disabled = false;
          $("sourceTimeline").onclick = function () {
            if (_editingEntry !== null) { source.close(); toast("请先保存或取消正在编辑的正文"); return; }
            if (typeof closeAlmanacDeck === "function") closeAlmanacDeck(true);
            source.close();
            openEntryById(entry.id);
          };
        }).catch(function (err) {
          if (!current()) return;
          content.textContent = err.message || "这次没能打开日记。";
          var retry = document.createElement("button");
          retry.className = "btn ghost small";
          retry.textContent = "重试";
          retry.onclick = function () { window.previewJournalSource(id, point); };
          content.appendChild(retry);
        });
    };
  }
  // 原生模态框在普通隐私遮罩之上，切到后台时先收起，保留下面的阅读位置。
  document.addEventListener("visibilitychange", function () {
    if (document.hidden && typeof _privacyCurtainOpen !== "undefined" && _privacyCurtainOpen) {
      ["sourceSheet", "storyDirectory", "futureLettersDialog", "coverPickerDialog"].forEach(function (id) {
        var d = $(id);
        if (d && d.open && d.close) d.close();
      });
    }
  });

  // 只在把手上跟随拖动，面板中的滑块、正文滚动仍由浏览器处理。
  ["appMenu", "appearanceDialog", "writerModes", "sourceSheet", "storyDirectory", "futureLettersDialog", "coverPickerDialog"].forEach(function (id) {
    var dialog = $(id);
    if (!dialog) return;
    var grip = dialog.querySelector(".sheet-handle");
    var start, pointer;
    function reset() {
      pointer = null;
      dialog.style.removeProperty("translate");
    }
    grip.addEventListener("pointerdown", function (e) {
      if (!e.isPrimary || e.button !== 0 || !dialog.close) return;
      pointer = e.pointerId;
      start = e.clientY;
      grip.setPointerCapture(pointer);
    });
    grip.addEventListener("pointermove", function (e) {
      if (e.pointerId === pointer) dialog.style.translate = "0 " + Math.max(0, e.clientY - start) + "px";
    });
    grip.addEventListener("pointerup", function (e) {
      if (e.pointerId !== pointer) return;
      reset();
      if (e.clientY - start > 64) {
        sgHaptic(6);
        dialog.close();
      }
    });
    grip.addEventListener("lostpointercapture", reset);
    dialog.addEventListener("close", reset);
    if (id !== "appMenu") dialog.addEventListener("click", function (e) {
      if (e.target !== dialog || !dialog.close) return;
      var rect = dialog.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) dialog.close();
    });
  });

  var range = $("askRange");
  function showRange() {
    if (range.selectedIndex < 0) range.value = "all";
    $("scopeLabel").textContent = range.options[range.selectedIndex].text.split("（")[0];
  }
  range.addEventListener("change", showRange);
  showRange();

  var view = window.visualViewport;
  var field = $("askQuestion");
  if (!CSS.supports("field-sizing", "content")) {
    function fitQuestion() {
      field.style.height = "auto";
      field.style.height = field.scrollHeight + "px";
    }
    field.addEventListener("input", fitQuestion);
    field.addEventListener("focus", fitQuestion);
    $("askCard").addEventListener("click", fitQuestion);
  }
  function sizeChat() {
    var card = $("askCard");
    // 从输入框按向发送按钮时先触发 blur，等键盘真正收起再还原布局。
    var keyboard = view && (document.activeElement === field || card.classList.contains("keyboard-up")) &&
      view.scale === 1 && view.height < window.innerHeight - 90;
    card.classList.toggle("keyboard-up", !!keyboard);
    if (keyboard) {
      card.style.setProperty("--chat-height", view.height + "px");
      card.style.setProperty("--chat-top", view.offsetTop + "px");
    }
  }
  if (view) {
    view.addEventListener("resize", sizeChat);
    view.addEventListener("scroll", sizeChat);
    field.addEventListener("focus", sizeChat);
    field.addEventListener("blur", sizeChat);
  }
})();
