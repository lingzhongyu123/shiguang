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
    points = []
    for date, title, raw in JOURNALS:
        eid = svc._insert_entry(date, raw, "# " + title + "\n" + raw)
        points.append({"id": eid, "quote": raw.split("\n")[0]})
    svc.sqlite_conn.execute("INSERT INTO archive(section,text,status) VALUES('长期偏好','喜欢在傍晚去湖边跑步','active')")
    svc.sqlite_conn.commit()
    reply = {"threads": [{"title": "跑步这件事，什么算是坚持？", "points": points,
                          "insight": "起初你在意能否坚持，后来似乎更在意每次出门时的感受。"}]}
    patch.object(llm, "call_glm", return_value=json.dumps(reply, ensure_ascii=False)).start()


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
    click("#btnWriteFocus")
    assert page.locator("#navTabs").is_hidden()
    page.fill("#inRaw", "走到湖边的时候，刚好赶上落日。\n\n以前总想着跑完五公里，今天却想多停一会儿，把这片天看完。")
    assert "草稿已存本机" in page.inner_text("#draftStatus")
    capture("writing")
    page.set_viewport_size({"width": 390, "height": 455})
    capture("short")
    click("#btnWriteDone")
    assert page.input_value("#inRaw").endswith("看完。")
    page.set_viewport_size({"width": 390, "height": 844})
    click("#btnWriteFocus")
    assert page.evaluate("window.__sgHandleBack()")
    assert page.locator("#navTabs").is_visible()
    click("#btnSettings")
    capture("menu")
    click("#btnCloseMenu")
    click("#btnRevisitLater")
    click(".story-point")
    page.wait_for_selector(".story-source mark")
    capture("story")
    click(".story-source button")
    page.wait_for_selector('#tlReader[data-eid="1"]')
    page.evaluate("window.scrollTo(0, 0)")
    capture("log")
    click("[data-copy-title]")
    assert page.evaluate("window.lastCopy") == JOURNALS[0][1]
    click("[data-copy]")
    assert page.evaluate("window.lastCopy") == JOURNALS[0][2]
    click('[data-et="复盘"]')
    click("#btnReading")
    assert page.locator("#tlReader .journal-text").is_visible()
    assert page.locator("[data-edit]").is_hidden()
    page.wait_for_selector("#toast.show", state="hidden")
    capture("read")
    click("#btnReading")
    assert page.locator('[data-eb="复盘"]').is_visible()
    click('[data-et="整理"]')
    click("[data-edit]")
    page.fill("#tlReader textarea", "草稿中的修订版")
    page.reload()
    click("#navTabs [data-pane=log]")
    click('[data-tl-select="1"]')
    click("[data-edit]")
    assert page.input_value("#tlReader textarea") == "草稿中的修订版"
    page.once("dialog", lambda dialog: dialog.accept())
    click("[data-ecancel]")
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
    page.fill("#tlMonth", "2026-06")
    click("#btnJumpMonth")
    page.wait_for_selector("#btnTimelineShowAll")
    assert page.locator(".tl-slot").count() == 1
    click("#btnTopicView")
    page.wait_for_selector(".story-point")
    capture("topics")
    click("#btnJournalView")
    click("#navTabs [data-pane=chat]")
    capture("chat")
    click("#navTabs [data-pane=profile]")
    click("[data-profile-revise]")
    page.fill("#profileRevision", "喜欢清晨在湖边慢跑")
    click("[data-profile-confirm]")
    click(".profile-history > summary")
    click(".profile-history-item > summary")
    page.wait_for_selector("#toast.show", state="hidden")
    capture("profile")
    click("#navTabs [data-pane=record]")
    page.fill("#inRaw", "模拟写作中的草稿")
    page.reload()
    page.wait_for_selector("#navTabs")
    assert page.input_value("#inRaw") == "模拟写作中的草稿"
    page.fill("#inRaw", "")
    page.locator("#inRaw").blur()
    page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    page.set_viewport_size({"width": 360, "height": 780})
    capture("dark")
    page.set_viewport_size({"width": 320, "height": 660})
    for tab in ["record", "log", "chat", "profile", "mem"]:
        click("#navTabs [data-pane=" + tab + "]")
        capture("small-" + tab)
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
