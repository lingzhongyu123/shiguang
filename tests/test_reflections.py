"""回看接口使用本地 SQLite 和模拟模型，不访问数据库服务或外部 API。"""
import json
import threading
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import auth, db, llm, reflections
if __package__:
    from .test_features import _make_sqlite_db, _ShimConn
else:
    from test_features import _make_sqlite_db, _ShimConn


class ReflectionTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(reflections, "_completed", reflections.OrderedDict()))
        self.conn = _make_sqlite_db()
        self.addCleanup(self.conn.close)

        @contextmanager
        def local_db():
            yield _ShimConn(self.conn)

        self.enterContext(patch.object(db, "db", local_db))
        self.model = self.enterContext(patch.object(llm, "call_glm", return_value='{"threads":[]}'))
        app = FastAPI()
        app.include_router(reflections.router)
        self.client = self.enterContext(TestClient(app))
        self.client.cookies.set(auth.COOKIE, auth.make_token())

    def add(self, date, raw, polished="", edited=False, mode=""):
        return self.conn.execute(
            "INSERT INTO entries(date, raw, polished, derived_stale, mode, summary, growth)"
            " VALUES(?,?,?,?,?,'旧摘要','旧推断')", (date, raw, polished, edited, mode)
        ).lastrowid

    def request(self, *threads, **body):
        self.model.return_value = json.dumps({"threads": threads}, ensure_ascii=False)
        return self.client.post("/api/reflections", json=body)

    def thread(self, *quotes):
        return {
            "title": "要不要换方向",
            "insight": "似乎从考虑换方向转向了先试一周。",
            "points": [{"id": eid, "quote": text, "date": "1900-01-01", "kind": "raw"}
                       for eid, text in quotes],
        }

    def test_login_invalid_id_empty_and_no_later_dates(self):
        self.client.cookies.clear()
        self.assertEqual(self.client.post("/api/reflections", json={}).status_code, 401)
        self.client.cookies.set(auth.COOKIE, auth.make_token())
        for value in (True, "1", 1.2, 0, -1):
            self.assertEqual(self.request(entryId=value).status_code, 422)
        self.assertEqual(self.request(entryId=77).status_code, 404)
        self.assertEqual(self.request().json(), {"totalCount": 0, "examinedCount": 0, "threads": []})
        eid = self.add("2026-02-01", "我想换方向")
        self.add("2026-02-01", "同一天")
        self.add("2026-02-02", "   ")
        self.add("2026-02-30", "无效日期")
        for mode in ("/周总结", "/月总结", "/查看画像"):
            self.add("2026-02-02", "汇总", mode=mode)
        self.assertEqual(self.request(entryId=eid).json(),
                         {"totalCount": 1, "examinedCount": 0, "threads": []})
        self.assertEqual(self.request().json()["totalCount"], 2)
        self.model.assert_not_called()

    def test_reject_quote_dropping_a_negation(self):
        a = self.add("2026-02-01", "我不想退组")
        b = self.add("2026-02-05", "和导师聊了这件事")
        resp = self.request(self.thread((a, "想退组"), (b, "和导师聊了这件事")))
        self.assertEqual(resp.json()["threads"], [])

    def test_followup_uses_only_current_source_and_database_dates(self):
        late = self.add("2026-03-05", "", "先试一周")
        start = self.add("2026-02-01", "我想换方向", "AI 的正文")
        self.add("2026-01-03", "早于起点")
        self.add("2026-02-01", "同日")
        mid = self.add("2026-03-03", "更正前的说法", "又想了想，要不要换方向", edited=True)
        thread = self.thread((start, "我想换方向"), (mid, "要不要换方向"), (late, "先试一周"))
        response = self.request(thread, thread, entryId=start)
        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response.headers["Cache-Control"])
        self.assertEqual(response.json()["totalCount"], 3)
        self.assertEqual(response.json()["examinedCount"], 3)
        self.assertEqual(len(response.json()["threads"]), 1)
        self.assertEqual(response.json()["threads"][0]["points"], [
            {"id": start, "date": "2026-02-01", "quote": "我想换方向", "kind": "raw"},
            {"id": mid, "date": "2026-03-03", "quote": "要不要换方向", "kind": "edited"},
            {"id": late, "date": "2026-03-05", "quote": "先试一周", "kind": "polished"},
        ])
        self.model.assert_called_once()
        prompt = self.model.call_args.args[0]
        for forbidden in ("更正前", "旧摘要", "旧推断", "AI 的正文", "早于起点", "同日"):
            self.assertNotIn(forbidden, prompt)
        self.assertEqual([e["id"] for e in json.loads(prompt)["entries"]], [start, mid, late])

    def test_reject_entire_thread_when_any_evidence_is_invalid(self):
        first = (self.add("2026-02-01", "我想换方向"), "我想换方向")
        second = (self.add("2026-02-02", "旧口述", "先试一周", edited=True), "先试一周")
        same = (self.add("2026-02-02", "先试十天"), "先试十天")
        third = (self.add("2026-02-03", "犹豫不决"), "犹豫不决")
        fourth = (self.add("2026-02-04", "还是换方向"), "还是换方向")
        invalid = [
            self.thread(first), self.thread(second, first), self.thread(first, first),
            self.thread(first, second, same), self.thread(first, second, third, fourth, (99, "补充")),
            self.thread(first, second, (third[0], "捏造引文")), self.thread(first, (99, "先试一周")),
            self.thread(first, (second[0], "旧口述")), self.thread(first, (second[0], "先试一周。")),
            self.thread(first, (second[0], "")), self.thread((True, first[1]), second),
            self.thread(first, (second[0], [])), self.thread(first, (second[0], "旧摘要")),
            dict(self.thread(first, second), insight="因此你变成熟了"), None, {},
        ]
        self.assertEqual(self.request(*invalid).json()["threads"], [])
        self.assertEqual(self.request(self.thread(second, third), entryId=first[0]).json()["threads"], [])
        self.assertEqual(len(self.request(self.thread(first, second, third, fourth)).json()["threads"]), 1)

    def test_reanalysis_does_not_revive_corrected_raw(self):
        first = self.add("2026-02-01", "我想换方向", "我不想换方向")
        self.conn.execute("UPDATE entries SET content_version=2 WHERE id=?", (first,))
        second = (self.add("2026-02-02", "继续原方向"), "继续原方向")
        self.assertEqual(self.request(self.thread((first, "我想换方向"), second)).json()["threads"], [])
        valid = self.request(self.thread((first, "我不想换方向"), second)).json()["threads"]
        self.assertEqual(valid[0]["points"][0]["kind"], "edited")

    def test_multiple_topics_dedup_and_no_extra_calls(self):
        first = (self.add("2026-02-01", "我想换方向"), "我想换方向")
        second = (self.add("2026-02-02", "先试一周"), "先试一周")
        third = (self.add("2026-02-03", "有点犹豫"), "有点犹豫")
        one = self.thread(first, second)
        two = dict(self.thread(first, third), title="想法反复")
        result = self.request(one, one, two).json()
        self.assertEqual([t["title"] for t in result["threads"]], [one["title"], two["title"]])
        self.model.assert_called_once()

    def test_bounded_sampling_and_omitted_middle(self):
        anchor = self.add("2025-01-01", "我想换方向")
        for i in range(60):
            self.add("2025-02-01", "日常记录" + str(i))
        related = self.add("2025-04-03", "换方向" + "甲" * 700 + "省略的部分" + "乙" * 700 + "先试一周")
        for i in range(60):
            self.add("2025-05-02", "普通日常" + str(i))
        result = self.request(
            self.thread((anchor, "我想换方向"), (related, "省略的部分")),
            self.thread((anchor, "我想换方向"), (related, "先试一周")),
            entryId=anchor,
        ).json()
        self.assertEqual(result["totalCount"], 122)
        self.assertEqual(result["examinedCount"], reflections.MAX_ENTRIES)
        self.assertEqual(result["threads"][0]["points"][1]["quote"], "先试一周")
        self.assertNotIn("省略的部分", self.model.call_args.args[0])
        self.model.assert_called_once()

    def test_reuse_separates_anchor_and_overview_and_respects_changes(self):
        a = self.add("2026-02-01", "要不要换方向")
        b = self.add("2026-02-05", "先试一周")
        thread = self.thread((a, "要不要换方向"), (b, "先试一周"))
        first = self.request(thread, entryId=a)
        self.assertEqual(first.headers["X-Reflection-Cache"], "miss")
        cached = self.request(entryId=a, stream=True)
        self.assertEqual(cached.headers["X-Reflection-Cache"], "hit")
        self.assertEqual(first.json(), cached.json())
        self.model.assert_called_once()
        self.assertEqual(self.request(thread).headers["X-Reflection-Cache"], "miss")
        self.assertEqual(self.request(thread, entryId=a, refresh=True).headers["X-Reflection-Cache"], "miss")
        self.add("2026-01-01", "起点之前的记录")
        self.assertEqual(self.request(entryId=a).headers["X-Reflection-Cache"], "hit")
        self.add("2026-02-08", "试过了")
        self.assertEqual(self.request(thread, entryId=a).headers["X-Reflection-Cache"], "miss")
        self.conn.execute("UPDATE entries SET content_version=2, polished='更正' WHERE id=?", (b,))
        self.assertFalse(self.request(thread, entryId=a).json()["threads"])
        self.assertEqual(self.request(self.thread((a, "要不要换方向"), (b, "更正")),
                                      entryId=a).headers["X-Reflection-Cache"], "miss")
        self.conn.execute("DELETE FROM entries WHERE id=?", (b,))
        self.assertFalse(self.request(entryId=a).json()["threads"])
        self.conn.execute("DELETE FROM entries WHERE id=?", (a,))
        self.assertEqual(self.request(entryId=a).status_code, 404)

    def test_fast_parts_and_deep_results_are_independent_for_both_views(self):
        a = self.add("2026-02-01", "准备换方向。", "我不想换方向。", edited=True)
        b = self.add("2026-02-05", "先试一周。")
        fast = self.thread()
        fast["points"] = [{"id": a, "part": 1}, {"id": b, "part": 1}]
        deep = dict(self.thread((a, "我不想换方向"), (b, "先试一周")), insight="看起来仍在尝试。")
        for body in ({}, {"entryId": a}):
            with self.subTest(body=body):
                quick = self.request(fast, **body)
                self.assertEqual(quick.headers["X-Reflection-Mode"], "fast")
                self.assertFalse(self.model.call_args.kwargs["thinking"])
                self.assertFalse(self.model.call_args.kwargs["deep"])
                self.assertEqual(quick.json()["threads"][0]["points"][0]["quote"], "我不想换方向。")
                detailed = self.request(deep, deep=True, **body)
                self.assertEqual(detailed.headers["X-Reflection-Mode"], "deep")
                self.assertTrue(self.model.call_args.kwargs["thinking"])
                self.assertTrue(self.model.call_args.kwargs["deep"])
                self.assertEqual(detailed.json()["threads"][0]["insight"], deep["insight"])
                self.assertEqual(self.request(**body).json(), quick.json())
                self.assertEqual(self.request(deep=True, **body).json(), detailed.json())
        self.assertEqual(self.model.call_count, 4)

    def test_bad_part_rejects_whole_thread_and_preserves_unpunctuated_voice(self):
        a = self.add("2026-02-01", "甲" * 200 + "我不想换方向")
        b = self.add("2026-02-05", "我继续留在这里。")
        for point in ({"part": 1}, {"part": 0}, {"part": 2}, {"part": True},
                      {"part": 1, "quote": "想换方向"}, {"quote": "想换方向"}):
            thread = self.thread()
            thread["points"] = [dict(point, id=a), {"id": b, "part": 1}]
            self.assertEqual(self.request(thread).json()["threads"], [])
        thread["points"][0] = {"id": a, "quote": "我不想换方向"}
        self.assertEqual(self.request(thread).json()["threads"][0]["points"][0]["quote"], "我不想换方向")
        self.assertEqual(self.request(thread, deep=True).json()["threads"], [])

    def test_stream_and_reopen_share_running_analysis(self):
        a = self.add("2026-02-01", "旧说法", "准备参加运动会", edited=True)
        self.add("2026-02-01", "同日不算后续")
        b = self.add("2026-02-05", "参加运动会后很高兴")
        self.add("2026-02-06", "另一件无关的事")
        ready, release = threading.Event(), threading.Event()
        def generate(*args, **kwargs):
            ready.set()
            release.wait(5)
            return json.dumps({"threads": [self.thread((a, "准备参加运动会"), (b, "参加运动会后很高兴"))]})
        self.model.side_effect = generate
        body = reflections.ReflectionRequest(entryId=a, stream=True)
        try:
            first = reflections.reflections(reflections.Response(), body)
            self.assertTrue(ready.wait(2))
            self.assertEqual(first.headers["X-Reflection-Cache"], "miss")
            second = reflections.reflections(reflections.Response(), body)
            self.assertEqual(second.headers["X-Reflection-Cache"], "joined")
            self.assertEqual(self.model.call_count, 1)
        finally:
            release.set()
            for job in list(reflections._running.values()):
                job.result(timeout=3)
        response = self.request(entryId=a, refresh=True, stream=True)
        self.assertIn("no-store", response.headers["cache-control"])
        preview, done = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        self.assertEqual([r["id"] for r in preview["records"]], [a, b])
        self.assertNotIn("旧说法", response.text)
        self.assertNotIn("insight", preview)
        self.assertEqual(done["threads"][0]["points"][0]["kind"], "edited")
        self.assertEqual(self.request(entryId=a).json(), done)

    def test_stream_error_is_private_and_retryable(self):
        self.add("2026-02-01", "第一天")
        self.add("2026-02-02", "第二天")
        self.model.side_effect = llm.LLMError("上游私密错误")
        result = self.request(stream=True)
        self.assertIn("event: error", result.text)
        self.assertNotIn("上游私密错误", result.text)
        self.model.side_effect = None
        self.assertEqual(self.request().headers["X-Reflection-Cache"], "miss")
        self.assertEqual(self.request().headers["X-Reflection-Cache"], "hit")

    def test_model_error_and_invalid_json(self):
        self.add("2026-02-01", "第一篇")
        self.add("2026-02-02", "第二篇")
        for reply in (None, "坏格式", "[]", '{"threads":null}', '{"items":[]}'):
            self.model.return_value = reply
            self.assertEqual(self.client.post("/api/reflections", json={}).status_code, 502)
        self.model.side_effect = llm.LLMError("服务返回的私密错误")
        response = self.client.post("/api/reflections", json={})
        self.assertEqual(response.status_code, 502)
        self.assertNotIn("私密错误", response.text)

    def test_recheck_after_model_wait(self):
        first = (self.add("2026-02-01", "我想换方向"), "我想换方向")
        second = (self.add("2026-02-02", "先试一周"), "先试一周")

        def edit(*args, **kwargs):
            self.conn.execute("UPDATE entries SET polished='取消了', derived_stale=1 WHERE id=?", (second[0],))
            return self.model.return_value

        self.model.side_effect = edit
        self.assertEqual(self.request(self.thread(first, second)).status_code, 409)
