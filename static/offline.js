"use strict";

/* 真正的离线读写能力（第三阶段）：
   1. 鉴权通过后的个人设备在 IndexedDB 维护可离线阅读的历史日记库（退出登录或 401 时立即彻底清空）；
   2. 离线或断网提交日记立即写入本机去重队列（按 request_id 防重复），支持连续写多篇，联网后自动逐篇同步并触发 AI 整理；
   3. 轻量四态标识：✓ 已保存 / ☁ 等待同步 / ◌ AI 整理中 / ↻ 重新尝试。 */
var _offlineMode = false;
var _offlineOutbox = [];
var _flushingOutbox = false;
var _offlineVaultStats = { entries: 0, savedAt: "" };
var OFFLINE_DB_NAME = "shiguang_offline_v1";
var OFFLINE_DB_VER = 1;

function openOfflineDB() {
  return new Promise(function (resolve, reject) {
    if (typeof indexedDB === "undefined") { resolve(null); return; }
    try {
      var req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VER);
      req.onupgradeneeded = function (ev) {
        var d = ev.target.result;
        if (!d.objectStoreNames.contains("vault")) d.createObjectStore("vault");
        if (!d.objectStoreNames.contains("outbox")) d.createObjectStore("outbox", { keyPath: "request_id" });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    } catch (e) {
      resolve(null);
    }
  });
}

function idbRun(storeName, mode, fn) {
  return openOfflineDB().then(function (d) {
    if (!d) return null;
    return new Promise(function (resolve, reject) {
      var tx = d.transaction(storeName, mode);
      if (d.close) d.close();
      var store = tx.objectStore(storeName);
      var req = fn(store);
      // put 请求成功后事务仍可能因空间不足而回滚。只在提交完成后确认。
      tx.oncomplete = function () { resolve(req && req.result !== undefined ? req.result : true); };
      tx.onabort = tx.onerror = function () { reject(tx.error); };
    });
  }).catch(function () { return null; });
}

function saveOfflineVault(data) {
  if (!data || !Array.isArray(data.entries)) return Promise.resolve(false);
  var snap = {
    entries: data.entries.slice(0, 500),
    moods: data.moods || { byDate: state.moods || {} },
    calendar: data.calendar || null,
    quickNotes: Array.isArray(data.quickNotes) ? data.quickNotes : (state.quickNotes || []),
    highlights: Array.isArray(data.highlights) ? data.highlights : (state.highlights || []),
    futureLetters: Array.isArray(data.futureLetters) ? data.futureLetters : (state.futureLetters || []),
    chapters: Array.isArray(data.chapters) ? data.chapters : (state.chapters || []),
    parallelMoments: data.parallelMoments || state.parallelMoments || null,
    almanac: data.almanac !== undefined ? data.almanac : (state.almanac || null),
    profile: data.profile || state.profile || null,
    events: Array.isArray(data.events) ? data.events : (state.events || []),
    abstinence: data.abstinence || state.abstinence || null,
    revisit: data.revisit !== undefined ? data.revisit : null,
    savedAt: new Date().toISOString()
  };
  return idbRun("vault", "readwrite", function (s) { return s.put(snap, "bootstrap"); }).then(function (key) {
    if (key !== "bootstrap") return false;
    _offlineVaultStats = { entries: snap.entries.length, savedAt: snap.savedAt };
    updateOfflinePrivacyStatus();
    return true;
  });
}

function patchOfflineVault(patch) {
  if (!patch || typeof patch !== "object") return Promise.resolve(false);
  return loadOfflineVault().then(function (snap) {
    if (!snap) {
      if (typeof state === "undefined" || !Array.isArray(state.entries)) return false;
      var base = { entries: state.entries };
      Object.keys(patch).forEach(function (k) { base[k] = patch[k]; });
      return saveOfflineVault(base);
    }
    Object.keys(patch).forEach(function (k) { snap[k] = patch[k]; });
    snap.savedAt = new Date().toISOString();
    return idbRun("vault", "readwrite", function (s) { return s.put(snap, "bootstrap"); }).then(function (key) {
      if (key !== "bootstrap") return false;
      _offlineVaultStats = { entries: snap.entries.length, savedAt: snap.savedAt };
      updateOfflinePrivacyStatus();
      return true;
    });
  });
}

function loadOfflineVault() {
  return idbRun("vault", "readonly", function (s) { return s.get("bootstrap"); }).then(function (snap) {
    if (snap && Array.isArray(snap.entries)) {
      _offlineVaultStats = { entries: snap.entries.length, savedAt: snap.savedAt || "" };
      return snap;
    }
    return null;
  });
}

function clearOfflineVault() {
  // 待同步队列可能是原文唯一副本，不能随登录会话或历史缓存一起清理。
  _offlineVaultStats = { entries: 0, savedAt: "" };
  updateOfflinePrivacyStatus();
  return idbRun("vault", "readwrite", function (s) { return s.clear(); });
}

function loadOfflineOutbox() {
  return idbRun("outbox", "readonly", function (s) { return s.getAll(); }).then(function (list) {
    if (!Array.isArray(list)) return _offlineOutbox;
    // 页面关闭前可能已经发出请求。用相同 request_id 重试，服务器会返回原任务。
    if (!_flushingOutbox) list.forEach(function (item) {
      if (item.status === "processing") item.status = "queued";
    });
    _offlineOutbox = list.sort(function (a, b) { return (b.createdAt || "").localeCompare(a.createdAt || ""); });
    renderOfflineOutbox();
    updateOfflinePrivacyStatus();
    return _offlineOutbox;
  });
}

function isLikelyNetworkError(err) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!err) return false;
  var msg = String(err.message || err || "");
  if (msg === "未登录" || msg === "会话已更换") return false;
  if (/请求失败\s+4\d\d/.test(msg)) return false;
  return err.name === "TypeError" || /Failed to fetch|NetworkError|Load failed|fetch|network|offline|网络|连接/i.test(msg);
}

function enqueueOfflineSubmission(payload) {
  var item = {
    request_id: payload.request_id || newSubmissionId(),
    raw: String(payload.raw || ""),
    mode: String(payload.mode || ""),
    date: String(payload.date || todayKey()),
    createdAt: new Date().toISOString(),
    status: "queued", // "saved" | "queued" | "processing" | "failed"
    error: ""
  };
  return idbRun("outbox", "readwrite", function (s) { return s.put(item); }).then(function (ok) {
    if (ok !== item.request_id) return null;
    var idx = _offlineOutbox.findIndex(function (x) { return x.request_id === item.request_id; });
    if (idx >= 0) _offlineOutbox[idx] = item;
    else _offlineOutbox.unshift(item);
    renderOfflineOutbox();
    updateOfflinePrivacyStatus();
    return item;
  });
}

function updateOfflineOutboxItem(reqId, patch) {
  var item = _offlineOutbox.find(function (x) { return x.request_id === reqId; });
  if (!item) return Promise.resolve(null);
  Object.keys(patch || {}).forEach(function (k) { item[k] = patch[k]; });
  renderOfflineOutbox();
  return idbRun("outbox", "readwrite", function (s) { return s.put(item); }).then(function () { return item; });
}

function removeOfflineOutboxItem(reqId) {
  return idbRun("outbox", "readwrite", function (s) { return s.delete(reqId); }).then(function (ok) {
    if (!ok) return false;
    _offlineOutbox = _offlineOutbox.filter(function (x) { return x.request_id !== reqId; });
    renderOfflineOutbox();
    updateOfflinePrivacyStatus();
    return true;
  });
}

function offlineStatusBadgeHtml(status) {
  if (status === "saved") return '<span class="off-badge st-saved">✓ 已保存</span>';
  if (status === "processing") return '<span class="off-badge st-processing">◌ AI 整理中</span>';
  if (status === "failed") return '<span class="off-badge st-failed">↻ 重新尝试</span>';
  return '<span class="off-badge st-queued">☁ 等待同步</span>';
}

function setOfflineMode(flag) {
  _offlineMode = !!flag;
  if (document.body && document.body.classList) {
    document.body.classList.toggle("is-offline", _offlineMode);
  }
  var bar = $("offlineBanner");
  if (bar) {
    bar.hidden = !_offlineMode;
  }
}

function tryBootFromOfflineVault() {
  return loadOfflineVault().then(function (snap) {
    if (!snap) return false;
    setOfflineMode(true);
    applyBootstrap(snap, snap.entries.length || 60);
    if (!_authenticated) {
      recoverSession();
      showApp();
      _sharedBeforeLogin.splice(0).forEach(window.__sgIncomingShare);
    }
    return loadOfflineOutbox().then(function () { return true; });
  });
}

function renderOfflineOutbox() {
  var boxes = [$("offlineOutboxRecord"), $("offlineOutboxLog")].filter(Boolean);
  boxes.forEach(function (box) {
    if (!_offlineOutbox.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    var online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
    box.innerHTML = '<div class="off-head">' +
        '<div><strong>本机离线日记队列</strong> <span class="hint" style="margin-left:4px">' + _offlineOutbox.length + ' 篇待同步</span></div>' +
        '<button type="button" class="btn ghost small" data-off-flush="1"' + (!online || _flushingOutbox ? ' disabled' : '') + '>' +
          (_flushingOutbox ? '◌ 同步中…' : (online ? '立即同步' : '等待联网')) + '</button>' +
      '</div>' +
      _offlineOutbox.map(function (it) {
        var preview = String(it.raw || "").replace(/\s+/g, " ").trim();
        if (preview.length > 72) preview = preview.slice(0, 72) + "…";
        return '<details class="off-item">' +
          '<summary>' +
            '<div class="off-meta">' +
              '<span>' + esc(it.date) + (it.mode ? ' · ' + esc(it.mode) : '') + '</span>' +
              offlineStatusBadgeHtml(it.status) +
            '</div>' +
            '<p class="off-preview">' + esc(preview || "(空内容)") + '</p>' +
          '</summary>' +
          '<div class="off-full">' +
            '<pre class="off-raw">' + esc(it.raw) + '</pre>' +
            (it.error ? '<p class="hint" style="color:var(--danger);margin:6px 0">' + esc(it.error) + '</p>' : '') +
            '<div class="row" style="gap:6px;margin-top:8px">' +
              '<button type="button" class="btn ghost small" data-off-copy="' + esc(it.request_id) + '">复制原文</button>' +
              (it.status === "failed" || it.status === "queued"
                ? '<button type="button" class="btn ghost small" data-off-retry="' + esc(it.request_id) + '">↻ 重新尝试</button>'
                : '') +
              (_flushingOutbox ? '' : '<button type="button" class="btn ghost small jot-del-btn" data-off-del="' + esc(it.request_id) + '">移除</button>') +
            '</div>' +
          '</div>' +
        '</details>';
      }).join("");

    var flushBtn = box.querySelector("[data-off-flush]");
    if (flushBtn) flushBtn.onclick = function () { flushOfflineOutbox(true); };
    box.querySelectorAll("[data-off-copy]").forEach(function (b) {
      b.onclick = function () {
        var it = _offlineOutbox.find(function (x) { return x.request_id === b.dataset.offCopy; });
        if (it) copyText(it.raw).then(function (ok) { toast(ok ? "已复制离线原文" : "复制失败"); });
      };
    });
    box.querySelectorAll("[data-off-retry]").forEach(function (b) {
      b.onclick = function () { flushOfflineOutbox(true, b.dataset.offRetry); };
    });
    box.querySelectorAll("[data-off-del]").forEach(function (b) {
      b.onclick = function () {
        if (!confirm("从本机队列移除这篇尚未同步的日记？移除后无法恢复。")) return;
        removeOfflineOutboxItem(b.dataset.offDel).then(function (ok) { toast(ok ? "已从本机队列移除" : "移除失败，请重试"); });
      };
    });
  });
}

function flushOfflineOutbox(manual, onlyReqId) {
  if (_flushingOutbox) return Promise.resolve(0);
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (manual) toast("当前仍处于离线状态，联网后会自动同步");
    return Promise.resolve(0);
  }
  var targets = _offlineOutbox.filter(function (it) {
    if (onlyReqId && it.request_id !== onlyReqId) return false;
    return it.status === "queued" || it.status === "processing" || (manual && it.status === "failed");
  });
  if (!targets.length) return Promise.resolve(0);

  _flushingOutbox = true;
  var generation = _sessionGeneration;
  renderOfflineOutbox();
  var synced = 0;

  function step(idx) {
    if (generation !== _sessionGeneration) {
      _flushingOutbox = false;
      return Promise.resolve(synced);
    }
    if (idx >= targets.length) {
      _flushingOutbox = false;
      renderOfflineOutbox();
      if (synced > 0) {
        setOfflineMode(false);
        toast("已同步 " + synced + " 篇离线日记，AI 正在后台整理");
        refreshJobs();
        refreshAll();
      }
      return Promise.resolve(synced);
    }
    var item = targets[idx];
    return updateOfflineOutboxItem(item.request_id, { status: "processing", error: "" })
      .then(function (saved) {
        if (!saved || generation !== _sessionGeneration) throw new Error("会话已更换");
        return api("POST", "/api/process", {
          raw: item.raw,
          mode: item.mode,
          date: item.date,
          request_id: item.request_id
        });
      })
      .then(function (res) {
        if (!res || !res.jobId) throw new Error("服务器未确认接收");
        return removeOfflineOutboxItem(item.request_id).then(function (removed) {
          if (!removed) throw new Error("已接收，本机队列清理失败，请重试");
          synced++;
          if (res && res.jobId) pollJob(res.jobId, null);
        });
      })
      .catch(function (err) {
        if (generation !== _sessionGeneration || (err && err.message === "未登录")) {
          item.status = "queued";
          _flushingOutbox = false;
          renderOfflineOutbox();
          return;
        }
        return updateOfflineOutboxItem(item.request_id, {
          status: isLikelyNetworkError(err) ? "queued" : "failed",
          error: (err && err.message) || "同步失败，点击重试"
        });
      })
      .then(function () { return step(idx + 1); });
  }
  return step(0);
}

function updateOfflinePrivacyStatus() {
  var el = $("offlinePrivacyStatus");
  if (!el) return;
  var saved = _offlineVaultStats.entries || 0;
  var pending = _offlineOutbox.length;
  el.textContent = "本机离线库已缓存 " + saved + " 篇历史日记" +
    (pending ? (" · " + pending + " 篇等待同步") : " · 退出登录会自动清空");
}

(function initOfflineEngine() {
  if (typeof window === "undefined") return;
  if (typeof navigator !== "undefined" && navigator.serviceWorker &&
      typeof location !== "undefined" &&
      (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/sw.js").catch(function () {});
    });
  }
  if (window.addEventListener) {
    window.addEventListener("online", function () {
      setOfflineMode(false);
      if (_authenticated) {
        toast("网络已恢复，正在自动同步…");
        flushOfflineOutbox(false).then(function (n) {
          if (!n) refreshAll();
        });
      }
    });
    window.addEventListener("offline", function () {
      if (_authenticated) {
        setOfflineMode(true);
        toast("已切换至离线模式，可继续浏览已缓存日记和写作");
      }
    });
  }
  var retryBarBtn = $("btnOfflineReconnect");
  if (retryBarBtn) {
    retryBarBtn.onclick = function () {
      refreshAll().then(function () {
        if (!_offlineMode) flushOfflineOutbox(true);
      });
    };
  }
})();
