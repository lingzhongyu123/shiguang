"use strict";

/* 底栏、回忆双向翻页和保存反馈。面板拖动由 pocket.js 的把手统一处理。 */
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
  var start;
  card.addEventListener("touchstart", function (e) {
    start = null;
    if (!e.touches || e.touches.length !== 1 || $("revisitBodyWrap").hidden) return;
    if (e.target.closest && e.target.closest(".revisit-turns,.revisit-seg,.revisit-foot")) return;
    start = e.touches[0];
  }, { passive: true });
  card.addEventListener("touchcancel", function () { start = null; }, { passive: true });
  card.addEventListener("touchend", function (e) {
    if (!start || !e.changedTouches || !e.changedTouches.length) return;
    var dx = e.changedTouches[0].clientX - start.clientX;
    var dy = e.changedTouches[0].clientY - start.clientY;
    start = null;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    loadRevisit(true, dx < 0 ? 1 : -1);
  }, { passive: true });
}

(function initMotion() {
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("resize", function () { updateNavIndicator(true); }, { passive: true });
  }
  initRevisitSwipe();
})();
