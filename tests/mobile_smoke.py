"""可选的移动端流程检查。需 Playwright Chromium，使用虚构日记与内存数据库。

在仓库根目录运行 python tests/mobile_smoke.py [截图目录]。
"""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.update(
    DATABASE_URL="host=127.0.0.1 port=55439 dbname=shiguang_test user=postgres sslmode=disable",
    SHIGUANG_PASSWORD="local-test-only", ZHIPU_API_KEY="mock", DEEPSEEK_API_KEY="",
)
from test_features import EndpointFeatureTests, llm

JOURNALS = [
    ("2026-05-04", "一件想做的事", "沿着河岸慢慢跑了三公里。以前总想先买齐装备，再等一段空闲的时间。我想试试早上出门十分钟，看看能不能坚持。"),
    ("2026-06-15", "夏日傍晚的风", "跑完步，天还没全暗。绕到湖边坐了一会儿，看水面一点点变成橘色。这次没有看配速，只记得风很舒服。"),
    ("2026-07-24", "把清晨留给自己", "今天起床后没有急着看手机。换上跑鞋就出了门，山间的小路很安静。\n\n我终于找到适合自己的节奏，不想跑远的时候，在树下走走也很好。"),
]


def seed(svc):
    from datetime import datetime
    from app import dates as app_dates
    now_sh = datetime.now(app_dates.SHANGHAI)
    hh = f"{now_sh.hour:02d}:18:00"
    points = []
    for date, title, raw in JOURNALS:
        eid = svc._insert_entry(date, raw, "# " + title + "\n" + raw)
        svc.sqlite_conn.execute("UPDATE entries SET created_at=? WHERE id=?", (f"{date} {hh}", eid))
        points.append({"id": eid, "quote": raw.split("\n")[0]})
    svc.sqlite_conn.execute("INSERT INTO archive(section,text,status) VALUES('长期偏好','喜欢在傍晚去湖边跑步','active')")
    svc.sqlite_conn.execute(
        "INSERT INTO future_letters(title, content, open_date, created_at) VALUES('给年底的自己', '希望你依然保持慢跑和记录的习惯，不必急着追赶谁。', '2026-01-01', '2026-05-04 22:00:00')"
    )
    svc.sqlite_conn.commit()
    reply = {"threads": [{"title": "跑步这件事，什么算是坚持？", "points": points,
                          "insight": "起初你在意能否坚持，后来似乎更在意每次出门时的感受。"}]}
    almanac_reply = {
        "headline": "从在意能不能坚持，到把清晨留给自己",
        "cards": [
            {
                "kind": "loop",
                "kicker": "反复出现的循环",
                "title": "总想先准备充分再开始",
                "body": "以前总想买齐装备、等一段完整空闲再出门，反而让第一步变得沉重。",
                "steps": ["想要开始", "等装备与空闲", "迟迟未出门"],
                "accent": "snow",
                "refs": [{"id": points[0]["id"], "quote": points[0]["quote"]}],
            },
            {
                "kind": "prediction",
                "kicker": "没发生的担忧",
                "title": "不盯配速反而跑得更久",
                "body": "原以为不给自己设严格目标就会松懈，结果放慢脚步后，傍晚的风和清晨的小路都成了继续出门的理由。",
                "before": "担心不看配速就难以坚持",
                "after": "在湖边和山路找到了自己的节奏",
                "accent": "lake",
                "refs": [{"id": points[1]["id"], "quote": points[1]["quote"]}],
            },
            {
                "kind": "milestone",
                "kicker": "悄悄完成的第一次",
                "title": "起床后没有急着看手机",
                "body": "换上跑鞋就出门，在山间树下走走也觉得很好——这是节奏真正属于自己的时刻。",
                "accent": "forest",
                "refs": [{"id": points[2]["id"], "quote": points[2]["quote"]}],
            },
        ],
    }
    def fake_glm(prompt, *args, **kwargs):
        sys_p = kwargs.get("system_prompt") or ""
        if "成长年鉴" in sys_p:
            return json.dumps(almanac_reply, ensure_ascii=False)
        return json.dumps(reply, ensure_ascii=False)
    patch.object(llm, "call_glm", side_effect=fake_glm).start()


def check(page, client, output):
    errors = []
    signed_out = False

    def handle(route):
        req = route.request
        parts = urlsplit(req.url)
        if parts.hostname != "sg.test":
            errors.append(("unexpected network request", parts.hostname))
            return route.abort()
        path = parts.path + ("?" + parts.query if parts.query else "")
        resp = client.request(req.method, path, content=req.post_data_buffer,
                              headers={"content-type": "application/json"})
        if resp.status_code >= 400 and not (signed_out and resp.status_code == 401 and parts.path == "/api/bootstrap"):
            errors.append((parts.path, resp.status_code))
        body = resp.content
        if resp.status_code == 200 and parts.path == "/api/bootstrap":
            # 固定首页回顾，确保不同日期运行时均能回看后续。
            data = resp.json()
            data["revisit"] = {"id": 1, "date": JOURNALS[0][0], "excerpt": JOURNALS[0][2], "summary": JOURNALS[0][2]}
            body = json.dumps(data).encode()
        route.fulfill(status=resp.status_code, body=body, content_type=resp.headers.get("content-type"))

    def capture(name):
        page.wait_for_timeout(300)
        overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        assert overflow <= 0, (name, overflow)
        if output:
            page.screenshot(path=output / (name + ".png"))

    def check_story_modes():
        page.wait_for_selector(".story-switch:enabled")
        page.wait_for_selector(".story-point")
        assert page.inner_text(".story-controls strong") == "快速结果"
        assert page.inner_text(".story-switch") == "深度重算"
        before = llm.call_glm.call_count
        click(".story-switch")
        page.wait_for_selector('.story-controls strong:text-is("深度结果")')
        assert llm.call_glm.call_args.kwargs["thinking"] and llm.call_glm.call_args.kwargs["deep"]
        click(".story-switch")
        page.wait_for_selector('.story-controls strong:text-is("快速结果")')
        assert llm.call_glm.call_count == before + 1

    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(5000)
    page.route("**/*", handle)
    page.add_init_script("""Math.random = () => 0.01;
        Object.defineProperty(navigator, "clipboard", {
          value: {writeText: async text => { window.lastCopy = text; }}
        });""")
    click = page.click
    page.goto("https://sg.test/")
    page.wait_for_selector("#navTabs")
    capture("home")
    page.wait_for_selector("#sceneCaption")
    click("#btnRevisitNext")
    page.wait_for_selector("#btnRevisitPrev:enabled")
    other = page.get_attribute("#btnRevisitOpen", "data-source")
    assert other and other != "1"
    click("#btnRevisitPrev")
    assert page.get_attribute("#btnRevisitOpen", "data-source") == "1"
    click("#btnRevisitNext")
    assert page.get_attribute("#btnRevisitOpen", "data-source") == other
    click("#btnRevisitPrev")
    click("#revisitExcerpt")
    page.wait_for_selector("#sourceContent h2")
    click("#sourceReturn")
    # Parallel moments switcher inside revisit card
    click("#btnRevisitTabPar")
    page.wait_for_selector(".parallel-item")
    assert page.locator("#btnRevisitNext").is_hidden()
    capture("parallel")
    click("#btnRevisitTabAnn")
    # Quick jot capture (zero AI wait)
    click("#btnQuickJot")
    page.fill("#quickJotInput", "刚才突然意识到，我可能一直在追求别人认可的优秀。")
    click("#btnQuickJotSave")
    page.wait_for_selector('.jot-item')
    if page.locator("#toast.show").is_visible():
        assert page.locator("#toast.show").bounding_box()["y"] < 80
    capture("quick-jot")
    click("#quickNotesFold > summary")
    click("#scenerySpacer")
    assert page.evaluate('document.body.classList.contains("pure-scenery")')
    capture("pure-scenery")
    assert page.evaluate("window.__sgHandleBack()")
    assert not page.evaluate('document.body.classList.contains("pure-scenery")')
    click("#btnWriteFocus")
    assert page.locator("#navTabs").is_hidden()
    check_note_paste(page, capture)
    page.fill("#inRaw", "走到湖边的时候，刚好赶上落日。\n\n以前总想着跑完五公里，今天却想多停一会儿，把这片天看完。")
    assert "草稿已存本机" in page.inner_text("#draftStatus")
    capture("writing")
    draft = page.input_value("#inRaw")
    click("#chooseMode")
    capture("modes")
    click('[data-mode-value="/深度复盘"]')
    assert page.input_value("#inMode") == "/深度复盘"
    assert page.inner_text("#writerModeLabel") == "深度复盘"
    click("#chooseMode")
    page.keyboard.press("Escape")
    assert page.locator("#writerModes").is_hidden()
    assert page.locator("#inRaw").is_visible()
    click("#chooseMode")
    assert page.evaluate("window.__sgHandleBack()")
    assert page.locator("#inRaw").is_visible()
    click("#chooseMode")
    click('[data-mode-value=""]')
    assert page.input_value("#inRaw") == draft
    page.set_viewport_size({"width": 390, "height": 455})
    capture("short")
    click("#btnWriteDone")
    assert page.input_value("#inRaw").endswith("看完。")
    assert "继续未完成的记录" in page.inner_text("#writerPromptTitle")
    assert page.inner_text("#btnWriteFocus") == "继续写"
    assert "字" in page.inner_text("#draftBrief")
    page.set_viewport_size({"width": 390, "height": 844})
    capture("continue")
    click("#btnWriteFocus")
    assert page.evaluate("window.__sgHandleBack()")
    assert page.locator("#navTabs").is_visible()
    click("#btnSettings")
    capture("menu")
    grip = page.locator("#appMenu .sheet-handle").bounding_box()
    page.mouse.move(170, grip["y"] + 12)
    page.mouse.down()
    page.mouse.move(170, grip["y"] + 112, steps=5)
    page.mouse.up()
    page.wait_for_selector("#appMenu", state="hidden")
    click("#btnSettings")
    # Appearance & Reading settings dialog + favorite scenery
    click("#btnOpenAppearance")
    page.wait_for_selector("#appearanceDialog[open]")
    click("#btnApFavCurrent")
    page.wait_for_selector("#apFavList .ap-fav-card")
    assert "已收藏" in page.inner_text("#btnApFavCurrent")
    # Slider live preview lowers backdrop dim while dragging and restores on release
    page.locator("#apBlur").dispatch_event("pointerdown")
    assert page.locator("#appearanceDialog.is-previewing").count() == 1
    page.locator("#apBlur").dispatch_event("pointerup")
    assert page.locator("#appearanceDialog.is-previewing").count() == 0
    capture("appearance")
    click("#btnCloseAppearance")
    # Offline outbox queue UI verification (4-state badges)
    page.evaluate("""() => {
      return enqueueOfflineSubmission({ request_id: 'smoke-off-1', raw: '傍晚散步突然冒出的想法，先保存在本机离线队列。', mode: '', date: '2026-12-27' });
    }""")
    page.wait_for_selector("#offlineOutboxRecord .off-badge.st-queued")
    capture("offline-queue")
    page.evaluate("""() => removeOfflineOutboxItem('smoke-off-1')""")
    click("#btnRevisitLater")
    page.wait_for_selector(".story-point")
    click("#btnStoryBack")
    click("#btnRevisitLater")
    page.wait_for_selector(".story-refresh")
    click(".story-refresh")
    check_story_modes()
    click(".story-point")
    page.wait_for_selector(".story-source mark")
    capture("story")
    click(".story-source button")
    page.wait_for_selector("#sourceSheet[open] mark")
    assert page.inner_text("#sourceReturn") == "返回后来呢"
    assert page.inner_text("#sourceContent mark") == JOURNALS[0][2]
    capture("source")
    click(".source-meta button:first-child")
    assert page.locator("#sourceContent mark").count() == 0
    click(".source-meta button:last-child")
    assert page.locator("#sourceContent mark").count() == 1
    assert page.evaluate("window.__sgHandleBack()")
    assert page.locator("#sourceSheet").is_hidden()
    assert page.locator(".story-source mark").is_visible()
    before = llm.call_glm.call_count
    click("#navTabs [data-pane=chat]")
    click("#navTabs [data-pane=log]")
    assert page.locator(".story-source mark").is_visible()
    assert llm.call_glm.call_count == before
    click(".story-source button")
    click("#sourceTimeline:enabled")
    page.wait_for_selector('#tlReader[data-eid="1"]')
    page.evaluate("window.scrollTo(0, 0)")
    assert page.get_attribute(".mrail-node.is-current", "data-mrail-ym") == "2026-05"
    page.wait_for_selector("#toast.show", state="hidden")
    capture("log")
    page.press('[data-tl-select="1"]', "ArrowLeft")
    page.wait_for_selector('#tlReader[data-eid="2"]')
    assert page.evaluate('document.activeElement.dataset.tlSelect') == "2"
    assert page.locator('.tl-card[tabindex="0"]').count() == 1
    assert page.get_attribute(".mrail-node.is-current", "data-mrail-ym") == "2026-06"
    page.keyboard.press("ArrowRight")
    page.wait_for_selector('#tlReader[data-eid="1"]')
    assert page.get_attribute(".mrail-node.is-current", "data-mrail-ym") == "2026-05"
    # Tap outline trigger to FLIP-open standalone ebook reader
    click('[data-open-reader="1"]')
    page.wait_for_selector("#logList.is-reading")
    assert page.locator("#tlReader .journal-text").is_visible()
    page.wait_for_selector("#toast.show", state="hidden")
    capture("read")
    # Native physics gesture 1: live drag right inside reader peeks prev entry (#2) & turns page smoothly
    page.evaluate("""() => {
      const box = $("logList");
      const target = $("tlReader").querySelector(".journal-text");
      function fire(type, x, y) {
        const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y });
        const ev = new TouchEvent(type, {
          touches: type === "touchend" ? [] : [touch],
          targetTouches: type === "touchend" ? [] : [touch],
          changedTouches: [touch], bubbles: true, cancelable: true
        });
        target.dispatchEvent(ev);
      }
      fire("touchstart", 110, 360);
      fire("touchmove", 150, 362);
      fire("touchmove", 225, 364);
    }""")
    page.wait_for_selector("#readerEdgePeek:not([hidden]).is-ready")
    assert page.locator("#tlReaderWrap").bounding_box()["x"] > 60
    capture("gesture-reader-peek")
    page.evaluate("""() => {
      const target = $("tlReader").querySelector(".journal-text");
      const touch = new Touch({ identifier: 1, target, clientX: 245, clientY: 364, pageX: 245, pageY: 364 });
      target.dispatchEvent(new TouchEvent("touchend", { touches: [], targetTouches: [], changedTouches: [touch], bubbles: true, cancelable: true }));
    }""")
    page.wait_for_selector('#tlReader[data-eid="2"]')
    # Native physics gesture 2: left-edge drag scales down reader revealing timeline behind, then dismisses
    page.evaluate("""() => {
      const target = $("tlReader").querySelector(".journal-text");
      function fire(type, x, y) {
        const touch = new Touch({ identifier: 2, target, clientX: x, clientY: y, pageX: x, pageY: y });
        target.dispatchEvent(new TouchEvent(type, {
          touches: type === "touchend" ? [] : [touch],
          targetTouches: type === "touchend" ? [] : [touch],
          changedTouches: [touch], bubbles: true, cancelable: true
        }));
      }
      fire("touchstart", 12, 340);
      fire("touchmove", 55, 344);
      fire("touchmove", 165, 352);
    }""")
    page.wait_for_selector("#logList.is-dismissing")
    assert "松手返回" in page.inner_text("#readerDismissPill")
    capture("gesture-reader-dismiss")
    page.evaluate("""() => {
      const target = $("tlReader").querySelector(".journal-text");
      const touch = new Touch({ identifier: 2, target, clientX: 185, clientY: 356, pageX: 185, pageY: 356 });
      target.dispatchEvent(new TouchEvent("touchend", { touches: [], targetTouches: [], changedTouches: [touch], bubbles: true, cancelable: true }));
    }""")
    page.wait_for_selector("#logList:not(.is-reading)")
    # Re-enter entry 1 reader for remaining checks
    click('[data-tl-select="1"]')
    click('[data-open-reader="1"]')
    page.wait_for_selector("#logList.is-reading")
    click('.reader-quick-copy [data-copy-title]')
    assert page.evaluate("window.lastCopy") == JOURNALS[0][1]
    click('.reader-quick-copy [data-copy]')
    assert page.evaluate("window.lastCopy") == JOURNALS[0][2]
    click("#btnReaderIndex")
    assert page.locator('[data-reader-jump="advice"]').count() == 0
    page.keyboard.press("Escape")
    assert page.locator("#readerIndex").is_hidden()
    assert page.locator("#logList.is-reading").is_visible()
    click(".reader-later-btn")
    page.wait_for_selector(".story-point")
    click("#btnStoryBack")
    page.wait_for_selector("#logList.is-reading")
    assert page.locator("#tlReader .journal-text").is_visible()
    # Typography settings (Aa)
    click("#btnReaderPrefs")
    click('[data-rp-key="theme"][data-rp-val="warm"]')
    assert page.get_attribute("#logList", "data-reader-theme") == "warm"
    capture("read-prefs")
    click("#btnReaderPrefs")
    # Sentence action sheet (right-click sentence -> save to 我的摘录)
    page.locator("#tlReader .reader-sent").first.click(button="right")
    page.wait_for_selector("#sentenceActionSheet:not([hidden])")
    capture("sentence-sheet")
    click("#btnSentSave")
    page.wait_for_selector("#sentenceActionSheet", state="hidden")
    # More menu (···): copy title, copy body, switch tab, edit draft persistence
    click("#btnReaderMore")
    click('#readerMoreMenu [data-copy-title="1"]')
    assert page.evaluate("window.lastCopy") == JOURNALS[0][1]
    click("#btnReaderMore")
    click('#readerMoreMenu [data-copy="1"]')
    assert page.evaluate("window.lastCopy") == JOURNALS[0][2]
    click("#btnReaderMore")
    click('#readerMoreMenu [data-reader-tab="复盘"]')
    assert page.locator('[data-eb="复盘"]').is_visible()
    click("#btnReaderMore")
    click('#readerMoreMenu [data-reader-tab="整理"]')
    click("#btnReaderMore")
    click('#readerMoreMenu [data-edit="1"]')
    page.fill("#tlReader textarea", "草稿中的修订版")
    page.reload()
    click("#navTabs [data-pane=log]")
    click('[data-tl-select="1"]')
    if not page.locator("#logList.is-reading").is_visible():
        click('[data-open-reader="1"]')
    page.wait_for_selector("#logList.is-reading")
    click("#btnReaderMore")
    click('#readerMoreMenu [data-edit="1"]')
    assert page.input_value("#tlReader textarea") == "草稿中的修订版"
    page.once("dialog", lambda dialog: dialog.accept())
    click("[data-ecancel]")
    click("#btnReaderBack")
    page.wait_for_selector("#logList:not(.is-reading)")
    page.evaluate('window.scrollTo({top: 0, behavior: "instant"})')
    click("#btnCalendarPanel")
    click('[data-mood="愉快"]')
    page.wait_for_selector('.mood-btn[aria-pressed="true"]')
    page.wait_for_selector("#toast.show", state="hidden")
    page.evaluate('window.scrollTo({top: 0, behavior: "instant"})')
    capture("calendar")
    click("#btnSearchPanel")
    page.fill("#searchQuery", "跑步")
    click("#btnSearch")
    page.wait_for_selector("#searchResults")
    click("#btnSearchPanel")
    click('[data-mrail-ym="2026-06"]')
    page.wait_for_selector("#btnTimelineShowAll")
    assert page.locator(".tl-slot").count() == 1
    click("#btnTimelineShowAll")
    # 4-scale zoom (Month view) & Filmstrip magazine browse
    click('[data-tl-zoom="2"]')
    page.wait_for_selector(".zoom-card")
    capture("zoom-month")
    click('[data-tl-zoom="1"]')
    click("#btnFilmView")
    page.wait_for_selector(".film-frame")
    capture("filmstrip")
    # Long-press / contextmenu quick action sheet on filmstrip card + scrim dismiss
    page.locator(".film-frame").first.click(button="right")
    page.wait_for_selector("#cardActionSheet:not([hidden])")
    assert page.locator("#cardActionScrim").is_visible()
    capture("card-sheet")
    page.click("#cardActionScrim", position={"x": 20, "y": 20})
    page.wait_for_selector("#cardActionSheet", state="hidden")
    click("#btnJournalView")
    click("#btnTopicView")
    check_story_modes()
    capture("topics")
    click("#openDirectory")
    assert page.locator("#directoryLinks button").count() == 10
    capture("directory")
    click('[data-topic="past-self"]')
    page.wait_for_selector('[data-ref-mode="past-self"][aria-pressed=true]')
    assert page.locator('[data-ref-mode="past-self"]').evaluate("""b => {
      const rail = b.parentNode.getBoundingClientRect(), rect = b.getBoundingClientRect();
      return rect.left >= rail.left && rect.right <= rail.right;
    }""")
    click("#openDirectory")
    page.keyboard.press("Escape")
    page.wait_for_selector("#storyDirectory", state="hidden")
    click("#btnJournalView")
    # Growth Almanac instant deck: open -> generate persisted story cards -> verify quote -> back
    click("#btnAlmanacView")
    page.wait_for_selector("#almanacDeck:not([hidden])")
    assert "1 / " in page.inner_text("#almanacCounter")
    click("#btnAlmanacGenerateCover")
    page.wait_for_selector(".almanac-steps")
    page.wait_for_selector("#toast.show", state="hidden")
    capture("almanac-card")
    # Tap verified quote inside Almanac -> opens sourceSheet with "返回成长年鉴"
    page.locator("#almanacTrack .almanac-quote-btn").first.click()
    page.wait_for_selector("#sourceSheet[open] mark")
    assert page.inner_text("#sourceReturn") == "返回成长年鉴"
    assert page.evaluate("window.__sgHandleBack()")
    page.wait_for_selector("#sourceSheet", state="hidden")
    # Jump to cover card and capture
    page.click('[data-almanac-bar="0"]')
    page.wait_for_timeout(320)
    capture("almanac-cover")
    assert page.evaluate("window.__sgHandleBack()")
    page.wait_for_selector("#almanacDeck", state="hidden")
    # Native physics gesture 3: swipe across main panes (log -> chat) moves #navIndicator & switches tab
    page.evaluate("""() => {
      const target = $("pane-log").querySelector("#journalViews");
      function fire(type, x, y) {
        const touch = new Touch({ identifier: 3, target, clientX: x, clientY: y, pageX: x, pageY: y });
        target.dispatchEvent(new TouchEvent(type, {
          touches: type === "touchend" ? [] : [touch],
          targetTouches: type === "touchend" ? [] : [touch],
          changedTouches: [touch], bubbles: true, cancelable: true
        }));
      }
      fire("touchstart", 310, 120);
      fire("touchmove", 250, 122);
      fire("touchmove", 180, 124);
      fire("touchend", 175, 124);
    }""")
    page.wait_for_selector('body[data-pane="chat"]')
    capture("chat")
    click("#askChips [data-icon=compass]")
    assert "专注" in page.input_value("#askQuestion")
    # Simulate a keyboard shrinking the visual viewport while layout height stays fixed.
    page.evaluate("""() => {
      Object.defineProperty(visualViewport, "height", { configurable: true, value: 400 });
      visualViewport.dispatchEvent(new Event("resize"));
    }""")
    page.wait_for_selector("#askCard.keyboard-up")
    assert page.locator("#btnAsk").evaluate("el => el.getBoundingClientRect().bottom <= 400")
    page.evaluate("""() => {
      delete visualViewport.height;
      visualViewport.dispatchEvent(new Event("resize"));
    }""")
    assert page.locator("#askCard.keyboard-up").count() == 0
    page.fill("#askQuestion", "")
    click(".chat-scope-toggle")
    page.select_option("#askRange", "7d")
    assert "7 天" in page.inner_text("#scopeLabel")
    page.select_option("#askRange", "all")
    click(".chat-scope-toggle")
    # A long AI answer must not pull someone out of an older paragraph.
    page.evaluate("""() => {
      renderAskStreaming("帮我回看最近跑步的想法", "每一次出发，都有些不同。沿着河边跑的时候，可以不看配速。".repeat(46));
      $("chatMessages").scrollTop = 92;
    }""")
    page.wait_for_selector("#chatLatest")
    page.evaluate('updateAskStreamBubble("先回看当时的原话。沿着河边跑的时候，可以不看配速。".repeat(58))')
    assert page.evaluate('$("chatMessages").scrollTop') == 92
    capture("chat-scroll")
    click("#navTabs [data-pane=record]")
    click("#navTabs [data-pane=chat]")
    assert page.evaluate('$("chatMessages").scrollTop') == 92
    page.evaluate("""renderAskResult({answered:true, answer:'慢慢跑。'.repeat(520),
      sources:[{id:1, date:'2026-05-04'}], coverage:{}}, true)""")
    assert page.evaluate('$("chatMessages").scrollTop') == 92
    click("#chatLatest")
    page.wait_for_selector("#chatLatest", state="hidden")
    click('#askResult [data-source="1"]')
    page.wait_for_selector("#sourceContent h2")
    assert page.inner_text("#sourceReturn") == "返回对话"
    page.keyboard.press("Escape")
    page.wait_for_selector("#sourceSheet", state="hidden")
    assert page.locator("#askResult").is_visible()
    page.evaluate("resetAskChat()")
    click("#navTabs [data-pane=profile]")
    click("[data-profile-revise]")
    page.fill("#profileRevision", "喜欢清晨在湖边慢跑")
    click("[data-profile-confirm]")
    click(".profile-history > summary")
    click(".profile-history-item > summary")
    page.wait_for_selector("#toast.show", state="hidden")
    capture("profile")
    # Letters to future self dialog: due letter banner opens directly to letter body
    click("#btnOpenFutureLetters")
    page.wait_for_selector("#futureLettersDialog[open] .fl-card")
    capture("letters")
    click("#btnCloseFutureLetters")
    click("#navTabs [data-pane=record]")
    if page.locator("#dueLetterBanner").is_visible():
        click("#btnOpenDueLetter")
        page.wait_for_selector("#futureLettersDialog[open] .fl-card")
        assert not page.locator("#flComposeFold").evaluate("el => el.open")
        dlg_y = page.locator("#futureLettersDialog").bounding_box()["y"]
        card_y = page.locator("#futureLettersDialog .fl-card").first.bounding_box()["y"]
        assert card_y - dlg_y < 160
        capture("due-letter-open")
        click("#btnCloseFutureLetters")
    click("#btnWriteOpen")
    page.fill("#inRaw", "模拟写作中的草稿")
    page.evaluate("archiveReady(2, null)")
    assert page.locator("#btnWriteSubmit").is_visible()
    assert page.input_value("#inRaw") == "模拟写作中的草稿"
    click("#btnWriteDone")
    click("#navTabs [data-pane=log]")
    page.wait_for_selector("#archiveNotice")
    assert page.locator(".tl-slot.selected").evaluate("""slot => {
      const track = slot.parentNode.getBoundingClientRect(), rect = slot.getBoundingClientRect();
      return rect.left >= track.left - 1 && rect.right <= track.right + 1;
    }""")
    capture("archive-notice")
    click('[data-tl-zoom="2"]')
    assert page.locator("#tlReaderWrap").is_hidden()
    click("#archiveNotice")
    page.wait_for_selector("#archiveNotice", state="hidden")
    page.wait_for_selector('#tlReader[data-eid="2"]')
    # Long synthetic entry, without any write to the test database.
    check_long_reader(page, capture)
    page.reload()
    page.wait_for_selector("#navTabs")
    assert page.input_value("#inRaw") == "模拟写作中的草稿"
    click("#btnWriteOpen")
    page.fill("#inRaw", "")
    click("#btnWriteDone")
    page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    page.set_viewport_size({"width": 360, "height": 780})
    capture("dark")
    page.set_viewport_size({"width": 320, "height": 660})
    for tab in ["record", "log", "chat", "profile", "mem"]:
        click("#navTabs [data-pane=" + tab + "]")
        capture("small-" + tab)
    click("#navTabs [data-pane=record]")
    click("#btnRevisitOpen")
    page.wait_for_selector("#sourceContent h2")
    capture("small-source")
    click("#sourceReturn")
    page.set_viewport_size({"width": 1100, "height": 860})
    page.emulate_media(color_scheme="light")
    click("#navTabs [data-pane=record]")
    capture("desktop")
    page.set_viewport_size({"width": 390, "height": 844})
    click("#btnSettings")
    signed_out = True
    click("#btnLogout")
    page.wait_for_selector("#loginPane")
    assert page.locator("#navTabs").is_hidden()
    capture("login")
    assert not errors, errors


def check_note_paste(page, capture):
    text = "傍晚的风\n  晚饭后去了湖边，难得赶上今天的晚霞。这回我没急着往前赶，坐在岸边待了好一会儿。\n\n\n"
    text += "日落以后风渐渐凉了下来，水面的颜色也跟着变了。\n" * 20
    page.evaluate("text => { navigator.clipboard.readText = async () => text; }", text)
    page.click("#btnWriterPaste")
    page.wait_for_selector("#pasteAssistBar")
    page.set_viewport_size({"width": 320, "height": 397})
    page.wait_for_selector("#writerJumps")
    assert page.input_value("#inRaw") == text
    assert page.locator("#inRaw").bounding_box()["height"] > 135
    assert page.locator(".writer-toolbar").evaluate("el => el.scrollWidth <= el.clientWidth")
    capture("paste-short")
    page.click("#btnDraftStart")
    page.wait_for_function('$("inRaw").scrollTop === 0 && $("inRaw").selectionStart === 0')
    page.click("#btnDraftEnd")
    page.wait_for_function('$("inRaw").scrollTop > 0 && $("inRaw").selectionStart === $("inRaw").value.length')
    page.keyboard.insert_text("  还想再来一次。  ")
    actual = page.input_value("#inRaw")
    page.click("#btnPasteApplyTitle")
    assert page.input_value("#inRaw") == "# " + actual.replace("\n", "\n\n", 1)
    page.click("#btnWriteUndo")
    assert page.input_value("#inRaw") == actual
    page.click("#btnWriterPaste")
    assert page.input_value("#inRaw") == actual + "\n\n" + text
    page.click("#btnWriteUndo")
    assert page.input_value("#inRaw") == actual
    page.evaluate('() => { navigator.clipboard.readText = async () => {throw new Error("denied")}; }')
    page.click("#btnWriterPaste")
    assert page.input_value("#inRaw") == actual
    assert "长按输入框" in page.inner_text("#toast")
    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_selector("#toast.show", state="hidden")
    page.evaluate('''() => {
      const field = $("inRaw");
      field.setSelectionRange(210,210);
      field.scrollTop = 354;
    }''')
    page.click("#btnWriteDone")
    page.click("#btnWriteFocus")
    page.wait_for_function('$("inRaw").selectionStart === 210 && Math.abs($("inRaw").scrollTop - 354) < 2')


def check_long_reader(page, capture):
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": 320, "height": 670})
    page.evaluate("""() => {
      const item = entryForReader(2);
      item.polished = '# 夏日傍晚的风\\n' + (item.raw + '\\n\\n').repeat(16);
      item.understanding = "放慢脚步的那个傍晚，你终于注意到湖水的颜色。".repeat(6);
      item.advice = ["下次跑步前，给自己留十分钟在湖边慢慢走。".repeat(15)];
      renderLog();
      saveReaderPrefs({size:22,theme:"night",lh:2.25});
    }""")
    page.click("#btnReading")
    page.wait_for_selector("#logList.is-reading")
    page.click("#btnReaderIndex")
    capture("reader-index")
    page.click('[data-reader-jump="advice"]')
    page.wait_for_function('document.querySelector("#logList").scrollTop > 400')
    capture("reader-advice")
    assert page.locator('[data-part="advice"]').bounding_box()["y"] < 110
    assert page.locator(".journal-response .tx").first.evaluate("el=>getComputedStyle(el).fontSize") == "22px"
    assert page.evaluate('$("logList").scrollWidth <= $("logList").clientWidth')
    old_y = page.evaluate('$("logList").scrollTop')
    page.click("#btnReaderBack")
    page.click("#btnReading")
    page.wait_for_function('y => Math.abs($("logList").scrollTop - y) < 10', arg=old_y)
    page.click("#btnReaderIndex")
    page.click('[data-reader-jump="raw"]')
    assert page.locator("details.reader-raw-details").evaluate("el=>el.open")
    assert page.locator(".reader-raw-text").evaluate("""el => {
      const raw = getComputedStyle(el);
      const text = getComputedStyle(document.querySelector(".journal-text"));
      return raw.color === text.color && raw.fontSize === "22px" && raw.lineHeight === text.lineHeight;
    }""")
    capture("reader-neighbors")
    page.click("#btnReaderIndex")
    page.click('[data-reader-jump="start"]')
    page.wait_for_function('$("logList").scrollTop === 0')
    page.click("#btnReaderNext")
    assert page.locator('#tlReader[data-eid="1"]').is_visible()
    page.click("#btnReaderBack")
    page.evaluate('saveReaderPrefs({size:18,theme:"warm",lh:2})')
    page.set_viewport_size({"width":390,"height":844})


def main():
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    svc = EndpointFeatureTests()
    svc.setUp()
    try:
        seed(svc)
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(locale="zh-CN", viewport={"width": 390, "height": 844},
                                    is_mobile=True, has_touch=True)
            check(page, svc.client, output)
            browser.close()
        print("Mobile UI checks passed")
    finally:
        svc.tearDown()
        svc.doCleanups()


if __name__ == "__main__":
    main()
