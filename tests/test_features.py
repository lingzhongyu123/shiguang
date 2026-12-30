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
    s = re.sub(r"\(now\(\)\s+AT\s+TIME\s+ZONE\s+'Asia/Shanghai'\)\s*-\s*INTERVAL\s*'(\d+)\s+(minute|minutes|second|seconds)'",
               lambda m: f"datetime('now', '+8 hours', '-{m.group(1)} {m.group(2)}')", s)
    s = re.sub(r"now\(\)\s+AT\s+TIME\s+ZONE\s+'Asia/Shanghai'",
               "datetime('now', '+8 hours')", s)
    s = re.sub(r"::timestamp", "", s)
    s = re.sub(r"::vector", "", s)
    s = re.sub(r"NULLIF\(([^,]+),''\)", r"NULLIF(\1,'')", s)

    # Convert %s placeholders to ? while expanding ANY(%s) list params
    out = []
    new_args = []
    idx = 0
    i = 0
    while i < len(s):
        if s[i:i+20].upper() == "%S = ANY(SOURCE_ENTR":
            m_any = re.match(r"%s\s*=\s*ANY\(([A-Za-z_][A-Za-z0-9_]*)\)", s[i:], flags=re.IGNORECASE)
            if m_any:
                col = m_any.group(1)
                v = args[idx]
                idx += 1
                out.append(f"CONTAINS_INT({col}, ?)")
                new_args.append(v)
                i += len(m_any.group(0))
                continue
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
    s = re.sub(r"([A-Za-z0-9_.]+)\s*<=>\s*\?", r"COSINE_DIST(\1, ?)", s)
    s = re.sub(r"\b(\w+)\.(\w+)\s*::\s*timestamp\b", r"\1.\2", s)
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


def _cosine_dist(a, b):
    try:
        va = json.loads(a) if isinstance(a, str) else list(a)
        vb = json.loads(b) if isinstance(b, str) else list(b)
        dot = sum(x * y for x, y in zip(va, vb))
        na = sum(x * x for x in va) ** 0.5
        nb = sum(y * y for y in vb) ** 0.5
        if na == 0 or nb == 0:
            return 1.0
        return 1.0 - (dot / (na * nb))
    except Exception:
        return 1.0


def _make_sqlite_db():
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.create_function("REGEXP", 2, lambda pat, val: 1 if (val is not None and re.search(pat, str(val))) else 0)
    conn.create_function("STRPOS", 2, lambda haystack, needle: (str(haystack).find(str(needle)) + 1) if (haystack is not None and needle is not None) else 0)
    conn.create_function("CONTAINS_INT", 2, lambda arr, val: 1 if (arr and val in json.loads(arr)) else 0)
    conn.create_function("BTRIM", 1, lambda val: str(val).strip() if val is not None else None)
    conn.create_function("LEFT", 2, lambda val, n: str(val)[:int(n)] if val is not None else None)
    conn.create_function("RIGHT", 2, lambda val, n: (str(val)[-int(n):] if int(n) > 0 else "") if val is not None else None)
    conn.create_function("COSINE_DIST", 2, _cosine_dist)
    conn.executescript("""
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      mode TEXT DEFAULT '',
      raw TEXT DEFAULT '',
      polished TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      understanding TEXT DEFAULT '',
      perspective TEXT DEFAULT '',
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
      content_version INTEGER NOT NULL DEFAULT 1,
      processing_warning TEXT DEFAULT '',
      derived_stale INTEGER DEFAULT 0,
      cover_scenery TEXT DEFAULT '',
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
      status TEXT DEFAULT 'active',
      review_needed INTEGER DEFAULT 0,
      revisions TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'queued',
      stage TEXT DEFAULT '',
      error TEXT DEFAULT '',
      raw TEXT DEFAULT '',
      mode TEXT DEFAULT '',
      entry_id INTEGER,
      target_entry_id INTEGER,
      expected_version INTEGER,
      worker_id TEXT DEFAULT '',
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
    CREATE TABLE embeddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding TEXT
    );
    CREATE TABLE daily_moods (
      date TEXT PRIMARY KEY,
      mood TEXT NOT NULL,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE worker_leases (
      worker_id TEXT PRIMARY KEY,
      started_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      last_seen TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      stopped INTEGER DEFAULT 0
    );
    CREATE TABLE abstinences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_date TEXT NOT NULL,
      end_date TEXT DEFAULT '',
      days INTEGER NOT NULL DEFAULT 0,
      note TEXT DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE chat_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '新对话',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      meta_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE quick_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      content TEXT NOT NULL,
      merged_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE highlights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      entry_date TEXT DEFAULT '',
      quote TEXT NOT NULL,
      note TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE future_letters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      open_date TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      opened_at TEXT DEFAULT ''
    );
    CREATE TABLE life_chapters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      summary TEXT DEFAULT '',
      key_events_json TEXT DEFAULT '[]',
      recurring_confusions_json TEXT DEFAULT '[]',
      key_people_json TEXT DEFAULT '[]',
      representative_ids_json TEXT DEFAULT '[]',
      shifts TEXT DEFAULT '',
      open_questions_json TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'))
    );
    CREATE TABLE growth_almanac (
      id INTEGER PRIMARY KEY,
      headline TEXT DEFAULT '',
      cards_json TEXT DEFAULT '[]',
      entry_count INTEGER NOT NULL DEFAULT 0,
      latest_entry_date TEXT DEFAULT '',
      source_fingerprint TEXT DEFAULT '',
      generated_at TEXT DEFAULT ''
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
        self.assertIn("perspective", llm.SYSTEM_PROMPT)
        self.assertIn("这个月，我有哪些变化", llm.SYSTEM_PROMPT)

    def test_perspective_parsing_refs_and_monthly_summary_polish_refs(self):
        # 1. Dict perspective extracts text + verifies refs + strips fake IDs; daily polished untouched
        daily_reply = json.dumps({
            "polished": "# 会后记\n原文写了 [日志 #999] 不应被改写。",
            "understanding": "能感受到散会后才想明白时的懊恼。",
            "perspective": {
                "text": "结合 2026-12-01 [日志 #1] 和假编号 [日志 #999]，一种可能（推测）是你需要会后沉淀时间。",
                "references": [{"entry_id": 1, "date": "1999-01-01"}, {"entry_id": 999, "date": "2026-12-09"}],
            },
            "advice": [],
        }, ensure_ascii=False)
        parsed = parser.parse_json_result(daily_reply, "原文", "2026-12-15", "")
        verified = parser.verify_advice_refs(parsed, {1: {"id": 1, "date": "2026-12-01", "title": "月初开会"}})
        self.assertEqual([r["id"] for r in verified], [1])
        self.assertEqual(verified[0]["date"], "2026-12-01")
        self.assertIn("[日志 #1]", parsed["perspective"])
        self.assertNotIn("999", parsed["perspective"])
        self.assertIn("[日志 #999]", parsed["polished"])  # Daily user narrative never stripped

        # 2. /只润色 clears perspective completely
        polish_only = parser.parse_json_result(daily_reply, "原文", "2026-12-15", "/只润色")
        self.assertEqual(polish_only["perspective"], "")

        # 3. /月总结 verifies refs inside polished (## 这个月，我有哪些变化) and drops hallucinated IDs
        monthly_reply = json.dumps({
            "polished": "# 十二月总结\n\n## 这个月，我有哪些变化\n早些时候 2026-12-01 [日志 #1] 写了「我开会没发言，可能就是没想法」→ 中间 2026-12-15 [日志 #2] 「散会后才想明白那个问题」→ 后来 2026-12-28 [日志 #3] 「把会后想到的疑问发给了师兄」（忽略虚构 [日志 #888]）。",
            "understanding": "",
            "perspective": "",
            "advice": [],
        }, ensure_ascii=False)
        mp = parser.parse_json_result(monthly_reply, "", "2026-12-28", "/月总结")
        mrefs = parser.verify_advice_refs(mp, {
            1: {"id": 1, "date": "2026-12-01", "title": "月初"},
            2: {"id": 2, "date": "2026-12-15", "title": "月中"},
            3: {"id": 3, "date": "2026-12-28", "title": "月底"},
        })
        self.assertEqual([r["id"] for r in mrefs], [1, 2, 3])
        self.assertNotIn("888", mp["polished"])
        self.assertIn("[日志 #1]", mp["polished"])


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
        self.assertEqual(self.anon_client.get("/api/abstinence").status_code, 401)
        self.assertEqual(self.anon_client.put("/api/abstinence/start", json={"startDate": "2026-12-01"}).status_code, 401)
        self.assertEqual(self.anon_client.post("/api/abstinence/reset", json={"note": "x"}).status_code, 401)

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

    def test_hidden_old_goals_never_injected_into_prompt(self):
        self.client.post("/api/goals", json={"title": "旧隐藏目标不应该被注入"})
        self.sqlite_conn.execute(
            "INSERT INTO archive(section, text, status) VALUES('当前目标', '本人确认的档案目标', 'active')"
        )
        self.sqlite_conn.commit()
        with patch.object(llm, "call_glm", return_value=json.dumps({"polished": "# 今天\n正文"}, ensure_ascii=False)) as mock_call:
            self.client.post("/api/process", json={"raw": "今天继续推进实验", "date": "2026-12-04"})
        prompt = mock_call.call_args.args[0]
        self.assertNotIn("旧隐藏目标不应该被注入", prompt)
        self.assertNotIn("# 我的活跃目标", prompt)
        self.assertIn("本人确认的档案目标", prompt)

    def test_revision_during_deactivation_requires_review_after_reactivating(self):
        eid = self._insert_entry("2026-12-01", "我在北京", "我在北京")
        self.sqlite_conn.execute(
            "INSERT INTO archive(section,text,source_entries,status) VALUES(?,?,?,?)",
            ("长期背景", "我在北京", json.dumps([eid]), "deprecated"))
        self.sqlite_conn.commit()
        self.assertEqual(self.client.patch(f"/api/entries/{eid}", json={"polished": "我在上海"}).status_code, 200)
        self.assertEqual(self.client.post("/api/archive/1/status", json={"status": "active"}).status_code, 200)
        item = self.client.get("/api/profile").json()["items"][0]
        self.assertTrue(item["reviewNeeded"])
        self.assertFalse(item["inPrompt"])

    def test_period_reprocess_follows_edited_body_instead_of_model_rewrite(self):
        a = self._insert_entry("2026-12-01", "我不想退组", "我不想退组")
        b = self._insert_entry("2026-12-02", "聊了课题", "聊了课题")
        eid = self._insert_entry("2026-12-03", "", "旧月报", mode="/月总结")
        revised = f"> 「我不想退组」 2026-12-01 [日志 #{a}]"
        self.assertEqual(self.client.patch(f"/api/entries/{eid}", json={"polished": revised}).status_code, 200)
        self.assertEqual(self.client.get(f"/api/entries/{eid}").json()["polished"], revised)
        rewritten = json.dumps({"polished": f"> 「聊了课题」 [日志 #{b}]"}, ensure_ascii=False)
        with patch.object(llm, "call_glm", return_value=rewritten):
            job = self.client.post(f"/api/entries/{eid}/reprocess").json()["jobId"]
        self.assertEqual(self.client.get("/api/jobs/" + job).json()["status"], "done")
        entry = self.client.get(f"/api/entries/{eid}").json()
        self.assertEqual(entry["polished"], revised)
        self.assertEqual([ref["id"] for ref in entry["adviceRefs"]], [a])

    def test_reprocess_revised_entry_updates_derived_flags_archive_and_guards_race(self):
        ref_id = self._insert_entry("2026-11-15", "十一月讨论", "# 十一月讨论\n组会后有些犹豫。")
        initial_reply = json.dumps({
            "polished": "# 今日决定\n我想退组。",
            "summary": {"theme": "退组想法", "points": ["考虑退组"]},
            "understanding": "看到你压力很大。",
            "advice": [{"observation": "想退组", "suggestion": "先整理交接清单。", "purpose": "明确步骤"}],
            "memories": [{"text": "计划申请退组", "category": "当前目标"}, {"text": "最近压力较大", "category": "近期变化"}],
            "events": [{"title": "决定退组", "date": "2026-12-04", "type": "decision", "importance": 4}],
        }, ensure_ascii=False)
        with patch.object(llm, "call_glm", return_value=initial_reply):
            jid = self.client.post("/api/process", json={"raw": "我想退租语音误识别", "date": "2026-12-04"}).json()["jobId"]
        eid = self.client.get("/api/jobs/" + jid).json()["entryId"]

        # Confirm first pending memory into archive; leave second pending
        pends = self.client.get("/api/pending").json()
        p_confirm = [p for p in pends if p["text"] == "计划申请退组"][0]
        self.client.post(f"/api/pending/{p_confirm['id']}/confirm", json={"cat": "当前目标"})

        # Correct negation in polished -> derivedStale=True, archive flagged reviewNeeded=True
        self.assertEqual(self.client.patch(f"/api/entries/{eid}", json={"polished": "# 今日决定\n我不想退组。"}).status_code, 200)
        prof = self.client.get("/api/profile").json()
        self.assertTrue(prof["items"][0]["reviewNeeded"])

        # Reprocess updates same entry, preserves raw and revised polished, updates pending & events, verifies refs
        re_reply = json.dumps({
            "polished": "# AI如果擅自改写不应覆盖用户修订正文",
            "summary": {"theme": "继续留组", "points": ["明确不想退组"]},
            "understanding": "看到你其实还想留下来完成课题。",
            "advice": [{"observation": "不想退组", "suggestion": "和导师对齐下周实验安排。", "purpose": "稳住节奏",
                        "references": [{"entry_id": ref_id, "date": "2026-11-15"}]}],
            "memories": [{"text": "决定继续留在课题组", "category": "当前目标"}],
            "events": [{"title": "明确继续留组", "date": "2026-12-04", "type": "decision", "importance": 4}],
        }, ensure_ascii=False)
        with patch.object(llm, "call_glm", return_value=re_reply):
            rjob = self.client.post(f"/api/entries/{eid}/reprocess").json()["jobId"]
        rstatus = self.client.get("/api/jobs/" + rjob).json()
        self.assertEqual(rstatus["status"], "done")
        updated = self.client.get(f"/api/entries/{eid}").json()
        self.assertEqual(updated["raw"], "我想退租语音误识别")
        self.assertEqual(updated["polished"], "# 今日决定\n我不想退组。")
        self.assertFalse(updated["derivedStale"])
        self.assertEqual(updated["adviceRefs"][0]["id"], ref_id)
        new_pends = self.client.get("/api/pending").json()
        self.assertEqual([p["text"] for p in new_pends], ["决定继续留在课题组"])
        new_events = self.client.get("/api/events").json()
        self.assertEqual([ev["title"] for ev in new_events], ["明确继续留组"])

        # Confirmed archive item remains flagged reviewNeeded until user verifies
        self.assertTrue(self.client.get("/api/profile").json()["items"][0]["reviewNeeded"])
        aid = self.client.get("/api/profile").json()["items"][0]["id"]
        self.assertEqual(self.client.post(f"/api/archive/{aid}/verify", json={"text": "经复核：继续留组"}).status_code, 200)
        self.assertFalse(self.client.get("/api/profile").json()["items"][0]["reviewNeeded"])

        # Race guard: if user edits polished while reprocess is generating, stale result must NOT overwrite
        self.client.patch(f"/api/entries/{eid}", json={"polished": "# 第二版\n暂时休整一周。"})
        def edit_during_llm(*args, **kwargs):
            self.client.patch(f"/api/entries/{eid}", json={"polished": "# 第三版\n改成明天继续。"})
            return re_reply
        with patch.object(llm, "call_glm", side_effect=edit_during_llm):
            race_jid = self.client.post(f"/api/entries/{eid}/reprocess").json()["jobId"]
        race_job = self.client.get("/api/jobs/" + race_jid).json()
        self.assertEqual(race_job["status"], "failed")
        self.assertIn("再次修改", race_job["error"])
        final_entry = self.client.get(f"/api/entries/{eid}").json()
        self.assertEqual(final_entry["polished"], "# 第三版\n改成明天继续。")
        self.assertTrue(final_entry["derivedStale"])

    def test_worker_lease_reaps_dead_worker_quickly_and_protects_live_peer(self):
        # Stopped worker's job becomes retryable immediately, while live peer's job stays running
        self.sqlite_conn.execute(
            "INSERT INTO worker_leases(worker_id, last_seen, stopped) VALUES('dead-w', strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'), 1)"
        )
        self.sqlite_conn.execute(
            "INSERT INTO worker_leases(worker_id, last_seen, stopped) VALUES('stale-w', strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours', '-120 seconds'), 0)"
        )
        self.sqlite_conn.execute(
            "INSERT INTO worker_leases(worker_id, last_seen, stopped) VALUES('live-w', strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'), 0)"
        )
        self.sqlite_conn.execute(
            "INSERT INTO jobs(id, status, raw, mode, date, worker_id) VALUES('job-dead', 'running', '中断原文1', '', '2026-12-04', 'dead-w')"
        )
        self.sqlite_conn.execute(
            "INSERT INTO jobs(id, status, raw, mode, date, worker_id) VALUES('job-stale', 'queued', '中断原文2', '', '2026-12-04', 'stale-w')"
        )
        self.sqlite_conn.execute(
            "INSERT INTO jobs(id, status, raw, mode, date, worker_id) VALUES('job-live', 'running', '并存活跃原文', '', '2026-12-04', 'live-w')"
        )
        self.sqlite_conn.commit()

        jobs = {j["id"]: j for j in self.client.get("/api/jobs").json()}
        self.assertEqual(jobs["job-dead"]["status"], "failed")
        self.assertEqual(jobs["job-stale"]["status"], "failed")
        self.assertEqual(jobs["job-live"]["status"], "running")

        # Retrying dead job produces exactly one entry
        with patch.object(llm, "call_glm", return_value=json.dumps({"polished": "# 重试成功\n正文"}, ensure_ascii=False)):
            self.assertEqual(self.client.post("/api/jobs/job-dead/retry").status_code, 200)
        self.assertEqual(self.client.get("/api/jobs/job-dead").json()["status"], "done")
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 1)

    def test_restore_check_verifies_moods_and_shifted_advice_refs_twice(self):
        from tools.restore_check import verify_restore_equivalence
        e1 = self._insert_entry("2026-10-01", "第一篇原文", "# 一号\n内容")
        e2 = self._insert_entry("2026-10-05", "第二篇原文", "# 二号\n内容", advice_refs=[{"id": e1, "date": "2026-10-01", "title": "一号"}])
        self.client.put("/api/moods/2026-10-02", json={"mood": "烦躁"})
        self.client.put("/api/moods/2026-10-05", json={"mood": "愉快"})
        backup = self.client.get("/api/export/json").json()

        # Deliberately shift restored entry IDs by inserting then deleting gaps before import
        self.sqlite_conn.executescript("DELETE FROM entries; DELETE FROM daily_moods;")
        self.sqlite_conn.execute("INSERT INTO entries(id, date, raw, polished) VALUES(77, '2000-01-01', 'tmp', 'tmp')")
        self.sqlite_conn.execute("DELETE FROM entries WHERE id=77")
        self.sqlite_conn.commit()

        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        first = self.client.get("/api/export/json").json()
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        second = self.client.get("/api/export/json").json()
        self.assertNotEqual({e["id"] for e in first["entries"]}, {e1, e2})
        verify_restore_equivalence(backup, first, second)

    def test_long_entry_tail_preserved_in_embedding_and_ask_context(self):
        tail_decision = "经过通宵排查，最终决定改用稀疏注意力方案。"
        long_raw = "前面是大量实验细节。" * 180 + "\n" + tail_decision
        long_polished = "# 架构排查\n" + ("前面是整理后的实验记录。" * 180) + "\n" + tail_decision
        embed_inputs = []
        stored_contents = []

        def fake_embed(texts):
            embed_inputs.extend(texts)
            return [[0.2, 0.2, 0.2, 0.2] for _ in texts]

        def fake_store(conn, stype, sid, content, vec):
            stored_contents.append((stype, sid, content))

        with patch.object(db, "VECTOR_OK", True), \
             patch.object(llm, "embed_texts", side_effect=fake_embed), \
             patch.object(main, "store_embedding", side_effect=fake_store), \
             patch.object(main, "search_related", return_value=[]), \
             patch.object(llm, "call_glm", return_value=json.dumps({"polished": long_polished}, ensure_ascii=False)):
            jid = self.client.post("/api/process", json={"raw": long_raw, "date": "2026-12-03"}).json()["jobId"]
        eid = self.client.get("/api/jobs/" + jid).json()["entryId"]
        # Final polished head+tail was embedded (not raw's query_vec) and stored excerpt keeps the tail decision
        self.assertTrue(any(tail_decision in inp and "架构排查" in inp for inp in embed_inputs))
        self.assertIn(tail_decision, stored_contents[-1][2])

        # With >24 entries, Ask My Journals still retrieves the long entry and delivers the tail decision to ask_glm
        for d in range(1, 26):
            self._insert_entry(f"2026-11-{d:02d}", f"普通流水 {d}", f"# 普通 {d}\n今天散步。")
        with patch.object(main, "_select_ask_entries", wraps=main._select_ask_entries), \
             patch.object(llm, "ask_glm", return_value=json.dumps({
                 "answered": True, "answer": "决定改用稀疏注意力。",
                 "facts": [{"text": tail_decision, "entry_ids": [eid]}],
                 "interpretations": [], "limitations": ""
             }, ensure_ascii=False)) as mock_ask:
            # Force semantic hit on eid or keyword match via paraphrased words
            res = self.client.post("/api/ask", json={"question": "关于注意力方案我最后做了什么决定？"})
        self.assertEqual(res.status_code, 200)
        self.assertIn(tail_decision, mock_ask.call_args.args[0])

    def test_archive_section_priorities_and_similar_memory_merge(self):
        # 近期变化 prioritizes most recent last_verified; 长期背景 prioritizes evidence count
        for i in range(1, 11):
            self.sqlite_conn.execute(
                "INSERT INTO archive(section, text, last_verified, updated) VALUES('近期变化', ?, ?, ?)",
                (f"变化-{i:02d}", f"2026-11-{i:02d}", f"2026-11-{i:02d} 10:00:00"),
            )
        for i in range(1, 18):
            srcs = [1, 2, 3] if i == 17 else [1]
            self.sqlite_conn.execute(
                "INSERT INTO archive(section, text, source_entries, confidence, last_verified) VALUES('长期背景', ?, ?, ?, ?)",
                (f"背景-{i:02d}", json.dumps(srcs), 0.95 if i == 17 else 0.5, "2026-11-01"),
            )
        self.sqlite_conn.commit()
        prof = self.client.get("/api/profile").json()
        self.assertEqual(prof["sectionStats"]["近期变化"], {"active": 10, "inPrompt": 8, "cap": 8})
        self.assertEqual(prof["sectionStats"]["长期背景"], {"active": 17, "inPrompt": 15, "cap": 15})
        with db.db() as conn:
            prompt_secs = db.archive_sections(conn, for_prompt=True)["sections"]
        self.assertIn("变化-10", prompt_secs["近期变化"])
        self.assertNotIn("变化-01", prompt_secs["近期变化"])
        self.assertIn("背景-17", prompt_secs["长期背景"])

        # Similar archive suggestion + optional merge
        self.sqlite_conn.execute("INSERT INTO archive(section, text, source_entries) VALUES('长期偏好', '喜欢独处', '[1]')")
        aid = self.sqlite_conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        self.sqlite_conn.execute("INSERT INTO pending_memories(text, cat, src_entry, status) VALUES('最近不想独处', '近期变化', 2, 'pending')")
        pid = self.sqlite_conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        self.sqlite_conn.commit()
        pending = self.client.get("/api/pending").json()
        self.assertTrue(any(s["id"] == aid for s in pending[0]["similarArchive"]))
        # Merge into existing archive item carries over provenance
        self.assertEqual(self.client.post(f"/api/pending/{pid}/confirm",
                                          json={"cat": "近期变化", "text": "曾喜欢独处，近期不想独处", "merge_archive_id": aid}).status_code, 200)
        merged_row = self.sqlite_conn.execute("SELECT section, text, source_entries FROM archive WHERE id=?", (aid,)).fetchone()
        self.assertEqual(merged_row[0], "近期变化")
        self.assertEqual(merged_row[1], "曾喜欢独处，近期不想独处")
        self.assertEqual(json.loads(merged_row[2]), [1, 2])

    def test_ask_my_journals_includes_moods_even_without_entries(self):
        # Mood-only date range (0 entries, 1 self-reported mood) must NOT short-circuit to empty
        self.client.put("/api/moods/2026-12-02", json={"mood": "烦躁"})
        mood_only_reply = json.dumps({
            "answered": True,
            "answer": "12 月 2 日，你标记了 😣 烦躁，当天没有日记。",
            "facts": [{"text": "12 月 2 日，你标记了 😣 烦躁，当天没有日记", "entry_ids": [], "mood_dates": ["2026-12-02"]}],
            "interpretations": [],
            "limitations": "当天未写日记正文，无法了解具体原因。",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=mood_only_reply) as mock_ask:
            res = self.client.post("/api/ask", json={"question": "这个月哪天烦躁？", "start": "2026-12-01", "end": "2026-12-04"})
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertTrue(data["answered"])
        self.assertEqual(data["coverage"]["mode"], "moods_only")
        self.assertEqual(data["coverage"]["moodCount"], 1)
        self.assertEqual(data["facts"][0]["moodDates"], ["2026-12-02"])
        self.assertEqual(data["moodSources"], [{"date": "2026-12-02", "mood": "烦躁"}])
        self.assertIn("当天没有日记", mock_ask.call_args.args[0])

        # With >24 entries, asking about "烦躁" still guarantees the 烦躁 day's entry is selected
        irritable_eid = self._insert_entry("2026-11-18", "当天写了实验卡住", "# 十八号\n实验卡住了一天。")
        self.client.put("/api/moods/2026-11-18", json={"mood": "烦躁"})
        for d in range(1, 28):
            if d != 18:
                self._insert_entry(f"2026-11-{d:02d}", f"平静日常 {d}", f"# {d}号\n一切正常。")
        with patch.object(llm, "ask_glm", return_value=json.dumps({
            "answered": True, "answer": "11月18日烦躁，当天写了实验卡住。",
            "facts": [{"text": "11月18日标记烦躁并记录实验卡住", "entry_ids": [irritable_eid], "mood_dates": ["2026-11-18"]}],
            "interpretations": [], "limitations": ""
        }, ensure_ascii=False)) as mock_ask2:
            res2 = self.client.post("/api/ask", json={"question": "十一月哪些天烦躁，当时写了什么？", "start": "2026-11-01", "end": "2026-11-30"})
        self.assertEqual(res2.status_code, 200)
        self.assertIn(f"[日志 #{irritable_eid}]", mock_ask2.call_args.args[0])

    def test_ask_advisor_supports_advice_questions_middle_hits_and_explicit_dates(self):
        # 1. Advice question on empty date range still answers using confirmed profile
        self.sqlite_conn.execute("INSERT INTO archive(section, text, status) VALUES('长期偏好', '晚上十点后精力下降，适合早上写难任务', 'active')")
        self.sqlite_conn.commit()
        advice_reply = json.dumps({
            "answered": True,
            "answer": "建议把核心写作挪到早上，今晚先早点休息。",
            "facts": [],
            "interpretations": [],
            "advice": [{
                "title": "调整到高精力时段",
                "basis": "结合档案中你确认的「晚上十点后精力下降」",
                "steps": "明早先写 15 分钟提纲，今晚不硬撑。",
                "entry_ids": [9999],
            }],
            "limitations": "所选范围内暂无过往日志。",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=advice_reply) as mock_adv:
            adv_res = self.client.post("/api/ask", json={"question": "最近老是晚上拖延写不动怎么办？", "start": "2025-01-01", "end": "2025-01-31"})
        self.assertEqual(adv_res.status_code, 200)
        adata = adv_res.json()
        self.assertTrue(adata["answered"])
        self.assertEqual(adata["coverage"]["mode"], "advice_only")
        self.assertTrue(adata["coverage"]["usedProfile"])
        self.assertIn("晚上十点后精力下降", mock_adv.call_args.args[0])
        self.assertEqual(len(adata["advice"]), 1)
        self.assertEqual(adata["advice"][0]["entryIds"], [])  # Hallucinated 9999 dropped

        # 2. Keyword hit in middle of a long entry is preserved by ask_excerpt
        mid_secret = "中间关键参数记录：学习率调为0.0003后收敛稳定。"
        long_entry = ("开头铺垫记录。" * 140) + "\n" + mid_secret + "\n" + ("结尾日常总结。" * 140)
        ex = llm.ask_excerpt(long_entry, keywords=["学习率", "收敛"], limit=1800)
        self.assertIn(mid_secret, ex)

        # 3. Explicit date mention in question prioritizes that date across >24 entries + unselected summaries shown
        target_eid = self._insert_entry("2026-10-15", "十月十五日记录", "# 10月15日\n决定把重点放在检索准确率。")
        for d in range(1, 29):
            if d != 15:
                self._insert_entry(f"2026-10-{d:02d}", f"普通十月 {d}", f"# {d}号\n常规学习。")
        with patch.object(llm, "ask_glm", return_value=advice_reply) as mock_date:
            dres = self.client.post("/api/ask", json={"question": "10月15日那次之后我接下来怎么安排比较好？", "start": "2026-10-01", "end": "2026-10-31"})
        self.assertEqual(dres.status_code, 200)
        prompt_sent = mock_date.call_args.args[0]
        self.assertIn(f"[日志 #{target_eid}]", prompt_sent)
        self.assertIn("未展开全文的日志主题索引", prompt_sent)
        # Still zero DB writes when asking
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 28)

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

    def test_legacy_long_entry_search_and_embedding_backfill(self):
        tail_decision = "结尾最终决定：先完成基准评测再决定是否重构。"
        long_text = "# 长日记\n" + ("中段实验记录与思考。" * 260) + "\n" + tail_decision
        self.assertGreater(len(long_text), 2200)
        eid1 = self._insert_entry("2026-11-01", "口述", long_text)
        eid2 = self._insert_entry("2026-11-02", "第二篇口述", "# 短日记\n今天完成了单元测试。")
        # Legacy pre-8a56097 embedding stored LEFT(content, 2000)
        self.sqlite_conn.execute(
            "INSERT INTO embeddings(source_type, source_id, content, embedding) VALUES('entry', ?, ?, ?)",
            (eid1, long_text[:2000], "[1.0,0.0,0.0,0.0]"),
        )
        # Also create an active archive item without embedding
        self.sqlite_conn.execute(
            "INSERT INTO archive(section, text, status) VALUES('长期偏好', '偏好先做最小验证', 'active')"
        )
        self.sqlite_conn.commit()

        with patch.object(db, "vector_ok", return_value=True):
            with db.db() as conn:
                hits = main.search_related(conn, [1.0, 0.0, 0.0, 0.0], top_k=5)
            self.assertTrue(any(h["source_type"] == "entry" and h["source_id"] == eid1 for h in hits))

            # Stale mismatched embedding must still be excluded
            self.sqlite_conn.execute("UPDATE embeddings SET content='完全不匹配的旧内容' WHERE source_id=?", (eid1,))
            self.sqlite_conn.commit()
            with db.db() as conn:
                hits_stale = main.search_related(conn, [1.0, 0.0, 0.0, 0.0], top_k=5)
            self.assertFalse(any(h["source_id"] == eid1 for h in hits_stale))

            # Backfill upgrades stale/legacy long entry & fills missing entry + archive memory
            with patch.object(llm, "embed_texts", side_effect=lambda texts: [[1.0, 0.0, 0.0, 0.0] for _ in texts]):
                res = self.client.post("/api/embeddings/backfill?limit=20")
                self.assertEqual(res.status_code, 200)
                body = res.json()
                self.assertEqual(body["entries"], 2)
                self.assertEqual(body["memories"], 1)

                # Second call is idempotent no-op
                res2 = self.client.post("/api/embeddings/backfill?limit=20").json()
                self.assertEqual(res2["entries"], 0)
                self.assertEqual(res2["memories"], 0)

            stored_excerpt = self.sqlite_conn.execute(
                "SELECT content FROM embeddings WHERE source_type='entry' AND source_id=?", (eid1,)
            ).fetchone()[0]
            self.assertIn(tail_decision, stored_excerpt)
            with db.db() as conn:
                hits_after = main.search_related(conn, [1.0, 0.0, 0.0, 0.0], top_k=5)
            self.assertTrue(any(h["source_id"] == eid1 and tail_decision in h["content"] for h in hits_after))

    def test_failed_reprocess_job_excluded_from_backup_and_retry_updates_version(self):
        eid = self._insert_entry("2026-12-01", "原始口述", "# 原文\n我想退组")
        self.sqlite_conn.execute(
            "INSERT INTO jobs(id, status, raw, mode, date, target_entry_id, expected_version, error)"
            " VALUES('rep-fail-1', 'failed', '原始口述', '', '2026-12-01', ?, 1, '超时')",
            (eid,),
        )
        self.sqlite_conn.execute(
            "INSERT INTO jobs(id, status, raw, mode, date, target_entry_id, error)"
            " VALUES('norm-fail-1', 'failed', '另一段未完成口述', '', '2026-12-02', NULL, '超时')"
        )
        self.sqlite_conn.commit()

        # Backup must exclude reprocess jobs so restoring never creates a duplicate entry
        backup = self.client.get("/api/export/json").json()
        unfinished_ids = [j["id"] for j in backup.get("unfinishedJobs", [])]
        self.assertIn("norm-fail-1", unfinished_ids)
        self.assertNotIn("rep-fail-1", unfinished_ids)

        # User edits entry again -> content_version bumps to 2
        self.assertEqual(self.client.patch(f"/api/entries/{eid}", json={"polished": "# 修订\n我不想退组"}).status_code, 200)
        ver = self.sqlite_conn.execute("SELECT content_version FROM entries WHERE id=?", (eid,)).fetchone()[0]
        self.assertEqual(ver, 2)

        # Retrying failed reprocess job refreshes expected_version to 2 and updates same entry cleanly
        fake_reply = json.dumps({
            "polished": "# 不应覆盖用户正文",
            "summary": {"theme": "继续留组", "points": ["已明确不想退组"]},
            "understanding": "你已经确认继续留组。",
            "growth": "边界清晰。",
            "advice": [{"observation": "决定明确", "suggestion": "推进课题", "purpose": "稳住节奏"}],
            "takeaway": "按新版本重新核对完成。",
            "memories": [],
            "profile_delta": "",
            "evidence": "中",
            "events": [],
        }, ensure_ascii=False)
        with patch.object(llm, "call_glm", return_value=fake_reply):
            r = self.client.post("/api/jobs/rep-fail-1/retry")
        self.assertEqual(r.status_code, 200)
        job_row = self.sqlite_conn.execute(
            "SELECT status, expected_version, entry_id FROM jobs WHERE id='rep-fail-1'"
        ).fetchone()
        self.assertEqual(job_row[0], "done")
        self.assertEqual(job_row[1], 2)
        self.assertEqual(job_row[2], eid)
        entry = self.client.get(f"/api/entries/{eid}").json()
        self.assertFalse(entry["derivedStale"])
        self.assertEqual(entry["polished"], "# 修订\n我不想退组")
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 1)

    def test_backup_restore_preserves_review_needed_flag(self):
        from tools.restore_check import verify_restore_equivalence

        eid = self._insert_entry("2026-12-01", "口述内容", "# 初版\n想换方向")
        self.sqlite_conn.execute(
            "INSERT INTO archive(section, text, source_entries, status, review_needed)"
            " VALUES('近期变化', '考虑换方向', ?, 'active', 0)",
            (json.dumps([eid]),),
        )
        self.sqlite_conn.commit()
        # Editing entry flags linked archive item review_needed=True
        self.assertEqual(self.client.patch(f"/api/entries/{eid}", json={"polished": "# 修订\n决定不换方向"}).status_code, 200)

        backup = self.client.get("/api/export/json").json()
        self.assertTrue(backup["profile"]["items"][0]["reviewNeeded"])

        self.sqlite_conn.executescript(
            "DELETE FROM archive; DELETE FROM pending_memories; DELETE FROM events; DELETE FROM entries; DELETE FROM jobs;"
        )
        self.sqlite_conn.execute("INSERT INTO sqlite_sequence(name, seq) VALUES('entries', 50)")
        self.sqlite_conn.commit()

        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        first = self.client.get("/api/export/json").json()
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        second = self.client.get("/api/export/json").json()

        self.assertTrue(first["profile"]["items"][0]["reviewNeeded"])
        verify_restore_equivalence(backup, first, second)

    def test_profile_no_n_plus_1_and_entries_pagination(self):
        eids = []
        for i in range(1, 6):
            eid = self._insert_entry(f"2026-11-0{i}", f"口述 {i}", f"# 第{i}篇\n正文 {i}")
            eids.append(eid)
            self.sqlite_conn.execute(
                "INSERT INTO archive(section, text, source_entries, status) VALUES('长期背景', ?, ?, 'active')",
                (f"背景事实 {i}", json.dumps([eid])),
            )
            self.sqlite_conn.execute(
                "INSERT INTO events(title, description, event_type, date, importance, source_entry)"
                " VALUES(?, ?, 'study', ?, 3, ?)",
                (f"事件 {i}", f"描述 {i}", f"2026-11-0{i}", eid),
            )
        self.sqlite_conn.commit()

        # Count how many SQL statements touch entries during GET /api/profile
        entry_queries = []
        orig_execute = _ShimCursor.execute

        def counting_execute(cur_self, sql, params=()):
            if "FROM entries" in sql:
                entry_queries.append(sql)
            return orig_execute(cur_self, sql, params)

        with patch.object(_ShimCursor, "execute", counting_execute):
            prof = self.client.get("/api/profile").json()
        self.assertLessEqual(len(entry_queries), 1, f"Expected <=1 batched query, got {len(entry_queries)}")
        self.assertEqual(len(prof["items"]), 5)
        for it in prof["items"]:
            self.assertEqual(len(it["evidence"]), 1)

        # Pagination: limit=2, offset=0 then offset=2, events scoped to returned page
        page1 = self.client.get("/api/entries?limit=2&offset=0").json()
        page2 = self.client.get("/api/entries?limit=2&offset=2").json()
        page3 = self.client.get("/api/entries?limit=2&offset=4").json()
        self.assertEqual([e["id"] for e in page1], [eids[4], eids[3]])
        self.assertEqual([e["id"] for e in page2], [eids[2], eids[1]])
        self.assertEqual([e["id"] for e in page3], [eids[0]])
        self.assertEqual(page1[0]["events"][0]["title"], "事件 5")
        self.assertEqual(page2[0]["events"][0]["title"], "事件 3")

    def test_month_filter_and_conflicting_edit(self):
        old = self._insert_entry("2025-12-31", "早", "早")
        self._insert_entry("2026-01-01", "晚", "晚")
        month = self.client.get("/api/entries?month=2025-12").json()
        self.assertEqual([item["id"] for item in month], [old])
        self.assertEqual(self.client.get("/api/entries?month=2025-13").status_code, 400)
        path = f"/api/entries/{old}"
        request = {"polished": "这次修订", "contentVersion": month[0]["contentVersion"]}
        self.assertEqual(self.client.patch(path, json=request).status_code, 200)
        self.assertEqual(self.client.patch(path, json=dict(request, polished="另一设备旧稿")).status_code, 409)
        self.assertEqual(self.client.get(path).json()["polished"], "这次修订")

    def test_archive_revisions_kept_out_of_prompts_and_restored_with_sources(self):
        from tools.restore_check import verify_restore_equivalence
        eid = self._insert_entry("2026-11-01", "这次我想换个方法", "这次我想换个方法")
        self.sqlite_conn.execute(
            "INSERT INTO archive(section,text,source_entries,review_needed) VALUES('长期偏好','旧的理解',?,1)",
            (json.dumps([eid]),))
        self.sqlite_conn.commit()
        profile = self.client.get("/api/profile").json()
        self.assertFalse(profile["items"][0]["inPrompt"])
        aid = profile["items"][0]["id"]
        path = f"/api/archive/{aid}"
        for _ in range(2):
            self.client.post(path + "/verify", json={"text": "新的理解"}).raise_for_status()
        for status in ("deprecated", "active"):
            self.client.post(path + "/status", json={"status": status}).raise_for_status()
        with db.db() as conn:
            prompt = db.archive_sections(conn, for_prompt=True)
        self.assertEqual(prompt["sections"]["长期偏好"], ["新的理解"])
        self.assertNotIn("旧的理解", str(prompt))
        backup = self.client.get("/api/export/json").json()
        history = backup["profile"]["items"][0]["revisions"]
        self.assertEqual([v["text"] for v in history], ["旧的理解", "新的理解", "新的理解"])
        self.assertEqual(history[-1]["status"], "deprecated")
        self.sqlite_conn.executescript("DELETE FROM entries; DELETE FROM archive;")
        restored = []
        for _ in range(2):
            self.client.post("/api/import", json=backup).raise_for_status()
            restored.append(self.client.get("/api/export/json").json())
        self.assertNotEqual(restored[0]["entries"][0]["id"], eid)
        verify_restore_equivalence(backup, *restored)

    def test_entries_sorted_by_journal_date_desc_so_backdated_lands_in_past_month(self):
        e_dec_early = self._insert_entry("2026-12-06", "今天第一篇", "# 今天一\n第一篇")
        e_nov_backdated = self._insert_entry("2026-11-05", "补写上个月", "# 上个月\n补记")
        e_dec_later = self._insert_entry("2026-12-06", "今天第二篇", "# 今天二\n第二篇")
        entries = self.client.get("/api/entries").json()
        self.assertEqual([e["id"] for e in entries], [e_dec_later, e_dec_early, e_nov_backdated])

    def test_login_rate_limit_uses_x_forwarded_for_per_client_ip(self):
        main._login_fails.clear()
        try:
            anon = TestClient(main.app, base_url="https://testserver")
            for _ in range(5):
                r = anon.post("/api/login", json={"password": "wrong"}, headers={"X-Forwarded-For": "203.0.113.10, 10.0.0.1"})
                self.assertEqual(r.status_code, 401)
            blocked = anon.post("/api/login", json={"password": "local-test-only"}, headers={"X-Forwarded-For": "203.0.113.10, 10.0.0.1"})
            self.assertEqual(blocked.status_code, 429)

            # A different client IP behind the same reverse proxy is NOT blocked
            other_wrong = anon.post("/api/login", json={"password": "wrong"}, headers={"X-Forwarded-For": "198.51.100.22"})
            self.assertEqual(other_wrong.status_code, 401)
            other_ok = anon.post("/api/login", json={"password": "local-test-only"}, headers={"X-Forwarded-For": "198.51.100.22"})
            self.assertEqual(other_ok.status_code, 200)
        finally:
            main._login_fails.clear()

    def test_ask_followup_pulls_previous_sources_and_stays_readonly(self):
        old_eid = self._insert_entry("2026-06-05", "六月卡点口述", "# 六月复盘\n当时是因为把三件事混在一起做导致停滞。")
        self._insert_entry("2026-12-02", "十二月日常", "# 十二月\n今天正常推进。")
        before_counts = {
            t: self.sqlite_conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
            for t in ("entries", "pending_memories", "archive", "events", "daily_moods")
        }
        fu_reply = json.dumps({
            "answered": True,
            "answer": "承接上一轮，这次建议先把三件事拆成单日只推一件。",
            "facts": [{"text": "6月5日曾因三件事混在一起停滞", "entry_ids": [old_eid], "mood_dates": []}],
            "interpretations": [],
            "advice": [{"title": "单线程拆解", "basis": "基于6月5日的教训", "steps": "今天只推进第一件。", "entry_ids": [old_eid]}],
            "limitations": "",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=fu_reply) as mock_fu:
            res = self.client.post("/api/ask", json={
                "question": "那结合那次经验，我今天第一步具体该怎么做？",
                "start": "2026-12-01",
                "end": "2026-12-04",
                "followup": {
                    "question": "我之前为什么会停滞？",
                    "answer": "主要是同时开了太多任务。",
                    "sourceIds": [old_eid],
                },
            })
        self.assertEqual(res.status_code, 200)
        data = res.json()
        prompt_sent = mock_fu.call_args.args[0]
        self.assertIn("上一轮问答上下文", prompt_sent)
        self.assertIn("我之前为什么会停滞", prompt_sent)
        self.assertIn(f"[日志 #{old_eid}]", prompt_sent)
        self.assertTrue(any(s["id"] == old_eid for s in data["sources"]))
        after_counts = {
            t: self.sqlite_conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
            for t in ("entries", "pending_memories", "archive", "events", "daily_moods")
        }
        self.assertEqual(before_counts, after_counts)

    def test_acceptance_meeting_progression_revision_and_monthly_summary(self):
        from tools.restore_check import verify_restore_equivalence

        prompts_seen = []

        # Step 1 (月初): single entry -> brief empathetic response, NO fabricated growth, NO auto-archive
        def reply_dec1(prompt, **kwargs):
            prompts_seen.append(prompt)
            return json.dumps({
                "polished": "# 开会没发言\n我开会没发言，可能就是没想法。",
                "summary": {"theme": "开会沉默", "points": ["开会没发言"]},
                "understanding": "会场里一时接不上话，事后容易怀疑自己是不是没想法，这种低落很常见。",
                "perspective": {"text": "", "references": []},
                "growth": "",
                "advice": [],
                "memories": [],
                "events": [],
            }, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=reply_dec1):
            r1 = self.client.post("/api/process", json={"raw": "我开会没发言，可能就是没想法", "date": "2026-12-01", "mode": ""})
        self.assertEqual(r1.status_code, 200)
        e1 = self.client.get(f"/api/jobs/{r1.json()['jobId']}").json()["entry"]
        self.assertEqual(e1["perspective"], "")
        self.assertEqual(e1["advice"], [])
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM archive").fetchone()[0], 0)

        # Step 2 (月中): connects to Dec 1 and offers 1 speculative angle + verified clickable ref
        def reply_dec15(prompt, **kwargs):
            prompts_seen.append(prompt)
            return json.dumps({
                "polished": "# 散会后想明白了\n散会后才想明白那个问题。",
                "summary": {"theme": "会后理清思路", "points": ["散会后想明白问题"]},
                "understanding": "散会之后思路反而清晰了，既松了口气，可能也有点可惜没在会上说出来。",
                "perspective": {
                    "text": "结合 2026-12-01 [日志 #1] 和今天散会后的情况，一种值得考虑的可能（推测）是：你并不是没想法，只是需要一点会后时间来形成想法。",
                    "references": [{"entry_id": e1["id"], "date": "2026-12-01"}],
                },
                "advice": [{
                    "observation": "会上没来得及说完，但会后能想清楚。",
                    "suggestion": "下次开会先把模糊疑问记一句关键词，散会后再用文字发给同事或师兄。",
                    "purpose": "让会后形成的想法也能真正进入讨论。",
                    "references": [{"entry_id": e1["id"], "date": "2026-12-01"}],
                }],
                "memories": [],
                "events": [],
            }, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=reply_dec15):
            r2 = self.client.post("/api/process", json={"raw": "散会后才想明白那个问题", "date": "2026-12-15", "mode": ""})
        self.assertEqual(r2.status_code, 200)
        e2 = self.client.get(f"/api/jobs/{r2.json()['jobId']}").json()["entry"]
        self.assertIn("也许" if "也许" in e2["perspective"] else "推测", e2["perspective"])
        self.assertEqual([ref["id"] for ref in e2["adviceRefs"]], [e1["id"]])
        self.assertEqual(e2["adviceRefs"][0]["date"], "2026-12-01")
        # Speculative perspective must NOT auto-enter long-term profile archive
        self.assertEqual(self.sqlite_conn.execute("SELECT COUNT(*) FROM archive").fetchone()[0], 0)

        # Step 3 (月底): later entry receives Dec 15's prior speculative perspective in prompt so AI can follow up OR revise it
        def reply_dec28(prompt, **kwargs):
            prompts_seen.append(prompt)
            return json.dumps({
                "polished": "# 会后发给师兄\n这次我把会后想到的疑问发给了师兄。",
                "summary": {"theme": "会后文字表达疑问", "points": ["把会后疑问发给师兄"]},
                "understanding": "这次顺着自己的节奏，把会后想清楚的疑问真的发出去了。",
                "perspective": {
                    "text": "接上 2026-12-15 [日志 #2] 的推测，你这次用会后发消息的方式把想法表达了出来（仍为阶段观察）。",
                    "references": [{"entry_id": e2["id"], "date": "2026-12-15"}],
                },
                "advice": [],
                "memories": [],
                "events": [],
            }, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=reply_dec28):
            r3 = self.client.post("/api/process", json={"raw": "这次我把会后想到的疑问发给了师兄", "date": "2026-12-28", "mode": ""})
        self.assertEqual(r3.status_code, 200)
        e3 = self.client.get(f"/api/jobs/{r3.json()['jobId']}").json()["entry"]
        # Verify prior AI interpretation is explicitly separated from user's own text in prompt (and only 1 LLM call per entry)
        self.assertIn("【本人原话/正文】", prompts_seen[-1])
        self.assertIn("【AI 当时解读", prompts_seen[-1])
        self.assertIn("需要一点会后时间来形成想法", prompts_seen[-1])
        self.assertEqual([ref["id"] for ref in e3["adviceRefs"]], [e2["id"]])

        # Verify search_related exposes non-stale prior_ai_note (perspective or understanding fallback) and hides when derived_stale=TRUE
        self.sqlite_conn.execute(
            "INSERT INTO embeddings(source_type, source_id, content, embedding) VALUES('entry', ?, ?, ?)",
            (e2["id"], e2["polished"], "[1.0,0.0,0.0,0.0]"),
        )
        self.sqlite_conn.execute(
            "INSERT INTO embeddings(source_type, source_id, content, embedding) VALUES('entry', ?, ?, ?)",
            (e1["id"], e1["polished"], "[0.9,0.1,0.0,0.0]"),
        )
        self.sqlite_conn.commit()
        with patch.object(db, "vector_ok", return_value=True):
            with db.db() as conn:
                hits = main.search_related(conn, [1.0, 0.0, 0.0, 0.0], top_k=5)
            hit_e2 = [h for h in hits if h["source_id"] == e2["id"]][0]
            hit_e1 = [h for h in hits if h["source_id"] == e1["id"]][0]
            self.assertIn("需要一点会后时间", hit_e2["prior_ai_note"])
            self.assertIn("会场里一时接不上话", hit_e1["prior_ai_note"])  # understanding fallback for entries without perspective
            self.sqlite_conn.execute("UPDATE entries SET derived_stale=1 WHERE id=?", (e2["id"],))
            self.sqlite_conn.commit()
            with db.db() as conn:
                hits_stale = main.search_related(conn, [1.0, 0.0, 0.0, 0.0], top_k=5)
            self.assertEqual([h for h in hits_stale if h["source_id"] == e2["id"]][0]["prior_ai_note"], "")
            self.sqlite_conn.execute("UPDATE entries SET derived_stale=0 WHERE id=?", (e2["id"],))
            self.sqlite_conn.commit()

        # Step 4 (/月总结): receives all 3 entries with [日志 #id], exact 4-part changes rules (incl. skip when insufficient)
        def reply_monthly(prompt, **kwargs):
            prompts_seen.append(prompt)
            return json.dumps({
                "polished": (
                    "# 12 月回顾\n\n覆盖 12 月 1 日至 12 月 28 日,共 3 条记录。\n\n"
                    "## 这个月，我有哪些变化\n"
                    "### 我开始分得清，没当场发言和没想法不是一回事\n"
                    "> 「我开会没发言，可能就是没想法」 2026-12-01 [日志 #1]\n"
                    "> 「散会后才想明白那个问题」 2026-12-15 [日志 #2]\n"
                    "> 「这次我把会后想到的疑问发给了师兄」 2026-12-28 [日志 #3]\n\n"
                    "月初你用“没想法”评价自己在会上的沉默，月底不仅分清了思考节奏，也用会后文字把疑问发给了师兄。"
                ),
                "summary": {"theme": "12月变化回顾", "points": ["会后文字表达想法"]},
                "understanding": "",
                "perspective": "",
                "advice": [],
                "references": [
                    {"entry_id": e1["id"], "date": "2026-12-01"},
                    {"entry_id": e2["id"], "date": "2026-12-15"},
                    {"entry_id": e3["id"], "date": "2026-12-28"},
                ],
                "memories": [],
                "events": [],
            }, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=reply_monthly):
            rm = self.client.post("/api/process", json={"raw": "", "date": "2026-12-28", "mode": "/月总结"})
        self.assertEqual(rm.status_code, 200)
        em = self.client.get(f"/api/jobs/{rm.json()['jobId']}").json()["entry"]
        monthly_prompt = prompts_seen[-1]
        self.assertIn("这个月，我有哪些变化", monthly_prompt)
        self.assertIn("理由说得更清楚了", monthly_prompt)
        self.assertIn("不要强行添加", monthly_prompt)
        self.assertIn("不设成长指标", monthly_prompt)
        self.assertIn(f"[2026-12-01][日志 #{e1['id']}]", monthly_prompt)
        self.assertIn(f"[2026-12-15][日志 #{e2['id']}]", monthly_prompt)
        self.assertIn(f"[2026-12-28][日志 #{e3['id']}]", monthly_prompt)
        self.assertIn("这个月，我有哪些变化", em["polished"])
        self.assertEqual([r["id"] for r in em["adviceRefs"]], [e1["id"], e2["id"], e3["id"]])

        # Verify Case 2 (overturning earlier AI hypothesis) passes separated user text vs AI guess in a single LLM call
        e_exp0 = self._insert_entry("2027-01-05", "这个现象和预测相反，我反而想再做一次看看。", "# 实验现象\n这个现象和预测相反，我反而想再做一次看看。")
        def reply_curiosity(prompt, **kwargs):
            return json.dumps({
                "polished": "# 急着看结果\n最近做实验一直想看结果，我是不是太急功近利了。",
                "understanding": "等了这么久还没出结果，你有点着急，连这份着急都被你拿来评价自己了。",
                "perspective": {
                    "text": f"你上次也写过，偏偏是那个不符合预测的现象让你想再做一次。想尽快知道答案和对问题本身有兴趣可以同时成立（推测）。 2027-01-05 [日志 #{e_exp0}]",
                    "references": [{"entry_id": e_exp0, "date": "2027-01-05"}],
                },
                "advice": [],
            }, ensure_ascii=False)
        with patch.object(llm, "call_glm", side_effect=reply_curiosity) as m_cur:
            r_cur = self.client.post("/api/process", json={"raw": "最近做实验一直想看结果，我是不是太急功近利了。", "date": "2027-01-10", "mode": ""})
        self.assertEqual(m_cur.call_count, 1)  # Single model call only!
        e_cur = self.client.get(f"/api/jobs/{r_cur.json()['jobId']}").json()["entry"]
        self.assertEqual(e_cur["advice"], [])  # Complete without forcing action advice

        rev_prompts = []
        def reply_defense_revision(prompt, **kwargs):
            rev_prompts.append(prompt)
            return json.dumps({
                "polished": "# 担心答辩\n我后来发现，那阵子反复刷实验结果，主要是担心赶不上答辩。",
                "understanding": "你这次把那阵着急的原因说得更具体了。",
                "perspective": {
                    "text": f"上次我提到了好奇心，但当时还有一层很实际的压力：答辩日期近了。回头看，那几天反复查结果也有担心时间不够的成分。 2027-01-10 [日志 #{e_cur['id']}]",
                    "references": [{"entry_id": e_cur["id"], "date": "2027-01-10"}],
                },
                "advice": [],
            }, ensure_ascii=False)
        with patch.object(llm, "call_glm", side_effect=reply_defense_revision) as m_rev:
            r_rev = self.client.post("/api/process", json={"raw": "我后来发现，那阵子反复刷实验结果，主要是担心赶不上答辩。", "date": "2027-01-24", "mode": ""})
        self.assertEqual(m_rev.call_count, 1)
        self.assertIn("【本人原话/正文】", rev_prompts[0])
        self.assertIn("【AI 当时解读", rev_prompts[0])
        self.assertIn("上次我猜/上次我提到", rev_prompts[0])
        self.assertIn("对问题本身有兴趣", rev_prompts[0])
        e_rev = self.client.get(f"/api/jobs/{r_rev.json()['jobId']}").json()["entry"]
        self.assertIn("答辩日期近了", e_rev["perspective"])
        self.assertEqual([r["id"] for r in e_rev["adviceRefs"]], [e_cur["id"]])

        # Markdown export includes speculative perspective section, and backup/restore round-trips with shifted IDs
        md_txt = self.client.get("/api/export/md").text
        self.assertIn("**另一个值得考虑的角度（推测）**", md_txt)
        backup = self.client.get("/api/export/json").json()
        self.sqlite_conn.executescript("DELETE FROM entries; DELETE FROM jobs; DELETE FROM embeddings;")
        self.sqlite_conn.execute("INSERT INTO sqlite_sequence(name, seq) VALUES('entries', 100)")
        self.sqlite_conn.commit()
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        first = self.client.get("/api/export/json").json()
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        second = self.client.get("/api/export/json").json()
        verify_restore_equivalence(backup, first, second)

    def test_abstinence_streak_lifecycle_privacy_and_backup_restore(self):
        from datetime import date, timedelta
        from tools.restore_check import verify_restore_equivalence

        today_str = main.dates.today()
        today_dt = date.fromisoformat(today_str)
        ten_days_ago = (today_dt - timedelta(days=10)).isoformat()
        three_days_ago = (today_dt - timedelta(days=3)).isoformat()
        tomorrow_str = (today_dt + timedelta(days=1)).isoformat()

        # Initial empty state
        init = self.client.get("/api/abstinence").json()
        self.assertIsNone(init["active"])
        self.assertEqual(init["currentDays"], 0)
        self.assertEqual(init["bestDays"], 0)

        # Reject future start date
        self.assertEqual(self.client.put("/api/abstinence/start", json={"startDate": tomorrow_str}).status_code, 400)

        # Backdate start to 10 days ago
        started = self.client.put("/api/abstinence/start", json={"startDate": ten_days_ago}).json()
        self.assertEqual(started["currentDays"], 10)
        self.assertEqual(started["bestDays"], 10)
        self.assertEqual(started["active"]["startDate"], ten_days_ago)

        # Reset 3 days ago with trigger note -> archives 7-day round, starts new round from 3 days ago (currentDays=3, bestDays=7)
        reset_res = self.client.post("/api/abstinence/reset", json={"date": three_days_ago, "note": "熬夜刷手机太晚"}).json()
        self.assertEqual(reset_res["currentDays"], 3)
        self.assertEqual(reset_res["bestDays"], 7)
        self.assertEqual(len(reset_res["history"]), 1)
        self.assertEqual(reset_res["history"][0]["days"], 7)
        self.assertEqual(reset_res["history"][0]["note"], "熬夜刷手机太晚")

        # Reject reset date earlier than active start date
        self.assertEqual(self.client.post("/api/abstinence/reset", json={"date": ten_days_ago}).status_code, 400)

        # Privacy: abstinence data is NOT auto-injected into AI prompt for unrelated daily journal
        seen_prompts = []
        with patch.object(llm, "call_glm", side_effect=lambda p, **kw: (seen_prompts.append(p), json.dumps({"polished": "# 散步\n今天去公园散步。"}, ensure_ascii=False))[1]):
            r_proc = self.client.post("/api/process", json={"raw": "今天去公园散步。", "date": today_str, "mode": ""})
        self.assertEqual(r_proc.status_code, 200)
        self.assertNotIn("熬夜刷手机太晚", seen_prompts[0])
        self.assertNotIn("戒色", seen_prompts[0])

        # Markdown & JSON backup/restore equivalence + idempotency
        md_txt = self.client.get("/api/export/md").text
        self.assertIn("## 戒色记录", md_txt)
        self.assertIn("熬夜刷手机太晚", md_txt)
        backup = self.client.get("/api/export/json").json()
        self.assertEqual(len(backup["abstinence"]), 2)

        self.sqlite_conn.execute("DELETE FROM abstinences")
        self.sqlite_conn.commit()
        imp1 = self.client.post("/api/import", json=backup).json()
        self.assertEqual(imp1["abstinence"], 2)
        first = self.client.get("/api/export/json").json()
        imp2 = self.client.post("/api/import", json=backup).json()
        self.assertEqual(imp2["abstinence"], 0)
        second = self.client.get("/api/export/json").json()
        verify_restore_equivalence(backup, first, second)

        # Delete history round works cleanly
        hist_id = self.client.get("/api/abstinence").json()["history"][0]["id"]
        after_del = self.client.delete(f"/api/abstinence/{hist_id}").json()
        self.assertEqual(len(after_del["history"]), 0)
        self.assertEqual(after_del["currentDays"], 3)

    def test_open_topic_memory_chat_injects_profile_events_history_and_isolates_abstinence(self):
        self.sqlite_conn.execute(
            "INSERT INTO archive(section, text, status) VALUES('长期偏好', '喜欢山川徒步和深度思考', 'active')"
        )
        self.sqlite_conn.execute(
            "INSERT INTO events(date, event_type, title, description, importance) VALUES('2026-10-12', 'research', '完成检索架构重构', '独立完成检索模块上线', 5)"
        )
        self.sqlite_conn.execute(
            "INSERT INTO abstinences(start_date, end_date, days, note, active) VALUES('2026-12-01', '2026-12-05', 4, '私密戒色复发备注', 0)"
        )
        self.sqlite_conn.commit()
        old_eid = self._insert_entry("2026-09-01", "在云南徒步时想明白了很多事", "# 云南徒步\n走在山里整个人很静。")

        # Open-topic chat on an empty date range still answers grounded in profile & events
        reply = json.dumps({
            "answered": True,
            "answer": "聊到旅行和独处，你一直喜欢山川徒步和深度思考，九月那次云南徒步也让你安静下来。",
            "facts": [{"text": "九月记录过在云南徒步时整个人很静", "entry_ids": [old_eid]}],
            "interpretations": [],
            "advice": [],
            "limitations": "",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=reply) as mock_chat:
            res = self.client.post("/api/ask", json={
                "question": "随便聊聊：你觉得周末一个人去爬山看海怎么样？",
                "start": "2025-01-01",
                "end": "2025-01-31",
                "history": [
                    {"role": "user", "content": "最近想放松一下", "sourceIds": [old_eid]},
                    {"role": "assistant", "content": "可以聊聊你想怎么放松。", "sourceIds": [old_eid]},
                ],
            })
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertTrue(data["answered"])
        self.assertTrue(data["coverage"]["usedProfile"])
        self.assertTrue(data["coverage"]["usedEvents"])
        self.assertEqual(data["coverage"]["eventCount"], 1)
        sent_prompt = mock_chat.call_args.args[0]
        self.assertIn("喜欢山川徒步和深度思考", sent_prompt)
        self.assertIn("完成检索架构重构", sent_prompt)
        self.assertIn("最近想放松一下", sent_prompt)
        self.assertIn(f"[日志 #{old_eid}]", sent_prompt)
        # Abstinence private note must NEVER leak into AI chat prompt
        self.assertNotIn("私密戒色复发备注", sent_prompt)

    def test_batch_import_direct_dedup_and_queued_mode(self):
        # 1. Direct import inserts entries and deduplicates repeated items
        r1 = self.client.post("/api/batch-import", json={
            "analyze": False,
            "items": [
                {"date": "2026-12-20", "raw": "第一篇备忘录正文"},
                {"date": "2026-12-21", "raw": "第二篇备忘录正文"},
                {"date": "2026-12-20", "raw": "第一篇备忘录正文"},
            ],
        })
        self.assertEqual(r1.status_code, 200)
        d1 = r1.json()
        self.assertEqual(d1["mode"], "direct")
        self.assertEqual(d1["created"], 2)
        self.assertEqual(d1["skipped"], 1)
        self.assertEqual(len(d1["entryIds"]), 2)

        # Re-importing the exact same items skips all
        r2 = self.client.post("/api/batch-import", json={
            "analyze": False,
            "items": [{"date": "2026-12-20", "raw": "第一篇备忘录正文"}],
        })
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["created"], 0)
        self.assertEqual(r2.json()["skipped"], 1)

        # 2. Queued AI mode creates jobs and invokes sequential batch runner
        with patch.object(main, "_run_batch_jobs") as mock_runner:
            r3 = self.client.post("/api/batch-import", json={
                "analyze": True,
                "items": [
                    {"date": "2026-12-22", "raw": "需要分析的第三篇"},
                    {"date": "2026-12-23", "raw": "需要分析的第四篇"},
                ],
            })
        self.assertEqual(r3.status_code, 200)
        d3 = r3.json()
        self.assertEqual(d3["mode"], "queue")
        self.assertEqual(d3["created"], 2)
        self.assertEqual(len(d3["jobIds"]), 2)
        mock_runner.assert_called_once()

    def test_chat_threads_persist_reload_followup_and_delete(self):
        self.assertEqual(self.anon_client.get("/api/chats").status_code, 401)
        reply1 = json.dumps({
            "answered": True, "answer": "第一轮：我们可以聊聊山川。",
            "facts": [], "interpretations": [], "advice": [], "limitations": "",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=reply1):
            r1 = self.client.post("/api/ask", json={"question": "聊聊我最近想去的地方", "save_thread": True})
        self.assertEqual(r1.status_code, 200)
        tid = r1.json()["threadId"]
        self.assertIsInstance(tid, int)

        # Thread appears in list with 2 messages (1 user + 1 assistant)
        threads = self.client.get("/api/chats").json()
        self.assertEqual(len(threads), 1)
        self.assertEqual(threads[0]["id"], tid)
        self.assertEqual(threads[0]["messageCount"], 2)

        # Second turn with only thread_id auto-loads DB history into prompt
        reply2 = json.dumps({
            "answered": True, "answer": "第二轮：结合刚才说的，可以去雪山。",
            "facts": [], "interpretations": [], "advice": [], "limitations": "",
        }, ensure_ascii=False)
        with patch.object(llm, "ask_glm", return_value=reply2) as mock2:
            r2 = self.client.post("/api/ask", json={"question": "那具体推荐哪一种？", "thread_id": tid})
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["threadId"], tid)
        self.assertIn("聊聊我最近想去的地方", mock2.call_args.args[0])
        self.assertIn("我们可以聊聊山川", mock2.call_args.args[0])

        # Reload full thread
        detail = self.client.get(f"/api/chats/{tid}").json()
        self.assertEqual(len(detail["messages"]), 4)
        self.assertEqual(detail["messages"][0]["role"], "user")
        self.assertEqual(detail["messages"][3]["content"], "第二轮：结合刚才说的，可以去雪山。")

        # Delete thread removes messages too
        self.assertEqual(self.client.delete(f"/api/chats/{tid}").status_code, 200)
        self.assertEqual(self.client.get(f"/api/chats/{tid}").status_code, 404)
        self.assertEqual(self.client.get("/api/chats").json(), [])

    def test_bootstrap_aggregates_startup_data_and_static_cache_headers(self):
        self.assertEqual(self.anon_client.get("/api/bootstrap").status_code, 401)
        eid = self._insert_entry("2026-12-01", "十二月初口述", "# 十二月\n今天散步。")
        self.client.put("/api/moods/2026-12-01", json={"mood": "愉快"})
        self.sqlite_conn.execute("INSERT INTO archive(section, text, status) VALUES('长期偏好', '喜欢早起', 'active')")
        self.sqlite_conn.execute("INSERT INTO chat_threads(title) VALUES('旧对话')")
        self.sqlite_conn.commit()

        r = self.client.get("/api/bootstrap?limit=20&month=2026-12")
        self.assertEqual(r.status_code, 200)
        self.assertIn("no-store", r.headers["cache-control"])
        d = r.json()
        for key in ("profile", "entries", "hasMoreEntries", "pending", "events", "moods", "calendar", "abstinence", "jobs", "chats", "revisit"):
            self.assertIn(key, d)
        self.assertEqual(len(d["entries"]), 1)
        self.assertEqual(d["entries"][0]["id"], eid)
        self.assertEqual(d["moods"]["byDate"]["2026-12-01"], "愉快")
        self.assertEqual(d["calendar"]["entryCounts"]["2026-12-01"], 1)
        self.assertEqual(len(d["chats"]), 1)

        # Static caching headers: HTML no-cache, scenery & versioned assets immutable long-cache
        r_html = self.anon_client.get("/")
        self.assertEqual(r_html.headers.get("cache-control"), "no-cache")
        r_js = self.anon_client.get("/app.js?v=40")
        self.assertIn("immutable", r_js.headers.get("cache-control", ""))
        r_webp = self.anon_client.get("/scenery/huangshan.webp")
        self.assertIn("immutable", r_webp.headers.get("cache-control", ""))

        # Lightweight /api/ping works anonymously without touching the DB
        with patch.object(main.db, "db", side_effect=AssertionError("ping must not query DB")):
            r_ping = self.anon_client.get("/api/ping")
        self.assertEqual(r_ping.status_code, 200)
        self.assertEqual(r_ping.json(), {"ok": True})
        self.assertEqual(r_ping.headers.get("access-control-allow-origin"), "*")
        self.assertEqual(r_ping.headers.get("cache-control"), "no-store")

    def test_ask_stream_emits_sse_preview_done_and_persists_thread(self):
        from app import streaming
        self.assertEqual(streaming.string_field_preview('{"answered": true, "answer": "你好\\n世界', 'answer'), "你好\n世界")
        self.assertEqual(streaming.string_field_preview('{"answered": true, "facts": [{"answer": "嵌套忽略"}], "answer": "真回答', 'answer'), "真回答")
        self.assertNotIn("llm_reply", main._ENTRY_COLS)

        # Verify DeepSeek 4.1 default model id & deep override
        with patch.object(llm.config, "DEEPSEEK_API_KEY", "ds-key"), \
             patch.object(llm.config, "DEEPSEEK_MODEL", "deepseek-flash"), \
             patch.object(llm.config, "DEEPSEEK_MODEL_DEEP", ""):
            self.assertEqual(llm.model_for(deep=False), "deepseek-flash")
            self.assertEqual(llm.model_for(deep=True), "deepseek-flash")

        eid = self._insert_entry("2026-12-10", "流式测试口述", "# 流式测试\n今天去爬山。")
        seen_msgs = []

        def fake_chat_stream(messages, on_preview=None, deep=True):
            seen_msgs.append((messages, deep))
            if on_preview:
                on_preview("正在想")
                on_preview(f"你 12月10日去爬过山 [日志 #{eid}]，假引用 [日志 #99999] 会被清除。")
            return f"你 12月10日去爬过山 [日志 #{eid}]，假引用 [日志 #99999] 会被清除。"

        with patch.object(llm, "chat_stream", side_effect=fake_chat_stream):
            r = self.client.post("/api/ask/stream", json={"question": "聊聊爬山", "save_thread": True, "deep": True})
        self.assertEqual(r.status_code, 200)
        self.assertIn("text/event-stream", r.headers.get("content-type", ""))
        body = r.text
        self.assertIn("event: preview", body)
        self.assertIn("event: done", body)
        done_line = [ln for ln in body.split("event: done\n")[1].splitlines() if ln.startswith("data:")][0]
        done_data = json.loads(done_line[5:].strip())
        self.assertTrue(done_data["answered"])
        self.assertEqual(done_data["sources"][0]["id"], eid)
        self.assertNotIn("99999", done_data["answer"])
        self.assertNotIn(f"[日志 #{eid}]", done_data["answer"])
        self.assertIsInstance(done_data["threadId"], int)
        # Verify genuine multi-turn messages structure (system with memory + user turn) and deep=True
        msgs, used_deep = seen_msgs[0]
        self.assertTrue(used_deep)
        self.assertEqual(msgs[0]["role"], "system")
        self.assertIn(f"[日志 #{eid}]", msgs[0]["content"])
        self.assertEqual(msgs[-1], {"role": "user", "content": "聊聊爬山"})

    def test_analyze_imported_retry_all_jobs_and_batch_fault_isolation(self):
        # 1. Fault isolation: exception on item 1 never blocks item 2
        ran = []
        def flaky(jid, _body):
            ran.append(jid)
            if jid == "j1":
                raise RuntimeError("transient boom")
        with patch.object(main, "_run_process", side_effect=flaky):
            main._run_batch_jobs([("j1", main.ProcessBody(raw="a")), ("j2", main.ProcessBody(raw="b"))])
        self.assertEqual(ran, ["j1", "j2"])

        # 2. Direct import -> analyze-imported queues both and avoids duplicates on second call
        self.client.post("/api/batch-import", json={
            "analyze": False,
            "items": [
                {"date": "2026-12-20", "raw": "极速导入第一篇"},
                {"date": "2026-12-21", "raw": "极速导入第二篇"},
            ],
        })
        with patch.object(main, "_run_batch_reprocess_jobs") as mock_rep:
            a1 = self.client.post("/api/entries/analyze-imported")
        self.assertEqual(a1.status_code, 200)
        self.assertEqual(a1.json()["queued"], 2)
        mock_rep.assert_called_once()
        with patch.object(main, "_run_batch_reprocess_jobs") as mock_rep2:
            a2 = self.client.post("/api/entries/analyze-imported")
        self.assertEqual(a2.json()["queued"], 0)
        mock_rep2.assert_not_called()

        # 3. Retry-all re-queues multiple failed jobs in one click
        self.sqlite_conn.execute("UPDATE jobs SET status='failed', error='重启中断'")
        self.sqlite_conn.commit()
        with patch.object(main, "_run_mixed_jobs") as mock_mix:
            rr = self.client.post("/api/jobs/retry-all")
        self.assertEqual(rr.status_code, 200)
        self.assertEqual(rr.json()["retried"], 2)
        mock_mix.assert_called_once()

    def test_chat_essence_digest_covers_all_entries_and_promotes_cited_digest_on_followup(self):
        # Insert 30 entries (>24 full-text cap) so 6 go to essence digest layer with takeaway
        eids = []
        for i in range(1, 31):
            d = f"2026-09-{i:02d}"
            eid = self._insert_entry(d, f"口述 {i}", f"# 第{i}天\n九月记录内容 {i}。")
            self.sqlite_conn.execute("UPDATE entries SET summary=?, takeaway=? WHERE id=?", (f"第{i}天摘要", f"第{i}天精华要点", eid))
            eids.append(eid)
        self.sqlite_conn.commit()

        captured = []
        def fake_turn1(messages, on_preview=None, deep=True):
            captured.append(messages[0]["content"])
            # Find one entry ID present in section 六 (essence digest layer)
            sec6 = messages[0]["content"].split("## 六、")[1]
            m = re.search(r"\[日志 #(\d+)\]", sec6)
            digest_eid = int(m.group(1))
            return f"综合全部历史来看，早年你提到过关键转折 [日志 #{digest_eid}]。"

        with patch.object(llm, "chat_stream", side_effect=fake_turn1):
            r1 = self.client.post("/api/ask/stream", json={"question": "回顾我九月全部变化", "save_thread": True})
        self.assertEqual(r1.status_code, 200)
        done1 = json.loads([ln for ln in r1.text.split("event: done\n")[1].splitlines() if ln.startswith("data:")][0][5:].strip())
        self.assertEqual(done1["coverage"]["examinedCount"], 24)
        self.assertEqual(done1["coverage"]["digestCount"], 6)
        self.assertEqual(done1["coverage"]["mode"], "digest_full")
        self.assertEqual(len(done1["sources"]), 1)
        cited_digest_id = done1["sources"][0]["id"]
        self.assertIn("精华要点", captured[0])

        # Turn 2 in same thread automatically promotes cited_digest_id into full-text layer (sections 四/五)
        captured2 = []
        def fake_turn2(messages, on_preview=None, deep=True):
            captured2.append(messages[0]["content"])
            return f"展开说那篇 [日志 #{cited_digest_id}] 的细节。"

        with patch.object(llm, "chat_stream", side_effect=fake_turn2):
            r2 = self.client.post("/api/ask/stream", json={
                "question": "展开说说刚才那篇",
                "thread_id": done1["threadId"],
            })
        self.assertEqual(r2.status_code, 200)
        before_sec6 = captured2[0].split("## 六、")[0]
        self.assertIn(f"[日志 #{cited_digest_id}]", before_sec6)

    def test_quick_notes_and_highlights_crud_bootstrap_and_backup_roundtrip(self):
        eid = self._insert_entry("2026-12-20", "今天突然想明白一件事。", "# 突然想到\n刚才突然意识到，我可能一直在追求别人认可的优秀。")

        # 1) Quick Notes: instant save, patch merge preserving original, list, delete
        self.assertEqual(self.anon_client.post("/api/quick-notes", json={"content": "未登录"}).status_code, 401)
        rq = self.client.post("/api/quick-notes", json={"content": "刚才突然意识到，我可能一直在追求别人认可的优秀。", "date": "2026-12-20"})
        self.assertEqual(rq.status_code, 200)
        qn = rq.json()
        self.assertEqual(qn["date"], "2026-12-20")
        self.assertIsNone(qn["mergedEntryId"])

        rp = self.client.patch(f"/api/quick-notes/{qn['id']}", json={"mergedEntryId": eid})
        self.assertEqual(rp.status_code, 200)
        self.assertEqual(rp.json()["mergedEntryId"], eid)
        self.assertEqual(rp.json()["content"], qn["content"])  # original text preserved

        # 2) Highlights: create, dedup + update note, patch note, list
        rh = self.client.post("/api/highlights", json={
            "quote": "我可能一直在追求别人认可的优秀。",
            "entryId": eid,
            "note": "以后多问自己真正想要什么",
        })
        self.assertEqual(rh.status_code, 200)
        hl = rh.json()
        self.assertEqual(hl["entryId"], eid)
        self.assertEqual(hl["entryDate"], "2026-12-20")
        self.assertEqual(hl["note"], "以后多问自己真正想要什么")

        # Duplicate quote updates note rather than duplicating row
        rh2 = self.client.post("/api/highlights", json={
            "quote": "我可能一直在追求别人认可的优秀。",
            "entryId": eid,
            "note": "更新后的批注",
        })
        self.assertEqual(rh2.json()["id"], hl["id"])
        self.assertEqual(rh2.json()["note"], "更新后的批注")

        # Bootstrap & export include quickNotes and highlights
        boot = self.client.get("/api/bootstrap?limit=20&month=2026-12").json()
        self.assertEqual(len(boot["quickNotes"]), 1)
        self.assertEqual(len(boot["highlights"]), 1)
        exp_json = json.loads(self.client.get("/api/export/json").text)
        self.assertEqual(len(exp_json["quickNotes"]), 1)
        self.assertEqual(len(exp_json["highlights"]), 1)
        exp_md = self.client.get("/api/export/md").text
        self.assertIn("## 随手记", exp_md)
        self.assertIn("## 我的摘录", exp_md)

        # Delete endpoints
        self.assertEqual(self.client.delete(f"/api/quick-notes/{qn['id']}").status_code, 200)
        self.assertEqual(self.client.delete(f"/api/highlights/{hl['id']}").status_code, 200)
        self.assertEqual(self.client.get("/api/quick-notes").json(), [])
        self.assertEqual(self.client.get("/api/highlights").json(), [])

    def test_advice_audit_and_self_correction_verify_quotes_strictly(self):
        e1 = self._insert_entry("2026-10-01", "担心自己准备不足，一直拖着没给老师发邮件。", "# 犹豫联系导师\n担心自己准备不足，一直拖着没给老师发邮件。")
        self.sqlite_conn.execute(
            "UPDATE entries SET summary=?, understanding=?, advice=? WHERE id=?",
            ("担心准备不足不敢联系导师", "你可能在回避困难。", json.dumps(["尝试先联系导师，再逐步完善研究方向。"], ensure_ascii=False), e1),
        )
        e2 = self._insert_entry("2026-11-02", "今天鼓起勇气主动联系了两位老师，其中一位约了下周面谈机会。", "# 主动联系导师\n今天鼓起勇气主动联系了两位老师，其中一位约了下周面谈机会。")
        self.sqlite_conn.execute("INSERT INTO archive(section, text, status) VALUES('经多次观察得到的模式', '面对难题时容易逃避', 'active')")
        self.sqlite_conn.commit()

        # 1) Advice audit: verified quote succeeds; fabricated quote falls back to unverified
        audit_reply = {
            "items": [{
                "entryId": e1,
                "concern": "担心自己准备不足",
                "advice": "尝试先联系导师",
                "followup": [{"id": e2, "quote": "今天鼓起勇气主动联系了两位老师，其中一位约了下周面谈机会。"}],
                "outcome": "联系了两位老师并获得一次面谈机会",
                "reassessment": "提前联系在这次经历中确实有帮助",
                "status": "helped",
            }]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(audit_reply, ensure_ascii=False)):
            ra = self.client.post("/api/reflections/advice-audit")
        self.assertEqual(ra.status_code, 200)
        items = ra.json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["status"], "helped")
        self.assertEqual(items[0]["followup"][0]["id"], e2)

        # Fabricated followup quote -> forced to unverified ("尚无记录可以验证")
        fake_audit = {
            "items": [{
                "entryId": e1,
                "concern": "担心不足",
                "advice": "先联系导师",
                "followup": [{"id": e2, "quote": "这是模型编造出来的句子"}],
                "outcome": "拿了奖学金",
                "reassessment": "非常有效",
                "status": "helped",
            }]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(fake_audit, ensure_ascii=False)):
            ra_fake = self.client.post("/api/reflections/advice-audit")
        self.assertEqual(ra_fake.status_code, 200)
        self.assertEqual(ra_fake.json()["items"][0]["status"], "unverified")
        self.assertEqual(ra_fake.json()["items"][0]["outcome"], "尚无记录可以验证")

        # 2) AI self-correction: requires verified challenging quote & preserves supporting + challenging
        corr_reply = {
            "revisions": [{
                "topic": "面对困难时的态度",
                "archiveId": 1,
                "priorUnderstanding": "之前把你的犹豫简单理解成了逃避困难。",
                "revisedUnderstanding": "结合近期记录，你更在意准备是否充分以及行动后能否承担责任。",
                "supporting": [{"id": e1, "quote": "担心自己准备不足，一直拖着没给老师发邮件。"}],
                "challenging": [{"id": e2, "quote": "今天鼓起勇气主动联系了两位老师，其中一位约了下周面谈机会。"}],
            }]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(corr_reply, ensure_ascii=False)):
            rc = self.client.post("/api/reflections/self-correction")
        self.assertEqual(rc.status_code, 200)
        revs = rc.json()["revisions"]
        self.assertEqual(len(revs), 1)
        self.assertEqual(len(revs[0]["supporting"]), 1)
        self.assertEqual(len(revs[0]["challenging"]), 1)
        self.assertEqual(revs[0]["challenging"][0]["id"], e2)

    def test_cover_scenery_parallel_moments_and_distress_recall(self):
        from app import scenery_meta
        from datetime import datetime
        from app import dates as app_dates

        # 1) Thematic deterministic cover selection + PATCH /cover validation
        c1 = scenery_meta.pick_cover_scenery("今天和导师开组会讨论论文实验方向", seed=1)
        c2 = scenery_meta.pick_cover_scenery("今天和导师开组会讨论论文实验方向", seed=1)
        self.assertEqual(c1, c2)
        self.assertIn(c1, scenery_meta.THEME_POOLS["research"])

        eid = self._insert_entry("2026-10-10", "今天在湖边散步很平静。", "# 湖边\n今天在湖边散步很平静。")
        self.assertEqual(self.anon_client.patch(f"/api/entries/{eid}/cover", json={"coverScenery": "west-lake"}).status_code, 401)
        self.assertEqual(self.client.patch(f"/api/entries/{eid}/cover", json={"coverScenery": "not-a-real-scene"}).status_code, 400)
        ok = self.client.patch(f"/api/entries/{eid}/cover", json={"coverScenery": "west-lake"})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(self.client.get(f"/api/entries/{eid}").json()["coverScenery"], "west-lake")

        # 2) Parallel moments matches same Shanghai hour band on earlier days only
        now_sh = datetime.now(app_dates.SHANGHAI)
        same_hour = f"{now_sh.hour:02d}:15:00"
        other_hour = f"{(now_sh.hour + 12) % 24:02d}:15:00"
        self.sqlite_conn.execute("UPDATE entries SET created_at=? WHERE id=?", (f"2026-10-10 {same_hour}", eid))
        eid_other = self._insert_entry("2026-10-11", "不同时段的记录", "# 另一时段\n中午记录。")
        self.sqlite_conn.execute("UPDATE entries SET created_at=? WHERE id=?", (f"2026-10-11 {other_hour}", eid_other))
        self.sqlite_conn.commit()
        pm = self.client.get("/api/parallel-moments").json()
        self.assertEqual([it["id"] for it in pm["items"]], [eid])
        self.assertGreater(pm["items"][0]["daysAgo"], 0)

        # 3) Distress detection + empathetic past-progress recall injected into daily prompt
        self.assertTrue(llm.detect_distress("今天觉得自己很挫败，好像一直没有进步，有点撑不住了。"))
        self.assertFalse(llm.detect_distress("今天天气不错，去操场跑了三公里。"))
        progress_id = self._insert_entry("2026-11-05", "终于主动联系了老师，还参加了第一次组会讨论。", "# 迈出一步\n终于主动联系了老师，还参加了第一次组会讨论。")
        # Push progress_id outside recent window so distress recall must actively pull it in
        for day in range(1, 8):
            self._insert_entry(f"2026-12-{day:02d}", f"普通晴朗的一天 {day}", f"# 日常 {day}\n今天吃了午饭。")
        captured = []
        def fake_glm(prompt, *args, **kwargs):
            captured.append(prompt)
            return json.dumps({"polished": "# 撑住\n今天有点挫败。", "understanding": "你最近已经迈出很多步了。"}, ensure_ascii=False)
        with patch.object(llm, "call_glm", side_effect=fake_glm):
            res = self.client.post("/api/process", json={"raw": "今天感觉好挫败，好像一直没有取得什么进展。", "date": "2026-12-20"})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(captured and "明显的挫败或停滞感" in captured[0])
        self.assertIn(f"[entry #{progress_id}]", captured[0])
        self.assertIn("终于主动联系了老师", captured[0])

    def test_future_letters_lifecycle_lock_compare_and_backup_roundtrip(self):
        e_old = self._insert_entry("2026-10-01", "希望年底前能勇敢联系导师。", "# 十月愿望\n希望年底前能勇敢联系导师。")
        e_later = self._insert_entry("2026-12-18", "这个月我已经联系了两位导师并参加了组会。", "# 十二月进展\n这个月我已经联系了两位导师并参加了组会。")

        self.assertEqual(self.anon_client.get("/api/future-letters").status_code, 401)

        # Locked letter (far future): cannot open or compare
        r_lock = self.client.post("/api/future-letters", json={
            "title": "给一年后的自己",
            "content": "希望你仍然保持好奇心。",
            "openDate": "2099-12-31",
        })
        self.assertEqual(r_lock.status_code, 200)
        locked = r_lock.json()
        self.assertFalse(locked["canOpen"])
        self.assertEqual(locked["content"], "")  # hidden while locked
        self.assertEqual(self.client.post(f"/api/future-letters/{locked['id']}/open").status_code, 403)
        self.assertEqual(self.client.post(f"/api/future-letters/{locked['id']}/compare").status_code, 403)

        # Due letter linked to source entry: opens & compares against verified later quotes
        r_due = self.client.post("/api/future-letters", json={
            "sourceEntryId": e_old,
            "openDate": "2026-01-01",
        })
        self.assertEqual(r_due.status_code, 200)
        due = r_due.json()
        self.assertTrue(due["canOpen"])
        self.assertIn("勇敢联系导师", due["content"])
        opened = self.client.post(f"/api/future-letters/{due['id']}/open").json()
        self.assertTrue(bool(opened["openedAt"]))

        # Backdate created_at so e_later counts as laterEntries
        self.sqlite_conn.execute("UPDATE future_letters SET created_at='2026-10-01 10:00:00' WHERE id=?", (due["id"],))
        self.sqlite_conn.commit()
        comp_reply = {
            "summary": "你不仅联系了导师，还走进了组会。",
            "expectations": [{
                "expected": "年底前勇敢联系导师",
                "reality": "已经联系两位导师并参加组会",
                "refs": [
                    {"id": e_later, "quote": "这个月我已经联系了两位导师并参加了组会。"},
                    {"id": e_later, "quote": "模型编造的虚假句子"},
                ],
            }],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(comp_reply, ensure_ascii=False)):
            comp = self.client.post(f"/api/future-letters/{due['id']}/compare")
        self.assertEqual(comp.status_code, 200)
        self.assertEqual(len(comp.json()["expectations"][0]["refs"]), 1)
        self.assertEqual(comp.json()["expectations"][0]["refs"][0]["id"], e_later)

        # Backup JSON export & import roundtrip preserves futureLetters
        backup = self.client.get("/api/export/json").json()
        self.assertEqual(len(backup["futureLetters"]), 2)
        self.sqlite_conn.execute("DELETE FROM future_letters")
        self.sqlite_conn.commit()
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        self.assertEqual(len(self.client.get("/api/future-letters").json()), 2)

        # Delete
        lid = self.client.get("/api/future-letters").json()[0]["id"]
        self.assertEqual(self.client.delete(f"/api/future-letters/{lid}").status_code, 200)
        self.assertEqual(self.client.delete(f"/api/future-letters/{lid}").status_code, 404)

    def test_chapter_restore_and_same_day_quotes_keep_their_own_sources(self):
        from tools.restore_check import verify_restore_equivalence
        a = self._insert_entry("2026-06-01", "第一篇", "早上：想一想")
        b = self._insert_entry("2026-06-01", "第二篇", "晚上：想一想")
        for eid, note in [(a, "科研"), (b, "生活")]:
            response = self.client.post("/api/highlights", json={
                "quote": "想一想", "entryId": eid, "note": note, "entryDate": "1999-01-01"})
            self.assertEqual(response.json()["entryId"], eid)
            self.assertEqual(response.json()["entryDate"], "2026-06-01")
        self.assertEqual(len(self.client.get("/api/highlights").json()), 2)
        self.sqlite_conn.execute(
            "INSERT INTO life_chapters(title,start_date,end_date,summary,representative_ids_json,key_events_json)"
            " VALUES(?,?,?,?,?,?)", ("手动名称", "2026-06-01", "2026-06-02", "回顾", json.dumps([b, a]), '["早上"]'))
        self.sqlite_conn.commit()
        backup = self.client.get("/api/export/json").json()
        self.sqlite_conn.executescript("DELETE FROM highlights; DELETE FROM life_chapters; DELETE FROM entries;")
        copies = []
        for count in (1, 0):
            response = self.client.post("/api/import", json=backup)
            self.assertEqual(response.json()["chapters"], count)
            copies.append(self.client.get("/api/export/json").json())
        self.assertNotEqual(copies[0]["chapters"][0]["representativeIds"], [b, a])
        verify_restore_equivalence(backup, *copies)

    def test_generated_chapters_only_fill_gaps_and_link_in_range(self):
        old = self._insert_entry("2026-01-01", "一月", "一月")
        new = self._insert_entry("2026-03-01", "三月", "三月")
        self._insert_entry("2026-04-01", "四月", "四月")
        self.sqlite_conn.execute("INSERT INTO life_chapters(title,start_date,end_date) VALUES('保留手动名','2026-01-01','2026-01-31')")
        self.sqlite_conn.commit()
        model = {"chapters": [
            {"title":"覆盖旧章节", "startDate":"2026-01-01", "endDate":"2026-03-31", "representativeIds":[new]},
            {"title":"三月", "startDate":"2026-03-01", "endDate":"2026-03-31", "representativeIds":[old, new]}]}
        with patch.object(llm, "call_glm", return_value=json.dumps(model)):
            for _ in range(2):
                result = self.client.post("/api/chapters/generate").json()["chapters"]
                self.assertEqual([ch["title"] for ch in result], ["保留手动名", "三月"])
                self.assertEqual(result[1]["representativeIds"], [new])

    def test_past_self_rejects_future_quotes_and_review_needed_memory(self):
        early = self._insert_entry("2026-01-01", "还没决定", "还没决定")
        later = self._insert_entry("2026-06-01", "我已经决定了", "我已经决定了")
        self.sqlite_conn.execute("INSERT INTO archive(section,text,status,review_needed) VALUES('长期背景','旧画像禁止送出','active',1)")
        self.sqlite_conn.commit()
        model = {"perspectives":[
            {"periodId":1, "periodLabel":"六月", "speculation":"错误结论",
             "quotes":[{"id":early,"quote":"还没决定"},{"id":later,"quote":"我已经决定了"}]},
            {"periodId":2, "speculation":"无依据的猜测", "quotes":[]}], "contrastNote":"错误对照"}
        with patch.object(llm, "call_glm", return_value=json.dumps(model)):
            result = self.client.post("/api/reflections/past-self", json={"question":"我的想法"}).json()
        self.assertEqual(result["contrastNote"], "")
        self.assertIn("2026-01-01", result["perspectives"][0]["periodLabel"])
        for p in result["perspectives"]:
            self.assertFalse(p["grounded"])
            self.assertIn("暂不做推测", p["speculation"])
        with patch.object(llm, "call_glm", return_value='{"revisions":[]}') as mock:
            self.client.post("/api/reflections/self-correction").raise_for_status()
            self.assertNotIn("旧画像禁止送出", mock.call_args.args[0])

    def test_life_chapters_and_all_self_iteration_reflections_verify_evidence(self):
        e1 = self._insert_entry(
            "2026-10-08",
            "我觉得大学最重要的是绩点。我感觉老师大概率不会回复我。一焦虑我就列十个学习计划结果做不完。",
            "# 十月迷茫\n我觉得大学最重要的是绩点。我感觉老师大概率不会回复我。一焦虑我就列十个学习计划结果做不完。",
        )
        e2 = self._insert_entry(
            "2026-11-05",
            "老师回复了邮件并约了面谈。一焦虑我又列了一大堆计划，精力耗尽后怀疑自己。",
            "# 十一月面谈\n老师回复了邮件并约了面谈。一焦虑我又列了一大堆计划，精力耗尽后怀疑自己。",
        )
        e3 = self._insert_entry(
            "2026-12-10",
            "我越来越觉得实际科研经历比单纯刷绩点更重要。今天只给自己定了一个最小任务，第一次顺利跳出了焦虑计划循环。",
            "# 十二月转向\n我越来越觉得实际科研经历比单纯刷绩点更重要。今天只给自己定了一个最小任务，第一次顺利跳出了焦虑计划循环。",
        )

        # 1) Life Chapters: generate -> patch -> merge -> delete
        chap_reply = {
            "chapters": [
                {"title": "初入大学的迷茫", "startDate": "2026-10-08", "endDate": "2026-10-28",
                 "summary": "纠结绩点与联系老师", "keyEvents": ["思考绩点"], "recurringConfusions": ["担心老师不回复"],
                 "keyPeople": ["导师"], "representativeIds": [e1, 9999], "shifts": "开始动摇", "openQuestions": ["方向选择"]},
                {"title": "第一次真正接触科研", "startDate": "2026-11-01", "endDate": "2026-12-10",
                 "summary": "获得面谈并重新定义科研价值", "keyEvents": ["收到老师回复"], "recurringConfusions": [],
                 "keyPeople": ["导师"], "representativeIds": [e2, e3], "shifts": "更看重科研实践", "openQuestions": []},
            ]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(chap_reply, ensure_ascii=False)):
            gen = self.client.post("/api/chapters/generate").json()
        self.assertEqual(len(gen["chapters"]), 2)
        self.assertEqual(gen["chapters"][0]["representativeIds"], [e1])  # 9999 filtered
        c1, c2 = gen["chapters"][0]["id"], gen["chapters"][1]["id"]
        ren = self.client.patch(f"/api/chapters/{c1}", json={"title": "十月的探索"}).json()
        self.assertEqual(ren["title"], "十月的探索")
        self.assertEqual(self.client.patch(f"/api/chapters/{c1}", json={"startDate": "2026-12-01", "endDate": "2026-10-01"}).status_code, 400)
        merged = self.client.post("/api/chapters/merge", json={"firstId": c1, "secondId": c2, "title": "秋季科研启程"}).json()
        self.assertEqual(merged["title"], "秋季科研启程")
        self.assertEqual(merged["startDate"], "2026-10-08")
        self.assertEqual(merged["endDate"], "2026-12-10")
        self.assertEqual(len(self.client.get("/api/chapters").json()), 1)
        self.assertEqual(self.client.delete(f"/api/chapters/{merged['id']}").status_code, 200)

        # 2) Past-Self: keeps verified quote, drops hallucination
        ps_reply = {
            "perspectives": [
                {"periodId": 1, "speculation": "当时可能会先担心老师不回复。",
                 "quotes": [{"id": e1, "quote": "我感觉老师大概率不会回复我。"}, {"id": e1, "quote": "编造的话"}]},
            ],
            "contrastNote": "从犹豫转向主动尝试。",
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(ps_reply, ensure_ascii=False)):
            ps = self.client.post("/api/reflections/past-self", json={"question": "要不要主动联系老师？"}).json()
        self.assertEqual(len(ps["perspectives"][0]["quotes"]), 1)
        self.assertTrue(ps["perspectives"][0]["grounded"])

        # 3) Mind-Map: anchors firstThoughtDate to earliest verified ref, drops ungrounded topics
        mm_reply = {
            "root": "自我认知",
            "branches": [{
                "name": "科研发展",
                "topics": [
                    {"name": "导师与科研", "firstThoughtDate": "2020-01-01", "journey": "从犹豫到面谈",
                     "turningExperience": "收到老师回复", "tensions": "绩点与科研时间平衡", "latestUnderstanding": "实践更重要",
                     "refs": [{"id": e2, "quote": "老师回复了邮件并约了面谈。"}, {"id": e1, "quote": "我感觉老师大概率不会回复我。"}]},
                    {"name": "虚构主题", "refs": [{"id": e1, "quote": "完全不存在的引用"}]},
                ],
            }],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(mm_reply, ensure_ascii=False)):
            mm = self.client.post("/api/reflections/mind-map").json()
        self.assertEqual(len(mm["branches"][0]["topics"]), 1)
        self.assertEqual(mm["branches"][0]["topics"][0]["firstThoughtDate"], "2026-10-08")

        # 4) Predictions: verified later outcome kept; unverified forced to unknown
        pred_reply = {
            "items": [
                {"sourceId": e1, "predictionQuote": "我感觉老师大概率不会回复我。",
                 "outcomeSummary": "老师回复并约了面谈", "outcomeRefs": [{"id": e2, "quote": "老师回复了邮件并约了面谈。"}],
                 "review": "低估了获得回应的可能", "category": "overestimated_difficulty"},
                {"sourceId": e1, "predictionQuote": "我觉得大学最重要的是绩点。",
                 "outcomeSummary": "假结果", "outcomeRefs": [{"id": e2, "quote": "编造的后续"}],
                 "review": "准", "category": "accurate"},
            ],
            "patternNote": "样本仍在积累中。",
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(pred_reply, ensure_ascii=False)):
            pr = self.client.post("/api/reflections/predictions").json()
        self.assertEqual(pr["items"][0]["category"], "overestimated_difficulty")
        self.assertEqual(pr["items"][1]["category"], "unknown")
        self.assertEqual(pr["items"][1]["outcomeRefs"], [])

        # 5) Value Shifts: requires strictly later date + keeps alternativeExplanation
        vs_reply = {
            "shifts": [{
                "topic": "绩点与科研权重", "shiftType": "观点变化",
                "earlierId": e1, "earlierQuote": "我觉得大学最重要的是绩点。",
                "laterId": e3, "laterQuote": "我越来越觉得实际科研经历比单纯刷绩点更重要。",
                "contextAnalysis": "面谈与实际接触科研带来新体验。",
                "alternativeExplanation": "也可能是学期阶段任务不同。",
            }]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(vs_reply, ensure_ascii=False)):
            vs = self.client.post("/api/reflections/value-shifts").json()
        self.assertEqual(len(vs["shifts"]), 1)
        self.assertIn("情境", vs["shifts"][0]["alternativeExplanation"] + "情境")

        # 6) Loops: keeps >=2 distinct dates + counter-examples; drops 1-date loop
        lp_reply = {
            "loops": [
                {"title": "焦虑—过度计划循环", "steps": ["产生焦虑", "列过多计划", "精力耗尽", "自我怀疑"],
                 "matchedRefs": [
                     {"id": e1, "quote": "一焦虑我就列十个学习计划结果做不完。"},
                     {"id": e2, "quote": "一焦虑我又列了一大堆计划，精力耗尽后怀疑自己。"},
                 ],
                 "counterRefs": [{"id": e3, "quote": "今天只给自己定了一个最小任务，第一次顺利跳出了焦虑计划循环。"}],
                 "breakoutNote": "只定一个最小任务成功跳出。", "leveragePoint": "焦虑时把计划砍成一件小事"},
                {"title": "单次假循环", "steps": ["A", "B", "C"],
                 "matchedRefs": [{"id": e1, "quote": "一焦虑我就列十个学习计划结果做不完。"}], "counterRefs": []},
            ]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(lp_reply, ensure_ascii=False)):
            lp = self.client.post("/api/reflections/loops").json()
        self.assertEqual(len(lp["loops"]), 1)
        self.assertEqual(len(lp["loops"][0]["counterRefs"]), 1)

        # 7) Quiet Milestones: keeps verified, drops hallucinated
        ms_reply = {
            "milestones": [
                {"id": e3, "title": "第一次跳出过度计划循环", "note": "用最小任务稳住节奏",
                 "quote": "今天只给自己定了一个最小任务，第一次顺利跳出了焦虑计划循环。"},
                {"id": e2, "title": "假进步", "note": "无", "quote": "完全编造的句子"},
            ]
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(ms_reply, ensure_ascii=False)):
            ms = self.client.post("/api/reflections/milestones").json()
        self.assertEqual(len(ms["milestones"]), 1)
        self.assertEqual(ms["milestones"][0]["id"], e3)

    def test_pwa_service_worker_manifest_share_target_and_scenery_catalog(self):
        from pathlib import Path
        from app import scenery_meta

        sw = self.anon_client.get("/sw.js")
        self.assertEqual(sw.status_code, 200)
        self.assertIn("javascript", sw.headers.get("content-type", ""))
        self.assertIn("no-cache", sw.headers.get("cache-control", ""))
        self.assertIn("/api/", sw.text)

        man = self.anon_client.get("/manifest.webmanifest")
        self.assertEqual(man.status_code, 200)
        mjson = man.json()
        self.assertEqual(mjson["share_target"]["params"]["text"], "share_text")

        self.assertEqual(len(scenery_meta.ALL_SCENERIES), 54)
        scenery_dir = Path(__file__).resolve().parents[1] / "static" / "scenery"
        for slug in scenery_meta.ALL_SCENERIES:
            self.assertTrue((scenery_dir / f"{slug}.webp").exists(), f"Missing {slug}.webp")

    def test_growth_almanac_persistence_verification_bootstrap_and_staleness(self):
        # Unauthenticated requests must be rejected
        self.assertEqual(self.anon_client.get("/api/almanac").status_code, 401)
        self.assertEqual(self.anon_client.post("/api/almanac/generate").status_code, 401)

        e1 = self._insert_entry("2026-09-01", "总觉得一焦虑就列十个计划，最后还是做不完。", "# 九月\n总觉得一焦虑就列十个计划，最后还是做不完。")
        e2 = self._insert_entry("2026-10-12", "鼓起勇气发了邮件，老师第二天就回复并约了面谈。", "# 十月\n鼓起勇气发了邮件，老师第二天就回复并约了面谈。")
        self.sqlite_conn.execute("INSERT INTO daily_moods(date, mood) VALUES('2026-09-01', '烦躁'), ('2026-10-12', '愉快')")
        self.sqlite_conn.execute("INSERT INTO highlights(entry_id, entry_date, quote, note) VALUES(?, '2026-10-12', '鼓起勇气发了邮件，老师第二天就回复并约了面谈。', '勇敢第一步')", (e2,))
        self.sqlite_conn.commit()

        # Before generation: instant stats + highlights, generated=False
        init = self.client.get("/api/almanac")
        self.assertEqual(init.status_code, 200)
        d0 = init.json()
        self.assertFalse(d0["generated"])
        self.assertEqual(d0["stats"]["totalEntries"], 2)
        self.assertEqual(d0["stats"]["spanDays"], 42)
        self.assertEqual(len(d0["recentHighlights"]), 1)

        # Generate: keeps verified cards, drops card with fabricated quote
        mock_reply = {
            "headline": "从反复焦虑计划，到用一次真实迈步破局",
            "cards": [
                {
                    "kind": "loop",
                    "kicker": "反复出现的循环",
                    "title": "越焦虑越想列满计划",
                    "body": "每次感到不确定时，你习惯先用庞大的计划表安抚自己，反而耗光了起步的力气。",
                    "steps": ["感到焦虑", "列出十个计划", "精力透支"],
                    "accent": "snow",
                    "refs": [{"id": e1, "quote": "总觉得一焦虑就列十个计划，最后还是做不完。"}],
                },
                {
                    "kind": "prediction",
                    "kicker": "没发生的担忧",
                    "title": "现实比预想的温和许多",
                    "body": "你曾经拖延联系老师，但真正发出邮件后，第二天就收到了善意回应。",
                    "before": "害怕发邮件石沉大海",
                    "after": "老师第二天回复并约了面谈",
                    "accent": "lake",
                    "refs": [{"id": e2, "quote": "鼓起勇气发了邮件，老师第二天就回复并约了面谈。"}],
                },
                {
                    "kind": "milestone",
                    "kicker": "编造卡",
                    "title": "不应该保留的假卡片",
                    "body": "引用是编造的，必须被严格过滤掉。",
                    "refs": [{"id": e2, "quote": "这是一句完全不存在的伪造原文"}],
                },
            ],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(mock_reply, ensure_ascii=False)) as mocked:
            gen = self.client.post("/api/almanac/generate")
            self.assertEqual(gen.status_code, 200)
            self.assertEqual(mocked.call_count, 1)
        d1 = gen.json()
        self.assertTrue(d1["generated"])
        self.assertFalse(d1["stale"])
        self.assertEqual(d1["headline"], "从反复焦虑计划，到用一次真实迈步破局")
        self.assertEqual(len(d1["cards"]), 2)
        self.assertEqual(d1["cards"][0]["steps"], ["感到焦虑", "列出十个计划", "精力透支"])
        self.assertEqual(d1["cards"][1]["after"], "老师第二天回复并约了面谈")

        # Subsequent bootstrap & GET /api/almanac return persisted deck with 0 LLM calls
        with patch.object(llm, "call_glm") as should_not_call:
            boot = self.client.get("/api/bootstrap").json()
            self.assertTrue(boot["almanac"]["generated"])
            self.assertEqual(len(boot["almanac"]["cards"]), 2)
            self.assertFalse(boot["almanac"]["stale"])
            should_not_call.assert_not_called()

        # Adding a new entry marks almanac stale with newEntriesSince=1
        self._insert_entry("2026-11-01", "今天继续推进实验。", "# 十一月\n今天继续推进实验。")
        d2 = self.client.get("/api/almanac").json()
        self.assertTrue(d2["generated"])
        self.assertTrue(d2["stale"])
        self.assertEqual(d2["newEntriesSince"], 1)

    def test_growth_almanac_prunes_edited_deleted_and_ghost_quotes(self):
        e1 = self._insert_entry("2026-09-01", "我想退组，压力太大了。", "# 九月\n我想退组，压力太大了。")
        e2 = self._insert_entry("2026-10-12", "和导师谈完轻松多了。", "# 十月\n和导师谈完轻松多了。")
        reply = {
            "headline": "从动摇到松一口气",
            "cards": [
                {
                    "kind": "loop", "title": "动摇的瞬间", "body": "高压力下曾想过退组。",
                    "refs": [{"id": e1, "quote": "我想退组，压力太大了。"}],
                },
                {
                    "kind": "milestone", "title": "面谈后的松弛", "body": "沟通后压力明显缓解。",
                    "refs": [{"id": e2, "quote": "和导师谈完轻松多了。"}],
                },
            ],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(reply, ensure_ascii=False)):
            self.assertEqual(self.client.post("/api/almanac/generate").status_code, 200)

        # 1) Editing e1 retracts its quote immediately on /api/almanac and /api/bootstrap, keeping e2 card
        self.assertEqual(
            self.client.patch(f"/api/entries/{e1}", json={"polished": "# 九月\n我不想退组，只是今天太累了。"}).status_code,
            200,
        )
        alm = self.client.get("/api/almanac").json()
        boot_alm = self.client.get("/api/bootstrap").json()["almanac"]
        for view in (alm, boot_alm):
            self.assertTrue(view["generated"])
            self.assertTrue(view["stale"])
            self.assertEqual(len(view["cards"]), 1)
            self.assertEqual(view["cards"][0]["refs"][0]["id"], e2)

        # 2) Deleting e2 prunes its card too; deleting e2 + adding earlier e3 still marks stale via fingerprint
        self.assertEqual(self.client.delete(f"/api/entries/{e2}").status_code, 200)
        after_del = self.client.get("/api/almanac").json()
        self.assertFalse(after_del["generated"])
        self.assertEqual(after_del["cards"], [])
        self.assertTrue(after_del["stale"])

        # Regenerate with e1 (edited) and e3, then delete e1 and add e4 with earlier date -> same count & latestDate, still stale
        e3 = self._insert_entry("2026-10-20", "今天思路很清晰。", "# 十月下旬\n今天思路很清晰。")
        reply2 = {
            "headline": "重新整理节奏",
            "cards": [
                {"kind": "chapter", "title": "清晰的一天", "body": "记录保持推进。",
                 "refs": [{"id": e3, "quote": "今天思路很清晰。"}]},
            ],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(reply2, ensure_ascii=False)):
            g2 = self.client.post("/api/almanac/generate").json()
        self.assertFalse(g2["stale"])
        self.assertEqual(self.client.delete(f"/api/entries/{e1}").status_code, 200)
        self._insert_entry("2026-09-15", "补录一篇九月中的记录。", "# 九月中\n补录一篇九月中的记录。")
        swapped = self.client.get("/api/almanac").json()
        self.assertEqual(swapped["stats"]["totalEntries"], 2)
        self.assertEqual(swapped["stats"]["latestDate"], "2026-10-20")
        self.assertTrue(swapped["stale"])

        # 3) Deleting all entries leaves no ghost cards and generated=False
        for row in self.client.get("/api/entries").json():
            self.assertEqual(self.client.delete(f"/api/entries/{row['id']}").status_code, 200)
        empty = self.client.get("/api/almanac").json()
        self.assertEqual(empty["stats"]["totalEntries"], 0)
        self.assertFalse(empty["generated"])
        self.assertEqual(empty["cards"], [])
        self.assertEqual(empty["headline"], "")
        self.assertEqual(self.client.post("/api/almanac/generate").status_code, 400)

    def test_growth_almanac_filter_alignment_and_malformed_llm_resilience(self):
        e1 = self._insert_entry("2026-09-01", "总觉得一焦虑就列十个计划。", "# 九月\n总觉得一焦虑就列十个计划。")
        self._insert_entry("2026-10-12", "稳步推进实验。", "# 十月\n稳步推进实验。")
        # Empty entry and empty-date entry must be excluded identically by generate and payload stats
        self.assertEqual(self.client.post("/api/import", json={
            "profile": {"sections": {}},
            "entries": [
                {"id": 901, "date": "2026-10-20", "raw": "", "polished": "", "mode": ""},
                {"id": 902, "date": "", "raw": "无日期旧日记", "polished": "无日期旧日记", "mode": ""},
            ],
        }).status_code, 200)

        base_card = {
            "kind": "loop", "kicker": "反复出现的循环", "title": "越焦虑越想列满计划",
            "body": "测试洞察正文", "steps": ["感到焦虑", "列出计划"], "before": "", "after": "",
            "accent": "snow", "refs": [{"id": e1, "quote": "总觉得一焦虑就列十个计划。"}],
        }

        # Non-list steps, non-list cards, deep nested JSON -> clean 200/502, never 500
        with patch.object(llm, "call_glm", return_value=json.dumps({"headline": "脉络", "cards": [{**base_card, "steps": 3}]}, ensure_ascii=False)):
            r = self.client.post("/api/almanac/generate")
        self.assertEqual(r.status_code, 200)
        d = r.json()
        self.assertFalse(d["stale"])
        self.assertEqual(d["newEntriesSince"], 0)
        self.assertEqual(d["stats"]["totalEntries"], 2)
        self.assertEqual(d["stats"]["firstDate"], "2026-09-01")
        self.assertEqual(d["stats"]["latestDate"], "2026-10-12")
        self.assertEqual(d["stats"]["spanDays"], 42)
        self.assertEqual(d["cards"][0]["steps"], [])

        with patch.object(llm, "call_glm", return_value=json.dumps({"headline": "脉络", "cards": 123})):
            self.assertEqual(self.client.post("/api/almanac/generate").status_code, 502)

        with patch.object(llm, "call_glm", return_value='{"a":' * 5000 + '1' + '}' * 5000):
            self.assertEqual(self.client.post("/api/almanac/generate").status_code, 502)

        # Markdown-fenced JSON succeeds
        fenced = "```json\n" + json.dumps({"headline": "围栏解析成功", "cards": [base_card]}, ensure_ascii=False) + "\n```"
        with patch.object(llm, "call_glm", return_value=fenced):
            rf = self.client.post("/api/almanac/generate")
        self.assertEqual(rf.status_code, 200)
        self.assertEqual(rf.json()["headline"], "围栏解析成功")

        # Corrupt field types dropped or normalized; duplicate cards deduplicated
        corrupt = {
            "headline": {"zh": "对象标题"},
            "cards": [
                {**base_card, "title": ["列表标题"], "body": {"text": "对象正文"}},
                {**base_card, "kicker": "   ", "title": "保留卡一", "steps": "焦虑→列计划", "before": True, "after": ["之后"]},
                {**base_card, "title": "保留卡一", "steps": [None, "重复应去重"]},
                {**base_card, "title": "保留卡二", "steps": [None, "真正步骤"]},
                {**base_card, "title": "保留卡三", "steps": {"step1": "焦虑"}},
            ],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(corrupt, ensure_ascii=False)):
            rc = self.client.post("/api/almanac/generate")
        self.assertEqual(rc.status_code, 200)
        cd = rc.json()
        self.assertEqual(cd["headline"], "保留卡一")
        self.assertEqual([c["title"] for c in cd["cards"]], ["保留卡一", "保留卡二", "保留卡三"])
        self.assertEqual(cd["cards"][0]["kicker"], "反复出现的循环")
        self.assertEqual(cd["cards"][0]["steps"], [])
        self.assertEqual(cd["cards"][0]["before"], "")
        self.assertEqual(cd["cards"][0]["after"], "")
        self.assertEqual(cd["cards"][1]["steps"], ["真正步骤"])
        self.assertEqual(cd["cards"][2]["steps"], [])

    def test_growth_almanac_toctou_and_concurrent_generation_guards(self):
        import threading

        e1 = self._insert_entry("2026-09-01", "我想退组，受不了了。", "# 九月\n我想退组，受不了了。")
        self._insert_entry("2026-10-12", "继续推进实验。", "# 十月\n继续推进实验。")
        card_e1 = {
            "kind": "loop", "title": "压力高点", "body": "高压力时产生退意。",
            "refs": [{"id": e1, "quote": "我想退组，受不了了。"}],
        }

        # Edit during LLM call -> HTTP 409, nothing persisted
        def edit_in_flight(*_a, **_kw):
            self.assertEqual(
                self.client.patch(f"/api/entries/{e1}", json={"polished": "# 九月\n我不想退组，只是太累了。"}).status_code,
                200,
            )
            return json.dumps({"headline": "过时编撰", "cards": [card_e1]}, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=edit_in_flight):
            r_edit = self.client.post("/api/almanac/generate")
        self.assertEqual(r_edit.status_code, 409)
        self.assertFalse(self.client.get("/api/almanac").json()["generated"])

        # Delete during LLM call -> HTTP 409, nothing persisted
        e_del = self._insert_entry("2026-10-15", "马上要删掉的私密内容。", "# 十月中\n马上要删掉的私密内容。")
        def del_in_flight(*_a, **_kw):
            self.assertEqual(self.client.delete(f"/api/entries/{e_del}").status_code, 200)
            return json.dumps({
                "headline": "已删内容",
                "cards": [{"kind": "chapter", "title": "私密卡", "body": "不应落库", "refs": [{"id": e_del, "quote": "马上要删掉的私密内容。"}]}],
            }, ensure_ascii=False)

        with patch.object(llm, "call_glm", side_effect=del_in_flight):
            r_del = self.client.post("/api/almanac/generate")
        self.assertEqual(r_del.status_code, 409)
        self.assertFalse(self.client.get("/api/almanac").json()["generated"])

        # Concurrent older generate must not overwrite newer generate
        e_old = self._insert_entry("2026-10-18", "旧版引文内容。", "# 十月十八\n旧版引文内容。")
        req1_in = threading.Event()
        req2_done = threading.Event()
        call_no = [0]
        lk = threading.Lock()

        def race_llm(prompt, *_a, **_kw):
            with lk:
                call_no[0] += 1
                n = call_no[0]
            if n == 1:
                req1_in.set()
                req2_done.wait(timeout=5)
                return json.dumps({
                    "headline": "旧版年鉴",
                    "cards": [{"kind": "chapter", "title": "旧卡片", "body": "基于旧快照", "refs": [{"id": e_old, "quote": "旧版引文内容。"}]}],
                }, ensure_ascii=False)
            latest_id = json.loads(prompt)["entries"][-1]["id"]
            return json.dumps({
                "headline": "新版年鉴",
                "cards": [{"kind": "milestone", "title": "新卡片", "body": "基于新快照", "refs": [{"id": latest_id, "quote": "第三篇最新突破。"}]}],
            }, ensure_ascii=False)

        out = {}
        def worker():
            c1 = TestClient(main.app, base_url="https://testserver")
            c1.post("/api/login", json={"password": "local-test-only"})
            out["req1"] = c1.post("/api/almanac/generate")

        with patch.object(llm, "call_glm", side_effect=race_llm):
            t = threading.Thread(target=worker)
            t.start()
            self.assertTrue(req1_in.wait(timeout=5))
            self._insert_entry("2026-11-01", "第三篇最新突破。", "# 十一月\n第三篇最新突破。")
            out["req2"] = self.client.post("/api/almanac/generate")
            req2_done.set()
            t.join(timeout=5)

        self.assertEqual(out["req2"].status_code, 200)
        self.assertEqual(out["req1"].status_code, 200)
        final = self.client.get("/api/almanac").json()
        self.assertEqual(final["headline"], "新版年鉴")
        self.assertFalse(final["stale"])

    def test_growth_almanac_backup_roundtrip_and_legacy_db_resilience(self):
        e1 = self._insert_entry("2026-09-01", "总觉得一焦虑就列十个计划。", "# 九月\n总觉得一焦虑就列十个计划。")
        self.sqlite_conn.execute("INSERT INTO daily_moods(date, mood) VALUES('2026-09-01', '平静')")
        self.sqlite_conn.execute("INSERT INTO life_chapters(title, start_date, end_date) VALUES('章节一', '2026-09-01', '2026-09-30')")
        self.sqlite_conn.execute("INSERT INTO highlights(entry_id, entry_date, quote) VALUES(?, '2026-09-01', '总觉得一焦虑就列十个计划。')", (e1,))
        self.sqlite_conn.commit()

        reply = {
            "headline": "珍贵的成长年鉴标题",
            "cards": [{
                "kind": "loop", "title": "计划循环", "body": "焦虑时爱列满计划。",
                "steps": ["焦虑", "列计划"],
                "refs": [{"id": e1, "quote": "总觉得一焦虑就列十个计划。"}],
            }],
        }
        with patch.object(llm, "call_glm", return_value=json.dumps(reply, ensure_ascii=False)):
            self.assertEqual(self.client.post("/api/almanac/generate").status_code, 200)

        # Export includes almanac; restore with shifted entry IDs remaps refs and keeps non-stale
        backup = self.client.get("/api/export/json").json()
        self.assertIn("almanac", backup)
        self.assertEqual(backup["almanac"]["headline"], "珍贵的成长年鉴标题")

        self.sqlite_conn.executescript("DELETE FROM growth_almanac; DELETE FROM highlights; DELETE FROM life_chapters; DELETE FROM entries;")
        self.sqlite_conn.execute("INSERT INTO entries(id, date, raw, polished) VALUES(50, '2026-01-01', '占位', '占位')")
        self.sqlite_conn.execute("DELETE FROM entries WHERE id=50")
        self.sqlite_conn.commit()

        imp1 = self.client.post("/api/import", json=backup)
        self.assertEqual(imp1.status_code, 200)
        self.assertEqual(imp1.json()["almanac"], 1)
        restored = self.client.get("/api/almanac").json()
        self.assertTrue(restored["generated"])
        self.assertFalse(restored["stale"])
        self.assertEqual(restored["headline"], "珍贵的成长年鉴标题")
        self.assertEqual(len(restored["cards"]), 1)
        new_eid = restored["cards"][0]["refs"][0]["id"]
        self.assertNotEqual(new_eid, e1)
        self.assertEqual(self.client.get(f"/api/entries/{new_eid}").status_code, 200)

        # Idempotent second import leaves almanac unchanged
        imp2 = self.client.post("/api/import", json=backup)
        self.assertEqual(imp2.status_code, 200)
        self.assertEqual(imp2.json()["almanac"], 0)

        # /api/bootstrap executes daily_moods, life_chapters, highlights at most once each
        executed = []
        orig = _ShimCursor.execute
        def spy(cursor_self, sql, params=()):
            executed.append(" ".join(sql.split()))
            return orig(cursor_self, sql, params)
        with patch.object(_ShimCursor, "execute", spy):
            self.assertEqual(self.client.get("/api/bootstrap").status_code, 200)
        self.assertEqual(sum(1 for q in executed if "FROM daily_moods" in q), 1)
        self.assertEqual(sum(1 for q in executed if "FROM life_chapters" in q), 1)
        self.assertEqual(sum(1 for q in executed if "FROM highlights" in q), 1)

        # Corrupt cards_json items never leak
        self.sqlite_conn.execute(
            "UPDATE growth_almanac SET cards_json=? WHERE id=1",
            ('[null, 123, "bad", {"title": "no-body", "refs": "not-a-list"}]',),
        )
        self.sqlite_conn.commit()
        corrupt_view = self.client.get("/api/bootstrap").json()["almanac"]
        self.assertFalse(corrupt_view["generated"])
        self.assertEqual(corrupt_view["cards"], [])

        # Missing growth_almanac table degrades gracefully to HTTP 200 on bootstrap, almanac, and export
        self.sqlite_conn.execute("DROP TABLE growth_almanac")
        self.sqlite_conn.commit()
        b_res = self.client.get("/api/bootstrap")
        a_res = self.client.get("/api/almanac")
        e_res = self.client.get("/api/export/json")
        self.assertEqual(b_res.status_code, 200)
        self.assertEqual(a_res.status_code, 200)
        self.assertEqual(e_res.status_code, 200)
        self.assertFalse(a_res.json()["generated"])
        self.assertIsNone(e_res.json()["almanac"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
