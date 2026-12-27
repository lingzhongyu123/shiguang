"use strict";

/* 原生感微动效、底栏滑动胶囊、底部半屏面板下滑关闭、那年今日左滑切换、温暖场景反馈。 */
function pickWarmSaveToast(mode) {
  var h = new Date().getHours();
  if (mode === "/周总结" || mode === "/月总结") return "已开始整理阶段总结，可以稍后回来看。";
  if (mode === "/查看画像") return "正在生成你的最新画像。";
  if (h >= 23 || h < 5) {
    var night = ["辛苦了，早点休息。", "夜深了，这一刻已经收好。"];
    return night[Math.floor(Math.random() * night.length)];
  }
  var pool = [
    "今天的故事，已经收好了。",
    "这一刻，留下来了。",
    "原文已保存，剩下的交给拾光。"
  ];
  return pool[Math.floor(Math.random() * pool.length)];
}

function updateNavIndicator(immediate) {
  var nav = $("navTabs");
  if (!nav || nav.hidden) return;
  var indicator = $("navIndicator");
  if (!indicator) return;
  var active = nav.querySelector("button.active");
  if (!active) {
    indicator.style.opacity = "0";
    return;
  }
  var x = active.offsetLeft || 0;
  var w = active.offsetWidth || 0;
  if (!w) return;
  if (immediate) indicator.style.transition = "none";
  indicator.style.width = w + "px";
  indicator.style.transform = "translate3d(" + x + "px, 0, 0)";
  indicator.style.opacity = "1";
  if (immediate) {
    void indicator.offsetWidth;
    indicator.style.transition = "";
  }
}

function initRevisitSwipe() {
  var card = $("revisitCard");
  if (!card || !card.addEventListener) return;
  var startX = 0, startY = 0, tracking = false;
  card.addEventListener("touchstart", function (e) {
    if (!e.touches || e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    tracking = true;
  }, { passive: true });
  card.addEventListener("touchend", function (e) {
    if (!tracking || !e.changedTouches || !e.changedTouches.length) return;
    tracking = false;
    var dx = e.changedTouches[0].clientX - startX;
    var dy = e.changedTouches[0].clientY - startY;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    card.classList.remove("revisit-flip-left", "revisit-flip-right");
    void card.offsetWidth;
    card.classList.add(dx < 0 ? "revisit-flip-left" : "revisit-flip-right");
    if (typeof loadRevisit === "function") loadRevisit(true);
    setTimeout(function () {
      card.classList.remove("revisit-flip-left", "revisit-flip-right");
    }, 280);
  }, { passive: true });
}

function initMenuSheetSwipe() {
  var menu = $("appMenu");
  if (!menu || !menu.addEventListener) return;
  var startY = 0, dragging = false;
  menu.addEventListener("touchstart", function (e) {
    if (!menu.open || !e.touches || e.touches.length !== 1) return;
    if (menu.scrollTop > 2) return;
    startY = e.touches[0].clientY;
    dragging = true;
  }, { passive: true });
  menu.addEventListener("touchmove", function (e) {
    if (!dragging || !e.touches || !e.touches.length) return;
    var dy = e.touches[0].clientY - startY;
    if (dy > 0) {
      menu.style.transition = "none";
      menu.style.transform = "translate3d(0, " + Math.min(dy, 240) + "px, 0)";
    }
  }, { passive: true });
  menu.addEventListener("touchend", function (e) {
    if (!dragging) return;
    dragging = false;
    var dy = (e.changedTouches && e.changedTouches.length) ? (e.changedTouches[0].clientY - startY) : 0;
    menu.style.transition = "";
    menu.style.transform = "";
    if (dy > 80 && typeof closeAppMenu === "function") closeAppMenu();
  }, { passive: true });
}

(function initMotion() {
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("resize", function () { updateNavIndicator(true); }, { passive: true });
  }
  initRevisitSwipe();
  initMenuSheetSwipe();
})();
