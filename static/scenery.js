"use strict";

/* 双层交叉淡入风景背景（800ms）+ 动态自然氛围（Ken Burns / 漂雪 / 湖波 / 云雾 / 滚动与倾斜视差）+ 写作阅读自动暂停 + 纯赏景模式。 */
var _currentScene = null;
var _pureScenery = false;
var _ambientRaf = 0;
var _ambientParticles = [];
var _ambientLastFrame = 0;
var _ambientMode = "mist";
var _parallaxScrollY = 0;
var _tiltTargetX = 0;
var _tiltTargetY = 0;
var _tiltCurX = 0;
var _tiltCurY = 0;

function isAmbientPaused() {
  if (typeof prefersReducedMotion === "function" && prefersReducedMotion()) return true;
  if (typeof getAppearanceMotionTier === "function" && getAppearanceMotionTier() !== "full") return true;
  if (typeof loadAppearance === "function" && loadAppearance().bgMode === "solid") return true;
  if (typeof document !== "undefined" && document.hidden) return true;
  if (document.body && document.body.classList) {
    if (document.body.classList.contains("writing-open")) return true;
    if (document.body.classList.contains("reading-open")) return true;
  }
  return false;
}

function syncAmbientMotionState() {
  var paused = isAmbientPaused();
  if (document.body && document.body.classList) {
    document.body.classList.toggle("motion-paused", paused);
  }
  if (paused) {
    if (_ambientRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(_ambientRaf);
      _ambientRaf = 0;
    }
    return;
  }
  startAmbientLoop();
}

function setPureScenery(enabled) {
  var next = !!enabled;
  if (next === _pureScenery) return false;
  if (next) {
    if (document.body.classList.contains("writing-open")) return false;
    if (typeof _readingMode !== "undefined" && _readingMode) return false;
    var menu = $("appMenu");
    if (menu && menu.open) return false;
    if ($("app") && $("app").hidden) return false;
  }
  _pureScenery = next;
  document.body.classList.toggle("pure-scenery", next);
  var badge = $("pureSceneryHint");
  if (badge) {
    badge.hidden = !next;
    if (next && _currentScene) {
      badge.textContent = _currentScene.name + " · 轻点任意处返回";
    }
  }
  return true;
}

function getCurrentScenery() {
  return _currentScene;
}

function applySceneryTone(scene) {
  if (!scene || !document.body || !document.body.dataset) return;
  document.body.dataset.sceneryTop = scene.topTone || "mid";
  document.body.dataset.sceneryTone = scene.tone || "dark";
  document.body.dataset.sceneryCat = scene.cat || "mountain";
  configureAmbientForScene(scene);
}

/* ---- 场景匹配的极克制动态自然粒子（雪花 / 水面波纹 / 云雾漂移） ---- */
function configureAmbientForScene(scene) {
  var cat = (scene && scene.cat) || "mountain";
  _ambientMode = cat === "snow" ? "snow" : (cat === "lake" ? "lake" : "mist");
  _ambientParticles = [];
  var count = _ambientMode === "snow" ? 22 : (_ambientMode === "lake" ? 14 : 5);
  for (var i = 0; i < count; i++) {
    if (_ambientMode === "snow") {
      _ambientParticles.push({
        x: Math.random(),
        y: Math.random(),
        r: 1.0 + Math.random() * 1.9,
        vy: 0.00018 + Math.random() * 0.00028,
        drift: Math.random() * Math.PI * 2,
        alpha: 0.16 + Math.random() * 0.24
      });
    } else if (_ambientMode === "lake") {
      _ambientParticles.push({
        x: Math.random(),
        y: 0.62 + Math.random() * 0.34,
        w: 22 + Math.random() * 54,
        vx: (Math.random() > 0.5 ? 1 : -1) * (0.00009 + Math.random() * 0.00016),
        phase: Math.random() * Math.PI * 2,
        alpha: 0.08 + Math.random() * 0.14
      });
    } else {
      _ambientParticles.push({
        x: Math.random() * 1.2 - 0.1,
        y: 0.08 + Math.random() * 0.44,
        rx: 95 + Math.random() * 130,
        ry: 24 + Math.random() * 34,
        vx: 0.000045 + Math.random() * 0.000065,
        alpha: 0.045 + Math.random() * 0.055
      });
    }
  }
  syncAmbientMotionState();
}

function resizeAmbientCanvas(canvas) {
  if (!canvas || typeof window === "undefined") return;
  var w = Math.min(window.innerWidth || 390, 960);
  var h = Math.min(window.innerHeight || 844, 1200);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function applyParallaxTransform() {
  var wrap = $("sceneryParallax");
  if (!wrap || !wrap.style) return;
  _tiltCurX += (_tiltTargetX - _tiltCurX) * 0.08;
  _tiltCurY += (_tiltTargetY - _tiltCurY) * 0.08;
  var py = Math.max(-18, Math.min(0, -_parallaxScrollY * 0.075));
  wrap.style.transform = "translate3d(" + _tiltCurX.toFixed(2) + "px, " + (_tiltCurY + py).toFixed(2) + "px, 0)";
}

function drawAmbientFrame(ts) {
  _ambientRaf = 0;
  if (isAmbientPaused()) return;
  var canvas = $("sceneryAmbient");
  if (!canvas || !canvas.getContext) return;
  if (ts - _ambientLastFrame < 38) { // 限频 ~26fps，克制省电
    _ambientRaf = requestAnimationFrame(drawAmbientFrame);
    return;
  }
  var dt = Math.min(80, _ambientLastFrame ? (ts - _ambientLastFrame) : 38);
  _ambientLastFrame = ts;
  resizeAmbientCanvas(canvas);
  var ctx = canvas.getContext("2d");
  if (!ctx) return;
  var w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (_ambientMode === "snow") {
    for (var i = 0; i < _ambientParticles.length; i++) {
      var p = _ambientParticles[i];
      p.y += p.vy * dt;
      p.drift += 0.0014 * dt;
      p.x += Math.sin(p.drift) * 0.00012 * dt;
      if (p.y > 1.04) { p.y = -0.04; p.x = Math.random(); }
      if (p.x < -0.05) p.x = 1.05;
      if (p.x > 1.05) p.x = -0.05;
      ctx.beginPath();
      ctx.fillStyle = "rgba(255,255,255," + p.alpha.toFixed(3) + ")";
      ctx.arc(p.x * w, p.y * h, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (_ambientMode === "lake") {
    for (var j = 0; j < _ambientParticles.length; j++) {
      var r = _ambientParticles[j];
      r.x += r.vx * dt;
      r.phase += 0.0018 * dt;
      if (r.x < -0.15) r.x = 1.15;
      if (r.x > 1.15) r.x = -0.15;
      var shimmer = r.alpha * (0.55 + 0.45 * Math.sin(r.phase));
      ctx.strokeStyle = "rgba(255,255,255," + shimmer.toFixed(3) + ")";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      var cx = r.x * w, cy = r.y * h;
      ctx.moveTo(cx - r.w / 2, cy);
      ctx.quadraticCurveTo(cx, cy - 1.5, cx + r.w / 2, cy);
      ctx.stroke();
    }
  } else {
    for (var k = 0; k < _ambientParticles.length; k++) {
      var m = _ambientParticles[k];
      m.x += m.vx * dt;
      if (m.x > 1.28) m.x = -0.28;
      var gx = m.x * w, gy = m.y * h;
      var grad = ctx.createRadialGradient(gx, gy, 2, gx, gy, m.rx);
      grad.addColorStop(0, "rgba(255,255,255," + m.alpha.toFixed(3) + ")");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(gx, gy, m.rx, m.ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  applyParallaxTransform();
  _ambientRaf = requestAnimationFrame(drawAmbientFrame);
}

function startAmbientLoop() {
  if (_ambientRaf || isAmbientPaused()) return;
  if (typeof requestAnimationFrame !== "function" || !$("sceneryAmbient")) return;
  _ambientLastFrame = 0;
  _ambientRaf = requestAnimationFrame(drawAmbientFrame);
}

function initSceneryEngine() {
  var scenes = typeof SCENERY_LIST !== "undefined" && Array.isArray(SCENERY_LIST) ? SCENERY_LIST : [];
  if (!scenes.length) return;
  var seen = [];
  try {
    var saved = JSON.parse(localStorage.getItem("sg_scenery_seen"));
    if (Array.isArray(saved)) seen = saved;
  } catch (e) {}

  var button = $("btnScenery");
  var stage = $("sceneryStage");
  var layers = stage && stage.querySelectorAll ? stage.querySelectorAll(".scenery-layer") : [];
  var activeLayer = -1;
  var preloaded = null;

  function activePool() {
    var filtered = typeof getFilteredSceneryPool === "function" ? getFilteredSceneryPool(scenes) : scenes;
    return filtered.length ? filtered : scenes;
  }

  function pickNextChoice(excludeFile) {
    var list = activePool();
    var pool = list.filter(function (scene) { return !seen.includes(scene.file) && scene.file !== excludeFile; });
    var newRound = !pool.length;
    if (newRound) {
      var last = excludeFile || seen[seen.length - 1];
      pool = list.filter(function (scene) { return scene.file !== last; });
    }
    if (!pool.length) return { scene: list[0], newRound: newRound };
    return { scene: pool[Math.floor(Math.random() * pool.length)], newRound: newRound };
  }

  function preloadNext(currentFile) {
    preloaded = null;
    var next = pickNextChoice(currentFile);
    if (!next || !next.scene || typeof Image === "undefined") return;
    var img = new Image();
    img.onload = function () {
      preloaded = { scene: next.scene, newRound: next.newRound, url: "/scenery/" + next.scene.file + ".webp" };
    };
    img.src = "/scenery/" + next.scene.file + ".webp";
  }

  function crossfadeTo(url) {
    document.body.style.setProperty("--scenery", 'url("' + url + '")');
    if (layers.length < 2) return;
    var nextIdx = activeLayer === 0 ? 1 : 0;
    var prevIdx = activeLayer;
    var incoming = layers[nextIdx];
    incoming.style.backgroundImage = 'url("' + url + '")';
    if (prevIdx < 0) {
      incoming.classList.add("is-active");
      activeLayer = nextIdx;
      return;
    }
    var outgoing = layers[prevIdx];
    incoming.classList.remove("is-active");
    void incoming.offsetWidth;
    incoming.classList.add("is-active");
    outgoing.classList.remove("is-active");
    activeLayer = nextIdx;
  }

  function applyScene(scene, url, newRound) {
    _currentScene = scene;
    if ($("sceneCaption") && $("sceneName")) {
      $("sceneName").textContent = scene.name;
      $("sceneCaption").hidden = false;
      $("scenerySpacer").setAttribute("aria-label", "全屏欣赏" + scene.name);
    }
    crossfadeTo(url);
    applySceneryTone(scene);
    if ($("app")) $("app").classList.add("with-scenery");
    var credit = $("sceneryCredit");
    if (credit) {
      credit.textContent = [scene.name, scene.author, scene.license].join(" · ");
      credit.href = "https://commons.wikimedia.org/wiki/File:" + encodeURIComponent(scene.source);
      credit.title = "原图及许可 · 网页版已缩放并裁切显示";
      credit.hidden = false;
    }
    if (_pureScenery && $("pureSceneryHint")) {
      $("pureSceneryHint").textContent = scene.name + " · 轻点任意处返回";
    }
    if (newRound) seen = [];
    if (!seen.includes(scene.file)) seen.push(scene.file);
    try { localStorage.setItem("sg_scenery_seen", JSON.stringify(seen)); } catch (e) {}
    if (typeof syncFavoriteButtonUI === "function") syncFavoriteButtonUI();
    if (button) button.disabled = false;
    setTimeout(function () { if (_currentScene === scene) preloadNext(scene.file); }, 1200);
  }

  function loadSpecific(scene) {
    if (!scene) return;
    var url = "/scenery/" + scene.file + ".webp";
    if (typeof Image === "undefined") { applyScene(scene, url, false); return; }
    var image = new Image();
    image.onload = function () { applyScene(scene, url, false); };
    image.onerror = function () { if (button) button.disabled = false; };
    image.src = url;
  }

  function change(manual) {
    if (button && button.disabled) return;
    if (typeof loadAppearance === "function" && loadAppearance().bgMode === "solid") {
      if (manual) toast("当前为纯色背景模式，可在外观设置切换回山川风景");
      return;
    }
    if (!manual && typeof pickInitialSceneByCadence === "function") {
      var pinned = pickInitialSceneByCadence(activePool());
      if (pinned) { loadSpecific(pinned); return; }
    }
    if (button) button.disabled = true;
    var list = activePool();
    if (preloaded && preloaded.scene && list.some(function (s) { return s.file === preloaded.scene.file; })) {
      var ready = preloaded;
      preloaded = null;
      applyScene(ready.scene, ready.url, ready.newRound);
      return;
    }
    var choices = list.filter(function (scene) { return !seen.includes(scene.file); });
    var newRound = !choices.length;
    if (newRound) {
      var last = seen[seen.length - 1];
      choices = list.filter(function (scene) { return scene.file !== last; });
    }
    if (!choices.length) choices = list.slice();
    function load(attempt) {
      var scene = choices.splice(Math.floor(Math.random() * choices.length), 1)[0];
      if (!scene) {
        if (button) button.disabled = false;
        return;
      }
      var url = "/scenery/" + scene.file + ".webp";
      if (typeof Image === "undefined") {
        applyScene(scene, url, newRound);
        return;
      }
      var image = new Image();
      image.onload = function () { applyScene(scene, url, newRound); };
      image.onerror = function () {
        if (attempt === 1 && choices.length) return load(2);
        if (button) button.disabled = false;
        if (manual) toast("风景暂时加载失败，可以再试一次");
      };
      image.src = url;
    }
    load(1);
  }

  if (typeof window !== "undefined") {
    window.changeSceneryNow = change;
    window.switchToScenerySlug = function (slug) {
      var sc = scenes.find(function (s) { return s.file === slug; });
      if (sc) loadSpecific(sc);
    };
  }

  if (button) button.onclick = function () { change(true); };

  var spacer = $("scenerySpacer");
  if (spacer) {
    spacer.addEventListener("click", function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      setPureScenery(!_pureScenery);
    });
  }
  document.addEventListener("click", function (e) {
    if (_pureScenery) {
      if (e.target && e.target.closest && e.target.closest("#btnScenery")) return;
      setPureScenery(false);
      return;
    }
    if (document.body.dataset.pane !== "record") return;
    if (e.target === document.body || e.target === $("app") || e.target === $("pane-record")) {
      setPureScenery(true);
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && _pureScenery) {
      setPureScenery(false);
      e.preventDefault();
    }
  });
  document.addEventListener("visibilitychange", syncAmbientMotionState);

  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("scroll", function () {
      _parallaxScrollY = window.scrollY || 0;
      if (!isAmbientPaused()) applyParallaxTransform();
    }, { passive: true });
    window.addEventListener("deviceorientation", function (ev) {
      if (isAmbientPaused()) return;
      if (typeof ev.gamma === "number" && typeof ev.beta === "number") {
        _tiltTargetX = Math.max(-9, Math.min(9, ev.gamma * 0.25));
        _tiltTargetY = Math.max(-9, Math.min(9, (ev.beta - 45) * 0.16));
      }
    }, { passive: true });
  }

  if (typeof Image !== "undefined") change(false);
}

initSceneryEngine();
