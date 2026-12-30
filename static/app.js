"use strict";
var SECTIONS = ["长期背景", "当前目标", "长期偏好", "进行中的项目", "经多次观察得到的模式", "近期变化"];
var MOODS = [
  { key: "低落", emoji: "😞" },
  { key: "烦躁", emoji: "😣" },
  { key: "平静", emoji: "😐" },
  { key: "愉快", emoji: "🙂" },
  { key: "兴奋", emoji: "😄" }
];
var MOOD_EMOJI = { "低落": "😞", "烦躁": "😣", "平静": "😐", "愉快": "🙂", "兴奋": "😄" };

var state = {
  entries: [], pending: [], events: [],
  profile: { sections: {}, updated: "" },
  moods: {}, calMonth: "", calEntryCounts: {}, selectedDate: "", selectedMonth: "",
  abstinence: { active: null, currentDays: 0, bestDays: 0, totalRelapses: 0, history: [] },
  quickNotes: [], highlights: [],
  futureLetters: [], chapters: [], parallelMoments: null, almanac: null,
  entriesPageSize: 60, entriesLoadedCount: 0, hasMoreEntries: false
};
var _streakPanel = ""; // "" | "start" | "reset"
var _streakDiscreet = false;
try { _streakDiscreet = localStorage.getItem("sg_streak_discreet") === "1"; } catch (e) {}
var DEFAULT_HINT = "原文保存后就可以离开，稍后回来读复盘。";
var _profileDirty = false;
var _editingEntry = null;
var _editorBusy = false;
var _editorUnsaved = false;
var _scopeEntries = null;
var _timelineRequest = 0;
var _filterLoading = false;
var _readingMode = false;
var _entryListGeneration = 0;
var _pinnedEntryIds = {};
var _authenticated = false;
var _sessionGeneration = 0;
var _bootstrapRequest = 0;
var _sharedBeforeLogin = [];

/* ---- 基础 ---- */
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
/* 轻量 markdown 渲染:先转义再替换,只认标题/引用/加粗/斜体/行内代码/列表符 */
function md(s) {
  return esc(s)
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    .replace(/^&gt;\s?(.+)$/gm, '<span class="quote-line">$1</span>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\*([^*\n]+)\*/g, "<i>$1</i>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^\s*[-•]\s+/gm, "· ");
}
function stripInternalRefTags(text) {
  return String(text == null ? "" : text)
    .replace(/\[(\d{4}-\d{2}-\d{2})\]\s*\[(?:日志|entry)\s*#\s*\d+\]/gi, "$1")
    .replace(/(\d{4}-\d{2}-\d{2})\s*\[(?:日志|entry)\s*#\s*\d+\]/gi, "$1")
    .replace(/\[(?:日志|entry)\s*#\s*\d+\]/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
/* 把已验证的历史日志引用渲染为带日期的行内可点击按钮（点一下直达原日志） */
function mdWithRefs(s, refs) {
  var html = md(s);
  var list = Array.isArray(refs) ? refs : [];
  if (!list.length) return html;
  var byId = {};
  var byDate = {};
  list.forEach(function (r) {
    if (!r || r.id === undefined || r.id === null) return;
    byId[String(r.id)] = r;
    if (r.date && !byDate[r.date]) byDate[r.date] = r;
  });
  return html.replace(/(?:\[(\d{4}-\d{2}-\d{2})\]\s*|(\d{4}-\d{2}-\d{2})\s*)?\[(?:日志|entry)\s*#\s*(\d+)\]/gi, function (match, d1, d2, idStr) {
    var dateInText = d1 || d2 || "";
    var ref = byId[idStr] || (dateInText ? byDate[dateInText] : null);
    if (!ref) return dateInText;
    var label = ref.date ? (esc(ref.date) + " 原文") : ("日志 #" + esc(ref.id));
    return '<button type="button" class="btn ghost small inline-ref source-link" data-source="' + esc(ref.id) + '">' + label + "</button>";
  });
}
/* 渲染后正文转纯文本:与 md() 同一套标记,去掉格式符,保留段落换行 */
function mdText(s) {
  return String(s == null ? "" : s)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s*[-•]\s+/gm, "· ");
}
/* 隐藏旧整理稿末尾的 AI 附注，保留正文原有的 Markdown。 */
function withoutJournalNotes(text) {
  var lines = text.split("\n");
  var note = /^(?:[（(【\[])?(?:注|备注|说明|转写说明|纠错说明|同音字说明|疑似同音字)(?:[】）)\]])?\s*[：:]/;
  var start = lines.findIndex(function (line) { return note.test(mdText(line).trim()); });
  return (start < 0 ? text : lines.slice(0, start).join("\n")).trim();
}
function bodyForCopy(text) {
  return mdText(withoutJournalNotes(text));
}
function splitJournalTitle(text) {
  var polished = (text || "").trim();
  // Only remove explicit titles. A plain first line may be part of the journal.
  var heading = /^(?:#{1,6}[ \t]+([^\r\n]+)|标题[：:][ \t]*([^\r\n]+)|\*\*([^*\r\n]+)\*\*[ \t]*)(?:\r?\n|$)/.exec(polished);
  if (!heading) return { title: "", body: polished };
  return {
    title: mdText(heading[1] || heading[2] || heading[3]).trim(),
    body: polished.slice(heading[0].length).trim()
  };
}
function adviceText(text) {
  // Early records stored the same fields separated by semicolons.
  var fields = text.replace(/[ \t]*[;；][ \t]*(?=(?:观察|建议|值得思考的问题|思考问题|思考|目的)[:：])/g, "\n");
  var inQuestion = false;
  return fields.split(/\r?\n/).filter(function (line) {
    var label = line.trim().replace(/^(?:#+\s+|[-•]\s+)+/, "").replace(/\*\*|【|】/g, "");
    if (/^(?:值得思考的问题|思考问题|思考)(?:\s*[：:]|\s*$)/.test(label)) {
      inQuestion = true;
      return false;
    }
    if (/^(?:观察|建议|目的)\s*[：:]/.test(label)) inQuestion = false;
    return !inQuestion;
  }).join("\n").trim();
}
function journalCopyText(entry) {
  var body = bodyForCopy(splitJournalTitle(entry.polished).body);
  if (entry.mode === "/月总结" || entry.mode === "/周总结") body = stripInternalRefTags(body);
  if (entry.derivedStale) return body;
  var sections = [body];
  if (entry.understanding) sections.push("理解与回应\n" + stripInternalRefTags(mdText(entry.understanding)));
  if (entry.perspective) sections.push("另一个值得考虑的角度（推测）\n" + stripInternalRefTags(mdText(entry.perspective)));
  var advice = (entry.advice || []).map(function (a) { return stripInternalRefTags(mdText(adviceText(a))); }).filter(Boolean);
  if (advice.length) sections.push("AI 建议\n" + advice.join("\n\n"));
  return sections.filter(Boolean).join("\n\n");
}
function toast(msg) {
  var t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(function () { t.classList.remove("show"); }, 2400);
}
/* 复制到剪贴板:优先 Clipboard API(需安全上下文),失败或不可用(如 Android QQ/X5
   内核的旧 WebView)回退到同步 execCommand 复制。 */
function legacyCopy(text) {
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  var sel = document.getSelection();
  var saved = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  ta.select();
  try { ta.setSelectionRange(0, text.length); } catch (e) {}
  var ok = false;
  try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
  document.body.removeChild(ta);
  if (saved) { try { sel.removeAllRanges(); sel.addRange(saved); } catch (e) {} }
  return ok;
}
function copyText(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
    return Promise.resolve(navigator.clipboard.writeText(text)).then(
      function () { return true; },
      function () { return legacyCopy(text); }
    );
  }
  return Promise.resolve(legacyCopy(text));
}
function api(method, path, body, signal) {
  var opt = { method: method, headers: {}, cache: "no-store" };
  var generation = _sessionGeneration;
  if (body !== undefined) {
    opt.headers["Content-Type"] = "application/json";
    opt.body = JSON.stringify(body);
  }
  if (signal) opt.signal = signal;
  return fetch(path, opt).then(function (r) {
    if (r.status === 401) {
      if (generation !== _sessionGeneration) throw new Error("会话已更换");
      showLogin();
      throw new Error("未登录");
    }
    return r.json().then(function (data) {
      if (generation !== _sessionGeneration) throw new Error("会话已更换");
      if (!r.ok) throw new Error(data.error || data.detail || ("请求失败 " + r.status));
      return data;
    });
  });
}

/* ---- 登录 ---- */
function showLogin() {
  $("launch").hidden = true;
  renderRevisitCard(null);
  resetChatView();
  _archiveRefresh = null;
  setArchiveNotice(null);
  if (_poller) clearInterval(_poller.ival);
  _poller = _pendingNew = null;
  clearJobProgress();
  $("btnProcess").disabled = false;
  if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
  if ($("sourceSheet") && $("sourceSheet").open) $("sourceSheet").close();
  if ($("storyDirectory") && $("storyDirectory").open) $("storyDirectory").close();
  if (typeof cancelTabGesture === "function") cancelTabGesture();
  if (typeof setPureScenery === "function") setPureScenery(false);
  if (typeof setFocusWriter === "function") setFocusWriter(false);
  if (typeof setOfflineMode === "function") setOfflineMode(false);
  if (typeof showPrivacyCurtain === "function") showPrivacyCurtain(false);
  if (typeof closeAppearanceDialog === "function") closeAppearanceDialog();
  if (typeof closeCardActionSheet === "function") closeCardActionSheet();
  if (typeof resetAlmanacSession === "function") resetAlmanacSession();
  else if (typeof closeAlmanacDeck === "function") closeAlmanacDeck(true);
  if (_chatSidebarOpen) setChatSidebarOpen(false);
  _authenticated = false;
  if (typeof showJournalView === "function") showJournalView();
  if (typeof closeAppMenu === "function") closeAppMenu();
  _sessionGeneration++;
  setReadingMode(false);
  _editingEntry = null;
  clearTimelineFilter();
  clearBootCache();
  var clearing = typeof clearOfflineVault === "function" ? clearOfflineVault() : Promise.resolve();
  $("app").hidden = true;
  $("navTabs").hidden = true;
  $("loginPane").hidden = false;
  return clearing;
}
function showApp() {
  $("launch").hidden = true;
  _authenticated = true;
  $("loginErr").hidden = true;
  $("loginPane").hidden = true;
  $("app").hidden = false;
  $("navTabs").hidden = false;
  if (typeof syncWriterChrome === "function") syncWriterChrome();
  if (typeof updateNavIndicator === "function") setTimeout(function () { updateNavIndicator(true); }, 0);
}
$("btnLogin").onclick = function () {
  $("btnLogin").disabled = true;
  api("POST", "/api/login", { password: $("pwd").value }).then(function () {
    $("pwd").value = "";
    return refreshAll();
  }).catch(function (e) {
    var err = $("loginErr");
    err.textContent = e.message === "未登录" ? "密码不对" : e.message;
    err.hidden = false;
  }).finally(function () { $("btnLogin").disabled = false; });
};
$("pwd").addEventListener("keydown", function (e) {
  if (e.key === "Enter") $("btnLogin").click();
});
$("btnLogout").onclick = function () {
  if (typeof _offlineOutbox !== "undefined" && _offlineOutbox.length &&
      !confirm("还有 " + _offlineOutbox.length + " 篇待同步。退出后原文会保留在这台设备，重新登录后可以继续同步。确定退出吗？")) return;
  clearLastAsk();
  var clearing = showLogin();
  Promise.all([clearing, api("POST", "/api/logout")]).then(function () { location.reload(); })
    .catch(function () { $("loginErr").textContent = "退出请求未完成，请检查网络。"; $("loginErr").hidden = false; });
};

var SCENERY_LIST = [
  { file: "huangshan", name: "黄山", author: "Chi King", license: "CC BY 2.0", source: "Huangshan_pic_4.jpg", topTone: "mid", tone: "dark", cat: "mountain" },
  { file: "zhangjiajie", name: "张家界", author: "Raki_Man", license: "CC BY 3.0", source: "Zhangjiajie_landscape_-_panoramio.jpg", topTone: "bright", tone: "dark", cat: "mountain" },
  { file: "grand-teton", name: "大提顿国家公园", author: "The People's Internet", license: "CC0 1.0", source: "Grand_Teton_National_Park_Mountains.jpg", topTone: "bright", tone: "dark", cat: "snow" },
  { file: "paradise-valley", name: "天堂谷瀑布（1916）", author: "Mary Vaux Walcott", license: "National Geographic Image Collection", source: "Mary_Vaux_Walcott_-_A_stepped_waterfall_with_Mount_Temple_and_Mount_Hungabee.jpg", topTone: "bright", tone: "dark", cat: "snow" },
  { file: "li-river", name: "桂林漓江", author: "xiquinhosilva", license: "CC BY 2.0", source: "Guilin_Li_River.jpg", topTone: "dark", tone: "dark", cat: "lake" },
  { file: "five-flower-lake", name: "九寨沟五花海", author: "chensiyuan", license: "CC BY-SA 4.0", source: "1_jiuzhaigou_valley_national_park_wu_hua_hai.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "everest", name: "珠穆朗玛峰北坡", author: "Luca Galuzzi", license: "CC BY-SA 2.5", source: "Everest_North_Face_toward_Base_Camp_Tibet_Luca_Galuzzi_2006.jpg", topTone: "dark", tone: "dark", cat: "snow" },
  { file: "yosemite", name: "优胜美地山谷", author: "Ted Wakabayashi", license: "公有领域", source: "Tunnel_view,_Yosemite.jpg", topTone: "dark", tone: "dark", cat: "forest" },
  { file: "moraine-lake", name: "加拿大梦莲湖", author: "Mike Boehmer", license: "CC BY 2.0", source: "Moraine_Lake.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "dolomites", name: "多洛米蒂山脉", author: "BobTanGo", license: "CC BY 4.0", source: "The_Dolomites_from_Seceda.jpg", topTone: "bright", tone: "dark", cat: "mountain" },
  { file: "qinghai-lake", name: "青海湖", author: "Jonashtand", license: "CC BY-SA 4.0", source: "202606_Qinghai_Lake_01.jpg", topTone: "mid", tone: "light", cat: "lake" },
  { file: "zhangye-danxia", name: "张掖七彩丹霞", author: "Terry Wu", license: "CC BY-SA 2.0", source: "Colourful_mountains_of_the_Zhangye_National_Geopark.jpg", topTone: "mid", tone: "dark", cat: "mountain" },
  { file: "nam-tso", name: "西藏纳木错", author: "Ines Yeh", license: "CC BY 2.0", source: "Nam_Tso_Lake,_Tibet.jpg", topTone: "bright", tone: "dark", cat: "lake" },
  { file: "kirkjufell", name: "冰岛教会山", author: "Jakub Hałun", license: "CC BY 4.0", source: "Kirkjufell,_Iceland,_20240714_1631_0710.jpg", topTone: "bright", tone: "light", cat: "mountain" },
  { file: "bromo", name: "印尼布罗莫火山日出", author: "Thomas Fuhrmann", license: "CC BY-SA 4.0", source: "Gunung_Bromo_sunrise_-_Indonesia.jpg", topTone: "dark", tone: "dark", cat: "mountain" },
  { file: "cuernos", name: "智利百内角峰", author: "Diego Delso", license: "CC BY-SA 3.0", source: "Cuernos_del_Paine,_Parque_Nacional_Torres_del_Paine,_Chile1.jpg", topTone: "mid", tone: "dark", cat: "snow" },
  { file: "west-lake", name: "杭州西湖", author: "Jakub Hałun", license: "CC BY-SA 3.0", source: "20090524_Hangzhou_West_Lake_7531.jpg", topTone: "bright", tone: "light", cat: "lake" },
  { file: "erhai", name: "大理洱海", author: "Ngguls", license: "CC BY-SA 4.0", source: "20260223_Erhai_Park_in_Dali,_Yunnan.jpg", topTone: "bright", tone: "dark", cat: "lake" },
  { file: "tian-shan", name: "天山天池", author: "Tomskyhaha", license: "CC BY-SA 4.0", source: "A_tour_in_Tian_Mountain_Heavenly_Lake_Scenic_Area_20.jpg", topTone: "dark", tone: "dark", cat: "lake" },
  { file: "yading", name: "稻城亚丁雪山", author: "Toni Wöhrl & Sang Cai", license: "CC BY-SA 4.0", source: "Sacred_mountain_Xiannairi_Yading_Biosphere_Reserve.jpg", topTone: "dark", tone: "dark", cat: "snow" },
  { file: "mt-fuji", name: "河口湖富士山", author: "Midori", license: "CC BY 3.0", source: "Lake_Kawaguchiko_Sakura_Mount_Fuji_4.JPG", topTone: "mid", tone: "light", cat: "snow" },
  { file: "lake-louise", name: "加拿大露易丝湖", author: "Chensiyuan", license: "CC BY-SA 4.0", source: "1_lake_louise_pano_2019.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "matterhorn", name: "瑞士马特洪峰", author: "Jean Schmitt", license: "CC BY-SA 4.0", source: "Milky_way_over_the_Stellisee_and_view_of_the_Matterhorn.jpg", topTone: "dark", tone: "dark", cat: "snow" },
  { file: "milford-sound", name: "新西兰米尔福德峡湾", author: "Krzysztof Golik", license: "CC BY-SA 4.0", source: "Milford_Sound_in_Fiordland_National_Park_04.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "meili", name: "云南梅里雪山", author: "Xuhaoqing995", license: "CC BY-SA 4.0", source: "卡瓦格博_南坡_2016.10.18.jpg", topTone: "dark", tone: "dark", cat: "snow" },
  { file: "sayram", name: "新疆赛里木湖", author: "CatOnMars", license: "CC BY 4.0", source: "DJI_-_Lake_Sayram_-_Lake_&_Island_Drone_View.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "changbai", name: "长白山天池", author: "Acasis", license: "CC BY-SA 3.0", source: "Changbai-Gebirge.jpg", topTone: "bright", tone: "light", cat: "lake" },
  { file: "lofoten", name: "挪威罗弗敦群岛", author: "Simo Räsänen", license: "CC BY-SA 3.0", source: "Boat_dock_in_Reine,_Lofoten,_Norway,_2015_September.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "grand-canyon", name: "美国大峡谷", author: "Dietmar Rabich", license: "CC BY-SA 4.0", source: "Grand_Canyon_(Arizona,_USA),_South_Rim_nahe_Tusayan_--_2012_--_6040.jpg", topTone: "mid", tone: "dark", cat: "forest" },
  { file: "skye", name: "苏格兰天空岛", author: "Clem_nat", license: "CC BY-SA 4.0", source: "Old_Man_Of_Storr.jpg", topTone: "bright", tone: "light", cat: "mountain" },
  { file: "hallstatt", name: "奥地利哈尔施塔特湖", author: "chensiyuan", license: "CC BY-SA 4.0", source: "1_hallstatt_austria.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "aurora", name: "挪威极光", author: "Francesco Russo", license: "CC BY 3.0", source: "Aurora_(140959963).jpeg", topTone: "dark", tone: "dark", cat: "mountain" },
  { file: "lugu-lake", name: "云南泸沽湖", author: "Rod Waddington", license: "CC BY-SA 2.0", source: "Lake_Lugu,_Yunnan_-_44579786302.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "siguniang", name: "四川四姑娘山", author: "Johannes Böckh", license: "CC BY-SA 3.0", source: "Mount_Siguniang_2.jpg", topTone: "mid", tone: "dark", cat: "snow" },
  { file: "lake-bled", name: "斯洛文尼亚布莱德湖", author: "Krzysztof Golik", license: "CC BY-SA 4.0", source: "Bled_Castle_(1).jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "lauterbrunnen", name: "瑞士劳特布龙嫩雪谷", author: "Keith Halstead", license: "CC BY-SA 3.0", source: "Lauterbrunnen-valley.jpg", topTone: "mid", tone: "light", cat: "snow" },
  { file: "plitvice", name: "克罗地亚十六湖瀑布", author: "Tesla Delacroix", license: "CC BY-SA 4.0", source: "Plitvice_Lakes1.jpg", topTone: "dark", tone: "dark", cat: "forest" },
  { file: "geiranger", name: "挪威盖朗厄尔峡湾", author: "Diego Delso", license: "CC BY-SA 4.0", source: "Fiordo_de_Geiranger_desde_Flydalsjuvet,_Noruega,_2019-09-07,_DD_59.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "crater-lake", name: "美国火山口湖", author: "John Manard", license: "CC BY-SA 2.0", source: "Crater_Lake_National_Park_(2023).jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "machu-picchu", name: "秘鲁马丘比丘", author: "Draceane", license: "CC BY-SA 4.0", source: "Machu_Picchu,_2023_(012).jpg", topTone: "mid", tone: "dark", cat: "forest" },
  { file: "monument-valley", name: "美国纪念碑谷", author: "King of Hearts", license: "CC BY-SA 4.0", source: "Forrest_Gump_Point_Monument_Valley_November_2018_001.jpg", topTone: "bright", tone: "dark", cat: "forest" },
  { file: "wugong-mountain", name: "江西武功山云海", author: "Leeinm", license: "CC BY 4.0", source: "武功山的云海.jpg", topTone: "mid", tone: "dark", cat: "mountain" },
  { file: "arashiyama-bamboo", name: "京都岚山竹林", author: "Bjørn Christian Tørrissen", license: "CC BY-SA 4.0", source: "Arashiyama-Bamboo-Grove-Sunset.jpg", topTone: "mid", tone: "dark", cat: "forest" },
  { file: "kanas-lake", name: "新疆喀纳斯湖", author: "Muye Ma", license: "CC0", source: "Kanas Lake, Altay, China (Unsplash).jpg", topTone: "dark", tone: "dark", cat: "lake" },
  { file: "patagonia-fitzroy", name: "巴塔哥尼亚菲茨罗伊峰", author: "Masa Sakano", license: "CC BY-SA 2.0", source: "Mount Fitz Roy at Sunset.jpg", topTone: "dark", tone: "dark", cat: "snow" },
  { file: "swiss-alps-ridge", name: "科西嘉红岩峰", author: "Myrabella", license: "CC BY-SA 3.0", source: "01 Calanche Piana.jpg", topTone: "mid", tone: "dark", cat: "mountain" },
  { file: "alpine-dawn-peak", name: "塔恩大峡谷", author: "Myrabella", license: "CC BY-SA 3.0", source: "01 Gorges du Tarn Roc des Hourtous.jpg", topTone: "bright", tone: "dark", cat: "mountain" },
  { file: "misty-pine-forest", name: "晨雾林间光影", author: "Jacek Halicki", license: "CC BY-SA 4.0", source: "2014 Park w Kłodzku.jpg", topTone: "dark", tone: "dark", cat: "forest" },
  { file: "autumn-woodland", name: "喀尔巴阡秋林云海", author: "Rbrechko", license: "CC BY-SA 4.0", source: "21-224-5054 NNP Synevyr RB 18.jpg", topTone: "bright", tone: "light", cat: "forest" },
  { file: "emerald-woods", name: "远山秋色红叶", author: "Ermell", license: "CC BY-SA 4.0", source: "Ansberg Blickrichtung Süden 120324.jpg", topTone: "mid", tone: "dark", cat: "forest" },
  { file: "mirror-alpine-lake", name: "瑞士锡尔斯雪山镜湖", author: "Hansueli Krapf", license: "CC BY-SA 3.0", source: "2011-08-01 10-31-42 Switzerland Segl-Maria.jpg", topTone: "mid", tone: "dark", cat: "lake" },
  { file: "twilight-lake", name: "晨雾静湖", author: "Jacek Halicki", license: "CC BY-SA 3.0", source: "2014 Paczków, staw.jpg", topTone: "bright", tone: "dark", cat: "lake" },
  { file: "waterfall-valley", name: "尼亚加拉冬日冰瀑", author: "The Cosmonaut", license: "CC BY-SA 2.5 ca", source: "American and Bridal Veil Falls winter.jpg", topTone: "mid", tone: "light", cat: "snow" },
  { file: "snowy-ridge", name: "阿拉斯加雪原极光", author: "USAF", license: "公有领域", source: "Aurora borealis over Eielson Air Force Base, Alaska.jpg", topTone: "mid", tone: "dark", cat: "snow" }
];

function setScenery() {
  if (typeof initSceneryEngine === "function") initSceneryEngine();
}

/* ---- 历史回顾 ---- */
function daysAgoFromToday(dateStr) {
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(dateStr || "");
  if (!m) return null;
  var now = new Date();
  var a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  var b = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  return Math.round((a - b) / 86400000);
}

// 回忆翻页仅在当前页面保留少量摘要。更新归档或切换会话后丢弃，避免重放旧摘要。
var _revisitPages = [];
var _revisitIndex = -1;
var _revisitLoad = 0;
function revisitBusy(busy) {
  $("revisitCard").setAttribute("aria-busy", String(busy));
  $("btnRevisitNext").disabled = busy;
  $("btnRevisitPrev").disabled = busy || _revisitIndex <= 0;
}
function renderRevisitCard(entry, another, previous) {
  if (!another) {
    ++_revisitLoad;
    _revisitPages = [];
    _revisitIndex = -1;
  }
  if (entry && entry.id !== previous) {
    _revisitPages.push({id:entry.id, date:entry.date, summary:entry.summary, excerpt:entry.excerpt});
    if (_revisitPages.length > 12) _revisitPages.shift();
    _revisitIndex = _revisitPages.length - 1;
  }
  showRevisitPage(entry, another && entry && entry.id !== previous ? 1 : 0);
  if (another && entry && entry.id === previous) toast("目前只有这一条可以回顾");
}
function showRevisitPage(entry, direction) {
  revisitBusy(false);
  $("revisitCard").hidden = !entry;
  if (!entry) {
    $("revisitDate").textContent = $("revisitExcerpt").textContent = $("revisitAgo").textContent = "";
    $("btnRevisitOpen").dataset.source = "";
    return;
  }
  var parts = splitJournalTitle(entry.excerpt);
  var excerpt = bodyForCopy(parts.body) || parts.title;
  $("revisitDate").textContent = entry.date;
  var ago = $("revisitAgo");
  if (ago) {
    var diff = daysAgoFromToday(entry.date);
    ago.textContent = diff === null ? "" : (diff > 0 ? " · " + diff + " 天前" : (diff === 0 ? " · 今天" : ""));
  }
  var summary = mdText(entry.summary).trim();
  $("revisitExcerpt").textContent = summary || (excerpt.length > 170 ? excerpt.slice(0, 170) + "…" : excerpt);
  $("btnRevisitOpen").dataset.source = entry.id;
  bindSourceLinks($("revisitCard"));
  var wrap = $("revisitBodyWrap");
  if (direction && wrap && !wrap.hidden && wrap.animate && !prefersReducedMotion()) {
    wrap.animate([{opacity:.35, transform:"translateX(" + direction * 20 + "px)"},
      {opacity:1, transform:"translateX(0)"}], {duration:245, easing:"cubic-bezier(.2,.8,.25,1)"});
  }
  try { sessionStorage.setItem("sg_revisit_last", String(entry.id)); } catch (e) {}
}

function loadRevisit(another, direction) {
  var next = $("btnRevisitNext");
  if (next.disabled || (another && $("revisitBodyWrap").hidden)) return;
  var step = direction === -1 ? -1 : 1;
  if (another && _revisitPages[_revisitIndex + step]) {
    _revisitIndex += step;
    showRevisitPage(_revisitPages[_revisitIndex], step);
    return;
  }
  if (step < 0) return;
  var ticket = ++_revisitLoad;
  revisitBusy(true);
  var previous = Number($("btnRevisitOpen").dataset.source) || 0;
  return api("GET", "/api/memory-revisit?previous=" + previous + "&another=" + Boolean(another)).then(function (entry) {
    if (ticket !== _revisitLoad || (another && $("revisitBodyWrap").hidden)) return;
    renderRevisitCard(entry, another, previous);
  }).catch(function () {
    if (ticket === _revisitLoad && !$("revisitCard").hidden) toast("暂时无法加载历史回顾");
  }).finally(function () { if (ticket === _revisitLoad) revisitBusy(false); });
}
$("btnRevisitPrev").onclick = function () { loadRevisit(true, -1); };
$("btnRevisitNext").onclick = function () { loadRevisit(true); };
$("revisitExcerpt").onclick = function () { $("btnRevisitOpen").click(); };

// 清理旧版保存在本机的私人快照。启动只使用服务端确认登录后的聚合响应。
function clearBootCache() {
  try { localStorage.removeItem("sg_boot_cache"); } catch (e) {}
}

/* ---- 刷新（单次 bootstrap 聚合） ---- */
function applyBootstrap(data, reqLimit) {
  if (!data || typeof data !== "object") return;
  if (Array.isArray(data.jobs)) renderJobs(data.jobs);
  if (Array.isArray(data.entries)) {
    _entryListGeneration++;
    state.entries = data.entries;
    state.entriesLoadedCount = state.entries.length;
    state.hasMoreEntries = typeof data.hasMoreEntries === "boolean"
      ? data.hasMoreEntries
      : (state.entries.length >= (reqLimit || state.entriesPageSize || 60));
  }
  if (Array.isArray(data.pending)) state.pending = data.pending;
  if (data.profile) state.profile = data.profile;
  if (Array.isArray(data.events)) state.events = data.events;
  if (data.moods && data.moods.byDate) {
    Object.keys(data.moods.byDate).forEach(function (k) { state.moods[k] = data.moods.byDate[k]; });
  }
  if (data.calendar && (!state.calMonth || state.calMonth === data.calendar.month)) {
    state.calMonth = data.calendar.month || state.calMonth || todayKey().slice(0, 7);
    state.calEntryCounts = data.calendar.entryCounts || {};
    var cm = data.calendar.moods || {};
    Object.keys(cm).forEach(function (k) { state.moods[k] = cm[k]; });
  }
  if (data.abstinence) state.abstinence = data.abstinence;
  if (Array.isArray(data.quickNotes)) state.quickNotes = data.quickNotes;
  if (Array.isArray(data.highlights)) state.highlights = data.highlights;
  if (Array.isArray(data.futureLetters)) state.futureLetters = data.futureLetters;
  if (Array.isArray(data.chapters)) state.chapters = data.chapters;
  if (data.parallelMoments) state.parallelMoments = data.parallelMoments;
  if (data.almanac) state.almanac = data.almanac;
  if (Array.isArray(data.chats)) {
    _chatThreads = data.chats;
    renderChatThreadSelect();
  }
  if (data.revisit !== undefined) renderRevisitCard(data.revisit, false, 0);

  // 一次性渲染各视图，消除多次重复重排
  renderLog();
  renderCalendar();
  renderPending();
  renderProfile();
  renderEvents();
  renderAbstinence();
  if (typeof renderQuickNotes === "function") renderQuickNotes();
  if (typeof renderHighlights === "function") renderHighlights();
  if (typeof renderParallelMoments === "function") renderParallelMoments();
  if (typeof renderFutureLettersUI === "function") renderFutureLettersUI();
  if (typeof renderAlmanacEntryPoints === "function") renderAlmanacEntryPoints();

  if (_scopeEntries && !_filterLoading) {
    loadTimelineScope(state.selectedDate ? "date" : "month", state.selectedDate || state.selectedMonth, true);
  }
  var generation = _entryListGeneration;
  var present = {};
  state.entries.forEach(function (e) { present[e.id] = true; });
  Object.keys(_pinnedEntryIds).filter(function (id) { return !present[id]; }).forEach(function (id) {
    api("GET", "/api/entries/" + encodeURIComponent(id)).then(function (entry) {
      if (generation !== _entryListGeneration || !_pinnedEntryIds[id]) return;
      if (!state.entries.some(function (e) { return e.id === entry.id; })) {
        state.entries.push(entry);
        renderLog();
      }
    }).catch(function () {
      if (generation === _entryListGeneration) delete _pinnedEntryIds[id];
    });
  });
}

function refreshAll(archive) {
  var pageSize = state.entriesPageSize || 60;
  var reqLimit = Math.min(500, Math.max(pageSize, state.entriesLoadedCount || pageSize));
  var targetMonth = state.calMonth || todayKey().slice(0, 7);
  var prevRev = 0;
  try { prevRev = Number(sessionStorage.getItem("sg_revisit_last")) || 0; } catch (e) {}
  var request = ++_bootstrapRequest;
  return api("GET", "/api/bootstrap?limit=" + reqLimit + "&month=" + encodeURIComponent(targetMonth) + "&previous_revisit=" + prevRev)
    .then(function (data) {
      if (request !== _bootstrapRequest) return;
      if (!data || !Array.isArray(data.entries)) throw new Error("启动数据不完整");
      // 在等待归档数据时，也可能已开始写下一篇或打开原文。
      if (archive && archive.type === "archive") {
        if (_archiveRefresh !== archive || !canRefreshArchive()) return;
        if (archive.follow && isWaitingForEntry(archive.selected) &&
            data.entries.some(function (entry) { return entry.id === archive.id; })) {
          _jumpToNew = archive.id;
          setArchiveNotice(null);
          toast("已归档");
        }
      }
      _archiveRefresh = null;
      if (typeof setOfflineMode === "function") setOfflineMode(false);
      applyBootstrap(data, reqLimit);
      if (typeof saveOfflineVault === "function") saveOfflineVault(data);
      if (!_authenticated) {
        recoverSession();
        restoreLastAsk();
        showApp();
        _sharedBeforeLogin.splice(0).forEach(window.__sgIncomingShare);
      }
      if (typeof loadOfflineOutbox === "function") {
        loadOfflineOutbox().then(function () {
          if (typeof flushOfflineOutbox === "function") flushOfflineOutbox(false);
        });
      }
    }).catch(function (err) {
      if (request !== _bootstrapRequest || err.message === "未登录") return;
      if (_authenticated) {
        if (typeof isLikelyNetworkError === "function" && isLikelyNetworkError(err) && typeof setOfflineMode === "function") {
          setOfflineMode(true);
          toast("当前离线，继续浏览本机缓存");
        } else {
          toast("刷新失败，请检查网络后重试。");
        }
        return;
      }
      if (typeof tryBootFromOfflineVault === "function" && typeof isLikelyNetworkError === "function" && isLikelyNetworkError(err)) {
        return tryBootFromOfflineVault().then(function (ok) {
          if (ok) return;
          showLogin();
          $("loginErr").hidden = false;
          $("loginErr").textContent = "连接暂时不可用，草稿保留。请稍后重试。";
        });
      }
      showLogin();
      $("loginErr").hidden = false;
      $("loginErr").textContent = "连接暂时不可用，草稿保留。请稍后重试。";
    });
}

function getTimelineAnchor() {
  var track = $("tlTrack");
  if (!track || typeof track.scrollLeft !== "number" || !_selectedEntryId || !track.querySelector) return null;
  var slot = track.querySelector('.tl-slot[data-eid="' + _selectedEntryId + '"]');
  if (!slot) return null;
  var slotPos = Math.max(0, (slot.offsetLeft || 0) - (track.offsetLeft || 0) - 4);
  return { eid: _selectedEntryId, delta: track.scrollLeft - slotPos };
}

function restoreTimelineAnchor(anchor) {
  var track = $("tlTrack");
  if (!track || !anchor || !track.querySelector) return;
  var slot = track.querySelector('.tl-slot[data-eid="' + anchor.eid + '"]');
  if (!slot) return;
  var slotPos = Math.max(0, (slot.offsetLeft || 0) - (track.offsetLeft || 0) - 4);
  _tlProgrammaticUntil = Date.now() + 180;
  track.scrollLeft = Math.max(0, slotPos + (anchor.delta || 0));
}

function loadMoreEntries() {
  if (state.selectedMonth || state.selectedDate || _editingEntry !== null) return;
  var generation = _entryListGeneration;
  var btn = $("btnLoadMoreEntries");
  if (btn && btn.disabled) return;
  if (btn) { btn.disabled = true; btn.textContent = "加载中…"; }
  var anchorEid = _selectedEntryId;
  var prevTrack = $("tlTrack");
  var savedScroll = prevTrack && typeof prevTrack.scrollLeft === "number" ? prevTrack.scrollLeft : null;
  var pageSize = state.entriesPageSize || 60;
  var offset = state.entriesLoadedCount || 0;
  return api("GET", "/api/entries?limit=" + pageSize + "&offset=" + offset).then(function (more) {
    if (generation !== _entryListGeneration || state.entriesLoadedCount !== offset) return;
    if (!Array.isArray(more)) throw new Error("加载更早日志失败");
    var list = more;
    var byId = {};
    state.entries.forEach(function (e) { byId[e.id] = true; });
    list.forEach(function (e) {
      if (!byId[e.id]) {
        state.entries.push(e);
        byId[e.id] = true;
      }
    });
    state.entriesLoadedCount = offset + list.length;
    state.hasMoreEntries = list.length >= pageSize;
    renderLog(anchorEid ? { preserveAnchor: { eid: anchorEid, delta: 0 } } : (savedScroll !== null ? { preserveScrollLeft: savedScroll } : {}));
    renderCalendar();
  }).catch(function (e) {
    if (btn) { btn.disabled = false; btn.textContent = "加载失败，点此重试"; }
    toast(e.message || "加载更早日志失败");
  });
}

/* ---- 页签 ---- */
function switchPane(name, fromNav) {
  var prevPane = document.body && document.body.dataset ? document.body.dataset.pane : "";
  if (prevPane && prevPane !== name && typeof rememberPaneScroll === "function") {
    rememberPaneScroll(prevPane);
  }
  if (typeof cancelTabGesture === "function") cancelTabGesture();
  if (_chatSidebarOpen && name !== "chat") setChatSidebarOpen(false);
  if (typeof setPureScenery === "function") setPureScenery(false);
  if (typeof setFocusWriter === "function") setFocusWriter(false);
  setReadingMode(false);
  // 底栏临时切走时保留分析请求、展开的原文和横向位置。显式跳到某篇日志才重置。
  if (!fromNav && typeof showJournalView === "function") showJournalView();
  if (typeof updateAppShell === "function") updateAppShell(name);
  if (name !== "record" && typeof pushBackSentinel === "function") pushBackSentinel();
  if (typeof sgHaptic === "function") sgHaptic(6);
  document.querySelectorAll("nav.tabs button").forEach(function (button) {
    var active = button.dataset.pane === name;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  if (typeof updateNavIndicator === "function") updateNavIndicator(false);
  ["record", "log", "chat", "mem", "profile"].forEach(function (id) {
    var pane = $("pane-" + id);
    if (pane) pane.hidden = id !== name;
  });
  if (name === "chat") {
    window.scrollTo(0, 0);
    restoreChatPosition();
  } else if (typeof restorePaneScroll === "function") {
    restorePaneScroll(name);
  } else {
    window.scrollTo(0, 0);
  }
  // 重触发切入动画(切 tab 时轻滑入,不是硬切)
  var p = $("pane-" + name);
  p.style.animation = "none";
  void p.offsetWidth;  // 强制回流以重启动画
  p.style.animation = "";
  if (name === "log" && typeof reflectionRequest !== "undefined" && reflectionRequest &&
      reflectionRequest.syncNav) reflectionRequest.syncNav();
  if (name === "log") alignVisibleTimeline();
  if (_archiveRefresh) {
    _archiveRefresh.follow = false;
    refreshArchiveWhenIdle();
  }
}
document.querySelectorAll("nav.tabs button").forEach(function (b) {
  b.onclick = function () {
    if (b.classList.contains("active")) {
      var behavior = prefersReducedMotion() ? "instant" : "smooth";
      if (b.dataset.pane === "chat") scrollChatToBottom();
      else window.scrollTo({ top: 0, behavior: behavior });
      return;
    }
    switchPane(b.dataset.pane, true);
  };
});

/* ---- 提交处理 ---- */
function greet() {
  var now = new Date();
  var wd = ["日", "一", "二", "三", "四", "五", "六"][now.getDay()];
  var h = now.getHours();
  var daySeed = now.getFullYear() * 366 + now.getMonth() * 31 + now.getDate();
  var lead;
  if (h < 5 || h >= 22) {
    var late = ["夜深了，慢慢说，我在听", "夜深了"];
    lead = late[daySeed % late.length];
  } else if (h < 9) {
    var early = ["早安，新的一天开始了", "早上好"];
    lead = early[daySeed % early.length];
  } else if (h < 12) {
    lead = "上午好";
  } else if (h < 14) {
    lead = "中午好";
  } else if (h < 18) {
    lead = "下午好";
  } else {
    var dusk = ["傍晚好，今天有什么值得留下的瞬间？", "晚上好"];
    lead = dusk[daySeed % dusk.length];
  }
  var greeting = lead.split("，");
  $("greet").innerHTML = greeting[0] + (greeting[1] ? '<span class="greet-extra">，' + greeting[1] + '</span>' : "") +
    " · <b>" + (now.getMonth() + 1) + "月" + now.getDate() + "日 星期" + wd + "</b>";
}
/* 任务轮询:提交与页面重开后的恢复共用。
   btn 传 null 表示后台恢复(不锁按钮)。
   全局只允许一个轮询器;轮询 21 分钟强制超时(服务端 20 分钟收割僵尸任务,
   前端兜底防止极端情况下无限轮询)。 */
var _poller = null;

// 整理结束只在仍停留于等待页时选中新篇。其他地方用书签提示，避免强制跳页或重建阅读器。
var _archiveRefresh = null;
function setArchiveNotice(id) {
  var notice = $("archiveNotice");
  if (!notice) return;
  notice.hidden = !id;
  var tab = document.querySelector('#navTabs [data-pane="log"]');
  if (tab) tab.setAttribute("aria-label", id ? "日志，有新整理好的日记" : "日志");
  if (tab && tab.classList.toggle) tab.classList.toggle("has-archive", !!id);
  notice.onclick = id ? function () { openEntryById(id); } : null;
  notice.dataset.entry = id ? String(id) : "";
}
function canRefreshArchive() {
  var pane = document.body.dataset && document.body.dataset.pane;
  return !_readingMode && _editingEntry === null && !_profileRevision &&
    !document.querySelector("dialog[open]") && pane !== "record" && pane !== "mem" &&
    !(typeof reflectionRequest !== "undefined" && reflectionRequest);
}
function isWaitingForEntry(selected) {
  return document.body.dataset && document.body.dataset.pane === "log" && _selectedEntryId === selected &&
    !state.selectedDate && !state.selectedMonth && !_filterLoading && $("searchCard").hidden &&
    $("calendarCard").hidden && (typeof _logDisplayMode === "undefined" || _logDisplayMode === "timeline") &&
    (typeof _timelineZoom === "undefined" || _timelineZoom === 1) && (window.scrollY || 0) < 60;
}
function refreshArchiveWhenIdle() {
  var archive = _archiveRefresh;
  if (!archive || archive.busy || !canRefreshArchive()) return;
  archive.busy = true;
  refreshAll(archive).finally(function () { archive.busy = false; });
}
function archiveReady(id, pending) {
  var follow = !!pending && pending.follow && isWaitingForEntry(pending.selected) && canRefreshArchive();
  _archiveRefresh = {type:"archive", id:id, selected:_selectedEntryId, follow:follow};
  setArchiveNotice(id);
  refreshArchiveWhenIdle();
}

/* 失败原文暂存(多任务叠加时拼接,不互相覆盖) */
function stashFailedRaw(raw) {
  try {
    var old = localStorage.getItem("sg_failed_raw");
    if (old && old !== raw) raw = old + "\n\n————\n\n" + raw;
    localStorage.setItem("sg_failed_raw", raw);
    return true;
  } catch (e) { return false; }
}

// 进度与时间轴分开维护，切换月份、浏览旧日记时不重建正文预览。
function clearJobProgress() {
  $("pendingEntry").hidden = true;
  $("procHint").hidden = true;
  $("procHint").textContent = DEFAULT_HINT;
  $("pendDraft").hidden = true;
  $("pendDraft").open = false;
  $("pendPreview").textContent = "";
  $("btnReconnectJob").hidden = true;
}

function showJobProgress(job, since, disconnected) {
  var phase = job.stage || "";
  var label = {embedding:"正在查找相关记忆", generating:"正在整理日记", saving:"正在归档"}[phase] || "等待整理";
  var sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
  var clock = sec < 60 ? sec + " 秒" : Math.floor(sec / 60) + " 分 " + (sec % 60) + " 秒";
  var title = disconnected ? "进度更新已暂停" : label;
  var card = $("pendingEntry");
  card.hidden = false;
  card.dataset.phase = disconnected ? "offline" : phase;
  if ($("pendStage").textContent !== title) $("pendStage").textContent = title;
  $("pendTime").textContent = disconnected ? "" : clock;
  var receipt = _pendingNew && ["/周总结","/月总结","/查看画像"].indexOf(_pendingNew.mode) >= 0 ? "请求已接收" : "原文已保存";
  $("pendHint").textContent = receipt + (disconnected ? "，可重新连接查看。" : "，可以先离开。");
  $("btnReconnectJob").hidden = !disconnected;
  $("procHint").hidden = false;
  $("procHint").textContent = receipt + " · " + title + (disconnected ? "，到日志页重连" : " · " + clock);
  if (job.preview && job.preview !== $("pendPreview").textContent) {
    var preview = $("pendPreview");
    var y = preview.scrollTop;
    preview.textContent = job.preview;
    $("pendCount").textContent = Array.from(job.preview).length + " 字 · 尚未归档";
    if ($("pendDraft").hidden) {
      $("pendDraft").hidden = false;
      $("pendDraft").open = true;
    }
    preview.scrollTop = y;
  }
}

function resumeJournalJob() {
  if (_poller || !_authenticated || $("pendingEntry").hidden || $("btnReconnectJob").hidden) return;
  var job = _pendingNew;
  if (!job || !job.id) return;
  pollJob(job.id, null);
}
$("btnReconnectJob").onclick = resumeJournalJob;
if (window.addEventListener) window.addEventListener("online", resumeJournalJob);
if (document.addEventListener) document.addEventListener("visibilitychange", function () {
  if (document.hidden || !_authenticated) return;
  if (_poller && _poller.check) _poller.check();
  else if (navigator.onLine !== false) resumeJournalJob();
});

function pollJob(jid, btn) {
  // 点「查看处理进度」时沿用当前任务，避免重置计时或遗失写作页的提交按钮。
  if (_poller && _poller.jid === jid && !btn) return;
  if (_poller) {
    btn = btn || _poller.submitBtn;
    // 覆盖旧轮询器前,先把旧任务的终态查一次:失败的原文暂存、完成的提示归档,
    // 不让被顶掉的任务静默消失(典型:启动续接的任务被新提交覆盖)
    var oldJid = _poller.jid;
    clearInterval(_poller.ival);
    _poller = null;
    api("GET", "/api/jobs/" + oldJid).then(function (j) {
      if (j.status === "done") { refreshAll(); toast("上一个任务已归档"); }
      else if (j.status === "failed" && j.raw) {
        stashFailedRaw(j.raw);
        toast("上一个任务处理失败,原文已暂存(清空输入框后刷新可找回)");
      }
    }).catch(function () {});
  }
  var t0 = Date.now();
  if (!_pendingNew || (_pendingNew.id && _pendingNew.id !== jid)) _pendingNew = {};
  var resuming = _pendingNew.id === jid;
  if (!resuming) clearJobProgress();
  _pendingNew.id = jid;
  var since = _pendingNew.t0 || t0;
  _pendingNew.t0 = since;
  try { localStorage.setItem("sg_job", JSON.stringify({id:jid, t:since, mode:_pendingNew.mode, date:_pendingNew.date})); } catch (e) {}
  showJobProgress({}, since, false);
  if (!_readingMode && !_tlVisibleEntries.length) renderLog();
  var errs = 0;  // 网络闪断容忍:连续 3 次失败才放弃
  var p = { jid: jid, ival: null, submitBtn:btn };
  function finish(job, errMsg) {
    clearInterval(p.ival);
    if (_poller === p) _poller = null;
    // job 为 null = 没拿到终态(网络断/登录过期/墙钟超时):保留 sg_job 供刷新后续接,
    // 原文还在服务端 jobs 表里,不能因为前端断连就当任务没了
    var known = !!job;
    var pending = _pendingNew;
    if (known) {
      _pendingNew = null;
      clearJobProgress();
    } else {
      showJobProgress({}, since, true);
    }
    if (!_readingMode && !_tlVisibleEntries.length) renderLog();
    if (known) {
      try {
        var j = JSON.parse(localStorage.getItem("sg_job") || "null");
        if (!j || j.id === jid) localStorage.removeItem("sg_job");
      } catch (e) {}
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = "提交并处理";
    }
    if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
    refreshJobs();
    if (job && job.status === "missing") {
      toast("任务记录已不存在(可能恢复过备份),无法续接");
    } else if (job && job.status === "done") {
      if (typeof markPendingMergedJots === "function") markPendingMergedJots(job.entryId);
      archiveReady(job.entryId, pending);
    } else {
      var raw = job ? job.raw : "";
      if (!known) {
        toast("进度暂时无法更新，原文已保存。可在日志页重连");
      } else if (raw) {
        if (!$("inRaw").value.trim()) {
          $("inRaw").value = raw;  // 处理失败时把口述原文找回来,不丢内容
          if (pending && pending.date) $("inDate").value = pending.date;
          if (pending && pending.mode !== undefined) $("inMode").value = pending.mode;
          updateModeHint();
          saveDraft();
          if (typeof resetWriterHistory === "function") resetWriterHistory();
          toast("处理失败,原文已恢复到输入框:" + (errMsg || "未知错误"));
        } else {
          // 输入框已有新内容,原文暂存,下次清空输入框打开页面时找回
          stashFailedRaw(raw);
          toast("处理失败,原文已暂存(清空输入框后刷新可找回):" + (errMsg || "未知错误"));
        }
      } else {
        toast(errMsg || job && job.error || "处理失败");
      }
    }
  }
  p.check = function () {
    if (p.busy || _poller !== p) return;
    p.busy = true;
    api("GET", "/api/jobs/" + jid).then(function (job) {
      if (_poller !== p) return;
      if (job.status === "queued" || job.status === "running") {
        // 手机休眠过久时先取终态，再判断是否暂停轮询。
        if (Date.now() - t0 > 21 * 60 * 1000) { finish(null); return; }
        errs = 0;
        showJobProgress(job, since, false);
        return;
      }
      if (job.status !== "done" && job.status !== "failed") throw new Error("进度暂不可用");
      finish(job, job.error);
    }).catch(function (e) {
      if (_poller !== p) return;
      if (++errs < 3 && e.message !== "未登录" && e.message.indexOf("不存在") < 0) return;
      // 404(任务不存在,如数据库重置后恢复备份)是确定终态,不能当"未知状态"保留续接
      finish(e.message.indexOf("不存在") >= 0 ? { status: "missing" } : null, e.message);
    }).finally(function () { p.busy = false; });
  };
  _poller = p;
  p.ival = setInterval(p.check, 1500);
  if (resuming) p.check();
}

/* 草稿自动保存:刷新/闪退不丢已输入的口述 */
function updateModeHint() {
  var mode = $("inMode").value;
  var hint = $("modeHint");
  var period = mode === "/周总结" || mode === "/月总结";
  hint.hidden = !period && mode !== "/查看画像";
  hint.textContent = period ? "可以留空直接提交，总结截止到所选日期。" : "可以留空直接查看画像。";
}
function saveDraft() {
  var status = $("draftStatus");
  var length = Array.from($("inRaw").value).length;
  try {
    localStorage.setItem("sg_draft", $("inRaw").value);
    localStorage.setItem("sg_draft_meta", JSON.stringify({mode: $("inMode").value, date: $("inDate").value}));
    if (status) status.textContent = length ? length + " 字 · 草稿已存本机" : "";
  } catch (e) {
    $("procHint").textContent = "浏览器无法保存草稿，请提交并确认原文已保存后再离开。";
    $("procHint").hidden = false;
    if (status) status.textContent = "本机未保存，请先复制文字";
  }
  if (typeof syncWriterChrome === "function") syncWriterChrome(length);
}
$("inRaw").addEventListener("input", saveDraft);
$("inMode").addEventListener("change", function () { updateModeHint(); saveDraft(); });
$("inDate").addEventListener("change", saveDraft);
function restoreDraft() {
  try {
    var d = localStorage.getItem("sg_draft");
    if (d && !$("inRaw").value.trim()) $("inRaw").value = d;
    var meta = JSON.parse(localStorage.getItem("sg_draft_meta") || "null");
    if (meta && d) { $("inMode").value = meta.mode || ""; $("inDate").value = meta.date || todayKey(); updateModeHint(); }
  } catch (e) {}
  if (typeof syncWriterChrome === "function") syncWriterChrome();
}

// 仅清理已确认接收的同一篇。等待响应期间，用户可能已在写下一篇。
function clearSubmittedDraft(payload) {
  if ($("inRaw").value !== payload.raw || $("inMode").value !== payload.mode ||
      ($("inDate").value || todayKey()) !== payload.date) return false;
  $("inRaw").value = "";
  $("inDate").value = todayKey();
  if (["/周总结", "/月总结", "/查看画像"].indexOf(payload.mode) >= 0) {
    $("inMode").value = "";
    if (typeof rememberLastMode === "function") rememberLastMode("");
    updateModeHint();
  }
  if (typeof resetWriterHistory === "function") resetWriterHistory();
  try { localStorage.removeItem("sg_draft_cursor"); } catch (e) {}
  saveDraft();
  return true;
}

$("btnProcess").onclick = function () {
  var raw = $("inRaw").value; // Preserve the exact original, including whitespace.
  var mode = $("inMode").value;
  if (!raw.trim() && ["/周总结", "/月总结", "/查看画像"].indexOf(mode) < 0) { toast("写下或口述一点内容再保存吧"); return; }
  if (!raw && !state.entries.length &&
      (mode === "/周总结" || mode === "/月总结" || mode === "/查看画像")) {
    toast("还没有归档日志,先记录几条再总结"); return;
  }
  var btn = $("btnProcess");
  if (typeof cancelWriterPaste === "function") cancelWriterPaste();
  var sentFromWriter = document.body.classList && document.body.classList.contains("writing-open");
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span>正在整理…';
  if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(true);
  $("procHint").hidden = false;
  $("procHint").textContent = "正在保存原文，请先别关闭页面…";
  var payload = {raw: raw, mode: mode, date: $("inDate").value || todayKey()};
  try {
    var previous = JSON.parse(localStorage.getItem("sg_submission") || "null");
    payload.request_id = previous && /^[a-zA-Z0-9_-]{16,80}$/.test(previous.request_id || "") &&
      previous.raw === raw && previous.mode === mode && previous.date === payload.date ? previous.request_id : newSubmissionId();
    if (previous && previous.raw && previous.raw !== raw) stashFailedRaw(previous.raw);
    localStorage.setItem("sg_submission", JSON.stringify(payload));
  } catch (e) { payload.request_id = newSubmissionId(); }
  saveDraft();
  function finishOfflineSave(saved) {
    if (!saved) {
      btn.disabled = false;
      btn.textContent = "提交并处理";
      if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
      $("procHint").hidden = false;
      $("procHint").textContent = "离线保存失败，原文仍在输入框。请复制备份或联网后重试。";
      toast("本机保存失败，请保留原文并联网重试");
      return;
    }
    clearSubmittedDraft(payload);
    try { localStorage.removeItem("sg_submission"); } catch (err) {}
    btn.disabled = false;
    btn.textContent = "提交并处理";
    if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
    $("procHint").hidden = false;
    $("procHint").textContent = "✓ 已保存到本机离线队列，联网后自动同步（可继续写下一篇）。";
    var wasWriting = document.body.classList && document.body.classList.contains("writing-open");
    if (wasWriting && typeof flashWriterSuccess === "function") flashWriterSuccess();
    if (typeof setOfflineMode === "function") setOfflineMode(true);
    if (typeof sgHaptic === "function") sgHaptic(14);
    toast("✓ 已存至本机，联网后自动上传并整理");
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false && typeof enqueueOfflineSubmission === "function") {
    enqueueOfflineSubmission(payload).then(finishOfflineSave);
    return;
  }
  api("POST", "/api/process", payload).then(function (r) {
    if (!r || !r.jobId || r.jobId !== payload.request_id) throw new Error("未确认接收，请保留原文并重试");
    clearSubmittedDraft(payload);
    try { localStorage.removeItem("sg_submission"); } catch (e) {}
    var pending = _pendingNew = { t0: Date.now(), mode:mode, date:payload.date };
    if (typeof sgHaptic === "function") sgHaptic(14);
    function goToProgress() {
      if (_pendingNew !== pending || $("inRaw").value ||
          (document.body.dataset && document.body.dataset.pane !== "record") ||
          (sentFromWriter && !document.body.classList.contains("writing-open")) ||
          document.querySelector("dialog[open]")) return;
      switchPane("log");
      window.scrollTo(0, 0);
      pending.selected = _selectedEntryId;
      pending.follow = true;
    }
    if (sentFromWriter && typeof flashWriterSuccess === "function") {
      flashWriterSuccess();
      setTimeout(goToProgress, prefersReducedMotion() ? 0 : 380);
    } else {
      if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
      goToProgress();
    }
    pollJob(r.jobId, btn);
    toast(typeof pickWarmSaveToast === "function" ? pickWarmSaveToast(mode) : "原文已保存，可以稍后回来查看");
    refreshJobs();
  }).catch(function (e) {
    if (typeof enqueueOfflineSubmission === "function" && typeof isLikelyNetworkError === "function" && isLikelyNetworkError(e)) {
      enqueueOfflineSubmission(payload).then(finishOfflineSave);
      return;
    }
    btn.disabled = false;
    btn.textContent = "提交并处理";
    if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
    $("procHint").hidden = false;
    $("procHint").textContent = "尚未确认接收，原文仍在输入框。重试同一内容不会重复归档。";
    toast(e.message);
  });
};

/* ---- 日志(横向可滑动时间轴 + 下方全宽安静阅读区) ---- */
var _selectedEntryId = null; // 当前选中的日志 id
var _jumpToNew = false;      // 刚归档的新日志:自动定位并选中
var _activeTab = {};         // 日志 id → 当前页签(整理/复盘/记忆/画像),重渲染不弹回
var _pendingNew = null;      // 本次跟踪的整理任务及其原始时间、归档定位方式
var _reprocessing = {};      // 日志 id → 正在重新分析的任务 id
var _tlScrollTimer = null;   // 滑动停稳防抖定时器
var _tlProgrammaticUntil = 0;// 程序滚动期间忽略回弹触发
var _tlVisibleEntries = [];  // 当前时间轴上按日期排好序的条目

function prefersReducedMotion() {
  if (typeof getAppearanceMotionTier === "function" && getAppearanceMotionTier() === "off") return true;
  return typeof window !== "undefined" && window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function todayKey() {
  var d = new Date();
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}

function fmtDate(d) {
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(d || "");
  if (!m) return d || "未注明日期";
  var wd = ["日", "一", "二", "三", "四", "五", "六"][new Date(+m[1], +m[2] - 1, +m[3]).getDay()];
  var s = +m[2] + "月" + +m[3] + "日 星期" + wd;
  if (+m[1] !== new Date().getFullYear()) s += " " + m[1];
  return s;
}

function fmtTimelineDate(d) {
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(d || "");
  if (!m) return d || "未注明日期";
  var s = +m[2] + "月" + +m[3] + "日";
  if (+m[1] !== new Date().getFullYear()) s = m[1] + "年" + s;
  return s;
}

function sortTimelineEntries(list) {
  return (list || []).slice().sort(function (a, b) {
    var da = (a && a.date ? String(a.date) : "").slice(0, 10);
    var db = (b && b.date ? String(b.date) : "").slice(0, 10);
    if (da !== db) return da < db ? 1 : -1;
    return (+(b && b.id) || 0) - (+(a && a.id) || 0);
  });
}

function timelineCardPreview(e) {
  var journal = splitJournalTitle(e.polished);
  var body = mdText(withoutJournalNotes(journal.body)).replace(/\s+/g, " ").trim();
  if (!body) body = mdText((!e.derivedStale && e.summary) || e.raw || "").replace(/\s+/g, " ").trim();
  var title = (journal.title || "").trim();
  if (title && body === title) body = "";
  return { title: title, excerpt: body || (title ? "" : "(无正文)") };
}

function entryTitle(e) {  // 兜底单行标题
  var p = timelineCardPreview(e);
  return p.title || p.excerpt || "(无正文)";
}

function editDraftKey(id) {
  return "sg_edit_draft:" + id;
}

function readEditDraft(id) {
  try {
    var draft = JSON.parse(localStorage.getItem(editDraftKey(id)) || "null");
    return draft && typeof draft.text === "string" ? draft : null;
  } catch (e) { return null; }
}

function clearEditDraft(id) {
  try {
    localStorage.removeItem(editDraftKey(id));
  } catch (e) { toast("本地编辑草稿未能清理，请检查浏览器存储。"); }
}

function entryForReader(id) {
  return _tlVisibleEntries.find(function (e) { return String(e.id) === String(id); }) ||
    state.entries.find(function (e) { return String(e.id) === String(id); });
}

// 月份/日期结果独立于分页列表，同步修改同一篇的所有副本。
function updateEntryCopies(id, changes) {
  [state.entries, _scopeEntries || []].forEach(function (list) {
    var index = list.findIndex(function (e) { return e.id === id; });
    if (index < 0) return;
    if (changes) Object.assign(list[index], changes);
    else list.splice(index, 1);
  });
}

function editArchiveEntry(entry, body) {
  if (_editingEntry !== null) return;
  _editingEntry = entry.id;
  _editorUnsaved = false;
  var hostCard = body && body.closest ? body.closest(".tl-reader") : $("tlReader");
  if (hostCard && hostCard.classList) hostCard.classList.add("is-editing");
  var original = entry.polished || "";
  var version = entry.contentVersion || 1;
  var draft = readEditDraft(entry.id);
  var conflict = draft && (draft.version !== version || draft.original !== original);
  body.innerHTML = (conflict
    ? '<div class="review-notice">归档正文已变化。请先对照当前正文，再决定是否用旧草稿继续编辑。' +
      '<details open><summary>当前归档正文</summary><div class="journal-text">' + esc(original) + '</div></details>' +
      '<button type="button" class="btn small ghost" data-rebase>用旧草稿继续编辑</button></div>'
    : "") +
    '<textarea rows="12" aria-label="编辑归档正文"></textarea>' +
    '<div class="row" style="margin-top:6px"><button type="button" class="btn small" data-esave="' + entry.id + '">保存</button>' +
    '<button type="button" class="btn small ghost" data-ecancel>取消</button>' +
    '<span class="hint" role="status" data-edit-status></span></div>';
  var input = body.querySelector("textarea");
  var save = body.querySelector("[data-esave]");
  var cancel = body.querySelector("[data-ecancel]");
  var status = body.querySelector("[data-edit-status]");
  input.value = draft ? draft.text : original;
  input.readOnly = save.disabled = !!conflict;
  status.textContent = draft ? "已恢复本机编辑草稿" : "只改整理稿，原始口述保留在下方。";

  function persist() {
    try {
      localStorage.setItem(editDraftKey(entry.id), JSON.stringify({
        version: version, original: original, text: input.value
      }));
      _editorUnsaved = false;
      status.textContent = "编辑草稿已保存在本机";
    } catch (e) {
      _editorUnsaved = true;
      status.textContent = "本机草稿保存失败，请先复制正文或保存到服务器。";
    }
  }
  input.addEventListener("input", persist);
  if (conflict) {
    body.querySelector("[data-rebase]").onclick = function () {
      this.disabled = true;
      input.readOnly = save.disabled = false;
      persist();
      input.focus();
    };
  }
  cancel.onclick = function () {
    if (_editorBusy) return;
    if ((draft || input.value !== original) && !confirm("放弃本次修改并清除这篇的编辑草稿？")) return;
    clearEditDraft(entry.id);
    _editingEntry = null;
    renderLog();
  };
  save.onclick = function () {
    if (_editorBusy || input.readOnly) return;
    var value = input.value.trim();
    if (!value) { toast("正文不能为空"); return; }
    _editorBusy = input.readOnly = cancel.disabled = save.disabled = true;
    api("PATCH", "/api/entries/" + entry.id, { polished: value, contentVersion: version }).then(function () {
      renderRevisitCard(null);
      clearEditDraft(entry.id);
      _editingEntry = null;
      updateEntryCopies(entry.id, { polished: value, contentVersion: version + 1, derivedStale: true });
      renderLog();
      refreshAll();
      toast("正文已更新");
    }).catch(function (error) {
      status.textContent = error.message + (_editorUnsaved ? "，请先复制正文。" : "，编辑草稿已保留。");
      input.readOnly = cancel.disabled = save.disabled = false;
    }).finally(function () { _editorBusy = false; });
  };
}

function buildReaderHtml(e, animate) {
  var tab = _readingMode ? "整理" : (_activeTab[e.id] || "整理");
  if (e.derivedStale) {
    tab = _activeTab[e.id] = "整理";
    e = { id: e.id, date: e.date, mode: e.mode, polished: e.polished, raw: e.raw, createdAt: e.createdAt, derivedStale: true };
  }
  var dateKey = (e.date || "").slice(0, 10);
  var mood = dateKey ? (state.moods[dateKey] || "") : "";
  var moodEmoji = mood ? (MOOD_EMOJI[mood] || "") : "";
  var journal = splitJournalTitle(e.polished);
  var visibleBody = withoutJournalNotes(journal.body);
  var isPeriodSummary = e.mode === "/月总结" || e.mode === "/周总结";
  var canFollowStory = !isPeriodSummary && e.mode !== "/查看画像";
  var hasAdvice = (e.advice || []).some(function (a) { return Boolean(adviceText(a)); });
  var hasRefs = !!(e.adviceRefs && e.adviceRefs.length);
  var hasResponse = Boolean(e.understanding || e.perspective || hasAdvice || hasRefs);
  var timeDist = typeof entryTimeDistanceText === "function" ? entryTimeDistanceText(dateKey || e.date) : "";
  var daysShort = typeof entryDaysShort === "function" ? entryDaysShort(dateKey || e.date) : "";

  var outlineSummary = (!e.derivedStale && e.summary) ? mdText(e.summary).trim() : "";
  if (!outlineSummary) {
    var plainBody = mdText(visibleBody || e.raw || "").replace(/\n{3,}/g, "\n\n").trim();
    outlineSummary = plainBody.length > 160 ? plainBody.slice(0, 160) + "…" : (plainBody || "(无正文)");
  }
  var outlineTags = [];
  if (e.derivedStale) outlineTags.push('<span class="chip">待重新分析</span>');
  else if (e.model === "import" && !e.understanding && !e.summary) outlineTags.push('<span class="chip">未生成 AI 分析</span>');
  else {
    if (e.understanding) outlineTags.push('<span class="chip acc">拾光已回应</span>');
    if (hasAdvice) outlineTags.push('<span class="chip">含建议</span>');
    if (e.perspective) outlineTags.push('<span class="chip">另一角度</span>');
  }

  var dm = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(dateKey || "");
  var ebookDay = fmtTimelineDate(dateKey || e.date);
  var wdStr = dm ? ("星期" + ["日", "一", "二", "三", "四", "五", "六"][new Date(+dm[1], +dm[2] - 1, +dm[3]).getDay()]) : "";
  var createdTime = (e.createdAt && String(e.createdAt).length >= 16) ? String(e.createdAt).slice(11, 16) : "";
  var ebookSubParts = [wdStr, createdTime, timeDist].filter(Boolean);

  var curIdx = _tlVisibleEntries.findIndex(function (x) { return x.id === e.id; });
  var newer = curIdx > 0 ? _tlVisibleEntries[curIdx - 1] : null;
  var earlier = curIdx >= 0 ? _tlVisibleEntries[curIdx + 1] : null;
  var jumps = [["start", "日记开头"]];
  if (e.understanding) jumps.push(["response", "理解与回应"]);
  if (e.perspective) jumps.push(["angle", "另一个角度"]);
  if (hasAdvice) jumps.push(["advice", "AI 建议"]);
  if (hasRefs) jumps.push(["history", "参考日志"]);
  if (e.raw) jumps.push(["raw", "原始口述"]);
  var canJump = jumps.length > 1;

  var card = '<article class="card tl-reader ecard' + (animate && !prefersReducedMotion() ? " switching" : "") + '" id="tlReader" data-eid="' + e.id + '">';

  // 1) 日志页下方精炼摘要/大纲预览卡（点卡片或点此卡放大进独立电子书阅读器）
  card += '<div class="tl-outline-card">' +
    '<div class="tl-outline-head">' +
      '<div class="tl-outline-meta">' +
        '<span class="tl-reader-date">' + esc(fmtDate(dateKey || e.date)) + '</span>' +
        (moodEmoji ? ' <span class="tl-mood" title="' + esc(mood) + '">' + esc(moodEmoji) + '</span>' : "") +
        (e.mode ? ' <span class="chip">' + esc(e.mode) + '</span>' : "") +
      '</div>' +
      (daysShort ? '<span class="tl-outline-distance">' + esc(daysShort) + '</span>' : "") +
    '</div>' +
    '<button type="button" class="tl-outline-trigger" data-open-reader="' + e.id + '">' +
      (journal.title ? '<h2 class="tl-outline-title">' + esc(journal.title) + '</h2>' : "") +
      '<p class="tl-outline-summary">' + esc(outlineSummary) + '</p>' +
    '</button>' +
    (outlineTags.length ? '<div class="tl-outline-tags">' + outlineTags.join("") + '</div>' : "") +
    '<div class="tl-outline-foot">' +
      '<button type="button" class="btn small tl-outline-read-btn" data-open-reader="' + e.id + '">展开阅读全文 →</button>' +
      (canFollowStory ? '<button type="button" class="btn ghost small" data-follow-story="' + e.id + '">后来呢 →</button>' : "") +
    '</div>' +
  '</div>';

  // 2) 独立全屏电子书阅读器视图
  card += '<div class="reader-full-shell">' +
    '<div class="reader-progress" id="readerProgress" aria-hidden="true"><div class="reader-progress-fill" id="readerProgressFill"></div></div>' +
    '<div class="reader-topbar">' +
      '<button type="button" class="reader-back-btn" id="btnReaderBack" aria-label="返回日志时间轴">‹ 日志</button>' +
      (canJump ? '<button type="button" class="reader-month-label" id="btnReaderIndex" aria-expanded="false" aria-controls="readerIndex">本篇目录<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg></button>' :
        '<span class="reader-month-label">' + esc(ebookDay) + '</span>') +
      '<div class="reader-top-actions">' +
        '<button type="button" class="reader-icon-btn" id="btnReaderPrefs" aria-expanded="false" aria-label="阅读排版设置" title="阅读设置">Aa</button>' +
        '<button type="button" class="reader-icon-btn" id="btnReaderMore" aria-expanded="false" aria-label="更多操作" title="更多操作">···</button>' +
      '</div>' +
    '</div>' +
    (canJump ? '<nav class="reader-popover" id="readerIndex" aria-label="本篇目录" hidden>' +
      jumps.map(function (item) {
        return '<button type="button" data-reader-jump="' + item[0] + '">' + item[1] + '</button>';
      }).join("") + '</nav>' : "") +
    '<div class="reader-popover" id="readerPrefsPanel" hidden>' +
      '<div class="rp-row"><span class="rp-label">字号</span><div class="rp-seg">' +
        '<button type="button" data-rp-key="size" data-rp-val="16">小</button>' +
        '<button type="button" data-rp-key="size" data-rp-val="18">标准</button>' +
        '<button type="button" data-rp-key="size" data-rp-val="20">大</button>' +
        '<button type="button" data-rp-key="size" data-rp-val="22">特大</button>' +
      '</div></div>' +
      '<div class="rp-row"><span class="rp-label">行间距</span><div class="rp-seg cols-3">' +
        '<button type="button" data-rp-key="lh" data-rp-val="1.75">紧凑</button>' +
        '<button type="button" data-rp-key="lh" data-rp-val="2">舒适</button>' +
        '<button type="button" data-rp-key="lh" data-rp-val="2.25">宽松</button>' +
      '</div></div>' +
      '<div class="rp-row"><span class="rp-label">字体</span><div class="rp-seg cols-3">' +
        '<button type="button" data-rp-key="font" data-rp-val="serif">宋体</button>' +
        '<button type="button" data-rp-key="font" data-rp-val="sans">黑体</button>' +
        '<button type="button" data-rp-key="font" data-rp-val="system">系统</button>' +
      '</div></div>' +
      '<div class="rp-row"><span class="rp-label">阅读底色</span><div class="rp-seg">' +
        '<button type="button" data-rp-key="theme" data-rp-val="auto">跟随</button>' +
        '<button type="button" data-rp-key="theme" data-rp-val="warm">暖白</button>' +
        '<button type="button" data-rp-key="theme" data-rp-val="pure">纯白</button>' +
        '<button type="button" data-rp-key="theme" data-rp-val="night">夜间</button>' +
      '</div></div>' +
    '</div>' +
    '<div class="reader-popover" id="readerMoreMenu" hidden><div class="reader-more-list">' +
      (journal.title ? '<button type="button" data-copy-title="' + e.id + '">复制标题</button>' : "") +
      (visibleBody ? '<button type="button" data-copy="' + e.id + '">复制正文与回应</button>' : "") +
      '<button type="button" data-edit="' + e.id + '">' + (readEditDraft(e.id) ? "恢复编辑草稿" : "编辑正文") + '</button>' +
      (!e.derivedStale ? '<button type="button" data-reader-tab="整理">查看正文与回应</button>' : "") +
      (!e.derivedStale ? '<button type="button" data-reader-tab="复盘">查看复盘提炼</button>' : "") +
      (!e.derivedStale ? '<button type="button" data-reader-tab="记忆">查看本次记忆</button>' : "") +
      (!e.derivedStale ? '<button type="button" data-reader-tab="画像">查看画像变化</button>' : "") +
      (e.raw ? '<button type="button" id="btnReaderOpenRaw">查看原始口述</button>' : "") +
      '<button type="button" data-change-cover="' + e.id + '">更换日记封面</button>' +
      '<button type="button" data-seal-letter="' + e.id + '">封存为写给未来的信</button>' +
      (e.derivedStale || (e.model === "import" && !e.understanding && !e.summary) ? '<button type="button" data-reprocess="' + e.id + '">重新生成 AI 分析</button>' : "") +
      '<button type="button" class="is-danger" data-del="' + e.id + '">删除这篇日记</button>' +
    '</div></div>' +
    '<div class="reader-copy-sheet" id="readerCopySheet" hidden>' +
      (visibleBody ? '<button type="button" class="btn small" data-copy="' + e.id + '">复制正文与回应</button>' : "") +
      (visibleBody ? '<button type="button" class="btn ghost small" id="btnReaderCopyPlain">仅复制纯正文</button>' : "") +
      '<button type="button" class="btn ghost small" id="btnReaderCopyCancel">取消</button>' +
    '</div>' +
    '<div class="reader-ebook-head">' +
      (typeof entryCoverSlug === "function"
        ? '<div class="reader-cover-banner" style="background-image:url(/scenery/' + esc(entryCoverSlug(e)) + '.webp)"><span>' + esc(typeof sceneryNameBySlug === "function" ? sceneryNameBySlug(entryCoverSlug(e)) : "") + '</span></div>'
        : "") +
      '<div class="reader-ebook-date-row">' +
        '<div><div class="reader-ebook-day">' + esc(ebookDay) + '</div>' +
        (ebookSubParts.length ? '<div class="reader-ebook-sub">' + esc(ebookSubParts.join(" · ")) + '</div>' : "") + '</div>' +
        (moodEmoji ? '<span class="reader-ebook-mood" title="' + esc(mood) + '">' + esc(moodEmoji) + '</span>' : "") +
      '</div>' +
      (journal.title ? '<h2 class="reader-ebook-title" title="长按复制标题">' + esc(journal.title) + '</h2>' : "") +
      '<div class="reader-quick-copy">' +
        (journal.title ? '<button type="button" data-copy-title="' + e.id + '">复制标题</button>' : "") +
        (visibleBody ? '<button type="button" data-copy="' + e.id + '">' +
          (e.understanding || e.perspective || hasAdvice ? "复制正文与回应" : "复制正文") + '</button>' : "") +
      '</div>' +
    '</div>';

  card += '<div class="tl-reader-head">' +
    '<div class="tl-reader-meta">' +
    '<span class="tl-reader-date">' + esc(fmtDate(dateKey || e.date)) + '</span>' +
    (moodEmoji ? ' <span class="tl-mood" title="' + esc(mood) + '">' + esc(moodEmoji) + '</span>' : "") +
    (e.mode ? ' <span class="chip">' + esc(e.mode) + '</span>' : "") +
    '</div>' +
    (journal.title ? '<h2 class="tl-reader-title">' + esc(journal.title) + '</h2>' : "") +
    '</div>';

  if (e.warning) card += '<div class="review-notice">' + esc(e.warning) + '</div>';
  if (e.derivedStale) {
    var repBusy = !!_reprocessing[e.id];
    card += '<div class="review-notice"><div>正文已修改。旧复盘、记忆和事件已隐藏，重新分析后可查看。</div>' +
      '<div class="row" style="margin-top:6px"><button type="button" class="btn small" data-reprocess="' + e.id + '"' +
      (repBusy ? ' disabled' : '') + '>' + (repBusy ? '正在按修订正文重新分析…' : '按修订正文重新分析') + '</button></div></div>';
  } else if (e.model === "import" && !e.understanding && !e.summary) {
    var impBusy = !!_reprocessing[e.id];
    card += '<div class="review-notice"><div>这篇日志为极速导入，尚未生成 AI 理解与复盘。</div>' +
      '<div class="row" style="margin-top:6px"><button type="button" class="btn small" data-reprocess="' + e.id + '"' +
      (impBusy ? ' disabled' : '') + '>' + (impBusy ? '正在生成 AI 理解…' : '生成 AI 理解与复盘') + '</button></div></div>';
  }
  if (!e.derivedStale) {
    card += '<div class="etabs">' +
      ["整理", "复盘", "记忆", "画像"].map(function (label) {
        return '<button type="button"' + (tab === label ? ' class="active"' : "") + ' data-et="' + label + '">' + label + '</button>';
      }).join("") + '</div>';
  }

  card += '<div class="ebody" data-eb="整理"' + (tab === "整理" ? "" : " hidden") + '>' +
    '<div class="row journal-actions">' +
    (journal.title ? '<button type="button" class="btn small ghost" data-copy-title="' + e.id + '">复制标题</button>' : "") +
    (visibleBody ? '<button type="button" class="btn small" data-copy="' + e.id + '">复制正文</button>' : "") +
    '<button type="button" class="btn small ghost" data-edit="' + e.id + '">' + (readEditDraft(e.id) ? "恢复编辑草稿" : "编辑正文") + '</button>' +
    (canFollowStory ? '<button type="button" class="btn small ghost" data-follow-story="' + e.id + '">后来呢</button>' : "") +
    '</div>' +
    '<div class="journal-text">' + (function () {
      var rawHtml = isPeriodSummary ? mdWithRefs(visibleBody || "(无正文)", e.adviceRefs) : md(visibleBody || "(无正文)");
      return typeof splitHtmlIntoSentences === "function" ? splitHtmlIntoSentences(rawHtml) : rawHtml;
    })() + '</div>';
  if (hasResponse) card += '<div class="journal-response">';
  if (e.understanding) card += '<h3 data-part="response">理解与回应</h3><div>' + mdWithRefs(e.understanding, e.adviceRefs) + '</div>';
  if (e.perspective) card += '<h3 data-part="angle">另一个值得考虑的角度 <span class="chip">推测</span></h3><div class="perspective-box">' + mdWithRefs(e.perspective, e.adviceRefs) + '</div>';
  if (hasAdvice) {
    card += '<h3 data-part="advice">AI 建议</h3><ul class="plain">';
    e.advice.forEach(function (a) {
      var advice = adviceText(a);
      if (!advice) return;
      var html = mdWithRefs(advice, e.adviceRefs).replace(/\n/g, "<br>")
        .replace(/(^|<br>)((?:观察|建议|目的)[:：])/g, '$1<b>$2</b>');
      card += '<li><div class="tx">' + html + '</div></li>';
    });
    card += "</ul>";
  }
  if (hasRefs) {
    card += '<div class="advice-refs" data-part="history"><span class="hint">参考历史日志</span><div class="row">' +
      e.adviceRefs.map(function (ref) {
        var label = (ref.date ? esc(ref.date) + " " : "") + "日志 #" + esc(ref.id);
        return '<button type="button" class="btn small ghost source-link" data-source="' + esc(ref.id) + '">' + label + "</button>";
      }).join("") + "</div></div>";
  }
  if (hasResponse) card += '</div>';
  card += '</div>';

  if (e.derivedStale) {
    return card + readerFooter(e, canFollowStory, newer, earlier);
  }

  card += '<div class="ebody" data-eb="复盘"' + (tab === "复盘" ? "" : " hidden") + '>';
  if (e.growth) card += '<div class="hint" style="margin-top:8px;color:var(--fg)">成长观察</div><div>' + md(e.growth) + "</div>";
  if (e.summary) card += '<div class="hint" style="margin-top:8px;color:var(--fg)">内容提炼</div><div>' + md(e.summary) + "</div>";
  if (e.takeaway) card += '<div class="takeaway">“' + esc(e.takeaway) + "”</div>";
  if (!e.growth && !e.summary && !e.takeaway) card += '<span class="hint">(本次无额外复盘内容)</span>';
  card += "</div>";

  card += '<div class="ebody" data-eb="记忆"' + (tab === "记忆" ? "" : " hidden") + '>';
  if (e.mempack && e.mempack.length) {
    card += '<ul class="plain">';
    e.mempack.forEach(function (m) { card += "<li>" + esc(typeof m === "string" ? m : m.text) + "</li>"; });
    card += "</ul>";
  } else card += '<span class="hint">(本次无记忆更新)</span>';
  card += "</div>";

  card += '<div class="ebody" data-eb="画像"' + (tab === "画像" ? "" : " hidden") + '>';
  if (e.profileDelta) card += esc(e.profileDelta) + (e.evi ? '<div><span class="chip acc">证据 ' + esc(e.evi) + "</span></div>" : "");
  else card += '<span class="hint">(本次画像不变)</span>';
  card += "</div>";

  if (e.events && e.events.length) {
    card += '<div class="hint" style="margin-top:10px">本次事件:</div><ul class="plain">';
    e.events.forEach(function (ev) {
      card += '<li><span class="chip">' + esc(ev.type) + '</span> <b>' + esc(ev.title) + "</b>" +
        (ev.description ? " — " + esc(ev.description) : "") + "</li>";
    });
    card += "</ul>";
  }
  return card + readerFooter(e, canFollowStory, newer, earlier);
}

function readerFooter(e, canFollowStory, newer, earlier) {
  function neighbor(item, prev) {
    if (!item) return "";
    var label = prev ? "较新" : "更早";
    var title = splitJournalTitle(item.polished).title || timelineCardPreview(item).excerpt;
    return '<button type="button" id="' + (prev ? "btnReaderPrev" : "btnReaderNext") + '">' +
      '<span>' + (prev ? "‹ " : "") + label + ' · ' + esc(fmtTimelineDate(item.date)) + (prev ? "" : " ›") + '</span>' +
      '<strong>' + esc(Array.from(title).slice(0, 44).join("")) + '</strong></button>';
  }
  var card = "";
  if (e.raw) card += '<details class="reader-raw-details" style="margin-top:14px"><summary>原始口述</summary><div class="reader-raw-text">' + esc(e.raw) + "</div></details>";
  card += '<div class="reader-bottom-nav">' +
    (canFollowStory ? '<button type="button" class="btn ghost small reader-later-btn" data-follow-story="' + e.id + '">后来呢 →</button>' : "") +
    '<div class="reader-prev-next">' + neighbor(newer, true) + neighbor(earlier, false) + '</div>' +
  '</div>';
  card += '<div class="row reader-footer-del" style="margin-top:10px"><button type="button" class="btn danger small" data-del="' + e.id + '">删除</button></div>';
  card += "</div></article>";
  return card;
}

function bindReaderEvents(root) {
  if (!root) return;
  root.querySelectorAll(".etabs button").forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      var card = b.closest(".ecard");
      _activeTab[+card.dataset.eid] = b.dataset.et;
      card.querySelectorAll(".etabs button").forEach(function (x) { x.classList.remove("active"); });
      b.classList.add("active");
      card.querySelectorAll(".ebody").forEach(function (x) { x.hidden = x.dataset.eb !== b.dataset.et; });
    };
  });
  bindSourceLinks(root);
  root.querySelectorAll("[data-copy], [data-copy-title]").forEach(function (b) {
    b.onclick = function () {
      if (typeof closeReaderPopups === "function") closeReaderPopups();
      var card = b.closest(".ecard");
      var e = entryForReader(card.dataset.eid);
      if (!e) return;
      var titleOnly = b.hasAttribute("data-copy-title");
      var text = titleOnly ? splitJournalTitle(e.polished).title : journalCopyText(e);
      if (!text) { toast("没有可复制的内容"); return; }
      copyText(text).then(function (ok) {
        toast(ok ? (titleOnly ? "标题已复制" : "正文已复制") : "复制失败，请长按文字手动复制");
      });
    };
  });
  root.querySelectorAll("[data-edit]").forEach(function (b) {
    b.onclick = function () {
      if (typeof closeReaderPopups === "function") closeReaderPopups();
      var card = b.closest(".ecard");
      var e = entryForReader(card.dataset.eid);
      if (e) editArchiveEntry(e, card.querySelector('.ebody[data-eb="整理"]'));
    };
  });
  root.querySelectorAll("[data-reprocess]").forEach(function (b) {
    b.onclick = function () {
      if (typeof closeReaderPopups === "function") closeReaderPopups();
      var eid = +b.dataset.reprocess;
      if (_reprocessing[eid] || _editingEntry !== null) return;
      b.disabled = true;
      b.textContent = "正在提交重新分析…";
      api("POST", "/api/entries/" + eid + "/reprocess").then(function (r) {
        _reprocessing[eid] = r.jobId;
        _selectedEntryId = eid;
        renderLog();
        pollReprocess(r.jobId, eid);
      }).catch(function (err) {
        delete _reprocessing[eid];
        renderLog();
        toast(err.message);
      });
    };
  });
  root.querySelectorAll("[data-del]").forEach(function (b) {
    b.onclick = function () {
      if (typeof closeReaderPopups === "function") closeReaderPopups();
      if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
      if (!confirm("删除这条日志和本机编辑草稿？已确认的记忆和待办会保留。")) return;
      var delId = +b.dataset.del;
      var idx = _tlVisibleEntries.findIndex(function (x) { return x.id === delId; });
      var nextEntry = _tlVisibleEntries[idx + 1] || _tlVisibleEntries[idx - 1] || null;
      api("DELETE", "/api/entries/" + delId).then(function () {
        renderRevisitCard(null);
        clearEditDraft(delId);
        delete _pinnedEntryIds[delId];
        updateEntryCopies(delId, null);
        var slotEl = document.querySelector('.tl-slot[data-eid="' + delId + '"]');
        var readerEl = $("tlReader");
        if (slotEl && slotEl.classList) slotEl.classList.add("is-removing");
        if (readerEl && readerEl.classList) readerEl.classList.add("is-removing");
        var finishDel = function () {
          if (_selectedEntryId === delId) _selectedEntryId = nextEntry ? nextEntry.id : null;
          if (!nextEntry) setReadingMode(false);
          renderLog();
          refreshAll();
          toast("已删除");
        };
        if (prefersReducedMotion()) finishDel();
        else setTimeout(finishDel, 200);
      }).catch(function (err) { toast(err.message); });
    };
  });
  var curCard = root.querySelector ? root.querySelector("#tlReader") : null;
  var curEntry = curCard && curCard.dataset ? entryForReader(curCard.dataset.eid) : null;
  if (curEntry && typeof bindStandaloneReaderUI === "function") {
    bindStandaloneReaderUI(root, curEntry);
  }
}

function scrollTimelineToEntry(eid, instant) {
  var track = $("tlTrack");
  if (!track || !track.querySelector) return;
  var slot = track.querySelector('.tl-slot[data-eid="' + eid + '"]');
  if (!slot) return;
  var targetLeft = Math.max(0, (slot.offsetLeft || 0) - (track.offsetLeft || 0) - 4);
  var smooth = !instant && !prefersReducedMotion();
  _tlProgrammaticUntil = Date.now() + (smooth ? 420 : 120);
  if (typeof track.scrollTo === "function") {
    track.scrollTo({ left: targetLeft, behavior: smooth ? "smooth" : "instant" });
  } else {
    track.scrollLeft = targetLeft;
  }
}

// 隐藏页签时浏览器返回的宽度和偏移量均为 0，重新可见后按实际选择定位。
function alignVisibleTimeline() {
  var track = $("tlTrack");
  if (!track || !track.clientWidth || !_selectedEntryId) return;
  clearTimeout(_tlScrollTimer);
  scrollTimelineToEntry(_selectedEntryId, true);
}

function selectTimelineEntry(eid, opts) {
  opts = opts || {};
  if (_editingEntry !== null && (_editingEntry !== eid || opts.forceReader)) {
    toast("请先保存或取消正在编辑的正文");
    return;
  }
  var idx = _tlVisibleEntries.findIndex(function (x) { return x.id === eid; });
  if (idx < 0) return;
  var entry = _tlVisibleEntries[idx];
  var changed = _selectedEntryId !== eid;
  var prevId = _selectedEntryId;
  _selectedEntryId = eid;

  if (changed && typeof syncMonthRail === "function") syncMonthRail(entry);
  var track = $("tlTrack");
  if (track && track.querySelectorAll) {
    track.querySelectorAll(".tl-slot[data-eid]").forEach(function (slot) {
      var active = String(slot.dataset.eid) === String(eid);
      if (slot.classList) {
        if (active) slot.classList.add("selected");
        else slot.classList.remove("selected");
      }
      var btn = slot.querySelector ? slot.querySelector(".tl-card") : null;
      if (btn && btn.setAttribute) {
        btn.tabIndex = active ? 0 : -1;
        btn.setAttribute("aria-selected", active ? "true" : "false");
        if (active) btn.setAttribute("aria-current", "true");
        else if (btn.removeAttribute) btn.removeAttribute("aria-current");
      }
    });
  }
  var counter = $("tlCounter");
  if (counter) counter.textContent = "第 " + (idx + 1) + " / " + _tlVisibleEntries.length + " 篇";
  var prevBtn = $("btnTlPrev");
  var nextBtn = $("btnTlNext");
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx >= _tlVisibleEntries.length - 1;
  if (opts.scroll) scrollTimelineToEntry(eid, !!opts.instant);

  var wrap = $("tlReaderWrap");
  if (wrap && (changed || opts.forceReader)) {
    if (_readingMode && typeof saveReaderScrollPos === "function" && changed) saveReaderScrollPos(prevId);
    wrap.innerHTML = buildReaderHtml(entry, opts.animate !== false);
    bindReaderEvents(wrap);
    if (_readingMode && typeof restoreReaderScrollPos === "function") restoreReaderScrollPos(entry.id);
    else if (_readingMode) $("logList").scrollTop = 0;
  }
}

function detectSettledTimelineEntry() {
  var track = $("tlTrack");
  if (!track || track.clientWidth === 0 || !track.querySelectorAll) return;
  var slots = track.querySelectorAll(".tl-slot[data-eid]");
  if (!slots || !slots.length) return;
  var scrollLeft = track.scrollLeft || 0;
  var baseLeft = (track.offsetLeft || 0) + 4;
  var bestEid = null;
  var bestDist = Infinity;
  slots.forEach(function (slot) {
    var pos = (slot.offsetLeft || 0) - baseLeft;
    var dist = Math.abs(pos - scrollLeft);
    if (dist < bestDist) {
      bestDist = dist;
      bestEid = +slot.dataset.eid;
    }
  });
  if (bestEid !== null && bestEid !== _selectedEntryId) {
    selectTimelineEntry(bestEid, { scroll: false, animate: true });
  }
}

function stepTimeline(direction) {
  var index = _tlVisibleEntries.findIndex(function (e) { return e.id === _selectedEntryId; });
  var entry = _tlVisibleEntries[index + direction];
  if (entry) selectTimelineEntry(entry.id, { scroll: true, animate: true });
}

function setReadingMode(enabled) {
  if (typeof cancelReaderFlipTimer === "function") cancelReaderFlipTimer();
  if (typeof cancelReaderGesture === "function") cancelReaderGesture();
  if (typeof cancelTabGesture === "function") cancelTabGesture();
  if (enabled === _readingMode) return;
  if (enabled && _editingEntry !== null) { toast("请先保存或取消正文编辑"); return; }
  _readingMode = enabled;
  var box = $("logList");
  var button = $("btnReading");
  var action = enabled ? "add" : "remove";
  box.classList[action]("is-reading");
  if (document.body.classList) document.body.classList[action]("reading-open");
  // 沉浸模式只读正文与回应，退出时保留之前选中的复盘、记忆或画像页签。
  var reader = $("tlReader");
  if (reader && reader.querySelectorAll) {
    var tab = enabled ? "整理" : (_activeTab[_selectedEntryId] || "整理");
    reader.querySelectorAll(".ebody").forEach(function (item) { item.hidden = item.dataset.eb !== tab; });
    reader.querySelectorAll(".etabs button").forEach(function (item) { item.classList.toggle("active", item.dataset.et === tab); });
  }
  if (button) {
    button.textContent = enabled ? "退出阅读" : "沉浸阅读";
    button.setAttribute("aria-pressed", String(enabled));
    if (enabled && button.focus) button.focus();
  }
  if (!enabled) {
    if (typeof closeReaderPopups === "function") closeReaderPopups();
    if (typeof setReaderChromeHidden === "function") setReaderChromeHidden(false);
    if (_archiveRefresh) setTimeout(refreshArchiveWhenIdle, 0);
  } else if (typeof applyReaderPrefs === "function") {
    applyReaderPrefs();
    if (typeof updateReaderProgressBar === "function") setTimeout(updateReaderProgressBar, 30);
  }
  box.scrollTop = 0;
  if (!enabled) scrollTimelineToEntry(_selectedEntryId, true);
  if (typeof syncAmbientMotionState === "function") syncAmbientMotionState();
}

function bindMonthTools() {
  var input = $("tlMonth");
  var jump = $("btnJumpMonth");
  var all = $("btnTimelineShowAll") || $("btnLogShowAll");
  if (all) all.onclick = function () { selectCalendarDate(""); };
  if (jump) jump.onclick = function () { selectTimelineMonth(input.value); };
  if (input) input.addEventListener("keydown", function (e) {
    if (e.key === "Enter") selectTimelineMonth(input.value);
  });
  if (_filterLoading) $("tlMonthStatus").textContent = "加载中…";
}

function bindTimelineTools() {
  bindMonthTools();
  var toggle = $("btnReading");
  if (toggle) toggle.onclick = function () {
    if (!_readingMode && typeof openReaderWithFlip === "function") openReaderWithFlip(_selectedEntryId, null);
    else setReadingMode(!_readingMode);
  };
}

if (document.addEventListener) {
  document.addEventListener("keydown", function (e) {
    if (!_readingMode || document.querySelector("dialog[open]")) return;
    if (e.key === "Escape") { window.__sgHandleBack(); return; }
    if (_editingEntry !== null || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      stepTimeline(e.key === "ArrowRight" ? 1 : -1);
    }
  });
}

function timelinePickerHtml(entry) {
  var activeYm = state.selectedMonth || state.selectedDate.slice(0, 7) ||
    (entry && entry.date || "").slice(0, 7) || state.calMonth || todayKey().slice(0, 7);
  if (typeof buildMonthRailHtml === "function") return buildMonthRailHtml(activeYm);
  return '<div class="row tl-month-tools">' +
    '<label for="tlMonth">跳到月份</label><input type="month" id="tlMonth" placeholder="YYYY-MM" value="' + esc(activeYm) + '">' +
    '<button type="button" id="btnJumpMonth" class="btn ghost small">查看</button>' +
    '<span class="hint" id="tlMonthStatus" role="status"></span></div>';
}

function renderLog(opts) {
  opts = opts || {};
  if (_editingEntry !== null) return;
  var box = $("logList");
  var prevAnchor = opts.preserveAnchor || getTimelineAnchor();
  var prevTrack = $("tlTrack");
  var prevScroll = prevTrack && typeof prevTrack.scrollLeft === "number" ? prevTrack.scrollLeft : null;
  var prevSelected = _selectedEntryId;

  var sourceEntries = state.entries || [];
  var period = state.selectedDate || state.selectedMonth;
  var filtered = period ? (_scopeEntries || sourceEntries).filter(function (e) {
    return (e.date || "").slice(0, period.length) === period;
  }) : sourceEntries;
  var canLoadMore = !period && state.hasMoreEntries;
  var visibleEntries = sortTimelineEntries(filtered);
  _tlVisibleEntries = visibleEntries;

  if (!visibleEntries.length && !_pendingNew) {
    _selectedEntryId = null;
    setReadingMode(false);
    box.innerHTML = timelinePickerHtml() + (period
      ? '<div class="card empty">' + (state.selectedDate ? "这一天" : "这个月") + '（' + esc(period) + '）没有日志记录。<br>' +
        '<button type="button" class="btn ghost small" id="btnLogShowAll" style="margin-top:10px">显示全部日志</button></div>'
      : '<div class="card empty">还没有归档的日志。<br>回「记录」页,说第一段吧。</div>');
    bindTimelineTools();
    if (typeof bindMonthRailEvents === "function") bindMonthRailEvents();
    return;
  }

  if (!visibleEntries.length) {
    setReadingMode(false);
    box.innerHTML = timelinePickerHtml();
    bindTimelineTools();
    if (typeof bindMonthRailEvents === "function") bindMonthRailEvents();
    return;
  }

  var scrollToSelected = !!opts.scrollToSelected;
  if (_jumpToNew && visibleEntries.length) {
    if (_jumpToNew === true) {
      _selectedEntryId = visibleEntries[0].id;
      _jumpToNew = false;
      scrollToSelected = true;
    } else {
      var ne = visibleEntries.filter(function (e) { return e.id === _jumpToNew; })[0];
      if (ne) {
        _selectedEntryId = ne.id;
        _jumpToNew = false;
        scrollToSelected = true;
      }
    }
  }
  var selIdx = visibleEntries.findIndex(function (e) { return e.id === _selectedEntryId; });
  if (selIdx < 0) {
    selIdx = 0;
    _selectedEntryId = visibleEntries[0].id;
  }
  var selectedEntry = visibleEntries[selIdx];

  var tlHead = '<div class="tl-bar">' +
    '<div class="tl-bar-left">' + (period ? '<strong>' + esc(state.selectedDate ? fmtDate(state.selectedDate) : state.selectedMonth) + '</strong>' : '') +
    ' <span class="hint" id="tlCounter">第 ' + (selIdx + 1) + ' / ' + visibleEntries.length + ' 篇</span></div>' +
    '<div class="tl-bar-right">' +
    (visibleEntries.length > 1
      ? '<div class="tl-nav">' +
          '<button type="button" class="btn ghost small tl-nav-btn" id="btnTlPrev" aria-label="上一篇（较新）"' + (selIdx <= 0 ? ' disabled' : '') + '>‹</button>' +
          '<button type="button" class="btn ghost small tl-nav-btn" id="btnTlNext" aria-label="下一篇（更早）"' + (selIdx >= visibleEntries.length - 1 ? ' disabled' : '') + '>›</button>' +
        '</div>'
      : '') +
    (period ? '<button type="button" class="btn ghost small" id="btnTimelineShowAll">显示全部</button>' : (visibleEntries.length > 1 ? '<span class="hint tl-swipe-hint">左右滑动翻阅</span>' : '')) +
    (typeof buildZoomScaleBarHtml === "function" ? buildZoomScaleBarHtml() : "") +
    '<button type="button" class="btn ghost small" id="btnReading" aria-pressed="' + _readingMode + '">' + (_readingMode ? "退出阅读" : "沉浸阅读") + '</button>' +
    '</div></div>';

  var cardsHtml = visibleEntries.map(function (e) {
    var active = e.id === selectedEntry.id;
    var dateKey = (e.date || "").slice(0, 10);
    var mood = dateKey ? (state.moods[dateKey] || "") : "";
    var moodEmoji = mood ? (MOOD_EMOJI[mood] || "") : "";
    var prev = timelineCardPreview(e);
    var coverSlug = typeof entryCoverSlug === "function" ? entryCoverSlug(e) : "";
    return '<div class="tl-slot' + (active ? " selected" : "") + '" data-eid="' + e.id + '" data-date="' + esc(dateKey) + '">' +
      '<div class="tl-axis">' +
        '<span class="tl-dot" aria-hidden="true"></span>' +
        '<span class="tl-date">' + esc(fmtTimelineDate(dateKey || e.date)) + '</span>' +
        (moodEmoji ? '<span class="tl-mood" title="' + esc(mood) + '">' + esc(moodEmoji) + '</span>' : "") +
        (e.mode ? '<span class="chip tl-mode">' + esc(e.mode) + '</span>' : "") +
      '</div>' +
      '<button type="button" class="tl-card" role="tab" tabindex="' + (active ? "0" : "-1") + '" aria-selected="' + (active ? "true" : "false") + '"' + (active ? ' aria-current="true"' : "") + ' data-tl-select="' + e.id + '">' +
        (coverSlug ? '<div class="tl-card-cover" style="background-image:url(/scenery/' + esc(coverSlug) + '.webp)" aria-hidden="true"></div>' : "") +
        (prev.title ? '<div class="tl-title">' + esc(prev.title) + '</div>' : "") +
        (prev.excerpt ? '<div class="tl-excerpt' + (prev.title ? "" : " tl-excerpt-only") + '">' + esc(prev.excerpt) + '</div>' : "") +
      '</button>' +
    '</div>';
  }).join("");

  if (canLoadMore) {
    cardsHtml += '<div class="tl-slot tl-more-slot">' +
      '<div class="tl-axis"><span class="tl-dot tl-dot-more" aria-hidden="true"></span><span class="tl-date">更早记录</span></div>' +
      '<button type="button" class="tl-card tl-more-card" id="btnLoadMoreEntries">加载更早日志</button>' +
    '</div>';
  }

  var unanalyzedImports = (state.entries || []).filter(function (e) {
    return e && e.model === "import" && !e.understanding && !e.summary;
  });
  var importBarHtml = unanalyzedImports.length
    ? '<div class="card import-analyze-bar"><div class="row" style="justify-content:space-between;align-items:center;gap:8px">' +
        '<span class="hint" style="margin:0">有 <b>' + unanalyzedImports.length + '</b> 篇极速导入日志尚未生成 AI 理解</span>' +
        '<button type="button" class="btn ghost small" id="btnAnalyzeImported">一键后台补齐</button>' +
      '</div></div>'
    : "";

  var isSingleCard = visibleEntries.length === 1 && !canLoadMore;
  var h = timelinePickerHtml(selectedEntry) + importBarHtml +
    '<div class="tl-shell">' + tlHead +
      '<div class="tl-track' + (isSingleCard ? " single" : "") + '" id="tlTrack" role="tablist" aria-label="日志时间轴">' + cardsHtml + '</div>' +
    '</div>' +
    '<div id="tlZoomView" hidden></div>' +
    '<div id="tlReaderWrap">' + buildReaderHtml(selectedEntry, !!opts.animateReader) + '</div>';

  box.innerHTML = h;

  var analyzeImpBtn = $("btnAnalyzeImported");
  if (analyzeImpBtn) {
    analyzeImpBtn.onclick = function () {
      analyzeImpBtn.disabled = true;
      analyzeImpBtn.textContent = "入队中…";
      api("POST", "/api/entries/analyze-imported").then(function (res) {
        refreshJobs();
        toast(res.queued ? ("已将 " + res.queued + " 篇导入日志加入后台补齐队列，可离开页面") : "暂无待补齐日志");
      }).catch(function (err) {
        toast("入队失败：" + (err.message || err));
      }).finally(function () {
        analyzeImpBtn.disabled = false;
        analyzeImpBtn.textContent = "一键后台补齐";
      });
    };
  }

  bindTimelineTools();
  if (typeof bindMonthRailEvents === "function") bindMonthRailEvents();
  if (typeof bindTimelinePinchZoom === "function") bindTimelinePinchZoom();
  box.querySelectorAll("[data-tl-zoom]").forEach(function (btn) {
    btn.onclick = function () {
      var cur = entryForReader(_selectedEntryId);
      if (typeof setTimelineZoom === "function") setTimelineZoom(+btn.dataset.tlZoom, cur ? String(cur.date || "").slice(0, 10) : todayKey());
    };
  });
  if (typeof _timelineZoom !== "undefined" && _timelineZoom > 1 && typeof renderZoomScaleOverlay === "function") {
    renderZoomScaleOverlay(selectedEntry ? String(selectedEntry.date || "").slice(0, 10) : todayKey());
  }
  var prevTlBtn = $("btnTlPrev");
  if (prevTlBtn) prevTlBtn.onclick = function () { stepTimeline(-1); };
  var nextTlBtn = $("btnTlNext");
  if (nextTlBtn) nextTlBtn.onclick = function () { stepTimeline(1); };
  var moreBtn = $("btnLoadMoreEntries");
  if (moreBtn) moreBtn.onclick = function () { loadMoreEntries(); };

  box.querySelectorAll("[data-tl-select]").forEach(function (btn) {
    btn.onclick = function () {
      var targetId = +btn.dataset.tlSelect;
      if (targetId === _selectedEntryId && !_readingMode && typeof openReaderWithFlip === "function") {
        openReaderWithFlip(targetId, btn);
        return;
      }
      selectTimelineEntry(targetId, { scroll: true, animate: true });
    };
  });

  var track = $("tlTrack");
  if (track && track.addEventListener) {
    function cancelProgrammatic() { _tlProgrammaticUntil = 0; }
    track.addEventListener("pointerdown", cancelProgrammatic, { passive: true });
    track.addEventListener("touchstart", cancelProgrammatic, { passive: true });
    track.addEventListener("wheel", cancelProgrammatic, { passive: true });
    track.addEventListener("scroll", function () {
      if (Date.now() < _tlProgrammaticUntil) return;
      clearTimeout(_tlScrollTimer);
      _tlScrollTimer = setTimeout(detectSettledTimelineEntry, 140);
    }, { passive: true });
    track.addEventListener("scrollend", function () {
      if (Date.now() < _tlProgrammaticUntil) return;
      clearTimeout(_tlScrollTimer);
      detectSettledTimelineEntry();
    });
    track.addEventListener("keydown", function (ev) {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      var curIdx = _tlVisibleEntries.findIndex(function (x) { return x.id === _selectedEntryId; });
      if (curIdx < 0) return;
      var nextIdx = ev.key === "ArrowRight" ? curIdx + 1 : curIdx - 1;
      if (nextIdx >= 0 && nextIdx < _tlVisibleEntries.length) {
        ev.preventDefault();
        selectTimelineEntry(_tlVisibleEntries[nextIdx].id, { scroll: true, animate: true });
        var active = track.querySelector('[aria-selected="true"]');
        if (active && active.focus) active.focus({preventScroll:true});
      }
    });
  }

  bindReaderEvents($("tlReaderWrap"));

  if (opts.preserveAnchor && track) {
    restoreTimelineAnchor(opts.preserveAnchor);
  } else if (typeof opts.preserveScrollLeft === "number" && track) {
    _tlProgrammaticUntil = Date.now() + 180;
    track.scrollLeft = opts.preserveScrollLeft;
  } else if (scrollToSelected) {
    scrollTimelineToEntry(_selectedEntryId, !opts.smoothScroll);
  } else if (prevAnchor && prevSelected === _selectedEntryId && track) {
    restoreTimelineAnchor(prevAnchor);
  } else if (prevScroll !== null && prevSelected === _selectedEntryId && track) {
    _tlProgrammaticUntil = Date.now() + 180;
    track.scrollLeft = prevScroll;
  }
}

if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("resize", function () {
    alignVisibleTimeline();
  });
}

/* ---- 待审核 ---- */
function renderBadge() {
  var btn = document.querySelector('nav.tabs button[data-pane="mem"]');
  var old = btn.querySelector(".dot");
  if (old) old.remove();
  if (state.pending.length) {
    var d = document.createElement("span");
    d.className = "dot";
    d.textContent = state.pending.length;
    btn.appendChild(d);
  }
}
function renderPending() {
  var box = $("pendList");
  renderBadge();
  if (!state.pending.length) {
    box.innerHTML = '<div class="empty" style="padding:16px 6px">没有待审核的记忆。</div>';
    return;
  }
  box.innerHTML = state.pending.map(function (p) {
    var h = '<div class="card pend" style="margin-bottom:10px;padding:12px 14px"><label class="fld">核对记忆（可修改）<textarea data-memory-text="' + p.id + '" rows="3">' + esc(p.text) + '</textarea></label>';
    if (p.src) h += '<button class="btn small ghost source-link" data-source="' + p.src + '">查看来源日志</button>';
    if (p.evi) h += '<span class="chip">来源证据:' + esc(p.evi) + "</span>";
    if (p.confidence !== null && p.confidence !== undefined) h += '<span class="chip">AI 置信度 ' + Math.round(p.confidence * 100) + "%</span>";
    if (p.note) h += '<span class="chip">' + esc(p.note) + "</span>";
    if (p.similarArchive && p.similarArchive.length) {
      h += '<div class="sim-box"><div class="hint" style="margin:0 0 4px">已有相近档案（直接「确认并入」会保留变化轨迹；若确属同一条可合并替代）：</div>';
      p.similarArchive.forEach(function (sim) {
        h += '<div class="sim-row"><div class="tx"><span class="chip acc">' + esc(sim.section) + '</span> ' + esc(sim.text) + '</div>' +
          '<button type="button" class="btn small ghost" data-merge="' + p.id + ':' + sim.id + '">合并替代此条</button></div>';
      });
      h += '</div>';
    }
    h += '<div class="row" style="margin-top:8px"><label class="hint" style="margin:0">归入</label><select data-pid="' + p.id + '">';
    SECTIONS.forEach(function (s) {
      h += '<option value="' + s + '"' + (s === p.cat ? " selected" : "") + ">" + s + "</option>";
    });
    h += "</select>";
    h += '<button class="btn small" data-ok="' + p.id + '">确认并入</button>' +
      '<button class="btn small ghost" data-skip="' + p.id + '">暂不收录</button></div></div>';
    return h;
  }).join("");
  box.querySelectorAll("[data-ok]").forEach(function (b) {
    b.onclick = function () {
      var pid = b.dataset.ok;
      var p = state.pending.filter(function (x) { return String(x.id) === pid; })[0];
      var sel = box.querySelector('select[data-pid="' + pid + '"]');
      var cat = sel ? sel.value : (p ? p.cat : "长期背景");
      var text = box.querySelector('[data-memory-text="' + pid + '"]').value.trim();
      if (!text) { toast("记忆内容不能为空"); return; }
      var prevPending = state.pending.slice();
      state.pending = state.pending.filter(function (x) { return String(x.id) !== pid; });
      renderPending();
      toast("已并入「" + cat + "」");
      api("POST", "/api/pending/" + pid + "/confirm", { cat: cat, text: text }).then(function () {
        refreshAll();
      }).catch(function (err) {
        state.pending = prevPending;
        renderPending();
        toast("并入失败，已恢复：" + err.message);
      });
    };
  });
  box.querySelectorAll("[data-merge]").forEach(function (b) {
    b.onclick = function () {
      var parts = b.dataset.merge.split(":");
      var pid = parts[0], aid = +parts[1];
      var sel = box.querySelector('select[data-pid="' + pid + '"]');
      var cat = sel ? sel.value : "长期背景";
      var text = box.querySelector('[data-memory-text="' + pid + '"]').value.trim();
      if (!text) { toast("记忆内容不能为空"); return; }
      var prevPending = state.pending.slice();
      state.pending = state.pending.filter(function (x) { return String(x.id) !== pid; });
      renderPending();
      toast("已合并更新档案记忆");
      api("POST", "/api/pending/" + pid + "/confirm", { cat: cat, text: text, merge_archive_id: aid }).then(function () {
        refreshAll();
      }).catch(function (err) {
        state.pending = prevPending;
        renderPending();
        toast("合并失败，已恢复：" + err.message);
      });
    };
  });
  box.querySelectorAll("[data-skip]").forEach(function (b) {
    b.onclick = function () {
      var pid = b.dataset.skip;
      var prevPending = state.pending.slice();
      state.pending = state.pending.filter(function (x) { return String(x.id) !== pid; });
      renderPending();
      toast("已跳过");
      api("POST", "/api/pending/" + pid + "/skip").then(function () {
        refreshAll();
      }).catch(function (err) {
        state.pending = prevPending;
        renderPending();
        toast("跳过失败，已恢复：" + err.message);
      });
    };
  });
  bindSourceLinks(box);
}

/* ---- 事件时间线 ---- */
var EV_LABEL = { research: "科研", study: "学习", life: "生活", decision: "决定", relation: "人际" };
function renderEvents() {
  var box = $("eventList");
  if (!state.events.length) {
    box.innerHTML = '<div class="empty" style="padding:14px 6px">还没有提取到事件。记录几条日志后,重要事件会出现在这里。</div>';
    return;
  }
  box.innerHTML = state.events.map(function (ev) {
    var stars = "★".repeat(Math.min(5, ev.importance || 1));
    var h = '<div class="todo"><div class="tx">' +
      '<span class="hint">' + esc(ev.date || "") + "</span> ";
    h += '<span class="chip">' + esc(EV_LABEL[ev.type] || ev.type) + "</span> <b>" + esc(ev.title) + "</b>";
    if (ev.importance >= 4) h += ' <span style="color:#c9962e;font-size:12px">' + stars + "</span>";
    if (ev.description) h += '<div class="hint" style="white-space:normal">' + esc(ev.description) + "</div>";
    h += "</div>";
    h += '<button class="btn small ghost" data-edel="' + ev.id + '">✕</button></div>';
    return h;
  }).join("");
  box.querySelectorAll("[data-edel]").forEach(function (b) {
    b.onclick = function () {
      api("DELETE", "/api/events/" + b.dataset.edel).then(function () { refreshAll(); })
        .catch(function (err) { toast(err.message); });
    };
  });
}

/* ---- 画像 ---- */
var _profileRevision = null;
var _profileSaving = false;

function profileChangeLabel(before, after) {
  var changes = [];
  if (before.status !== after.status) changes.push(after.status === "deprecated" ? "停用" : "恢复");
  if (before.section !== after.section) changes.push("调整分类");
  var added = (after.sources || []).some(function (id) { return !(before.sources || []).includes(id); });
  if (before.text !== after.text) changes.push(added ? "合并来源并修订" : "修订正文");
  else if (added) changes.push("增加来源");
  return changes.join("、") || "更新记录";
}

function profileSources(item, version) {
  var evidence = item.evidence || [];
  var ids = version.sources || (version === item ? evidence.map(function (e) { return e.id; }) : []);
  return ids.map(function (id) {
    var entry = evidence.find(function (e) { return e.id === id; });
    var label = entry ? (entry.date || "") + " " + (entry.title || "") : "日志 #" + id;
    return '<button type="button" class="btn small ghost source-link" data-source="' + esc(id) +
      '">' + esc(label.trim() || "日志 #" + id) + "</button>";
  }).join("");
}

function profileHistory(items, expanded) {
  var changed = items.filter(function (item) { return Array.isArray(item.revisions) && item.revisions.length; });
  changed.sort(function (a, b) { return (b.updated || "").localeCompare(a.updated || ""); });
  var h = '<details class="profile-history" data-profile-fold="history"' + (expanded.history ? " open" : "") +
    '><summary>画像变化 <span class="hint">' + changed.length + ' 条有历史</span></summary>';
  if (!changed.length) h += '<p class="hint">修订、合并或停用记忆后，可以在这里查看之前的版本。</p>';
  changed.forEach(function (item) {
    var key = "history-" + item.id;
    var versions = item.revisions.concat(item);
    var latest = profileChangeLabel(versions[versions.length - 2], item);
    h += '<details class="profile-history-item" data-profile-fold="' + esc(key) + '"' + (expanded[key] ? " open" : "") +
      '><summary><span class="profile-history-title">' + esc(item.text) + '</span>' +
      '<span class="hint">' + esc(item.section) + " · " + esc(latest) + '</span></summary>' +
      '<ol class="profile-versions">';
    for (var i = versions.length - 1; i >= 0; i--) {
      var version = versions[i];
      var current = version === item;
      var label = current ? "当前" : "过去";
      if (version.status === "deprecated") label += " · 已停用";
      if (current && item.reviewNeeded) label += " · 待核实";
      h += '<li' + (current ? ' class="current"' : '') + '><div class="profile-version-label">' + label +
        ' <span>' + esc(version.section || "") + '</span></div>' +
        '<p>' + esc(version.text || "") + '</p><div class="profile-version-dates">' +
        (version.updated ? '<span>更新 ' + esc(version.updated) + '</span>' : '') +
        (version.lastVerified ? '<span>核证 ' + esc(version.lastVerified) + '</span>' : '') +
        '</div><div class="profile-sources">' + profileSources(item, version) + '</div></li>';
      if (i > 0) h += '<li class="profile-change">' + esc(profileChangeLabel(versions[i - 1], version)) + '</li>';
    }
    h += '</ol></details>';
  });
  return h + '</details>';
}

function profileItem(item, expanded) {
  var id = esc(item.id);
  var inactive = item.status === "deprecated";
  var editing = _profileRevision && _profileRevision.id === item.id;
  var h = '<article class="profile-item' + (inactive ? ' inactive' : '') + '">';
  if (editing) {
    h += '<label class="fld" for="profileRevision">修订这条记忆</label>' +
      '<textarea id="profileRevision" rows="3">' + esc(item.text) + '</textarea>' +
      '<div class="row"><button class="btn small" data-profile-confirm>确认修订</button>' +
      '<button class="btn small ghost" data-profile-cancel>取消</button></div>';
  } else {
    h += '<p>' + esc(item.text) + '</p>';
  }
  if (!inactive && item.reviewNeeded) {
    h += '<div class="profile-review">来源正文已修改，请复核。待核实期间不供 AI 参考</div>';
  } else if (!inactive && item.inPrompt === false) {
    h += '<div class="hint">暂未注入（超出本节容量）</div>';
  }
  var sources = profileSources(item, item);
  var key = "sources-" + item.id;
  h += '<div class="profile-actions">';
  if (sources) {
    h += '<details data-profile-fold="' + esc(key) + '"' + (expanded[key] ? " open" : "") +
      '><summary>来源 ' + (item.sources || item.evidence || []).length + ' 篇</summary>' +
      '<div class="profile-sources">' + sources + '</div></details>';
  }
  if (item.lastVerified) {
    h += '<span class="hint">核证 ' + esc(item.lastVerified) + '</span>';
  }
  if (!editing) {
    if (inactive) {
      h += '<button data-aret="' + id + '">恢复</button>';
    } else {
      if (item.reviewNeeded) h += '<button data-averify="' + id + '">确认仍准确</button>';
      h += '<button data-profile-revise="' + id + '">修订</button><button data-adep="' + id + '">停用</button>';
    }
  }
  return h + '</div></article>';
}

function saveProfileChange(method, path, body, message) {
  if (_profileSaving) return;
  _profileSaving = true;
  var field = $("profileRevision");
  if (field) field.readOnly = true;
  $("btnProfileSave").disabled = true;
  api(method, path, body).then(function () {
    if (method === "PUT" && $("profileEdit").value === body.text) _profileDirty = false;
    _profileRevision = null;
    toast(message);
    return refreshAll();
  }).catch(function (err) {
    toast(err.message);
  }).finally(function () {
    _profileSaving = false;
    $("btnProfileSave").disabled = Boolean(_profileRevision);
    if (_profileRevision) field.readOnly = false;
  });
}

function renderProfile() {
  var view = $("profileView");
  // 后台刷新仍更新 state.profile，编辑中保留原输入框、焦点和光标。
  if (_profileRevision && view.querySelector("#profileRevision")) return;
  var p = state.profile;
  var secs = p.sections || {};
  var items = p.items || [];
  var stats = p.sectionStats || {};
  var expanded = {};
  view.querySelectorAll("details[data-profile-fold][open]").forEach(function (d) {
    expanded[d.dataset.profileFold] = true;
  });
  var n = p.updated ? ' <span class="hint">更新于 ' + esc(p.updated) + "</span>" : "";
  var h = "<h2>个人核心记忆档案" + n + "</h2>" + profileHistory(items, expanded);
  SECTIONS.forEach(function (s) {
    var st = stats[s];
    var secItems = items.filter(function (i) { return i.section === s; });
    var activeCount = st ? st.active : secItems.filter(function (i) { return i.status !== "deprecated"; }).length;
    var inPromptCount = st ? st.inPrompt : activeCount;
    var statTxt = activeCount
      ? ' <span class="hint">（共 ' + activeCount + " 条，" + (inPromptCount < activeCount ? inPromptCount + " 条供 AI 参考" : "全部供 AI 参考") + "）</span>"
      : "";
    h += '<div class="profile-block"><h3>' + s + statTxt + "</h3>";
    secItems.forEach(function (item) { h += profileItem(item, expanded); });
    if (!secItems.length) h += '<p class="hint">暂无记录</p>';
    h += "</div>";
  });
  if (!items.length) h += '<p class="hint">在「记忆」页确认待审核记忆后，档案会逐渐丰满起来。</p>';
  view.innerHTML = h;
  bindSourceLinks(view);
  view.querySelectorAll("[data-profile-revise], [data-averify], [data-adep], [data-aret]").forEach(function (b) {
    b.onclick = function () {
      if (_profileSaving) return;
      if (_profileRevision) { toast("请先确认或取消正在修订的记忆"); return; }
      if (_profileDirty) { toast("请先保存下方的批量编辑"); return; }
      var id = b.dataset.profileRevise || b.dataset.averify || b.dataset.adep || b.dataset.aret;
      var path = "/api/archive/" + id;
      if (b.dataset.profileRevise) {
        _profileRevision = items.find(function (item) { return String(item.id) === id; });
        renderProfile();
        $("profileRevision").focus();
      } else if (b.dataset.averify) {
        saveProfileChange("POST", path + "/verify", {}, "已核证");
      } else {
        var stop = Boolean(b.dataset.adep);
        if (stop && !confirm("停用这条记忆？它会从 AI 的档案里移除，但保留在历史中（可恢复）。")) return;
        saveProfileChange("POST", path + "/status", { status: stop ? "deprecated" : "active" }, stop ? "已停用" : "已恢复");
      }
    };
  });
  if (_profileRevision) {
    view.querySelector("[data-profile-cancel]").onclick = function () {
      if (_profileSaving) return;
      _profileRevision = null;
      renderProfile();
    };
    view.querySelector("[data-profile-confirm]").onclick = function () {
      var text = $("profileRevision").value.trim();
      if (!text) { toast("记忆内容不能为空"); return; }
      var current = state.profile.items.find(function (item) { return item.id === _profileRevision.id; });
      if (!current || current.updated !== _profileRevision.updated || current.text !== _profileRevision.text ||
          current.status !== _profileRevision.status || current.reviewNeeded !== _profileRevision.reviewNeeded) {
        toast("这条记忆已更新，请复制草稿后取消，核对最新版本");
        return;
      }
      saveProfileChange("POST", "/api/archive/" + current.id + "/verify", { text: text }, "已确认修订");
    };
  }
  $("profileEdit").readOnly = Boolean(_profileRevision);
  $("btnProfileSave").disabled = Boolean(_profileRevision || _profileSaving);
  if (!_profileDirty) $("profileEdit").value = SECTIONS.map(function (s) {
    return "## " + s + "\n" + ((secs[s] || []).join("\n") || "(暂无)");
  }).join("\n\n");
}
$("btnProfileSave").onclick = function () {
  if (_profileRevision) { toast("请先确认或取消正在修订的记忆"); return; }
  saveProfileChange("PUT", "/api/profile", { text: $("profileEdit").value }, "档案已保存");
};
$("profileEdit").addEventListener("input", function () { _profileDirty = true; });

/* ---- 导入 ---- */
$("btnImport").onclick = function () { $("fileImport").click(); };
$("fileImport").onchange = function (e) {
  var f = e.target.files[0];
  if (!f) return;
  var r = new FileReader();
  r.onload = function () {
    fetch("/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: r.result })
      .then(function (res) { return res.json().then(function (d) { return { ok: res.ok, d: d }; }); })
      .then(function (r2) {
        if (!r2.ok) throw new Error(r2.d.error || r2.d.detail || "导入失败");
        refreshAll();
        var msg = "已导入 " + r2.d.entries + " 条日志、" + r2.d.pending + " 条记忆、" + r2.d.todos + " 条待办";
        if (r2.d.moods) msg += "、" + r2.d.moods + " 条心情";
        if (r2.d.chapters) msg += "、" + r2.d.chapters + " 个人生章节";
        if (r2.d.abstinence) msg += "、" + r2.d.abstinence + " 条戒色记录";
        toast(msg);
      })
      .catch(function (err) { toast(err.message); });
  };
  r.readAsText(f);
};

/* ---- 启动 ---- */
function newSubmissionId() {
  var bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(function (n) { return ('0' + n.toString(16)).slice(-2); }).join('');
}

function openEntryById(eid) {
  if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
  var request = ++_timelineRequest;
  _filterLoading = false;
  var status = $("tlMonthStatus");
  if (status) status.textContent = "";
  return api("GET", "/api/entries/" + encodeURIComponent(eid)).then(function (entry) {
    if (request !== _timelineRequest || _editingEntry !== null) return;
    _pinnedEntryIds[entry.id] = true;
    var existing = state.entries.findIndex(function (e) { return e.id === entry.id; });
    if (existing < 0) state.entries.push(entry);
    else state.entries[existing] = entry;
    clearTimelineFilter();
    renderCalendar();
    _jumpToNew = false;
    _selectedEntryId = entry.id;
    _activeTab[entry.id] = "整理";
    if (typeof _timelineZoom !== "undefined") _timelineZoom = 1;
    switchPane("log");
    renderLog({ scrollToSelected: true, smoothScroll: true, animateReader: true });
    if ($("archiveNotice") && $("archiveNotice").dataset.entry === String(entry.id)) setArchiveNotice(null);
    var el = document.querySelector(".tl-shell") || document.querySelector('.ecard[data-eid="' + entry.id + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "start" });
  }).catch(function (e) { toast(e.message); });
}

function viewJournalSource(eid, point) {
  if (typeof window.previewJournalSource === "function") return window.previewJournalSource(eid, point);
  return openEntryById(eid);
}

function bindSourceLinks(box) {
  box.querySelectorAll("[data-source]").forEach(function (b) {
    b.onclick = function () { viewJournalSource(b.dataset.source); };
  });
}

function pollReprocess(jid, eid) {
  var t0 = Date.now();
  var errs = 0;
  var timer = setInterval(function () {
    if (Date.now() - t0 > 21 * 60 * 1000) {
      clearInterval(timer);
      delete _reprocessing[eid];
      renderLog();
      toast("重新分析超时，请稍后重试");
      return;
    }
    api("GET", "/api/jobs/" + encodeURIComponent(jid)).then(function (job) {
      if (job.status === "queued" || job.status === "running") {
        errs = 0;
        return;
      }
      clearInterval(timer);
      delete _reprocessing[eid];
      if (job.status === "done") {
        _selectedEntryId = eid;
        refreshAll();
        toast("已按修订正文重新分析");
      } else {
        renderLog();
        refreshJobs();
        toast(job.error || "重新分析失败");
      }
    }).catch(function (e) {
      if (++errs < 3 && e.message !== "未登录") return;
      clearInterval(timer);
      delete _reprocessing[eid];
      renderLog();
      toast(e.message || "重新分析中断");
    });
  }, 1500);
}

function renderJobs(jobs) {
  jobs = Array.isArray(jobs) ? jobs : [];
  var box = $('unfinishedBox');
  box.hidden = !jobs.length;
  var labels = {queued: '等待处理', running: '处理中', failed: '需要重新处理'};
  var failedCount = jobs.filter(function (j) { return j.status === 'failed'; }).length;
  box.innerHTML = '<div class="row" style="justify-content:space-between;align-items:center">' +
    '<h2 style="margin:0">未完成记录</h2>' +
    (failedCount >= 2 ? '<button type="button" class="btn small" id="btnRetryAllJobs">全部重试 (' + failedCount + ')</button>' : '') +
    '</div><p class="hint">以下原文已保存在服务器，换设备也能找回。</p>' + jobs.map(function (j) {
    var isReprocess = j.target_entry_id !== null && j.target_entry_id !== undefined;
    return '<details><summary>' + esc(j.date || j.created_at.slice(0,10)) + ' · ' + esc(labels[j.status]) +
      (isReprocess ? '（重新分析日志 #' + esc(j.target_entry_id) + '）' : '') + '</summary>' +
      '<div class="hint">' + esc(j.mode || '日常记录') + '</div><div class="recovery-raw">' + esc(j.raw || '（仅执行快捷指令）') + '</div>' +
      '<p class="hint">' + esc(j.error || '') + '</p><div class="row">' +
      (j.raw && !isReprocess ? '<button class="btn small ghost" data-restore-job="' + esc(j.id) + '">取回原文</button>' : '') +
      '<button class="btn small" data-retry-job="' + esc(j.id) + '" data-status="' + j.status + '">' +
      (j.status === 'failed' ? '重新处理' : '查看处理进度') + '</button>' +
      '<button class="btn small danger" data-delete-job="' + esc(j.id) + '">删除</button></div></details>';
  }).join('');
  var retryAllBtn = $('btnRetryAllJobs');
  if (retryAllBtn) {
    retryAllBtn.onclick = function () {
      retryAllBtn.disabled = true;
      retryAllBtn.textContent = '正在重新入队…';
      api('POST', '/api/jobs/retry-all').then(function (res) {
        refreshJobs();
        toast(res.retried ? ('已重新加入后台队列 ' + res.retried + ' 条，可离开页面等待') : '没有需要重试的任务');
      }).catch(function (e) {
        toast('全部重试失败：' + e.message);
      }).finally(function () {
        retryAllBtn.disabled = false;
      });
    };
  }
  box.querySelectorAll('[data-delete-job]').forEach(function (b) {
    b.onclick = function () {
      if (!confirm("删除这条未完成记录？服务端保存的原文会被删除，正在处理的结果也会丢弃。")) return;
      var jid = b.dataset.deleteJob;
      b.disabled = true;
      api("DELETE", "/api/jobs/" + encodeURIComponent(jid)).then(function () {
        if ((_poller && _poller.jid === jid) || (_pendingNew && _pendingNew.id === jid)) {
          if (_poller) clearInterval(_poller.ival);
          _poller = null;
          _pendingNew = null;
          clearJobProgress();
          $("btnProcess").disabled = false;
          $("btnProcess").textContent = "提交并处理";
          if (typeof syncWriterSubmitState === "function") syncWriterSubmitState(false);
          $("procHint").textContent = DEFAULT_HINT;
          renderLog();
        }
        try {
          var saved = JSON.parse(localStorage.getItem("sg_job") || "null");
          if (saved && saved.id === jid) localStorage.removeItem("sg_job");
        } catch (e) {}
        Object.keys(_reprocessing).forEach(function (eid) {
          if (_reprocessing[eid] === jid) {
            delete _reprocessing[eid];
            renderLog();
          }
        });
        toast("未完成记录已删除");
        refreshJobs();
      }).catch(function (e) { toast(e.message); b.disabled = false; refreshJobs(); });
    };
  });
  box.querySelectorAll('[data-restore-job]').forEach(function (b) {
    b.onclick = function () {
      var j = jobs.filter(function (x) { return x.id === b.dataset.restoreJob; })[0];
      var current = $('inRaw').value;
      var stash = current.trim() && current !== j.raw;
      if (stash && !stashFailedRaw(current)) {
        toast("本机无法暂存当前草稿，已保留现有文字");
        return;
      }
      $('inRaw').value = j.raw; $('inMode').value = j.mode || ''; $('inDate').value = j.date || todayKey(); updateModeHint();
      saveDraft();
      if (typeof resetWriterHistory === "function") resetWriterHistory();
      if (typeof setFocusWriter === "function") setFocusWriter(true);
      $('inRaw').focus();
      toast(stash ? '已取回原文，原有草稿已暂存' : '已取回原文');
    };
  });
  box.querySelectorAll('[data-retry-job]').forEach(function (b) {
    b.onclick = function () {
      b.disabled = true;
      var jobId = b.dataset.retryJob;
      var request = b.dataset.status === 'failed' ? api('POST', '/api/jobs/' + jobId + '/retry') : Promise.resolve({jobId: jobId});
      request.then(function (r) {
        var retried = jobs.filter(function (j) { return j.id === jobId; })[0];
        if (retried && retried.target_entry_id !== null && retried.target_entry_id !== undefined) {
          var teid = retried.target_entry_id;
          _reprocessing[teid] = r.jobId;
          _selectedEntryId = teid;
          switchPane('log');
          renderLog({ scrollToSelected: true });
          pollReprocess(r.jobId, teid);
          return;
        }
        if (retried && b.dataset.status === 'failed') clearSubmittedDraft({raw:retried.raw,mode:retried.mode || "",date:retried.date || todayKey()});
        if (!_pendingNew || _pendingNew.id !== r.jobId) {
          _pendingNew = {t0: Date.now(), mode:retried && retried.mode, date:retried && retried.date};
        }
        _pendingNew.follow = true;
        _pendingNew.selected = _selectedEntryId;
        renderLog();
        switchPane('log');
        window.scrollTo(0, 0);
        pollJob(r.jobId, null);
      }).catch(function (e) { toast(e.message); }).finally(function () { b.disabled = false; refreshJobs(); });
    };
  });
}

function refreshJobs() {
  api('GET', '/api/jobs').then(renderJobs).catch(function (e) {
    $('unfinishedBox').hidden = false;
    $('unfinishedBox').textContent = '未完成记录暂时无法读取：' + e.message + '。请稍后刷新，勿清除草稿。';
  });
}

function recoverSession() {
  restoreDraft();
  try {
    var j = JSON.parse(localStorage.getItem('sg_job') || 'null');
    if (j && j.id && !_poller) {
      _pendingNew = {id:j.id, t0:j.t || Date.now(), mode:j.mode, date:j.date};
      pollJob(j.id, null);
    }
    var pending = JSON.parse(localStorage.getItem('sg_submission') || 'null');
    if (pending && pending.raw && !$('inRaw').value.trim()) {
      $('inRaw').value = pending.raw; $('inMode').value = pending.mode || ''; $('inDate').value = pending.date || todayKey(); updateModeHint(); saveDraft();
    }
    var fr = localStorage.getItem('sg_failed_raw');
    if (fr && !$('inRaw').value.trim()) {
      $('inRaw').value = fr;
      // Clear the recovery slot only after a durable draft copy succeeds.
      localStorage.setItem('sg_draft', fr);
      localStorage.removeItem('sg_failed_raw');
      toast('已找回上次暂存的口述原文');
    }
    if (sessionStorage && sessionStorage.getItem('sg_writing_open') === '1' && $('inRaw').value.trim()) {
      if (typeof setFocusWriter === 'function') setFocusWriter(true);
    }
  } catch (e) {}
  if (typeof syncWriterChrome === 'function') syncWriterChrome();
}

greet();
$('inDate').value = todayKey();
updateModeHint();

if ($('inRaw')) {
  $('inRaw').addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if ($('btnProcess') && !$('btnProcess').disabled) $('btnProcess').click();
    }
  });
}
if ($('askQuestion')) {
  $('askQuestion').addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if ($('btnAsk') && !$('btnAsk').disabled) $('btnAsk').click();
    }
  });
}

/* 备忘录文本先加入草稿，保留导入时输入框内已有内容。 */
function decodeNote(buffer) {
  var bytes = new Uint8Array(buffer);
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch (e) { return new TextDecoder('gb18030', {fatal: true}).decode(bytes); }
}

function validYmd(y, m, d) {
  var yi = +y, mi = +m, di = +d;
  if (yi < 2015 || yi > 2035 || mi < 1 || mi > 12 || di < 1 || di > 31) return '';
  var dt = new Date(yi, mi - 1, di);
  if (dt.getFullYear() !== yi || dt.getMonth() !== mi - 1 || dt.getDate() !== di) return '';
  return yi + '-' + ('0' + mi).slice(-2) + '-' + ('0' + di).slice(-2);
}

function guessNoteDateInfo(fileName, text, lastModified) {
  var today = todayKey();
  var nowY = +today.slice(0, 4);
  var sources = [
    { src: '文件名', str: String(fileName || '') },
    { src: '正文', str: String(text || '').slice(0, 160) }
  ];
  for (var i = 0; i < sources.length; i++) {
    var s = sources[i].str;
    var label = sources[i].src;
    var m = s.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
    if (m) {
      var d1 = validYmd(m[1], m[2], m[3]);
      if (d1) return { date: d1, source: label };
    }
    m = s.match(/(?:^|\D)(20\d{2})(\d{2})(\d{2})(?:\D|$)/);
    if (m) {
      var d2 = validYmd(m[1], m[2], m[3]);
      if (d2) return { date: d2, source: label };
    }
    m = s.match(/(?:^|[^\d])(\d{1,2})月(\d{1,2})[日号]?/);
    if (m) {
      var d3 = validYmd(nowY, m[1], m[2]);
      if (d3) return { date: d3 > today ? (validYmd(nowY - 1, m[1], m[2]) || today) : d3, source: label };
    }
    m = s.match(/^\s*(\d{1,2})[.\-/](\d{1,2})(?:[^\d:]|$)/);
    if (m) {
      var d4 = validYmd(nowY, m[1], m[2]);
      if (d4) return { date: d4 > today ? (validYmd(nowY - 1, m[1], m[2]) || today) : d4, source: label };
    }
  }
  var head = String(text || '').slice(0, 40);
  if (/前天/.test(head)) return { date: shiftDay(today, -2), source: '正文' };
  if (/昨天/.test(head)) return { date: shiftDay(today, -1), source: '正文' };
  if (typeof lastModified === 'number' && isFinite(lastModified) && lastModified > 1420070400000) {
    var dt = new Date(lastModified);
    var fm = validYmd(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
    if (fm && fm <= shiftDay(today, 1)) return { date: fm, source: '文件时间' };
  }
  return { date: today, source: '默认今天' };
}

function guessNoteDate(fileName, text, lastModified) {
  return guessNoteDateInfo(fileName, text, lastModified).date;
}

function shiftDay(dateStr, delta) {
  var p = String(dateStr || todayKey()).split('-');
  var d = new Date(+p[0], +p[1] - 1, +p[2] + delta);
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}

function extractNoteTimeKey(fileName, text) {
  var sources = [String(fileName || ''), String(text || '').slice(0, 160)];
  for (var i = 0; i < sources.length; i++) {
    var m = sources[i].match(/(?:^|[^\d])([01]?\d|2[0-3])[:：]([0-5]\d)(?:[^\d]|$)/);
    if (m) return ('0' + m[1]).slice(-2) + ':' + m[2];
  }
  return '';
}

function compareNaturalName(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'zh-CN', { numeric: true });
}

function sortBatchItems(mode) {
  var sortMode = mode || ($('batchSortMode') && $('batchSortMode').value) || 'date-asc';
  _batchItems.sort(function (a, b) {
    if (sortMode === 'name-asc') {
      return compareNaturalName(a.name, b.name);
    }
    var da = a.date || '9999-99-99';
    var db = b.date || '9999-99-99';
    var dir = sortMode === 'date-desc' ? -1 : 1;
    if (da !== db) return (da < db ? -1 : 1) * dir;
    var ta = a.timeKey || '';
    var tb = b.timeKey || '';
    if (ta && tb && ta !== tb) return (ta < tb ? -1 : 1) * dir;
    var ma = typeof a.lastModified === 'number' ? a.lastModified : 0;
    var mb = typeof b.lastModified === 'number' ? b.lastModified : 0;
    if (ma && mb && ma !== mb) return (ma - mb) * dir;
    return compareNaturalName(a.name, b.name);
  });
}

var _batchItems = [];
var _batchBusy = false;

function readTxtFile(file) {
  return new Promise(function (resolve, reject) {
    if (!/\.(txt|md)$/i.test(file.name)) { reject(new Error(file.name + ' 不是 TXT/MD 文件')); return; }
    if (file.size > 1024 * 1024) { reject(new Error(file.name + ' 超过 1MB')); return; }
    var reader = new FileReader();
    reader.onerror = function () { reject(new Error(file.name + ' 读取失败')); };
    reader.onload = function () {
      try {
        var text = decodeNote(reader.result).replace(/^\uFEFF/, '');
        if (!text.trim()) { reject(new Error(file.name + ' 没有文字')); return; }
        if (text.indexOf('\u0000') !== -1) { reject(new Error(file.name + ' 编码无法识别')); return; }
        var info = guessNoteDateInfo(file.name, text, file.lastModified);
        resolve({
          name: file.name,
          raw: text,
          date: info.date,
          dateSource: info.source,
          timeKey: extractNoteTimeKey(file.name, text),
          lastModified: typeof file.lastModified === 'number' ? file.lastModified : 0,
          expanded: false
        });
      } catch (e) {
        reject(new Error(file.name + ' 编码解析失败'));
      }
    };
    reader.readAsArrayBuffer(file);
  });
}

function renderBatchImport() {
  var card = $('batchImportCard');
  if (!card) return;
  if (!_batchItems.length) {
    card.hidden = true;
    $('batchImportList').innerHTML = '';
    return;
  }
  card.hidden = false;
  if ($('batchSeqStart') && !$('batchSeqStart').value) $('batchSeqStart').value = todayKey();
  $('batchImportCount').textContent = '已选 ' + _batchItems.length + ' 篇（最多 50 篇）';
  var html = '';
  for (var i = 0; i < _batchItems.length; i++) {
    var it = _batchItems[i];
    var clean = it.raw.trim();
    var shortPrev = clean.replace(/\s+/g, ' ').slice(0, 32);
    var fullPrev = clean.slice(0, 280) + (clean.length > 280 ? '…' : '');
    html += '<div class="batch-import-row">' +
      '<div class="batch-date-col">' +
        '<input type="date" data-batch-date="' + i + '" value="' + esc(it.date) + '" aria-label="日志日期">' +
        '<span class="batch-src-tag">' + esc(it.dateSource || '手动') + '</span>' +
      '</div>' +
      '<div class="batch-import-meta">' +
        '<div class="batch-import-name">' + esc(it.name) + ' · ' + clean.length + ' 字</div>' +
        '<div class="batch-import-preview' + (it.expanded ? ' expanded' : '') + '" data-batch-toggle="' + i + '" title="点此展开或收起正文预览">' +
          (it.expanded ? esc(fullPrev).replace(/\n/g, '<br>') : (esc(shortPrev) + ' ▾')) +
        '</div>' +
      '</div>' +
      '<button type="button" class="btn ghost small" data-batch-rm="' + i + '" aria-label="移除">×</button>' +
      '</div>';
  }
  $('batchImportList').innerHTML = html;
  var submitBtn = $('btnBatchSubmit');
  if (submitBtn) {
    submitBtn.disabled = _batchBusy;
    submitBtn.textContent = _batchBusy ? '正在导入…' : '一键导入 (' + _batchItems.length + ')';
  }
}

if ($('batchImportList')) {
  $('batchImportList').addEventListener('change', function (e) {
    var idx = e.target.getAttribute('data-batch-date');
    if (idx !== null && _batchItems[+idx]) {
      _batchItems[+idx].date = e.target.value || todayKey();
      _batchItems[+idx].dateSource = '手动修改';
      renderBatchImport();
    }
  });
  $('batchImportList').addEventListener('click', function (e) {
    var rm = e.target.closest ? e.target.closest('[data-batch-rm]') : null;
    if (rm) {
      _batchItems.splice(+rm.getAttribute('data-batch-rm'), 1);
      renderBatchImport();
      return;
    }
    var tog = e.target.closest ? e.target.closest('[data-batch-toggle]') : null;
    if (tog) {
      var idx = +tog.getAttribute('data-batch-toggle');
      if (_batchItems[idx]) {
        _batchItems[idx].expanded = !_batchItems[idx].expanded;
        renderBatchImport();
      }
    }
  });
}

document.querySelectorAll('input[name="batchMode"]').forEach(function (radio) {
  radio.addEventListener('change', function () {
    var row = $('batchAiModeRow');
    if (row) row.hidden = (radio.value !== 'queue' || !radio.checked);
  });
});

if ($('batchSortMode')) {
  $('batchSortMode').addEventListener('change', function () {
    sortBatchItems($('batchSortMode').value);
    renderBatchImport();
  });
}

if ($('btnBatchSeqFill')) {
  $('btnBatchSeqFill').onclick = function () {
    if (!_batchItems.length) return;
    var base = ($('batchSeqStart') && $('batchSeqStart').value) || todayKey();
    for (var i = 0; i < _batchItems.length; i++) {
      _batchItems[i].date = shiftDay(base, -i);
      _batchItems[i].dateSource = '连续倒排';
    }
    renderBatchImport();
    toast('已从 ' + base + ' 起按天倒排 ' + _batchItems.length + ' 篇日期');
  };
}

if ($('btnBatchAddMore')) {
  $('btnBatchAddMore').onclick = function () { $('fileNoteImport').click(); };
}
if ($('btnBatchCancel')) {
  $('btnBatchCancel').onclick = function () {
    if (_batchBusy) return;
    _batchItems = [];
    renderBatchImport();
  };
}
if ($('btnBatchSubmit')) {
  $('btnBatchSubmit').onclick = function () {
    if (_batchBusy || !_batchItems.length) return;
    var modeEl = document.querySelector('input[name="batchMode"]:checked');
    var analyze = modeEl ? modeEl.value === 'queue' : false;
    var aiMode = analyze && $('batchAiMode') ? ($('batchAiMode').value || '') : '';
    _batchBusy = true;
    renderBatchImport();
    api('POST', '/api/batch-import', {
      items: _batchItems.map(function (it) { return { date: it.date || todayKey(), raw: it.raw }; }),
      analyze: analyze,
      mode: aiMode
    }).then(function (res) {
      _batchItems = [];
      _batchBusy = false;
      renderBatchImport();
      if (analyze) {
        refreshJobs();
        toast('已加入后台分析队列 ' + res.created + ' 篇' + (res.skipped ? '，跳过重复 ' + res.skipped + ' 篇' : ''));
      } else {
        refreshAll();
        toast('已极速导入 ' + res.created + ' 篇' + (res.skipped ? '，跳过重复 ' + res.skipped + ' 篇' : ''));
      }
    }).catch(function (err) {
      _batchBusy = false;
      renderBatchImport();
      toast('批量导入失败：' + (err.message || err));
    });
  };
}

$('btnNoteImport').onclick = function () { $('fileNoteImport').click(); };
$('fileNoteImport').onchange = function (event) {
  var files = Array.prototype.slice.call(event.target.files || []);
  event.target.value = '';
  if (!files.length) return;
  if (files.length === 1 && !_batchItems.length) {
    var file = files[0];
    if (!/\.(txt|md)$/i.test(file.name)) { toast('请在备忘录中导出 TXT 或 MD 文件后选择'); return; }
    if (file.size > 1024 * 1024) { toast('文本超过 1MB，请拆分后导入'); return; }
    var reader = new FileReader();
    reader.onerror = function () { toast('文件读取失败，请重新选择'); };
    reader.onload = function () {
      try {
        var text = decodeNote(reader.result).replace(/^\uFEFF/, '');
        if (!text.trim()) { toast('这个文件没有文字'); return; }
        if (text.indexOf('\u0000') !== -1) { toast('无法识别文本编码，请重新导出 TXT'); return; }
        var input = $('inRaw');
        var empty = !input.value.trim();
        var info = guessNoteDateInfo(file.name, text, file.lastModified);
        var dateEl = $('inDate');
        var useDate = empty && dateEl && info.source !== '默认今天' && (!dateEl.value || dateEl.value === todayKey());
        if (useDate) {
          dateEl.value = info.date;
        }
        if (typeof setFocusWriter === 'function') setFocusWriter(true);
        if (typeof appendWriterText === 'function') appendWriterText(text);
        else {
          input.value += (input.value ? '\n\n' : '') + text;
          saveDraft();
          input.focus();
        }
        toast('文字已加入草稿' + (useDate ? ('（已自动识别日期 ' + info.date + '）') : '，可撤销'));
      } catch (e) { toast('导入失败，请确认文件为 TXT 文本'); }
    };
    reader.readAsArrayBuffer(file);
    return;
  }
  if (typeof setFocusWriter === 'function') setFocusWriter(false);
  if (_batchItems.length + files.length > 50) {
    toast('单次最多导入 50 篇，请分批选择');
    files = files.slice(0, Math.max(0, 50 - _batchItems.length));
  }
  files.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'); });
  Promise.all(files.map(function (f) {
    return readTxtFile(f).then(
      function (item) { return { ok: true, item: item }; },
      function (err) { return { ok: false, err: err.message }; }
    );
  })).then(function (results) {
    var existingRaw = {};
    _batchItems.forEach(function (it) { existingRaw[it.raw.trim()] = true; });
    var added = [];
    var dup = 0;
    var errs = [];
    results.forEach(function (r) {
      if (!r.ok) { errs.push(r.err); return; }
      var key = r.item.raw.trim();
      if (existingRaw[key]) { dup++; return; }
      existingRaw[key] = true;
      added.push(r.item);
    });
    if (added.length) {
      _batchItems = _batchItems.concat(added);
      sortBatchItems();
      renderBatchImport();
      var extra = [];
      if (dup) extra.push('去重 ' + dup + ' 篇');
      if (errs.length) extra.push('跳过 ' + errs.length + ' 个异常文件');
      toast('已加入 ' + added.length + ' 篇待导入' + (extra.length ? ('（' + extra.join('，') + '）') : '，核对日期后点「一键导入」'));
    } else if (dup) {
      toast('所选文件已在待导入列表中');
    } else if (errs.length) {
      toast(errs[0]);
    }
  });
};

/* ---- 紧凑情绪月历 ---- */
function shiftMonth(monthStr, delta) {
  var m = /^(\d{4})-(\d{2})$/.exec(monthStr || todayKey().slice(0, 7));
  var y = m ? +m[1] : new Date().getFullYear();
  var mo = m ? +m[2] - 1 + delta : new Date().getMonth() + delta;
  var d = new Date(y, mo, 1);
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2);
}

function buildCalendarCells(monthStr) {
  var m = /^(\d{4})-(\d{2})$/.exec(monthStr || todayKey().slice(0, 7));
  var y = m ? +m[1] : new Date().getFullYear();
  var mo = m ? +m[2] : (new Date().getMonth() + 1);
  var first = new Date(y, mo - 1, 1);
  var leadingBlanks = (first.getDay() + 6) % 7; // 周一为每周第一天
  var totalDays = new Date(y, mo, 0).getDate();
  var days = [];
  for (var i = 1; i <= totalDays; i++) {
    days.push(y + "-" + ("0" + mo).slice(-2) + "-" + ("0" + i).slice(-2));
  }
  return { year: y, month: mo, leadingBlanks: leadingBlanks, days: days };
}

function loadCalendar(monthStr) {
  var target = monthStr || state.calMonth || todayKey().slice(0, 7);
  if (state.calMonth !== target) state.calEntryCounts = {};
  state.calMonth = target;
  renderCalendar();
  return api("GET", "/api/calendar?month=" + encodeURIComponent(target)).then(function (data) {
    if (state.calMonth !== target) return;
    state.calMonth = data.month || target;
    state.calEntryCounts = data.entryCounts || {};
    var incomingMoods = data.moods || {};
    Object.keys(state.moods).forEach(function (k) {
      if (k.slice(0, 7) === state.calMonth && !incomingMoods[k]) delete state.moods[k];
    });
    Object.keys(incomingMoods).forEach(function (k) { state.moods[k] = incomingMoods[k]; });
    renderCalendar();
    renderLog();
  }).catch(function () {
    if (state.calMonth === target) toast("月历加载失败，请重试。");
  });
}

function clearTimelineFilter() {
  _timelineRequest++;
  _filterLoading = false;
  _scopeEntries = null;
  state.selectedDate = "";
  state.selectedMonth = "";
}

function loadTimelineScope(type, value, refresh) {
  var request = ++_timelineRequest;
  _filterLoading = true;
  var status = $("tlMonthStatus");
  if (status) status.textContent = "加载中…";
  return api("GET", "/api/entries?" + type + "=" + encodeURIComponent(value)).then(function (entries) {
    if (request !== _timelineRequest) return;
    if (!Array.isArray(entries)) throw new Error("日志数据格式错误");
    if (_editingEntry !== null && !refresh) throw new Error("请先保存或取消正在编辑的正文");
    _filterLoading = false;
    _scopeEntries = entries;
    state.selectedDate = type === "date" ? value : "";
    state.selectedMonth = type === "month" ? value : "";
    if (!refresh) {
      _selectedEntryId = null;
      _jumpToNew = false;
      setReadingMode(false);
    }
    var month = value.slice(0, 7);
    if (month !== state.calMonth) loadCalendar(month);
    else renderCalendar();
    renderLog({ scrollToSelected: !refresh });
  }).catch(function (err) {
    if (request !== _timelineRequest) return;
    _filterLoading = false;
    var note = $("tlMonthStatus");
    if (note) note.textContent = "加载失败，请重试";
    toast(err.message || "日志加载失败，请重试");
  });
}

function selectTimelineMonth(month) {
  if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
  if (!month) return selectCalendarDate("");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    toast("请输入有效月份，例如 2026-05");
    return;
  }
  return loadTimelineScope("month", month);
}

function selectCalendarDate(dateStr, force) {
  if (_editingEntry !== null) { toast("请先保存或取消正在编辑的正文"); return; }
  if (dateStr && (force || state.selectedDate !== dateStr)) return loadTimelineScope("date", dateStr);
  clearTimelineFilter();
  renderCalendar();
  renderLog({ scrollToSelected: true, animateReader: true });
}

function saveMood(dateStr, mood) {
  var prev = state.moods[dateStr] || "";
  var clear = !mood || mood === prev;
  // 乐观更新：先立即高亮反馈，失败再回滚
  if (clear) delete state.moods[dateStr];
  else state.moods[dateStr] = mood;
  renderCalendar();
  renderLog();
  toast(clear ? "已清除心情" : ("已记录心情：" + (MOOD_EMOJI[mood] || "") + " " + mood));
  var req = clear
    ? api("DELETE", "/api/moods/" + encodeURIComponent(dateStr))
    : api("PUT", "/api/moods/" + encodeURIComponent(dateStr), { mood: mood });
  return req.then(function (res) {
    if (res && res.mood) state.moods[dateStr] = res.mood;
    else if (res && res.mood === null) delete state.moods[dateStr];
  }).catch(function (e) {
    if (prev) state.moods[dateStr] = prev;
    else delete state.moods[dateStr];
    renderCalendar();
    renderLog();
    toast("心情同步失败，已恢复：" + e.message);
  });
}

function renderCalendar() {
  var monthStr = state.calMonth || todayKey().slice(0, 7);
  var info = buildCalendarCells(monthStr);
  $("calMonthLabel").textContent = info.year + "年" + info.month + "月";
  $("btnCalAll").hidden = !state.selectedDate && !state.selectedMonth;
  var entryDateSet = {};
  Object.keys(state.calEntryCounts || {}).forEach(function (d) {
    if (state.calEntryCounts[d] > 0) entryDateSet[d] = true;
  });
  state.entries.concat(_scopeEntries || []).forEach(function (e) {
    var d = (e.date || "").slice(0, 10);
    if (d) entryDateSet[d] = true;
  });
  var today = todayKey();
  var html = "";
  for (var b = 0; b < info.leadingBlanks; b++) html += '<div class="cal-pad" aria-hidden="true"></div>';
  info.days.forEach(function (d) {
    var dayNum = +d.slice(8, 10);
    var mood = state.moods[d] || "";
    var emoji = mood ? (MOOD_EMOJI[mood] || "") : "";
    var hasEntry = !!entryDateSet[d];
    var cls = "cal-day" + (d === today ? " today" : "") + (d === state.selectedDate ? " selected" : "");
    var aria = d + (mood ? " 心情:" + mood : " 未记录心情") + (hasEntry ? " 有日志" : "");
    html += '<button type="button" class="' + cls + '" data-cal-date="' + esc(d) + '" aria-label="' + esc(aria) + '">' +
      '<span class="cal-num">' + dayNum + "</span>" +
      '<span class="cal-emoji">' + (emoji ? esc(emoji) : "&nbsp;") + "</span>" +
      (hasEntry ? '<span class="cal-dot" aria-hidden="true"></span>' : "") +
      "</button>";
  });
  var grid = $("calGrid");
  grid.innerHTML = html;
  grid.querySelectorAll("[data-cal-date]").forEach(function (btn) {
    btn.onclick = function () { selectCalendarDate(btn.dataset.calDate); };
  });

  var targetDate = state.selectedDate || today;
  var activeMood = state.moods[targetDate] || "";
  $("calSelectedLabel").textContent = (state.selectedDate ? fmtDate(targetDate) : ("今天 · " + fmtDate(targetDate))) +
    " 心情" + (activeMood ? "：" + (MOOD_EMOJI[activeMood] || "") + " " + activeMood : "（未填）");
  $("btnMoodClear").hidden = !activeMood;
  document.querySelectorAll(".mood-btn").forEach(function (btn) {
    var isMatch = btn.dataset.mood === activeMood;
    if (btn.classList && btn.classList.toggle) btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-pressed", String(isMatch));
    btn.onclick = function () { saveMood(targetDate, btn.dataset.mood); };
  });
  $("btnMoodClear").onclick = function () { saveMood(targetDate, ""); };
}

$("btnCalPrev").onclick = function () { loadCalendar(shiftMonth(state.calMonth || todayKey().slice(0, 7), -1)); };
$("btnCalNext").onclick = function () { loadCalendar(shiftMonth(state.calMonth || todayKey().slice(0, 7), 1)); };
$("btnCalToday").onclick = function () {
  selectCalendarDate(todayKey(), true);
};
$("btnCalAll").onclick = function () { selectCalendarDate(""); };

/* ---- 服务端历史检索 ---- */
function highlightEscaped(text, words) {
  var raw = String(text == null ? "" : text);
  var terms = (words || []).filter(Boolean);
  if (!terms.length) return esc(raw);
  var low = raw.toLowerCase();
  var ranges = [];
  terms.forEach(function (w) {
    var needle = w.toLowerCase();
    if (!needle) return;
    var pos = 0;
    while (pos < low.length) {
      var idx = low.indexOf(needle, pos);
      if (idx < 0) break;
      ranges.push([idx, idx + needle.length]);
      pos = idx + needle.length;
    }
  });
  if (!ranges.length) return esc(raw);
  ranges.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  var merged = [ranges[0]];
  for (var i = 1; i < ranges.length; i++) {
    var prev = merged[merged.length - 1];
    if (ranges[i][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[i][1]);
    else merged.push(ranges[i]);
  }
  var out = "";
  var cursor = 0;
  merged.forEach(function (r) {
    if (r[0] > cursor) out += esc(raw.slice(cursor, r[0]));
    out += "<mark>" + esc(raw.slice(r[0], r[1])) + "</mark>";
    cursor = r[1];
  });
  if (cursor < raw.length) out += esc(raw.slice(cursor));
  return out;
}

function runSearch(page) {
  var q = ($("searchQuery").value || "").trim();
  var start = ($("searchStart").value || "").trim();
  var end = ($("searchEnd").value || "").trim();
  if (!q && !start && !end) { toast("请输入关键词或选择日期范围"); return; }
  var params = [
    "q=" + encodeURIComponent(q),
    "start=" + encodeURIComponent(start),
    "end=" + encodeURIComponent(end),
    "page=" + encodeURIComponent(page || 1),
    "page_size=10"
  ].join("&");
  $("btnSearchClear").hidden = false;
  var box = $("searchResults");
  box.hidden = false;
  box.innerHTML = '<p class="hint">正在检索全部历史日志…</p>';
  return api("GET", "/api/entries/search?" + params).then(function (res) {
    var items = res.items || [];
    if (!items.length) {
      box.innerHTML = '<p class="hint" style="margin:8px 0 0">没有找到匹配的日志。</p>';
      return;
    }
    var totalPages = Math.max(1, Math.ceil((res.total || 0) / (res.pageSize || 10)));
    var h = '<p class="hint" style="margin:8px 0 4px">共找到 ' + esc(res.total) + " 条日志</p>";
    h += items.map(function (it) {
      return '<div class="search-item">' +
        '<div class="row" style="justify-content:space-between;align-items:center">' +
        '<div><span class="edate">' + esc(it.date) + "</span> <b>" + esc(it.title) + "</b>" +
        (it.mode ? ' <span class="chip">' + esc(it.mode) + "</span>" : "") + "</div>" +
        '<button type="button" class="btn ghost small source-link" data-source="' + esc(it.id) + '">查看原文</button></div>' +
        '<div class="search-snippet">' + highlightEscaped(it.snippet, res.words) + "</div></div>";
    }).join("");
    if (totalPages > 1) {
      h += '<div class="search-pager">' +
        '<button type="button" class="btn ghost small" data-search-page="' + (res.page - 1) + '"' + (res.page <= 1 ? " disabled" : "") + ">上一页</button>" +
        '<span class="hint">第 ' + esc(res.page) + " / " + esc(totalPages) + " 页</span>" +
        '<button type="button" class="btn ghost small" data-search-page="' + (res.page + 1) + '"' + (!res.hasMore ? " disabled" : "") + ">下一页</button></div>";
    }
    box.innerHTML = h;
    bindSourceLinks(box);
    box.querySelectorAll("[data-search-page]").forEach(function (b) {
      b.onclick = function () { runSearch(+b.dataset.searchPage); };
    });
  }).catch(function (e) {
    box.innerHTML = '<p class="hint" style="margin:8px 0 0">' + esc(e.message) + "</p>";
  });
}

$("btnSearch").onclick = function () { runSearch(1); };
$("searchQuery").addEventListener("keydown", function (e) {
  if (e.key === "Enter") runSearch(1);
});
$("btnSearchClear").onclick = function () {
  $("searchQuery").value = "";
  $("searchStart").value = "";
  $("searchEnd").value = "";
  $("btnSearchClear").hidden = true;
  $("searchResults").hidden = true;
  $("searchResults").innerHTML = "";
};

/* ---- 问问我的日志 ---- */
function shiftDateDays(baseDateStr, deltaDays) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseDateStr || todayKey());
  var d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date();
  d.setDate(d.getDate() + deltaDays);
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}

function computeAskRange(preset, customStart, customEnd, refDate) {
  var end = refDate || todayKey();
  if (preset === "7d") return { start: shiftDateDays(end, -6), end: end };
  if (preset === "30d") return { start: shiftDateDays(end, -29), end: end };
  if (preset === "90d") return { start: shiftDateDays(end, -89), end: end };
  if (preset === "custom") return { start: (customStart || "").trim(), end: (customEnd || "").trim() };
  return { start: "", end: "" };
}

function renderCitationButtons(ids, byId, moodDates, moodByDate) {
  var parts = [];
  var mMap = moodByDate || {};
  (ids || []).forEach(function (id) {
    var info = byId[id] || {};
    var label = (info.date ? esc(info.date) + " " : "") + "#" + esc(id);
    parts.push('<button type="button" class="btn ghost small source-link" data-source="' + esc(id) + '">' + label + "</button>");
  });
  (moodDates || []).forEach(function (d) {
    var m = mMap[d] || state.moods[d] || "";
    var emoji = m ? (MOOD_EMOJI[m] || "") + " " : "";
    parts.push('<button type="button" class="btn ghost small mood-cite" data-mood-date="' + esc(d) + '">' + emoji + esc(d) + "</button>");
  });
  return parts.length ? '<span class="ask-cites">' + parts.join("") + "</span>" : "";
}

function askCopyText(res) {
  var lines = [];
  if (res.answer) lines.push(res.answer);
  if (res.advice && res.advice.length) {
    lines.push("建议与可试方案：\n" + res.advice.map(function (a, i) {
      return (i + 1) + ". " + [a.title, a.basis ? ("依据：" + a.basis) : "", a.steps].filter(Boolean).join("\n");
    }).join("\n\n"));
  }
  if (res.facts && res.facts.length) {
    lines.push("明确事实：\n" + res.facts.map(function (f) { return "- " + f.text; }).join("\n"));
  }
  if (res.interpretations && res.interpretations.length) {
    lines.push("试探性解读：\n" + res.interpretations.map(function (it) { return "- " + it.text; }).join("\n"));
  }
  return lines.filter(Boolean).join("\n\n");
}

function cleanChatProse(text) {
  return stripInternalRefTags(text)
    .replace(/\[(?:日志|entry)[^\]]*$/i, "")
    .replace(/[ \t]+([，。！？；：、,.!?;:])/g, "$1")
    .trim();
}

function buildAskResponseHtml(res) {
  var cov = res.coverage || {};
  var byId = {};
  (res.sources || []).forEach(function (s) { byId[s.id] = s; });
  var moodByDate = {};
  (res.moodSources || []).forEach(function (ms) { moodByDate[ms.date] = ms.mood; });
  var scope = (cov.start || "最早") + " 至 " + (cov.end || "最新");
  var modeLabel = cov.mode === "empty" ? "无记录"
    : (cov.mode === "memory_chat" ? "结合记忆自由对话"
      : (cov.mode === "advice_only" ? "结合提问与档案"
        : (cov.mode === "moods_only" ? "仅自评心情"
          : (cov.mode === "digest_full" ? "全文+精华全覆盖"
            : (cov.mode === "full" ? "完整覆盖" : "按相关性与时间抽样覆盖")))));
  var hasStructured = Boolean((res.advice && res.advice.length) || (res.facts && res.facts.length) || (res.interpretations && res.interpretations.length) || res.limitations);
  var modelTag = cov.model ? (" · " + esc(cov.model) + (cov.deep ? " 深度思考" : "")) : "";
  var digestTag = cov.digestCount ? (" + " + esc(cov.digestCount) + " 篇精华") : "";
  var coverageHtml = '<div class="ask-coverage">记忆依据：' + esc(scope) +
    " · 已核对 " + esc(cov.examinedCount || 0) + " / " + esc(cov.totalInRange || 0) +
    " 篇日志" + digestTag + (cov.moodCount ? ("，并检索 " + esc(cov.moodCount) + " 条每日心情") : "") +
    (cov.usedProfile ? " · 已参考个人档案" : "") +
    (cov.eventCount ? (" · " + esc(cov.eventCount) + " 条重要事件") : "") +
    "（" + esc(modeLabel) + "）" + modelTag + "</div>";

  var answerHtml = md(cleanChatProse(res.answer || "未找到足够依据回答该问题。")).replace(/\n/g, "<br>");
  var h = hasStructured
    ? (coverageHtml + '<div class="ask-section"><h4>回答</h4><div class="ask-claim">' + answerHtml + "</div></div>")
    : ('<div class="ask-answer-bubble">' + answerHtml + "</div>");

  if (res.advice && res.advice.length) {
    h += '<div class="ask-section"><h4>建议与可试方案</h4>';
    res.advice.forEach(function (a) {
      h += '<div class="ask-advice-card">';
      if (a.title) h += '<div class="ask-advice-title">' + esc(a.title) + "</div>";
      if (a.basis) h += '<div class="ask-advice-basis">' + esc(a.basis) + "</div>";
      if (a.steps) h += '<div class="ask-advice-steps">' + esc(a.steps) + renderCitationButtons(a.entryIds, byId, [], moodByDate) + "</div>";
      h += "</div>";
    });
    h += "</div>";
  }

  if (res.facts && res.facts.length) {
    h += '<div class="ask-section"><h4>明确事实（日志与自评心情依据）</h4>';
    res.facts.forEach(function (f) {
      h += '<div class="ask-claim">· ' + esc(f.text) + renderCitationButtons(f.entryIds, byId, f.moodDates, moodByDate) + "</div>";
    });
    h += "</div>";
  }

  if (res.interpretations && res.interpretations.length) {
    h += '<div class="ask-section"><h4>试探性解读（供参考）</h4>';
    res.interpretations.forEach(function (it) {
      h += '<div class="ask-claim">· ' + esc(it.text) + renderCitationButtons(it.entryIds, byId, it.moodDates, moodByDate) + "</div>";
    });
    h += "</div>";
  }

  if (res.limitations) {
    h += '<div class="ask-section"><h4>局限与说明</h4><p class="hint" style="margin:0">' + esc(res.limitations) + "</p></div>";
  }

  if (res.sources && res.sources.length) {
    h += '<div class="ask-section"><h4>引用日志</h4><div class="row">' +
      res.sources.map(function (s) {
        var label = (s.date ? esc(s.date) + " " : "") + "日志 #" + esc(s.id) + (s.title ? " · " + esc(s.title) : "");
        return '<button type="button" class="btn ghost small source-link" data-source="' + esc(s.id) + '">' + label + "</button>";
      }).join("") + "</div></div>";
  }

  if (res.moodSources && res.moodSources.length) {
    h += '<div class="ask-section"><h4>引用每日心情</h4><div class="row">' +
      res.moodSources.map(function (ms) {
        var emoji = MOOD_EMOJI[ms.mood] || "";
        return '<button type="button" class="btn ghost small mood-cite" data-mood-date="' + esc(ms.date) + '">' +
          esc(ms.date) + " " + esc(emoji + " " + ms.mood) + "</button>";
      }).join("") + "</div></div>";
  }
  if (!hasStructured) h += coverageHtml;
  return h;
}

// 仅当用户停在末尾时跟随生成。记录滚动位置，避免切页、换键盘高度或替换最终回复时跳动。
var _chatFollowing = true;
var _chatPosition = 0;
function trackChatPosition() {
  var sc = $("chatMessages");
  if (!sc || sc.clientHeight <= 0 || !sc.scrollHeight || $("askResult").hidden) return;
  _chatPosition = sc.scrollTop;
  _chatFollowing = sc.scrollHeight - sc.clientHeight - sc.scrollTop <= 36;
  if ($("chatLatest")) $("chatLatest").hidden = _chatFollowing;
}
function restoreChatPosition() {
  var sc = $("chatMessages");
  if (!sc || !sc.clientHeight) return;
  sc.scrollTop = _chatFollowing && !$("askResult").hidden ? sc.scrollHeight : _chatPosition;
  trackChatPosition();
}
function scrollChatToBottom() {
  _chatFollowing = true;
  _chatPosition = 0;
  if ($("chatLatest")) $("chatLatest").hidden = true;
  restoreChatPosition();
}
$("chatMessages").addEventListener("scroll", trackChatPosition, {passive:true});
if ($("chatLatest")) $("chatLatest").onclick = scrollChatToBottom;
if (typeof ResizeObserver === "function") {
  new ResizeObserver(restoreChatPosition).observe($("chatMessages"));
}

function syncAskWelcome() {
  var welcome = $("askWelcome");
  var box = $("askResult");
  if (welcome && box) welcome.hidden = !box.hidden;
}

function renderAskResult(res, keepPosition) {
  var box = $("askResult");
  box.hidden = false;
  syncAskWelcome();
  var h = "";
  if (_askTurns.length > 0) {
    h += '<div class="ask-chat-thread">';
    for (var i = 0; i < _askTurns.length - 1; i++) {
      var t = _askTurns[i];
      h += '<div class="ask-turn-user">' + esc(t.question || "").replace(/\n/g, "<br>") + "</div>";
      h += '<div class="ask-turn-ai">' + md(cleanChatProse((t.result && t.result.answer) || "")).replace(/\n/g, "<br>") + "</div>";
    }
    var lastTurn = _askTurns[_askTurns.length - 1];
    h += '<div class="ask-turn-user">' + esc((lastTurn && lastTurn.question) || "").replace(/\n/g, "<br>") + "</div>";
    h += "</div>";
  }
  h += '<div class="ask-turn-latest">' + buildAskResponseHtml(res) + "</div>";

  h += '<div class="row" style="margin-top:10px">' +
    '<button type="button" class="btn ghost small" id="btnAskFollowup">接着追问</button>' +
    '<button type="button" class="btn ghost small" id="btnAskCopy">复制回答与建议</button>' +
    '<button type="button" class="btn ghost small" id="btnAskClear">新对话 / 清空</button></div>';

  box.innerHTML = h;
  bindSourceLinks(box);
  if (keepPosition) restoreChatPosition();
  else scrollChatToBottom();
  var fuBtn = $("btnAskFollowup");
  if (fuBtn) {
    fuBtn.onclick = function () {
      var prevQ = (_lastAsk && _lastAsk.question) || ($("askQuestion").value || "").trim();
      setAskFollowup({
        question: prevQ,
        answer: res.answer || "",
        sourceIds: (res.sources || []).map(function (s) { return s.id; })
      });
      $("askQuestion").focus();
    };
  }
  var copyBtn = $("btnAskCopy");
  if (copyBtn) {
    copyBtn.onclick = function () {
      var txt = askCopyText(res);
      if (!txt) return;
      copyText(txt).then(function (ok) { toast(ok ? "回答已复制" : "复制失败，请长按手动复制"); });
    };
  }
  var clearBtn = $("btnAskClear");
  if (clearBtn) {
    clearBtn.onclick = function () {
      resetAskChat();
    };
  }
  box.querySelectorAll("[data-mood-date]").forEach(function (b) {
    b.onclick = function () {
      var d = b.dataset.moodDate;
      switchPane("log");
      if (typeof setLogPanel === "function") setLogPanel("calendarCard");
      selectCalendarDate(d, true);
      var cal = $("calendarCard");
      if (cal && cal.scrollIntoView) cal.scrollIntoView({ block: "start" });
    };
  });
}

var _lastAsk = null;
var _askFollowup = null;
var _askTurns = [];
var _activeThreadId = null;
var _chatThreads = [];
var _chatSidebarOpen = false;
var _chatEpoch = 0;
var _chatLoad = 0;

function resetChatView() {
  _chatEpoch++;
  _chatLoad++;
  clearInterval(_askTimer);
  _askTimer = _askCtrl = null;
  $("btnAsk").disabled = false;
  $("btnAskCancel").hidden = true;
  $("askStatus").textContent = "";
  $("askError").hidden = true;
  $("askError").textContent = "";
  scrollChatToBottom();
}

function setChatSidebarOpen(open) {
  _chatSidebarOpen = !!open;
  var card = $("askCard");
  if (card && card.classList && card.classList.toggle) {
    card.classList.toggle("sidebar-open", _chatSidebarOpen);
  }
  var bd = $("chatSidebarBackdrop");
  if (bd) bd.hidden = !_chatSidebarOpen;
  var btn = $("btnChatSidebar");
  if (btn && btn.setAttribute) btn.setAttribute("aria-expanded", _chatSidebarOpen ? "true" : "false");
}

function deleteChatThreadById(tid) {
  if (!tid) return;
  if (typeof confirm === "function" && !confirm("删除这段对话记录？")) return;
  var snapThreads = _chatThreads.slice();
  var snapActive = _activeThreadId;
  var snapTurns = _askTurns.slice();
  var snapLast = _lastAsk;
  var deletingActive = String(_activeThreadId) === String(tid);
  _chatThreads = _chatThreads.filter(function (t) { return String(t.id) !== String(tid); });
  if (deletingActive) {
    resetAskChat();
  } else {
    renderChatThreadSelect();
  }
  toast("已删除对话");
  api("DELETE", "/api/chats/" + tid).then(function () {
    loadChatThreads();
  }).catch(function (err) {
    _chatThreads = snapThreads;
    _activeThreadId = snapActive;
    _askTurns = snapTurns;
    _lastAsk = snapLast;
    renderChatThreadSelect();
    if (deletingActive && snapLast && snapLast.result) renderAskResult(snapLast.result);
    toast("删除失败，已恢复：" + (err.message || err));
  });
}

function renderChatThreadSelect() {
  var sel = $("askThreadSelect");
  var cur = _activeThreadId ? String(_activeThreadId) : "";
  var activeTitle = "新对话";
  if (sel) {
    var h = '<option value="">＋ 新对话</option>';
    _chatThreads.forEach(function (t) {
      var dateTag = (t.updatedAt || "").slice(5, 10);
      var label = (dateTag ? dateTag + " · " : "") + (t.title || "新对话") + (t.messageCount ? " (" + Math.ceil(t.messageCount / 2) + "轮)" : "");
      if (cur === String(t.id)) activeTitle = t.title || "新对话";
      h += '<option value="' + esc(t.id) + '"' + (cur === String(t.id) ? " selected" : "") + ">" + esc(label) + "</option>";
    });
    sel.innerHTML = h;
    sel.value = cur;
  } else {
    _chatThreads.forEach(function (t) {
      if (cur === String(t.id)) activeTitle = t.title || "新对话";
    });
  }
  var titleEl = $("chatCurrentTitle");
  if (titleEl) titleEl.textContent = activeTitle;
  var delBtn = $("btnAskDeleteThread");
  if (delBtn) delBtn.hidden = !_activeThreadId;

  var listEl = $("chatThreadList");
  if (!listEl) return;
  if (!_chatThreads.length) {
    listEl.innerHTML = '<div class="chat-thread-empty">还没有历史对话<br>发一句话就会自动保存</div>';
    return;
  }
  var today = todayKey();
  listEl.innerHTML = _chatThreads.map(function (t) {
    var isActive = cur === String(t.id);
    var upd = (t.updatedAt || "").slice(0, 10);
    var dateTag = upd === today ? "今天" : (upd ? upd.slice(5, 10) : "");
    var rounds = t.messageCount ? (Math.ceil(t.messageCount / 2) + " 轮") : "";
    var meta = [dateTag, rounds].filter(Boolean).join(" · ");
    return '<div class="chat-thread-item' + (isActive ? " active" : "") + '">' +
      '<button type="button" class="chat-thread-open" data-chat-open="' + esc(t.id) + '">' +
        '<span class="chat-thread-title">' + esc(t.title || "新对话") + '</span>' +
        (meta ? '<span class="chat-thread-meta">' + esc(meta) + '</span>' : '') +
      '</button>' +
      '<button type="button" class="chat-thread-del" data-chat-del="' + esc(t.id) + '" aria-label="删除此对话" title="删除">×</button>' +
    '</div>';
  }).join("");
}

function loadChatThreads() {
  return api("GET", "/api/chats").then(function (list) {
    _chatThreads = Array.isArray(list) ? list : [];
    renderChatThreadSelect();
    return _chatThreads;
  }).catch(function () { return []; });
}

function resetAskChat() {
  var box = $("askResult");
  if (box) { box.hidden = true; box.innerHTML = ""; }
  resetChatView();
  syncAskWelcome();
  _lastAsk = null;
  _askTurns = [];
  _activeThreadId = null;
  setAskFollowup(null);
  clearLastAsk();
  renderChatThreadSelect();
}

function openChatThread(tid) {
  if (!tid) { resetAskChat(); return; }
  var load = ++_chatLoad;
  api("GET", "/api/chats/" + tid).then(function (data) {
    if (load !== _chatLoad) return;
    resetChatView();
    var msgs = Array.isArray(data.messages) ? data.messages : [];
    var turns = [];
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      if (m.role === "user") {
        var next = msgs[i + 1];
        if (next && next.role === "assistant") {
          var meta = next.meta || {};
          turns.push({
            question: m.content,
            result: {
              answered: meta.answered !== false,
              answer: next.content || "",
              facts: meta.facts || [],
              interpretations: meta.interpretations || [],
              advice: meta.advice || [],
              sources: meta.sources || [],
              moodSources: meta.moodSources || [],
              limitations: meta.limitations || "",
              coverage: meta.coverage || {}
            }
          });
          i++;
        }
      }
    }
    _activeThreadId = data.id;
    _askTurns = turns;
    setAskFollowup(null);
    renderChatThreadSelect();
    if (turns.length) {
      var last = turns[turns.length - 1];
      _lastAsk = {
        question: last.question,
        range: $("askRange").value,
        start: $("askStart").value,
        end: $("askEnd").value,
        result: last.result,
        turns: _askTurns,
        threadId: _activeThreadId
      };
      saveLastAsk(_lastAsk);
      renderAskResult(last.result);
    } else {
      var box = $("askResult");
      if (box) { box.hidden = true; box.innerHTML = ""; }
      syncAskWelcome();
      _lastAsk = null;
      clearLastAsk();
    }
  }).catch(function (err) {
    if (load === _chatLoad) toast("加载对话失败：" + (err.message || err));
  });
}

if ($("askThreadSelect")) {
  $("askThreadSelect").addEventListener("change", function () {
    var val = $("askThreadSelect").value;
    openChatThread(val ? +val : null);
  });
}
if ($("chatThreadList")) {
  $("chatThreadList").addEventListener("click", function (e) {
    var del = e.target.closest ? e.target.closest("[data-chat-del]") : null;
    if (del) {
      e.stopPropagation();
      deleteChatThreadById(+del.getAttribute("data-chat-del"));
      return;
    }
    var open = e.target.closest ? e.target.closest("[data-chat-open]") : null;
    if (open) {
      openChatThread(+open.getAttribute("data-chat-open"));
      setChatSidebarOpen(false);
    }
  });
}
if ($("btnChatSidebar")) {
  $("btnChatSidebar").onclick = function () {
    setChatSidebarOpen(!_chatSidebarOpen);
  };
}
if ($("btnChatSidebarClose")) {
  $("btnChatSidebarClose").onclick = function () { setChatSidebarOpen(false); };
}
if ($("chatSidebarBackdrop")) {
  $("chatSidebarBackdrop").onclick = function () { setChatSidebarOpen(false); };
}
function startNewChat() {
  resetAskChat();
  setChatSidebarOpen(false);
  var q = $("askQuestion");
  if (q) { q.value = ""; q.focus(); }
}
if ($("btnAskNewThread")) {
  $("btnAskNewThread").onclick = startNewChat;
}
if ($("btnChatNewQuick")) {
  $("btnChatNewQuick").onclick = startNewChat;
}
if ($("btnAskDeleteThread")) {
  $("btnAskDeleteThread").onclick = function () {
    deleteChatThreadById(_activeThreadId);
  };
}

function buildAskHistoryPayload(turns) {
  var out = [];
  (turns || []).slice(-8).forEach(function (t) {
    if (t && t.question) out.push({ role: "user", content: t.question });
    if (t && t.result && t.result.answer) {
      out.push({
        role: "assistant",
        content: t.result.answer,
        sourceIds: (t.result.sources || []).map(function (s) { return s.id; })
      });
    }
  });
  return out;
}

function saveLastAsk(payload) {
  if (typeof sessionStorage === "undefined") return;
  try { sessionStorage.setItem("sg_ask_last", JSON.stringify(payload)); } catch (e) {}
}

function clearLastAsk() {
  if (typeof sessionStorage === "undefined") return;
  try { sessionStorage.removeItem("sg_ask_last"); } catch (e) {}
}

function setAskFollowup(fu) {
  _askFollowup = fu || null;
  var bar = $("askFollowupBar");
  if (bar) bar.hidden = !_askFollowup;
  var lbl = $("askFollowupLabel");
  if (lbl) {
    if (_askFollowup && _askFollowup.question) {
      var preview = _askFollowup.question.length > 24 ? (_askFollowup.question.slice(0, 24) + "…") : _askFollowup.question;
      lbl.textContent = "正在接着追问：「" + preview + "」";
    } else {
      lbl.textContent = "正在接着上一轮追问";
    }
  }
}

function restoreLastAsk() {
  if (typeof sessionStorage === "undefined") return;
  try {
    var saved = JSON.parse(sessionStorage.getItem("sg_ask_last") || "null");
    if (!saved || !saved.result) return;
    _lastAsk = saved;
    _activeThreadId = saved.threadId || null;
    _askTurns = Array.isArray(saved.turns) ? saved.turns.slice(-8) : [];
    renderChatThreadSelect();
    // 已发出的问题在历史气泡中展示，不填回输入框覆盖用户的新问题。
    if (saved.range) {
      $("askRange").value = saved.range;
      if ($("askRange").dispatchEvent) $("askRange").dispatchEvent(new Event("change"));
    }
    if (saved.start) $("askStart").value = saved.start;
    if (saved.end) $("askEnd").value = saved.end;
    $("askCustomDates").hidden = ($("askRange").value !== "custom");
    renderAskResult(saved.result);
    var card = $("askCard");
    if (card) card.open = true;
  } catch (e) {}
}

$("askRange").addEventListener("change", function () {
  $("askCustomDates").hidden = ($("askRange").value !== "custom");
});

$("btnAskFollowupCancel").onclick = function () {
  setAskFollowup(null);
};

document.querySelectorAll("[data-ask-chip]").forEach(function (b) {
  b.onclick = function () {
    $("askQuestion").value = b.dataset.askChip || "";
    $("askQuestion").focus();
  };
});

var _askCtrl = null;
var _askTimer = null;
var _askDeep = true;
try {
  var savedDeep = localStorage.getItem("sg_ask_deep");
  if (savedDeep === "0") _askDeep = false;
} catch (e) {}

function renderAskDeepBtn() {
  var b = $("btnAskDeep");
  if (!b) return;
  b.textContent = _askDeep ? "深度思考：开" : "深度思考：关";
  if (b.classList && b.classList.toggle) b.classList.toggle("active", _askDeep);
  if (b.setAttribute) b.setAttribute("aria-pressed", _askDeep ? "true" : "false");
}
renderAskDeepBtn();
if ($("btnAskDeep")) {
  $("btnAskDeep").onclick = function () {
    _askDeep = !_askDeep;
    try { localStorage.setItem("sg_ask_deep", _askDeep ? "1" : "0"); } catch (e) {}
    renderAskDeepBtn();
  };
}

$("btnAskCancel").onclick = function () {
  if (_askCtrl) _askCtrl.abort();
};

function renderAskStreaming(question, previewText) {
  var box = $("askResult");
  if (!box) return;
  box.hidden = false;
  syncAskWelcome();
  var h = '<div class="ask-chat-thread">';
  for (var i = 0; i < _askTurns.length; i++) {
    var t = _askTurns[i];
    h += '<div class="ask-turn-user">' + esc(t.question || "").replace(/\n/g, "<br>") + "</div>";
    h += '<div class="ask-turn-ai">' + md(cleanChatProse((t.result && t.result.answer) || "")).replace(/\n/g, "<br>") + "</div>";
  }
  h += '<div class="ask-turn-user">' + esc(question || "").replace(/\n/g, "<br>") + "</div>";
  var cleanPrev = cleanChatProse(previewText);
  h += '<div class="ask-turn-ai ask-streaming" id="askStreamBubble">' +
    (cleanPrev
      ? (md(cleanPrev).replace(/\n/g, "<br>") + '<span class="ask-cursor" aria-hidden="true"></span>')
      : '<span class="hint">' + (_askDeep ? '正在结合记忆深度思考…' : '正在结合你的记忆思考…') + '</span>') +
    "</div></div>";
  box.innerHTML = h;
  scrollChatToBottom();
}

function updateAskStreamBubble(previewText) {
  var el = $("askStreamBubble");
  if (!el) return;
  var cleanPrev = cleanChatProse(previewText);
  if (!cleanPrev) return;
  el.innerHTML = md(cleanPrev).replace(/\n/g, "<br>") + '<span class="ask-cursor" aria-hidden="true"></span>';
  if (_chatFollowing) restoreChatPosition();
}

function streamAsk(reqBody, signal, onPreview) {
  return postEventStream("/api/ask/stream", reqBody, signal, function (payload) {
    if (onPreview && typeof payload.text === "string") onPreview(payload.text);
  });
}

function postEventStream(path, reqBody, signal, onPreview) {
  var generation = _sessionGeneration;
  var opt = {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "Accept": "text/event-stream, application/json" },
    body: JSON.stringify(reqBody)
  };
  if (signal) opt.signal = signal;
  return fetch(path, opt).then(function (r) {
    if (generation !== _sessionGeneration) throw new Error("会话已更换");
    if (r.status === 401) { showLogin(); throw new Error("未登录"); }
    if (!r.ok) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        throw new Error(d.error || d.detail || ("请求失败 " + r.status));
      });
    }
    var ct = (r.headers && r.headers.get) ? (r.headers.get("content-type") || "") : "";
    if (!r.body || typeof r.body.getReader !== "function" || (ct && ct.indexOf("text/event-stream") === -1)) {
      return r.json();
    }
    var reader = r.body.getReader();
    var decoder = new TextDecoder("utf-8");
    var buf = "";
    var finalResult = null;
    var streamErr = null;
    function consumeBlocks(flush) {
      var parts = buf.split("\n\n");
      buf = flush ? "" : parts.pop();
      parts.forEach(function (block) {
        var evName = "message";
        var dataLines = [];
        block.split("\n").forEach(function (line) {
          line = line.replace(/\r$/, "");
          if (line.indexOf("event:") === 0) evName = line.slice(6).trim();
          else if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).trim());
        });
        if (!dataLines.length) return;
        try {
          var payload = JSON.parse(dataLines.join("\n"));
          if (evName === "preview" && payload && onPreview) {
            onPreview(payload);
          } else if (evName === "done") {
            finalResult = payload;
          } else if (evName === "error") {
            streamErr = new Error((payload && payload.detail) || "生成失败，请稍后重试");
          }
        } catch (e) {}
      });
    }
    function pump() {
      return reader.read().then(function (chunk) {
        if (generation !== _sessionGeneration) {
          if (reader.cancel) Promise.resolve(reader.cancel()).catch(function () {});
          throw new Error("会话已更换");
        }
        if (chunk.done) {
          buf += decoder.decode();
          consumeBlocks(true);
          if (streamErr) throw streamErr;
          if (!finalResult) throw new Error("流式连接意外中断，请重试");
          return finalResult;
        }
        buf += decoder.decode(chunk.value, { stream: true });
        consumeBlocks(false);
        if (streamErr) {
          try { reader.cancel(); } catch (e) {}
          throw streamErr;
        }
        return pump();
      });
    }
    return pump();
  });
}

$("btnAsk").onclick = function () {
  var q = ($("askQuestion").value || "").trim();
  if (!q) { toast("请先输入想聊的内容"); return; }
  ++_chatLoad;
  var epoch = ++_chatEpoch;
  var rng = computeAskRange($("askRange").value, $("askStart").value, $("askEnd").value);
  var btn = $("btnAsk");
  var cancelBtn = $("btnAskCancel");
  var errBox = $("askError");
  errBox.hidden = true;
  errBox.textContent = "";
  btn.disabled = true;
  if (cancelBtn) cancelBtn.hidden = false;
  var t0 = Date.now();
  var gotPreview = false;
  $("askStatus").textContent = "正在检索记忆…(0s)";
  clearInterval(_askTimer);
  _askTimer = setInterval(function () {
    var sec = Math.round((Date.now() - t0) / 1000);
    $("askStatus").textContent = (gotPreview ? "正在生成回复…" : "正在检索记忆…") + "(" + sec + "s)";
  }, 1000);
  _askCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  var reqBody = { question: q, start: rng.start, end: rng.end, save_thread: true, deep: _askDeep };
  if (_activeThreadId) reqBody.thread_id = _activeThreadId;
  if (_askFollowup) reqBody.followup = _askFollowup;
  var hist = buildAskHistoryPayload(_askTurns);
  if (hist.length) reqBody.history = hist;
  // 立即上屏用户气泡，不等接口返回
  $("askQuestion").value = "";
  if ($("askQuestion").dispatchEvent) $("askQuestion").dispatchEvent(new Event("input"));
  renderAskStreaming(q, "");
  streamAsk(reqBody, _askCtrl ? _askCtrl.signal : undefined, function (previewText) {
    if (epoch !== _chatEpoch) return;
    gotPreview = true;
    updateAskStreamBubble(previewText);
  }).then(function (res) {
    if (epoch !== _chatEpoch) {
      if (_authenticated && res.threadId) loadChatThreads();
      return;
    }
    $("askStatus").textContent = "";
    if (res.threadId) {
      _activeThreadId = res.threadId;
      loadChatThreads();
    }
    _askTurns = _askTurns.concat([{ question: q, result: res }]).slice(-16);
    _lastAsk = {
      question: q,
      range: $("askRange").value,
      start: $("askStart").value,
      end: $("askEnd").value,
      result: res,
      turns: _askTurns,
      threadId: _activeThreadId
    };
    saveLastAsk(_lastAsk);
    setAskFollowup(null);
    renderAskResult(res, true);
    renderChatThreadSelect();
  }).catch(function (e) {
    if (epoch !== _chatEpoch) return;
    $("askStatus").textContent = "";
    var field = $("askQuestion");
    var hasNext = !!field.value.trim();
    if (!hasNext) {
      field.value = q;
      if (field.dispatchEvent) field.dispatchEvent(new Event("input"));
    }
    if (_askTurns.length) renderAskResult(_askTurns[_askTurns.length - 1].result, true);
    else { $("askResult").hidden = true; $("askResult").innerHTML = ""; syncAskWelcome(); }
    var cancelled = e && e.name === "AbortError";
    if (cancelled && !hasNext) {
      toast("已取消本次发送");
      return;
    }
    errBox.hidden = false;
    errBox.textContent = cancelled ? "已取消上一条。" : (e.message || "没有收到回复，请稍后重试。");
    if (hasNext) {
      var recover = document.createElement("button");
      recover.className = "btn small ghost";
      recover.textContent = "找回上一条";
      recover.onclick = function () {
        field.value = q + (field.value ? "\n\n" + field.value : "");
        if (field.dispatchEvent) field.dispatchEvent(new Event("input"));
        errBox.hidden = true;
        field.focus();
      };
      errBox.appendChild(recover);
    }
  }).finally(function () {
    if (epoch !== _chatEpoch) return;
    clearInterval(_askTimer);
    _askTimer = null;
    _askCtrl = null;
    btn.disabled = false;
    if (cancelBtn) cancelBtn.hidden = true;
    if ($("askResult").hidden) scrollChatToBottom();
    else restoreChatPosition();
  });
};

/* ---- Android APK 原生壳衔接：分享直达草稿 + 返回键分级响应 ---- */
window.__sgIncomingShare = function (text) {
  var t = String(text || "").trim();
  if (!t) return false;
  if (!_authenticated) {
    _sharedBeforeLogin.push(t);
    return true;
  }
  if (typeof switchPane === "function") switchPane("record");
  var input = $("inRaw");
  if (!input) return false;
  input.value = input.value ? (input.value + "\n\n" + t) : t;
  saveDraft();
  if (typeof setFocusWriter === "function") setFocusWriter(true);
  else if (input.focus) input.focus();
  toast("已接收分享文字到草稿框");
  return true;
};

window.__sgHandleBack = function () {
  if (typeof closePrivacyCurtain === "function" && closePrivacyCurtain()) return true;
  if ($("sourceSheet") && $("sourceSheet").open) { $("sourceSheet").close(); return true; }
  if (typeof closeAlmanacDeck === "function" && closeAlmanacDeck(false)) return true;
  if ($("storyDirectory") && $("storyDirectory").open) { $("storyDirectory").close(); return true; }
  if ($("writerModes") && $("writerModes").open) { $("writerModes").close(); return true; }
  if (typeof closeCardActionSheet === "function" && closeCardActionSheet()) return true;
  if (typeof closeAppearanceDialog === "function" && closeAppearanceDialog()) return true;
  if (typeof setPureScenery === "function" && setPureScenery(false)) return true;
  if (typeof setFocusWriter === "function" && setFocusWriter(false)) return true;
  if (typeof closeAppMenu === "function" && closeAppMenu()) return true;
  if (document.body.dataset && document.body.dataset.pane === "log" &&
      typeof reflectionRequest !== "undefined" && reflectionRequest && $("btnStoryBack")) {
    $("btnStoryBack").click();
    return true;
  }
  if (!_readingMode && typeof setLogPanel === "function" && setLogPanel(null)) return true;
  if (_chatSidebarOpen) {
    setChatSidebarOpen(false);
    return true;
  }
  if (_editingEntry !== null) {
    if (_editorBusy) return true;
    if (_editorUnsaved && !confirm("本机草稿未保存，仍要退出编辑吗？")) return true;
    _editingEntry = null;
    renderLog();
    return true;
  }
  if (typeof closeCoverPicker === "function" && closeCoverPicker()) return true;
  if (typeof closeFutureLettersDialog === "function" && closeFutureLettersDialog()) return true;
  if (typeof closeSentenceSheet === "function" && closeSentenceSheet()) return true;
  if (typeof closeReaderPopups === "function" && closeReaderPopups()) return true;
  if (typeof _timelineZoom !== "undefined" && _timelineZoom > 1 && typeof setTimelineZoom === "function") {
    setTimelineZoom(1);
    return true;
  }
  if (_readingMode) {
    if (typeof closeReaderWithFlip === "function") closeReaderWithFlip();
    else setReadingMode(false);
    return true;
  }
  var activeTab = document.querySelector("#navTabs button.active");
  if (activeTab && activeTab.dataset && activeTab.dataset.pane && activeTab.dataset.pane !== "record") {
    if (typeof switchPane === "function") switchPane("record");
    return true;
  }
  return false;
};

(function consumeShareQuery() {
  if (typeof location === "undefined" || !location.search) return;
  try {
    var params = new URLSearchParams(location.search);
    var parts = [params.get("share_title"), params.get("share_text"), params.get("share_url")]
      .map(function (s) { return (s || "").trim(); }).filter(Boolean);
    var shared = parts.join("\n");
    if (!shared) return;
    window.__sgIncomingShare(shared);
    params.delete("share_title");
    params.delete("share_text");
    params.delete("share_url");
    var qs = params.toString();
    if (typeof history !== "undefined" && history.replaceState) {
      history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + (location.hash || ""));
    }
  } catch (e) {}
})();

/* ---- 语音输入（便捷入口） ---- */
(function setupVoiceInput() {
  var btn = $("btnVoice");
  var statusEl = $("voiceStatus");
  var rec = null;
  var listening = false;
  var baseValue = "";
  var committed = "";

  function setStatus(msg) {
    statusEl.textContent = msg || "";
    statusEl.hidden = !msg;
  }

  btn.onclick = function () {
    var SR = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SR) {
      $("inRaw").focus();
      setStatus("当前浏览器不支持网页实时转写，可直接点键盘麦克风语音输入，或导入备忘录 TXT。");
      toast("请直接点手机键盘上的麦克风图标语音输入");
      return;
    }
    if (listening && rec) {
      rec.stop();
      return;
    }
    rec = new SR();
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    baseValue = $("inRaw").value;
    committed = "";
    listening = true;
    btn.querySelector("span").textContent = "停止语音";
    if (btn.classList && btn.classList.add) btn.classList.add("voice-active");
    setStatus("正在聆听中文口述，可随时点击停止…");

    rec.onresult = function (event) {
      var interim = "";
      committed = "";
      for (var i = 0; i < event.results.length; i++) {
        var r = event.results[i];
        if (r.isFinal) committed += r[0].transcript;
        else interim += r[0].transcript;
      }
      var sep = baseValue && !/[\s\n]$/.test(baseValue) ? "\n" : "";
      $("inRaw").value = baseValue + (committed || interim ? sep + committed + interim : "");
      saveDraft();
    };
    rec.onerror = function (event) {
      var code = event && event.error;
      if (code === "not-allowed" || code === "service-not-allowed") {
        setStatus("未获得麦克风权限，也可直接使用手机键盘自带语音输入。");
      } else if (code !== "aborted") {
        setStatus("语音识别中断（" + (code || "未知") + "），已保留当前文字。");
      }
    };
    rec.onend = function () {
      listening = false;
      btn.querySelector("span").textContent = "语音输入";
      if (btn.classList && btn.classList.remove) btn.classList.remove("voice-active");
      saveDraft();
      if (committed) setStatus("语音转写已加入草稿，可继续补充或提交处理。");
    };
    try { rec.start(); } catch (e) {
      listening = false;
      btn.querySelector("span").textContent = "语音输入";
      setStatus("无法启动语音识别，请直接使用键盘语音或导入备忘录。");
    }
  };
})();

/* ---- 戒色天数记录（隐私独立，不主动发给 AI） ---- */
function abstinenceMilestone(days) {
  var d = +days || 0;
  var marks = [365, 180, 90, 60, 30, 14, 7, 3];
  for (var i = 0; i < marks.length; i++) {
    if (d >= marks[i]) return "已满 " + marks[i] + " 天";
  }
  return d >= 1 ? "稳步推进中" : "";
}

function renderAbstinence() {
  var box = $("streakCard");
  if (!box) return;
  var data = state.abstinence || { active: null, currentDays: 0, bestDays: 0, totalRelapses: 0, history: [] };
  var active = data.active;
  var curDays = +data.currentDays || 0;
  if ($("streakBrief")) $("streakBrief").textContent = active ? curDays + " 天" : "";
  var bestDays = +data.bestDays || 0;
  var hist = Array.isArray(data.history) ? data.history : [];
  var title = _streakDiscreet ? "自律天数" : "戒色天数";
  var resetLabel = _streakDiscreet ? "重新计时" : "记录破戒 / 重新计时";
  var today = data.today || todayKey();

  var h = '<div class="streak-head">' +
    '<h2>' + esc(title) + '</h2>' +
    '<button type="button" class="btn ghost small" id="btnStreakDiscreet">' + (_streakDiscreet ? "显示原名" : "低调显示") + '</button>' +
    '</div>';

  if (!active) {
    h += '<p class="hint" style="margin:8px 0 10px">开始记录连续天数，支持随时补设起始日期。记录仅你可见，不会自动发给 AI。</p>' +
      '<div class="row">' +
        '<button type="button" class="btn small" id="btnStreakStartNow">从今天开始</button>' +
        '<button type="button" class="btn ghost small" id="btnStreakEditToggle">补设起始日</button>' +
      '</div>';
    if (_streakPanel === "start") {
      h += '<div class="streak-panel">' +
        '<label class="fld" for="streakStartInput">选择已开始的日期</label>' +
        '<input type="date" id="streakStartInput" value="' + esc(today) + '" max="' + esc(today) + '">' +
        '<div class="row" style="margin-top:8px">' +
          '<button type="button" class="btn small" id="btnStreakStartSave">开始计时</button>' +
          '<button type="button" class="btn ghost small" id="btnStreakPanelCancel">取消</button>' +
        '</div></div>';
    }
  } else {
    var ms = abstinenceMilestone(curDays);
    h += '<div class="streak-main">' +
      '<div class="streak-count-wrap"><span class="streak-days">' + esc(curDays) + '</span><span class="streak-unit">天</span>' +
      (ms ? ' <span class="chip ok">' + esc(ms) + '</span>' : '') + '</div>' +
      '<span class="hint">进行第 ' + esc(curDays + 1) + ' 天</span>' +
      '</div>' +
      '<div class="streak-meta">' +
        '<span>始于 ' + esc(active.startDate) + '</span>' +
        '<span>历史最长 ' + esc(bestDays) + ' 天</span>' +
        (hist.length ? '<span>已记录 ' + esc(hist.length) + ' 轮</span>' : '') +
      '</div>' +
      '<div class="row">' +
        '<button type="button" class="btn ghost small" id="btnStreakEditToggle">调整起始日</button>' +
        '<button type="button" class="btn danger small" id="btnStreakResetToggle">' + esc(resetLabel) + '</button>' +
      '</div>';

    if (_streakPanel === "start") {
      h += '<div class="streak-panel">' +
        '<label class="fld" for="streakStartInput">调整本轮起始日期</label>' +
        '<input type="date" id="streakStartInput" value="' + esc(active.startDate) + '" max="' + esc(today) + '">' +
        '<div class="row" style="margin-top:8px">' +
          '<button type="button" class="btn small" id="btnStreakStartSave">保存起始日</button>' +
          '<button type="button" class="btn ghost small" id="btnStreakPanelCancel">取消</button>' +
        '</div></div>';
    } else if (_streakPanel === "reset") {
      h += '<div class="streak-panel">' +
        '<p class="hint" style="margin:0 0 6px">会保存本轮天数与复盘备注到下方历史，再重新计时。</p>' +
        '<label class="fld" for="streakResetDate">重新开始日期</label>' +
        '<input type="date" id="streakResetDate" value="' + esc(today) + '" min="' + esc(active.startDate) + '" max="' + esc(today) + '">' +
        '<label class="fld" for="streakResetNote">触发原因 / 下次应对（选填）</label>' +
        '<input type="text" id="streakResetNote" maxlength="300" placeholder="例如：熬夜刷手机太晚，下次十一点前把手机放书桌">' +
        '<div class="row" style="margin-top:8px">' +
          '<button type="button" class="btn warn small" id="btnStreakResetConfirm">确认重新计时</button>' +
          '<button type="button" class="btn ghost small" id="btnStreakPanelCancel">取消</button>' +
        '</div></div>';
    }
  }

  if (hist.length) {
    h += '<details class="streak-history"><summary>历史记录（' + esc(hist.length) + ' 轮 · 最长 ' + esc(bestDays) + ' 天）</summary><div>' +
      hist.map(function (item) {
        return '<div class="streak-hist-item"><div class="streak-hist-tx">' +
          '<div><b>' + esc(item.days) + ' 天</b> <span class="hint">' + esc(item.startDate) + ' → ' + esc(item.endDate) + '</span></div>' +
          (item.note ? '<div class="streak-hist-note">' + esc(item.note) + '</div>' : '') +
          '</div><button type="button" class="btn ghost small" data-streak-del="' + esc(item.id) + '" aria-label="删除这条记录">✕</button></div>';
      }).join("") +
      '</div></details>';
  }

  box.innerHTML = h;

  var discBtn = $("btnStreakDiscreet");
  if (discBtn) {
    discBtn.onclick = function () {
      _streakDiscreet = !_streakDiscreet;
      try { localStorage.setItem("sg_streak_discreet", _streakDiscreet ? "1" : "0"); } catch (e) {}
      renderAbstinence();
    };
  }
  var startNow = $("btnStreakStartNow");
  if (startNow) {
    startNow.onclick = function () {
      startNow.disabled = true;
      api("PUT", "/api/abstinence/start", { startDate: todayKey() }).then(function (res) {
        state.abstinence = res;
        _streakPanel = "";
        renderAbstinence();
        toast("已开始计时，加油");
      }).catch(function (e) { toast(e.message); startNow.disabled = false; });
    };
  }
  var editToggle = $("btnStreakEditToggle");
  if (editToggle) {
    editToggle.onclick = function () {
      _streakPanel = _streakPanel === "start" ? "" : "start";
      renderAbstinence();
    };
  }
  var resetToggle = $("btnStreakResetToggle");
  if (resetToggle) {
    resetToggle.onclick = function () {
      _streakPanel = _streakPanel === "reset" ? "" : "reset";
      renderAbstinence();
    };
  }
  var cancelBtn = $("btnStreakPanelCancel");
  if (cancelBtn) {
    cancelBtn.onclick = function () {
      _streakPanel = "";
      renderAbstinence();
    };
  }
  var startSave = $("btnStreakStartSave");
  if (startSave) {
    startSave.onclick = function () {
      var val = ($("streakStartInput").value || "").trim();
      if (!val) { toast("请选择起始日期"); return; }
      startSave.disabled = true;
      api("PUT", "/api/abstinence/start", { startDate: val }).then(function (res) {
        state.abstinence = res;
        _streakPanel = "";
        renderAbstinence();
        toast("起始日期已更新");
      }).catch(function (e) { toast(e.message); startSave.disabled = false; });
    };
  }
  var resetConfirm = $("btnStreakResetConfirm");
  if (resetConfirm) {
    resetConfirm.onclick = function () {
      var rDate = ($("streakResetDate").value || "").trim() || todayKey();
      var rNote = ($("streakResetNote").value || "").trim();
      resetConfirm.disabled = true;
      api("POST", "/api/abstinence/reset", { date: rDate, note: rNote }).then(function (res) {
        state.abstinence = res;
        _streakPanel = "";
        renderAbstinence();
        toast("已记录本轮，重新开始计时");
      }).catch(function (e) { toast(e.message); resetConfirm.disabled = false; });
    };
  }
  box.querySelectorAll("[data-streak-del]").forEach(function (b) {
    b.onclick = function () {
      if (!confirm("删除这条历史记录？")) return;
      api("DELETE", "/api/abstinence/" + encodeURIComponent(b.dataset.streakDel)).then(function (res) {
        state.abstinence = res;
        renderAbstinence();
        toast("已删除");
      }).catch(function (e) { toast(e.message); });
    };
  });
}

clearBootCache();
$("app").hidden = true;
$("navTabs").hidden = true;
$("loginPane").hidden = true;
// 必须等离线模块完成注册，避免冷启动时网络比脚本加载更早失败。
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", refreshAll, {once:true});
else refreshAll();

// 浏览器返回缓存可能保留上次的页面，恢复时重新校验会话。
if (window.addEventListener) {
  window.addEventListener("pagehide", function (event) {
    if (event.persisted) {
      $("app").hidden = true;
      $("navTabs").hidden = true;
    }
  });
  window.addEventListener("pageshow", function (event) {
    if (event.persisted) location.reload();
  });
}
