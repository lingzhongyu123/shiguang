"use strict";

/* 第四阶段：个性化外观与阅读设置 + 收藏风景 + 后台隐私遮罩 + 轻触反馈。 */
var APPEARANCE_KEY = "sg_appearance_v1";
var DEFAULT_APPEARANCE = {
  theme: "system",      // "system" | "light" | "dark"
  bgMode: "all",        // "all" | "mountain" | "snow" | "lake" | "forest" | "favorites" | "solid"
  solidColor: "#F6F3EC",
  bgCadence: "open",    // "open" | "daily" | "fixed"
  fixedScene: "",
  favorites: [],
  cardOpacity: 84,      // 50 - 96 (%)
  bgBlur: 0,            // 0 - 16 (px)
  font: "serif",        // "serif" | "sans" | "system"
  fontSize: 16,         // 14 - 22 (px)
  motion: "full",       // "full" | "light" | "off"
  privacyBlur: false,
  haptics: true
};

var SOLID_BG_PRESETS = [
  { color: "#F6F3EC", name: "宣纸暖白", dark: false },
  { color: "#EDF2EE", name: "远山青灰", dark: false },
  { color: "#EEF3F7", name: "晴空雾蓝", dark: false },
  { color: "#141D24", name: "深夜墨青", dark: true }
];

var _appearance = null;

function loadAppearance() {
  if (_appearance) return _appearance;
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null"); } catch (e) {}
  var merged = {};
  Object.keys(DEFAULT_APPEARANCE).forEach(function (k) { merged[k] = DEFAULT_APPEARANCE[k]; });
  if (saved && typeof saved === "object") {
    Object.keys(DEFAULT_APPEARANCE).forEach(function (k) {
      if (saved[k] !== undefined) merged[k] = saved[k];
    });
  }
  if (!Array.isArray(merged.favorites)) merged.favorites = [];
  _appearance = merged;
  return _appearance;
}

function saveAppearance(patch) {
  var cur = loadAppearance();
  Object.keys(patch || {}).forEach(function (k) { cur[k] = patch[k]; });
  _appearance = cur;
  try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(cur)); } catch (e) {}
  applyAppearance();
  return cur;
}

function sgHaptic(ms) {
  var pref = loadAppearance();
  if (!pref.haptics) return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(ms || 10);
    }
  } catch (e) {}
}

function isSceneFavorited(slug) {
  if (!slug) return false;
  return loadAppearance().favorites.indexOf(slug) >= 0;
}

function toggleFavoriteScene(slug) {
  var target = slug || (typeof getCurrentScenery === "function" && getCurrentScenery() ? getCurrentScenery().file : "");
  if (!target) return false;
  var cur = loadAppearance();
  var favs = cur.favorites.slice();
  var idx = favs.indexOf(target);
  var added = false;
  if (idx >= 0) favs.splice(idx, 1);
  else { favs.unshift(target); added = true; }
  saveAppearance({ favorites: favs });
  sgHaptic(12);
  syncFavoriteButtonUI();
  renderAppearanceFavorites();
  toast(added ? "已收藏这幅风景，可在外观设置中随时选用" : "已取消收藏这幅风景");
  return added;
}

function syncFavoriteButtonUI() {
  var sc = typeof getCurrentScenery === "function" ? getCurrentScenery() : null;
  var active = !!(sc && isSceneFavorited(sc.file));
  var btn = $("btnFavScenery");
  if (btn) {
    btn.setAttribute("aria-pressed", String(active));
    if (btn.classList) {
      if (active) btn.classList.add("is-fav");
      else btn.classList.remove("is-fav");
    }
    btn.title = active ? "已收藏当前风景（点击取消）" : "收藏当前风景";
  }
  var sheetBtn = $("btnApFavCurrent");
  if (sheetBtn) {
    sheetBtn.setAttribute("aria-pressed", String(active));
    sheetBtn.textContent = active ? "♥ 已收藏当前风景" : "♡ 收藏当前风景";
  }
}

function getAppearanceMotionTier() {
  return loadAppearance().motion || "full";
}

function applyAppearance() {
  var p = loadAppearance();
  var root = document.documentElement;
  var body = document.body;
  if (!root || !body) return;

  // 1) Theme (system / light / dark)
  if (root.dataset) {
    if (p.theme === "light" || p.theme === "dark") root.dataset.theme = p.theme;
    else delete root.dataset.theme;
    root.dataset.motion = p.motion || "full";
    root.dataset.appFont = p.font || "serif";
  }

  // 2) Card opacity & background blur & font scale
  if (root.style && typeof root.style.setProperty === "function") {
    var alpha = Math.max(0.5, Math.min(0.96, (Number(p.cardOpacity) || 84) / 100));
    root.style.setProperty("--user-card-alpha", alpha.toFixed(2));
    root.style.setProperty("--user-bg-blur", Math.max(0, Math.min(16, Number(p.bgBlur) || 0)) + "px");
    var fz = Math.max(14, Math.min(22, Number(p.fontSize) || 16));
    root.style.setProperty("--user-font-size", fz + "px");
    if (p.bgMode === "solid") {
      root.style.setProperty("--solid-bg", p.solidColor || "#F6F3EC");
    }
  }

  // 3) Solid color background mode vs photography mode
  if (body.classList) {
    body.classList.toggle("bg-solid", p.bgMode === "solid");
    if (p.bgMode === "solid") {
      var preset = SOLID_BG_PRESETS.find(function (x) { return x.color === p.solidColor; });
      if (body.dataset) {
        body.dataset.sceneryTop = preset && preset.dark ? "dark" : "bright";
        body.dataset.sceneryTone = preset && preset.dark ? "dark" : "light";
      }
    }
  }

  // 4) Sync font & size with standalone ebook reader if loaded
  if (typeof _readerPrefs === "object" && _readerPrefs) {
    var targetSize = Math.max(14, Math.min(22, Number(p.fontSize) || 16)) + 1;
    if (_readerPrefs.font !== p.font) {
      _readerPrefs.font = p.font;
      if ($("logList") && $("logList").dataset) $("logList").dataset.readerFont = p.font;
    }
    if ($("logList") && $("logList").style && typeof $("logList").style.setProperty === "function") {
      $("logList").style.setProperty("--reader-font-size", targetSize + "px");
    }
  }

  // 5) Sync living scenery ambient state (light/off pauses canvas & Ken Burns)
  if (typeof syncAmbientMotionState === "function") syncAmbientMotionState();
  syncFavoriteButtonUI();
}

function getFilteredSceneryPool(allScenes) {
  var p = loadAppearance();
  var list = Array.isArray(allScenes) ? allScenes : [];
  if (!list.length) return [];
  if (p.bgMode === "favorites" && p.favorites.length) {
    var favList = list.filter(function (s) { return p.favorites.indexOf(s.file) >= 0; });
    if (favList.length) return favList;
  }
  if (["mountain", "snow", "lake", "forest"].indexOf(p.bgMode) >= 0) {
    var catList = list.filter(function (s) { return s.cat === p.bgMode; });
    if (catList.length) return catList;
  }
  return list;
}

function pickInitialSceneByCadence(pool) {
  var p = loadAppearance();
  if (!pool || !pool.length) return null;
  if (p.bgCadence === "fixed" && p.fixedScene) {
    var fixed = pool.find(function (s) { return s.file === p.fixedScene; });
    if (fixed) return fixed;
  }
  if (p.bgCadence === "daily") {
    var key = todayKey();
    var stored = null;
    try { stored = JSON.parse(localStorage.getItem("sg_daily_scene") || "null"); } catch (e) {}
    if (stored && stored.date === key) {
      var found = pool.find(function (s) { return s.file === stored.file; });
      if (found) return found;
    }
    var hash = 0;
    for (var i = 0; i < key.length; i++) hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
    var picked = pool[Math.abs(hash) % pool.length];
    try { localStorage.setItem("sg_daily_scene", JSON.stringify({ date: key, file: picked.file })); } catch (e) {}
    return picked;
  }
  return null;
}

/* ---- 外观与阅读设置面板 ---- */
function openAppearanceDialog() {
  if (typeof closeAppMenu === "function") closeAppMenu();
  var dlg = $("appearanceDialog");
  if (!dlg) return;
  syncAppearanceFormUI();
  renderAppearanceFavorites();
  if (typeof updateOfflinePrivacyStatus === "function") updateOfflinePrivacyStatus();
  if (dlg.showModal) dlg.showModal();
  else dlg.setAttribute("open", "");
}

function closeAppearanceDialog() {
  var dlg = $("appearanceDialog");
  if (!dlg || !dlg.open) return false;
  if (dlg.close) dlg.close();
  else dlg.removeAttribute("open");
  return true;
}

function syncAppearanceFormUI() {
  var p = loadAppearance();
  var dlg = $("appearanceDialog");
  if (!dlg) return;
  dlg.querySelectorAll("[data-ap-key]").forEach(function (btn) {
    var k = btn.dataset.apKey;
    var v = btn.dataset.apVal;
    btn.setAttribute("aria-pressed", String(String(p[k]) === String(v)));
  });
  var solidWrap = $("apSolidSwatches");
  if (solidWrap) solidWrap.hidden = p.bgMode !== "solid";
  var op = $("apOpacity");
  if (op) { op.value = String(p.cardOpacity); if ($("apOpacityVal")) $("apOpacityVal").textContent = p.cardOpacity + "%"; }
  var bl = $("apBlur");
  if (bl) { bl.value = String(p.bgBlur); if ($("apBlurVal")) $("apBlurVal").textContent = p.bgBlur + "px"; }
  var fs = $("apFontSize");
  if (fs) { fs.value = String(p.fontSize); if ($("apFontSizeVal")) $("apFontSizeVal").textContent = p.fontSize + "px"; }
  if ($("apPrivacyToggle")) $("apPrivacyToggle").checked = !!p.privacyBlur;
  if ($("apHapticsToggle")) $("apHapticsToggle").checked = !!p.haptics;
}

function renderAppearanceFavorites() {
  var box = $("apFavList");
  if (!box) return;
  var favs = loadAppearance().favorites || [];
  var scenes = typeof SCENERY_LIST !== "undefined" ? SCENERY_LIST : [];
  if (!favs.length) {
    box.innerHTML = '<p class="hint" style="margin:4px 0">遇到喜欢的山川风景时，点顶部「收藏当前风景」即可收入这里。</p>';
    return;
  }
  var cur = typeof getCurrentScenery === "function" && getCurrentScenery() ? getCurrentScenery().file : "";
  box.innerHTML = favs.map(function (slug) {
    var sc = scenes.find(function (x) { return x.file === slug; });
    if (!sc) return "";
    return '<button type="button" class="ap-fav-card' + (slug === cur ? " is-active" : "") + '" data-use-fav="' + esc(slug) + '">' +
      '<img src="/scenery/' + esc(slug) + '.webp" alt="' + esc(sc.name) + '" loading="lazy">' +
      '<span>' + esc(sc.name) + '</span>' +
    '</button>';
  }).join("");
  box.querySelectorAll("[data-use-fav]").forEach(function (btn) {
    btn.onclick = function () {
      var slug = btn.dataset.useFav;
      saveAppearance({ bgMode: "favorites", bgCadence: "fixed", fixedScene: slug });
      if (typeof switchToScenerySlug === "function") switchToScenerySlug(slug);
      syncAppearanceFormUI();
      renderAppearanceFavorites();
      toast("已固定使用「" + (typeof sceneryNameBySlug === "function" ? sceneryNameBySlug(slug) : slug) + "」");
    };
  });
}

/* ---- 切后台自动隐私遮罩 ---- */
var _privacyCurtainOpen = false;
function showPrivacyCurtain(show) {
  _privacyCurtainOpen = !!show;
  var el = $("privacyCurtain");
  if (!el) return;
  el.hidden = !_privacyCurtainOpen;
}
function closePrivacyCurtain() {
  if (!_privacyCurtainOpen) return false;
  showPrivacyCurtain(false);
  return true;
}

(function initAppearance() {
  applyAppearance();
  var btnOpen = $("btnOpenAppearance");
  if (btnOpen) btnOpen.onclick = openAppearanceDialog;
  var btnClose = $("btnCloseAppearance");
  if (btnClose) btnClose.onclick = closeAppearanceDialog;
  var btnFav = $("btnFavScenery");
  if (btnFav) btnFav.onclick = function () { toggleFavoriteScene(); };
  var btnFavInSheet = $("btnApFavCurrent");
  if (btnFavInSheet) btnFavInSheet.onclick = function () { toggleFavoriteScene(); };

  var dlg = $("appearanceDialog");
  if (dlg) {
    dlg.querySelectorAll("[data-ap-key]").forEach(function (btn) {
      btn.onclick = function () {
        var k = btn.dataset.apKey;
        var v = btn.dataset.apVal;
        var patch = {};
        patch[k] = k === "fontSize" ? +v : v;
        if (k === "bgCadence" && v === "fixed" && typeof getCurrentScenery === "function" && getCurrentScenery()) {
          patch.fixedScene = getCurrentScenery().file;
        }
        saveAppearance(patch);
        syncAppearanceFormUI();
        sgHaptic(8);
        if ((k === "bgMode" || k === "bgCadence") && v !== "solid" && typeof changeSceneryNow === "function") {
          changeSceneryNow(false);
        }
      };
    });
  }
  function bindLivePreviewSlider(el) {
    if (!el || !dlg || !el.addEventListener) return;
    function startPrev() { if (dlg.classList) dlg.classList.add("is-previewing"); }
    function endPrev() { if (dlg.classList) dlg.classList.remove("is-previewing"); }
    el.addEventListener("pointerdown", startPrev);
    el.addEventListener("pointerup", endPrev);
    el.addEventListener("pointercancel", endPrev);
    el.addEventListener("change", endPrev);
    el.addEventListener("blur", endPrev);
  }
  if ($("apOpacity")) {
    bindLivePreviewSlider($("apOpacity"));
    $("apOpacity").oninput = function () {
      var v = +this.value;
      saveAppearance({ cardOpacity: v });
      if ($("apOpacityVal")) $("apOpacityVal").textContent = v + "%";
    };
  }
  if ($("apBlur")) {
    bindLivePreviewSlider($("apBlur"));
    $("apBlur").oninput = function () {
      var v = +this.value;
      saveAppearance({ bgBlur: v });
      if ($("apBlurVal")) $("apBlurVal").textContent = v + "px";
    };
  }
  if ($("apFontSize")) {
    $("apFontSize").oninput = function () {
      var v = +this.value;
      saveAppearance({ fontSize: v });
      if ($("apFontSizeVal")) $("apFontSizeVal").textContent = v + "px";
      syncAppearanceFormUI();
    };
  }
  if ($("apPrivacyToggle")) {
    $("apPrivacyToggle").onchange = function () {
      saveAppearance({ privacyBlur: this.checked });
      toast(this.checked ? "已开启切后台自动遮罩保护" : "已关闭切后台隐私遮罩");
    };
  }
  if ($("apHapticsToggle")) {
    $("apHapticsToggle").onchange = function () {
      saveAppearance({ haptics: this.checked });
      if (this.checked) sgHaptic(12);
    };
  }
  if ($("btnClearOfflineCache")) {
    $("btnClearOfflineCache").onclick = function () {
      var hasPending = typeof _offlineOutbox !== "undefined" && _offlineOutbox.length > 0;
      var msg = hasPending
        ? "当前还有 " + _offlineOutbox.length + " 篇未同步的离线日记。仅清空历史缓存（保留待同步队列）吗？"
        : "清空本机缓存的历史日记副本？（云端数据不受影响）";
      if (!confirm(msg)) return;
      if (typeof clearOfflineVault === "function") {
        clearOfflineVault(false).then(function () { toast("已清空本机离线历史缓存"); });
      }
    };
  }

  // 后台隐私遮罩监听
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", function () {
      if (!loadAppearance().privacyBlur || !_authenticated) return;
      if (document.hidden) showPrivacyCurtain(true);
    });
  }
  var curtain = $("privacyCurtain");
  if (curtain) {
    curtain.onclick = function () { showPrivacyCurtain(false); };
  }
})();
