"""Local feature tests for search, verified advice refs, Ask My Journals, moods/calendar, and preserved APIs.

Uses an in-memory SQLite-backed shim for PostgreSQL queries and mocked LLM responses;
no production database, network, or credentials are touched.
"""
import json
import os
import re
import sqlite3
import unittest
from contextlib import contextmanager
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "host=127.0.0.1 port=55439 dbname=shiguang_test user=postgres sslmode=disable")
os.environ.setdefault("SHIGUANG_PASSWORD", "local-test-only")
os.environ.setdefault("ZHIPU_API_KEY", "fake-local-only")
os.environ.setdefault("EMBED_DIM", "4")

from fastapi.testclient import TestClient
from app import config, db, export, llm, main, parser


class _DictRow(dict):
    def __getitem__(self, key):
        if isinstance(key, int):
            return list(self.values())[key]
        return super().__getitem__(key)


def _translate_sql(sql, params):
    s = sql.strip()
    args = list(params or ())

    # Replace PostgreSQL specific expressions for SQLite execution
    s = re.sub(r"to_char\(now\(\)\s+AT\s+TIME\s+ZONE\s+'Asia/Shanghai',\s*'YYYY-MM-DD HH24:MI:SS'\)",
               "strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')", s)
    s = re.sub(r"\(now\(\)\s+AT\s+TIME\s+ZONE\s+'Asia/Shanghai'\)\s*-\s*INTERVAL\s*'20 minutes'",
               "datetime('now', '+8 hours', '-20 minutes')", s)
    s = re.sub(r"now\(\)\s+AT\s+TIME\s+ZONE\s+'Asia/Shanghai'",
               "datetime('now', '+8 hours')", s)
    s = re.sub(r"::timestamp", "", s)
    s = re.sub(r"::vector", "", s)
    s = re.sub(r"BTRIM\(([^)]+)\)", r"TRIM(\1)", s)
    s = re.sub(r"LEFT\(([^,]+),\s*(\d+)\)", r"SUBSTR(\1, 1, \2)", s)
    s = re.sub(r"RIGHT\(([^,]+),\s*(\d+)\)", r"SUBSTR(\1, -\2)", s)
    s = re.sub(r"NULLIF\(([^,]+),''\)", r"NULLIF(\1,'')", s)

    # Convert %s placeholders to ? while expanding ANY(%s) list params
    out = []
    new_args = []
    idx = 0
    i = 0
    while i < len(s):
        if s[i:i+9].upper() == "= ANY(%S)":
            val = list(args[idx] or [])
            idx += 1
            if not val:
                out.append("IN (NULL)")
            else:
                out.append("IN (" + ",".join("?" for _ in val) + ")")
                new_args.extend(val)
            i += 9
            continue
        if s[i:i+2] == "%s":
            v = args[idx]
            idx += 1
            if isinstance(v, list):
                v = json.dumps(v, ensure_ascii=False)
            elif isinstance(v, bool):
                v = 1 if v else 0
            out.append("?")
            new_args.append(v)
            i += 2
            continue
        out.append(s[i])
        i += 1
    s = "".join(out)

    # Convert PostgreSQL regex operator `date ~ '...'` to REGEXP
    s = re.sub(r"(\w+)\s*~\s*('[^']*')", r"\1 REGEXP \2", s)
    # Remove FOR UPDATE
    s = re.sub(r"\s+FOR\s+UPDATE\b", "", s, flags=re.IGNORECASE)
    # Remove ORDER BY boolean expressions if needed or keep SQLite compatible
    s = s.replace("ORDER BY status='active' DESC, id DESC", "ORDER BY (status='active') DESC, id DESC")
    return s, new_args


class _ShimCursor:
    def __init__(self, conn, dict_rows=False):
        self._conn = conn
        self._dict_rows = dict_rows
        self._rows = []
        self.description = None
        self.rowcount = 0

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def execute(self, sql, params=()):
        if sql.strip().upper().startswith("CREATE TABLE"):
            return
        if "ON CONFLICT(id) DO NOTHING" in sql or "ON CONFLICT (date) DO UPDATE" in sql or "ON CONFLICT(date) DO NOTHING" in sql:
            pass
        s, args = _translate_sql(sql, params)
        cur = self._conn.cursor()
        cur.execute(s, args)
        self.rowcount = cur.rowcount
        self.description = cur.description
        if cur.description:
            cols = [d[0] for d in cur.description]
            raw_rows = cur.fetchall()
            converted = []
            for r in raw_rows:
                vals = list(r)
                for j, c in enumerate(cols):
                    if c == "source_entries" and isinstance(vals[j], str):
                        try:
                            vals[j] = json.loads(vals[j])
                        except Exception:
                            vals[j] = []
                if self._dict_rows:
                    converted.append(_DictRow(zip(cols, vals)))
                else:
                    converted.append(tuple(vals))
            self._rows = converted
        else:
            self._rows = []

    def fetchall(self):
        return list(self._rows)

    def fetchone(self):
        return self._rows[0] if self._rows else None


class _ShimConn:
    def __init__(self, sqlite_conn):
        self._conn = sqlite_conn

    def cursor(self, cursor_factory=None):
        return _ShimCursor(self._conn, dict_rows=(cursor_factory is not None))

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        pass


def _make_sqlite_db():
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.create_function("REGEXP", 2, lambda pat, val: 1 if (val is not None and re.search(pat, str(val))) else 0)
    conn.create_function("STRPOS", 2, lambda haystack, needle: (str(haystack).find(str(needle)) + 1) if (haystack is not None and needle is not None) else 0)
    conn.executescript("""
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      mode TEXT DEFAULT '',
      raw TEXT DEFAULT '',
      polished TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      understanding TEXT DEFAULT '',
      growth TEXT DEFAULT '',
      takeaway TEXT DEFAULT '',
      advice TEXT DEFAULT '[]',
      advice_refs TEXT DEFAULT '[]',
      mempack TEXT DEFAULT '[]',
      profile_delta TEXT DEFAULT '',
      evidence TEXT DEFAULT '',
      llm_reply TEXT DEFAULT '',
      prompt_version TEXT DEFAULT '',
      model TEXT DEFAULT '',
      processing_warning TEXT DEFAULT '',
      derived_stale INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE pending_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      cat TEXT NOT NULL,
      src_entry INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      evi TEXT DEFAULT '',
      confidence REAL,
      note TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL,
      text TEXT NOT NULL,
      updated TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      source_entries TEXT DEFAULT '[]',
      confidence REAL,
      last_verified TEXT DEFAULT '',
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'queued',
      stage TEXT DEFAULT '',
      error TEXT DEFAULT '',
      raw TEXT DEFAULT '',
      mode TEXT DEFAULT '',
      entry_id INTEGER,
      preview TEXT DEFAULT '',
      date TEXT DEFAULT '',
      attempt INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      due TEXT DEFAULT '',
      done INTEGER DEFAULT 0,
      src_entry INTEGER,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      event_type TEXT DEFAULT 'life',
      date TEXT,
      importance INTEGER DEFAULT 1,
      source_entry INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      status TEXT DEFAULT 'active',
      progress INTEGER DEFAULT 0,
      deadline TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE daily_moods (
      date TEXT PRIMARY KEY,
      mood TEXT NOT NULL,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    """)
    return conn


class ParserAndPromptTests(unittest.TestCase):
    def test_verify_advice_refs_filters_hallucinated_ids_and_fixes_date(self):
        raw_reply = json.dumps({
            "polished": "# 今日\n正文",
            "understanding": "延续了 [日志 #12] 和假冒的 [日志 #999] 的担忧。",
            "advice": [{
                "observation": "对比 [日志 #12] 的加班安排",
                "suggestion": "今晚十点前合上电脑。",
                "purpose": "恢复睡眠",
                "references": [
                    {"entry_id": 12, "date": "1999-01-01"},
                    {"entry_id": 999, "date": "2026-10-01"},
                ],
            }],
            "references": [{"entry_id": 15, "date": "2026-10-10"}],
        }, ensure_ascii=False)
        parsed = parser.parse_json_result(raw_reply, "原文", "2026-12-01", "")
        verified = parser.verify_advice_refs(parsed, {
            12: {"id": 12, "date": "2026-11-12", "title": "旧加班"},
            15: {"id": 15, "date": "2026-11-15", "title": "睡眠"},
        })
        self.assertEqual([r["id"] for r in verified], [12, 15])
        self.assertEqual(verified[0]["date"], "2026-11-12")
        self.assertNotIn("999", parsed["understanding"])
        self.assertIn("[日志 #12]", parsed["understanding"])

    def test_parse_ask_result_distinguishes_facts_and_drops_fake_citations(self):
        reply = json.dumps({
            "answered": True,
            "answer": "基于 [日志 #3] 和虚构 [日志 #888]，你在十一月调整了作息。",
            "facts": [
                {"text": "11月5日决定十一点前睡", "entry_ids": [3, 888]},
                {"text": "这条完全没有有效引用的伪事实", "entry_ids": [888]},
            ],
            "interpretations": [
                {"text": "可能因为工作节奏变化而需要更多恢复时间", "entry_ids": [3]},
            ],
            "limitations": "仅检索近一个月日志",
        }, ensure_ascii=False)
        res = parser.parse_ask_result(reply, {3: {"id": 3, "date": "2026-11-05", "title": "早睡"}})
        self.assertTrue(res["answered"])
        self.assertNotIn("888", res["answer"])
        self.assertEqual(len(res["facts"]), 1)
        self.assertEqual(res["facts"][0]["entryIds"], [3])
        self.assertEqual(len(res["interpretations"]), 1)
        self.assertEqual([s["id"] for s in res["sources"]], [3])

    def test_system_prompt_requires_concrete_empathy_steps_and_refs(self):
        self.assertIn("references", llm.SYSTEM_PROMPT)
        self.assertIn("entry_id", llm.SYSTEM_PROMPT)
        self.assertIn("绝不编造编号或日期", llm.SYSTEM_PROMPT)


class EndpointFeatureTests(unittest.TestCase):
    def setUp(self):
        self.sqlite_conn = _make_sqlite_db()
        shim = _ShimConn(self.sqlite_conn)

        @contextmanager
        def fake_db():
            yield shim
            shim.commit()

        patch.object(db, "db", fake_db).start()
        patch.object(db, "VECTOR_OK", False).start()
        self.addCleanup(patch.stopall)
        self.client = TestClient(main.app, base_url="https://testserver")
        self.anon_client = TestClient(main.app, base_url="https://testserver")
        assert self.client.post("/api/login", json={"password": "local-test-only"}).status_code == 200

    def tearDown(self):
        self.sqlite_conn.close()

    def _insert_entry(self, date, raw, polished, mode="", advice_refs=None):
        cur = self.sqlite_conn.cursor()
        cur.execute(
            "INSERT INTO entries(date, mode, raw, polished, advice_refs) VALUES(?,?,?,?,?)",
            (date, mode, raw, polished, json.dumps(advice_refs or [], ensure_ascii=False)),
        )
        self.sqlite_conn.commit()
        return cur.lastrowid

    def test_auth_enforced_on_new_endpoints(self):
        self.assertEqual(self.anon_client.get("/api/entries/search?q=test").status_code, 401)
        self.assertEqual(self.anon_client.post("/api/ask", json={"question": "test"}).status_code, 401)
        self.assertEqual(self.anon_client.get("/api/moods").status_code, 401)
        self.assertEqual(self.anon_client.put("/api/moods/2026-12-01", json={"mood": "平静"}).status_code, 401)
        self.assertEqual(self.anon_client.delete("/api/moods/2026-12-01").status_code, 401)
        self.assertEqual(self.anon_client.get("/api/calendar?month=2026-12").status_code, 401)

    def test_search_across_all_history_raw_and_polished_literal_and_pagination(self):
        # Insert 510 entries (>500 recent limit) so entry #1 is beyond /api/entries limit
        e1 = self._insert_entry("2025-01-05", "原始口述提到 100% 完成度 和 a_b 实验", "# 早期实验\n整理稿只写了实验总结")
        for i in range(505):
            self._insert_entry("2026-05-01", f"日常流水 {i}", f"# 日常 {i}\n今天散步。")
        e_mid = self._insert_entry("2026-10-12", "口述提到 论文 初稿", "# 十月推进\n今天完成了 100% 校对。")
        self._insert_entry("2026-11-01", "只提到 100% 完成度", "# 十一月\n没有那个下划线词。")

        # Recent list excludes e1 because limit=500
        recent_ids = {e["id"] for e in self.client.get("/api/entries").json()}
        self.assertNotIn(e1, recent_ids)

        # Literal AND search across raw + polished finds e1 (beyond recent list!)
        r = self.client.get("/api/entries/search", params={"q": "100% a_b"})
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["items"][0]["id"], e1)
        self.assertIn("a_b", data["items"][0]["snippet"])

        # Clickable original beyond recent list works via /api/entries/{id}
        fetched = self.client.get(f"/api/entries/{e1}")
        self.assertEqual(fetched.status_code, 200)
        self.assertIn("a_b 实验", fetched.json()["raw"])

        # Date range + pagination
        p1 = self.client.get("/api/entries/search", params={"q": "日常", "start": "2026-05-01", "end": "2026-05-01", "page": 1, "page_size": 10}).json()
        self.assertEqual(p1["total"], 505)
        self.assertEqual(len(p1["items"]), 10)
        self.assertTrue(p1["hasMore"])
        self.assertEqual(self.client.get("/api/entries/search", params={"start": "2026-12-05", "end": "2026-12-01"}).status_code, 400)
        self.assertEqual(self.client.get("/api/entries/search", params={"q": "100%", "start": "2026-10-01", "end": "2026-10-31"}).json()["items"][0]["id"], e_mid)

    def test_daily_advice_persists_verified_refs_and_roundtrips_with_id_remap(self):
        old1 = self._insert_entry("2026-11-10", "十号遇到瓶颈", "# 十号瓶颈\n当时卡在实验数据。")
        old2 = self._insert_entry("2026-11-20", "二十号调整方案", "# 二十号调整\n拆成小步骤。")

        reply = json.dumps({
            "polished": "# 十二月继续\n今天顺了很多。",
            "summary": {"theme": "推进", "points": ["恢复节奏"]},
            "understanding": f"我看到你延续了 [日志 #{old1}] 里的耐心，也避开了不存在的 [日志 #9999]。",
            "growth": "相比之前更稳。",
            "advice": [{
                "observation": f"对比 [日志 #{old2}]，这次把任务拆小后明显有效。",
                "suggestion": "明天上午继续保持先跑通最小样本。",
                "purpose": "保持低压力推进",
                "references": [
                    {"entry_id": old2, "date": "1900-01-01"},
                    {"entry_id": 9999, "date": "2026-11-01"},
                ],
            }],
            "takeaway": "拆小任务让我更容易开始。",
            "memories": [],
            "events": [],
            "profile_delta": "",
            "evidence": "低",
        }, ensure_ascii=False)

        with patch.object(llm, "call_glm", return_value=reply):
            res = self.client.post("/api/process", json={"raw": "今天顺了很多", "date": "2026-12-02"})
        self.assertEqual(res.status_code, 200)
        job = self.client.get("/api/jobs/" + res.json()["jobId"]).json()
        self.assertEqual(job["status"], "done")
        refs = job["entry"]["adviceRefs"]
        self.assertEqual({r["id"] for r in refs}, {old1, old2})
        # Display dates are authoritative DB dates, never hallucinated model date
        by_id = {r["id"]: r["date"] for r in refs}
        self.assertEqual(by_id[old2], "2026-11-20")

        # Export -> clear -> import with shifted IDs (add dummy row first so IDs differ!)
        backup = self.client.get("/api/export/json").json()
        self.assertIn("adviceRefs", backup["entries"][0])
        self.sqlite_conn.executescript("DELETE FROM events; DELETE FROM pending_memories; DELETE FROM entries; DELETE FROM jobs;")
        # Shift autoincrement sequence so imported IDs differ from old IDs
        self.sqlite_conn.execute("INSERT INTO entries(id, date, raw, polished) VALUES(100, '2026-01-01', '占位', '占位')")
        self.sqlite_conn.commit()

        imp = self.client.post("/api/import", json=backup)
        self.assertEqual(imp.status_code, 200)
        rows = self.client.get("/api/entries").json()
        imported_new = [e for e in rows if e["date"] == "2026-12-02"][0]
        imported_old1 = [e for e in rows if e["date"] == "2026-11-10"][0]
        imported_old2 = [e for e in rows if e["date"] == "2026-11-20"][0]
        self.assertNotEqual(imported_old1["id"], old1)
        self.assertEqual({r["id"] for r in imported_new["adviceRefs"]}, {imported_old1["id"], imported_old2["id"]})

    def test_ask_my_journals_is_readonly_grounded_and_reports_errors(self):
        e1 = self._insert_entry("2026-11-10", "连续三天凌晨两点才睡，白天头昏", "# 晚睡\n凌晨两点才睡。")
        e2 = self._insert_entry("2026-11-22", "今晚十一点上床，状态好很多", "# 早睡\n十一点前睡了。")

        # Empty range -> no LLM call, clear no-evidence response
        empty_res = self.client.post("/api/ask", json={"question": "我写了什么", "start": "2025-01-01", "end": "2025-01-31"})
        self.assertEqual(empty_res.status_code, 200)
        self.assertFalse(empty_res.json()["answered"])
        self.assertEqual(empty_res.json()["coverage"]["examinedCount"], 0)

        # Valid query -> distinguishes facts vs interpretations, filters invalid IDs, zero DB writes
        mock_reply = json.dumps({
            "answered": True,
            "answer": "十一月睡眠时间从凌晨两点提前到十一点。",
            "facts": [
                {"text": "11月10日记录凌晨两点才睡", "entry_ids": [e1]},
                {"text": "11月22日记录十一点前睡了", "entry_ids": [e2, 99999]},
            ],
            "interpretations": [
                {"text": "早睡后白天精神可能有所改善", "entry_ids": [e1, e2]},
            ],
            "limitations": "仅涵盖十一月两条记录",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=mock_reply):
            ask_res = self.client.post("/api/ask", json={"question": "最近一个月睡眠变化如何？", "start": "2026-11-01", "end": "2026-12-01"})
        self.assertEqual(ask_res.status_code, 200)
        body = ask_res.json()
        self.assertTrue(body["answered"])
        self.assertEqual(body["coverage"]["examinedCount"], 2)
        self.assertEqual(body["coverage"]["totalInRange"], 2)
        self.assertEqual(body["coverage"]["mode"], "full")
        self.assertEqual(body["facts"][1]["entryIds"], [e2])
        self.assertEqual({s["id"] for s in body["sources"]}, {e1, e2})

        # Ensure zero writes to entries, pending_memories, archive, or daily_moods
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 2)
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM pending_memories").fetchone()[0], 0)
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM daily_moods").fetchone()[0], 0)

        # Error / timeout feedback
        with patch.object(llm, "ask_glm", side_effect=llm.LLMError("模型处理超时（glm-5.3，限时 480 秒）")):
            err = self.client.post("/api/ask", json={"question": "超时测试"})
        self.assertEqual(err.status_code, 504)
        self.assertIn("超时", err.json()["detail"])

        # Broad thematic question across >24 entries triggers sampled coverage + valid IDs
        ids = []
        for day in range(1, 29):
            ids.append(self._insert_entry(f"2026-10-{day:02d}", f"十月第{day}天实验记录", f"# 十月{day}日\n推进科研与作息调整。"))
        sample_reply = json.dumps({
            "answered": True,
            "answer": "十月整体持续推进科研并调整作息。",
            "facts": [{"text": "多天记录推进科研", "entry_ids": [ids[0], ids[-1]]}],
            "interpretations": [{"text": "整体节奏趋于稳定", "entry_ids": [ids[-1]]}],
            "limitations": "共 28 篇抽样覆盖",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=sample_reply):
            broad = self.client.post("/api/ask", json={"question": "十月整体主题和变化是什么？", "start": "2026-10-01", "end": "2026-10-31"})
        self.assertEqual(broad.status_code, 200)
        bdata = broad.json()
        self.assertEqual(bdata["coverage"]["totalInRange"], 28)
        self.assertEqual(bdata["coverage"]["examinedCount"], 24)
        self.assertEqual(bdata["coverage"]["mode"], "sampled")
        self.assertEqual({s["id"] for s in bdata["sources"]}, {ids[0], ids[-1]})

    def test_polish_mode_never_persists_advice_refs(self):
        old_id = self._insert_entry("2026-11-01", "旧记录", "# 旧记录\n内容")
        reply = json.dumps({
            "polished": "# 润色后\n正文",
            "advice": [{"observation": "x", "suggestion": "y", "references": [{"entry_id": old_id}]}],
            "references": [{"entry_id": old_id}],
        }, ensure_ascii=False)
        with patch.object(llm, "call_glm", return_value=reply):
            res = self.client.post("/api/process", json={"raw": "原文", "mode": "/只润色", "date": "2026-12-02"})
        job = self.client.get("/api/jobs/" + res.json()["jobId"]).json()
        self.assertEqual(job["entry"]["adviceRefs"], [])

    def test_moods_calendar_and_backup_compatibility(self):
        # Allow mood without any journal entry (including past dates)
        self.assertEqual(self.client.put("/api/moods/2026-11-08", json={"mood": "低落"}).status_code, 200)
        self.assertEqual(self.client.put("/api/moods/2026-11-08", json={"mood": "愉快"}).status_code, 200)
        self.assertEqual(self.client.put("/api/moods/2026-11-09", json={"mood": "烦躁"}).status_code, 200)
        # Invalid date or mood rejected
        self.assertEqual(self.client.put("/api/moods/2026-02-30", json={"mood": "平静"}).status_code, 400)
        self.assertEqual(self.client.put("/api/moods/2026-11-08", json={"mood": "不存在"}).status_code, 400)
        # Clear mood via DELETE
        self.assertEqual(self.client.delete("/api/moods/2026-11-09").status_code, 200)

        # Add entry on a different date (unrated mood) to verify independent marking
        self._insert_entry("2026-11-12", "日记原文", "# 十二号\n写了一篇")
        cal = self.client.get("/api/calendar?month=2026-11").json()
        self.assertEqual(cal["entryDates"], ["2026-11-12"])
        self.assertEqual(cal["moods"], {"2026-11-08": "愉快"})

        # Export includes moods, Markdown includes 每日心情, and import round-trips + tolerates old backups without moods
        backup = self.client.get("/api/export/json").json()
        self.assertEqual(backup["moods"][0]["mood"], "愉快")
        md_text = self.client.get("/api/export/md").text
        self.assertIn("## 每日心情", md_text)
        self.assertIn("🙂 愉快", md_text)

        self.sqlite_conn.execute("DELETE FROM daily_moods")
        self.sqlite_conn.commit()
        imp = self.client.post("/api/import", json=backup).json()
        self.assertEqual(imp["moods"], 1)
        self.assertEqual(self.client.get("/api/moods").json()["byDate"], {"2026-11-08": "愉快"})

        # Old backup without "moods" key remains compatible
        legacy_backup = {k: v for k, v in backup.items() if k != "moods"}
        self.assertEqual(self.client.post("/api/import", json=legacy_backup).status_code, 200)

    def test_stored_goals_and_todos_api_and_backup_preserved(self):
        g = self.client.post("/api/goals", json={"title": "保留目标"}).json()
        t = self.client.post("/api/todos", json={"text": "保留待办"}).json()
        self.assertEqual(self.client.get("/api/goals").json()[0]["id"], g["id"])
        self.assertEqual(self.client.get("/api/todos").json()[0]["id"], t["id"])
        backup = self.client.get("/api/export/json").json()
        self.assertEqual(backup["goals"][0]["title"], "保留目标")
        self.assertEqual(backup["todos"][0]["text"], "保留待办")
        self.sqlite_conn.executescript("DELETE FROM goals; DELETE FROM todos;")
        self.client.post("/api/import", json=backup)
        self.assertEqual(self.client.get("/api/goals").json()[0]["title"], "保留目标")
        self.assertEqual(self.client.get("/api/todos").json()[0]["text"], "保留待办")


if __name__ == "__main__":
    unittest.main(verbosity=2)
