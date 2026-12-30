import json
import os
import threading
import time
from contextlib import contextmanager

import psycopg2
import psycopg2.extras
import psycopg2.pool

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  cover_scenery TEXT DEFAULT '',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS pending_memories (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  text TEXT NOT NULL,
  cat TEXT NOT NULL,
  src_entry INTEGER REFERENCES entries(id) ON DELETE SET NULL,
  evi TEXT DEFAULT '',
  confidence REAL,
  note TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS archive (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  section TEXT NOT NULL,
  text TEXT NOT NULL,
  updated TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  source_entries INTEGER[] DEFAULT '{}',
  confidence REAL,
  last_verified TEXT DEFAULT '',
  status TEXT DEFAULT 'active',
  review_needed BOOLEAN DEFAULT FALSE,
  revisions TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS jobs (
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
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  text TEXT NOT NULL,
  due TEXT DEFAULT '',
  done INTEGER DEFAULT 0,
  src_entry INTEGER,
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  event_type TEXT DEFAULT 'life',
  date TEXT,
  importance INT DEFAULT 1,
  source_entry INTEGER REFERENCES entries(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT DEFAULT 'active',
  progress INT DEFAULT 0,
  deadline TEXT DEFAULT '',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS daily_moods (
  date TEXT PRIMARY KEY,
  mood TEXT NOT NULL,
  updated_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS worker_leases (
  worker_id TEXT PRIMARY KEY,
  started_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  last_seen TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  stopped INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS abstinences (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  start_date TEXT NOT NULL,
  end_date TEXT DEFAULT '',
  days INTEGER NOT NULL DEFAULT 0,
  note TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS chat_threads (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新对话',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta_json TEXT DEFAULT '{}',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS quick_notes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  date TEXT NOT NULL,
  content TEXT NOT NULL,
  merged_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS highlights (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
  entry_date TEXT DEFAULT '',
  quote TEXT NOT NULL,
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS future_letters (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
  open_date TEXT NOT NULL,
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  opened_at TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS life_chapters (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  created_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT DEFAULT (to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE TABLE IF NOT EXISTS growth_almanac (
  id INTEGER PRIMARY KEY,
  headline TEXT DEFAULT '',
  cards_json TEXT DEFAULT '[]',
  entry_count INTEGER NOT NULL DEFAULT 0,
  latest_entry_date TEXT DEFAULT '',
  source_fingerprint TEXT DEFAULT '',
  generated_at TEXT DEFAULT ''
);
"""

VECTOR_SCHEMA = """
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS embeddings (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding vector(%(dim)s)
);
CREATE INDEX IF NOT EXISTS embeddings_idx ON embeddings USING hnsw (embedding vector_cosine_ops);
"""


# 已有库的结构迁移(幂等)
MIGRATIONS = [
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS preview TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS date TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS processing_warning TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS derived_stale BOOLEAN DEFAULT FALSE",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS source_entries INTEGER[] DEFAULT '{}'",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS confidence REAL",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS last_verified TEXT DEFAULT ''",
    "ALTER TABLE pending_memories ADD COLUMN IF NOT EXISTS confidence REAL",
    "ALTER TABLE pending_memories ADD COLUMN IF NOT EXISTS note TEXT DEFAULT ''",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS raw TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS mode TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS prompt_version TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS model TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS understanding TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS perspective TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS growth TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS takeaway TEXT DEFAULT ''",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS advice_refs TEXT DEFAULT '[]'",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS content_version INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS review_needed BOOLEAN DEFAULT FALSE",
    "ALTER TABLE archive ADD COLUMN IF NOT EXISTS revisions TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS target_entry_id INTEGER",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS expected_version INTEGER",
    "ALTER TABLE jobs ADD COLUMN IF NOT EXISTS worker_id TEXT DEFAULT ''",
    "CREATE INDEX IF NOT EXISTS idx_entries_date_id ON entries(date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_events_source_entry ON events(source_entry)",
    "CREATE INDEX IF NOT EXISTS idx_events_imp_date ON events(importance DESC, date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_jobs_target_entry ON jobs(target_entry_id)",
    "CREATE INDEX IF NOT EXISTS idx_pending_status_id ON pending_memories(status, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_id ON chat_messages(thread_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_abstinences_active_end ON abstinences(active DESC, end_date DESC, id DESC)",
    "ALTER TABLE entries ADD COLUMN IF NOT EXISTS cover_scenery TEXT DEFAULT ''",
    "CREATE INDEX IF NOT EXISTS idx_quick_notes_date_id ON quick_notes(date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_highlights_id ON highlights(id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_future_letters_open ON future_letters(open_date ASC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_life_chapters_start ON life_chapters(start_date ASC, id ASC)",
    "CREATE TABLE IF NOT EXISTS growth_almanac (id INTEGER PRIMARY KEY, headline TEXT DEFAULT '', cards_json TEXT DEFAULT '[]', entry_count INTEGER NOT NULL DEFAULT 0, latest_entry_date TEXT DEFAULT '', source_fingerprint TEXT DEFAULT '', generated_at TEXT DEFAULT '')",
    "ALTER TABLE growth_almanac ADD COLUMN IF NOT EXISTS source_fingerprint TEXT DEFAULT ''",
]

_POOL_LOCK = threading.Lock()
_POOL = None
_CONN_LAST_USED = {}


def _get_pool():
    global _POOL
    if _POOL is not None:
        return _POOL
    if not config.DATABASE_URL:
        raise RuntimeError("未配置 DATABASE_URL(Supabase PostgreSQL 连接串)")
    with _POOL_LOCK:
        if _POOL is None:
            last = None
            for i in range(3):
                try:
                    _POOL = psycopg2.pool.ThreadedConnectionPool(
                        1, 10, dsn=config.DATABASE_URL, connect_timeout=15,
                        keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=3,
                    )
                    break
                except psycopg2.OperationalError as e:
                    last = e
                    time.sleep(1 + i)
            if _POOL is None:
                raise last
    return _POOL


def close_pool():
    global _POOL
    with _POOL_LOCK:
        if _POOL is not None:
            try:
                _POOL.closeall()
            except Exception:
                pass
            _POOL = None
            _CONN_LAST_USED.clear()


def connect():
    if not config.DATABASE_URL:
        raise RuntimeError("未配置 DATABASE_URL(Supabase PostgreSQL 连接串)")
    last = None
    for i in range(3):  # 网络抖动重试
        try:
            return psycopg2.connect(
                config.DATABASE_URL, connect_timeout=15,
                keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=3,
            )
        except psycopg2.OperationalError as e:
            last = e
            time.sleep(1 + i)
    raise last


def _acquire_conn():
    pool = _get_pool()
    conn = pool.getconn()
    broken = bool(conn.closed)
    if not broken:
        last_used = _CONN_LAST_USED.get(id(conn), 0.0)
        if last_used and (time.monotonic() - last_used) > 45.0:
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1")
                conn.rollback()
            except Exception:
                broken = True
    if broken:
        try:
            pool.putconn(conn, close=True)
        except Exception:
            pass
        _CONN_LAST_USED.pop(id(conn), None)
        conn = connect()
        return conn, False
    return conn, True


@contextmanager
def db():
    conn, from_pool = _acquire_conn()
    discard = False
    try:
        global _INIT_DONE
        if not _INIT_DONE:
            # 建表/迁移每进程只跑一次:DDL 拿排他锁,高频重跑会与写入事务死锁
            # (keepalive 每 10 分钟 ping /api/health 后,每连接 DDL 已实际触发过死锁)
            with _INIT_LOCK:
                if not _INIT_DONE:
                    with conn.cursor() as cur:
                        ddl_sql = SCHEMA
                        if MIGRATIONS:
                            ddl_sql = ddl_sql + "\n" + ";\n".join(stmt.rstrip(";") for stmt in MIGRATIONS) + ";"
                        cur.execute(ddl_sql)
                    conn.commit()
                    global VECTOR_OK
                    if VECTOR_OK is None:
                        try:
                            with conn.cursor() as cur:
                                cur.execute(VECTOR_SCHEMA, {"dim": config.EMBED_DIM})
                            conn.commit()
                            VECTOR_OK = True
                        except Exception:
                            conn.rollback()
                            VECTOR_OK = False
                    _INIT_DONE = True
        yield conn
        conn.commit()
    except Exception:
        try:
            if not conn.closed:
                conn.rollback()
            else:
                discard = True
        except Exception:
            discard = True
        raise
    finally:
        if from_pool and _POOL is not None:
            if discard or conn.closed:
                _CONN_LAST_USED.pop(id(conn), None)
                try:
                    _POOL.putconn(conn, close=True)
                except Exception:
                    pass
            else:
                _CONN_LAST_USED[id(conn)] = time.monotonic()
                try:
                    _POOL.putconn(conn)
                except Exception:
                    try:
                        conn.close()
                    except Exception:
                        pass
        else:
            try:
                conn.close()
            except Exception:
                pass


_INIT_LOCK = threading.Lock()
_INIT_DONE = False


VECTOR_OK = None  # None=未探测 True/False=pgvector 可用性


def vector_ok():
    return VECTOR_OK is True


def rows_to_dicts(cur):
    return [dict(r) for r in cur.fetchall()]


def entry_to_dict(row, *, for_backup=False):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    if row.get("derived_stale") and not for_backup:
        # 修订后只展示当前正文。原始分析仍保留在库中和 JSON 备份中。
        row = dict(row, summary="", understanding="", perspective="", growth="", takeaway="",
                   advice="[]", advice_refs="[]", mempack="[]", profile_delta="", evidence="")
    try:
        advice_refs = json.loads(row.get("advice_refs") or "[]")
        if not isinstance(advice_refs, list):
            advice_refs = []
    except (ValueError, TypeError):
        advice_refs = []
    return {
        "id": row["id"], "date": row["date"], "mode": row["mode"], "raw": row["raw"],
        "polished": row["polished"], "summary": row["summary"],
        "understanding": row.get("understanding") or "",
        "perspective": row.get("perspective") or "",
        "growth": row.get("growth") or "",
        "takeaway": row.get("takeaway") or "",
        "advice": json.loads(row["advice"]),
        "adviceRefs": advice_refs,
        "mempack": json.loads(row["mempack"]),
        "profileDelta": row["profile_delta"], "evi": row["evidence"],
        "promptVersion": row.get("prompt_version", ""), "model": row.get("model", ""),
        "createdAt": row["created_at"],
        "warning": row.get("processing_warning") or "",
        "derivedStale": bool(row.get("derived_stale")),
        "contentVersion": int(row.get("content_version") or 1),
        "coverScenery": row.get("cover_scenery") or "",
    }


def mood_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {"date": row["date"], "mood": row["mood"], "updatedAt": row.get("updated_at") or ""}


def abstinence_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {
        "id": row["id"],
        "startDate": row["start_date"],
        "endDate": row.get("end_date") or "",
        "days": int(row.get("days") or 0),
        "note": row.get("note") or "",
        "active": bool(row.get("active")),
        "createdAt": row.get("created_at") or "",
    }


def pending_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {"id": row["id"], "text": row["text"], "cat": row["cat"],
            "src": row["src_entry"], "evi": row["evi"],
            "status": row.get("status", "pending"),
            "confidence": row.get("confidence"), "note": row.get("note", "")}


def todo_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {"id": row["id"], "text": row["text"], "due": row["due"],
            "done": bool(row["done"]), "src": row["src_entry"]}


def event_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {"id": row["id"], "title": row["title"], "description": row["description"],
            "type": row["event_type"], "date": row["date"],
            "importance": row["importance"], "src": row["source_entry"]}


def goal_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {"id": row["id"], "title": row["title"], "description": row["description"],
            "status": row["status"], "progress": row["progress"],
            "deadline": row["deadline"], "createdAt": row["created_at"]}


def quick_note_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {
        "id": int(row["id"]),
        "date": row["date"] or "",
        "content": row["content"] or "",
        "mergedEntryId": row.get("merged_entry_id"),
        "createdAt": row["created_at"] or "",
    }


def highlight_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    return {
        "id": int(row["id"]),
        "entryId": row.get("entry_id"),
        "entryDate": row.get("entry_date") or "",
        "quote": row["quote"] or "",
        "note": row.get("note") or "",
        "createdAt": row["created_at"] or "",
    }


def future_letter_to_dict(row, today=""):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    open_date = row["open_date"] or ""
    can_open = (not today) or (open_date <= today)
    opened_at = row.get("opened_at") or ""
    return {
        "id": int(row["id"]),
        "title": row["title"] or "",
        "content": row["content"] if can_open else "",
        "sourceEntryId": row.get("source_entry_id"),
        "openDate": open_date,
        "createdAt": row["created_at"] or "",
        "openedAt": opened_at,
        "canOpen": can_open,
    }


def insert_chapter(cur, ch):
    def array(key):
        return json.dumps(ch.get(key) or [], ensure_ascii=False)

    cur.execute(
        """INSERT INTO life_chapters(
             title,start_date,end_date,summary,key_events_json,recurring_confusions_json,
             key_people_json,representative_ids_json,shifts,open_questions_json,created_at,updated_at)
           VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
              COALESCE(NULLIF(%s,''), to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')),
              COALESCE(NULLIF(%s,''), to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')))
           RETURNING *""",
        (ch["title"], ch["startDate"], ch["endDate"], ch.get("summary") or "",
         array("keyEvents"), array("recurringConfusions"), array("keyPeople"), array("representativeIds"),
         ch.get("shifts") or "", array("openQuestions"), ch.get("createdAt") or "", ch.get("updatedAt") or ""))
    return chapter_to_dict(cur.fetchone())


def chapter_to_dict(row):
    if isinstance(row, psycopg2.extras.DictRow):
        row = dict(row)
    def _jlist(key):
        try:
            v = json.loads(row.get(key) or "[]")
            return v if isinstance(v, list) else []
        except Exception:
            return []
    return {
        "id": int(row["id"]),
        "title": row["title"] or "",
        "startDate": row["start_date"] or "",
        "endDate": row["end_date"] or "",
        "summary": row.get("summary") or "",
        "keyEvents": _jlist("key_events_json"),
        "recurringConfusions": _jlist("recurring_confusions_json"),
        "keyPeople": _jlist("key_people_json"),
        "representativeIds": _jlist("representative_ids_json"),
        "shifts": row.get("shifts") or "",
        "openQuestions": _jlist("open_questions_json"),
        "createdAt": row.get("created_at") or "",
        "updatedAt": row.get("updated_at") or "",
    }


def almanac_row_to_dict(row):
    if not row:
        return None
    row = dict(row)
    try:
        cards = json.loads(row.get("cards_json") or "[]")
        if not isinstance(cards, list):
            cards = []
    except Exception:
        cards = []
    raw_hl = row.get("headline")
    return {
        "headline": raw_hl if isinstance(raw_hl, str) else "",
        "cards": cards,
        "entryCount": int(row.get("entry_count") or 0),
        "latestEntryDate": row.get("latest_entry_date") or "",
        "sourceFingerprint": row.get("source_fingerprint") or "",
        "generatedAt": row.get("generated_at") or "",
    }


SECTION_CAPS = {"长期背景": 15, "当前目标": 10, "长期偏好": 10,
                "进行中的项目": 10, "经多次观察得到的模式": 8, "近期变化": 8}


def _prompt_sort_key(section, item):
    """按分节特性排列进入提示词的优先级：近期变化看最新核证，长期背景重证据与稳定度。"""
    verified = item.get("lastVerified") or ""
    updated = item.get("updated") or ""
    sources_n = len(item.get("sources") or [])
    conf = item["confidence"] if item.get("confidence") is not None else 0.5
    iid = int(item["id"])
    if section in ("近期变化", "进行中的项目", "当前目标"):
        return (verified or updated[:10], updated, iid)
    if section == "长期背景":
        return (sources_n, conf, verified, -iid)
    return (sources_n, conf, verified, iid)


def save_archive_revision(cur, row):
    """调用方持有这条档案的行锁。历史版本只供本人回看，不进入模型上下文。"""
    history = json.loads(row["revisions"] or "[]")
    history.append({
        "section": row["section"], "text": row["text"], "status": row["status"] or "active",
        "updated": row["updated"] or "", "lastVerified": row["last_verified"] or "",
        "sources": list(row["source_entries"] or []),
    })
    cur.execute("UPDATE archive SET revisions=%s WHERE id=%s",
                (json.dumps(history, ensure_ascii=False), row["id"]))


def archive_sections(conn, for_prompt=False):
    """for_prompt=True 时只取 active 且按节优先级限量(Context Builder 预算)。"""
    sections = {s: [] for s in config.SECTIONS}
    items = []
    updated = ""
    with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
        history_column = "" if for_prompt else ", revisions"
        cur.execute("SELECT id, section, text, updated, source_entries, confidence,"
                    " last_verified, status, review_needed" + history_column + " FROM archive ORDER BY id")
        for row in cur.fetchall():
            row = dict(row)
            item = {
                "id": row["id"],
                "section": row["section"],
                "text": row["text"],
                "sources": list(row["source_entries"] or []),
                "confidence": row["confidence"],
                "lastVerified": row["last_verified"] or "",
                "updated": row["updated"] or "",
                "status": row["status"] or "active",
                "reviewNeeded": bool(row.get("review_needed")),
                "inPrompt": False,
            }
            if not for_prompt:
                item["revisions"] = json.loads(row["revisions"] or "[]")
            items.append(item)
            if item["updated"] and item["updated"] > updated:
                updated = item["updated"]

    section_stats = {}
    for s in config.SECTIONS:
        active_items = [it for it in items if it["section"] == s and it["status"] == "active"]
        verified = [it for it in active_items if not it["reviewNeeded"]]
        prioritized = sorted(verified, key=lambda it: _prompt_sort_key(s, it), reverse=True)
        cap = SECTION_CAPS[s]
        selected_ids = {it["id"] for it in prioritized[:cap]}
        for it in items:
            if it["section"] == s and it["id"] in selected_ids:
                it["inPrompt"] = True
        if for_prompt:
            sections[s] = [it["text"] for it in prioritized[:cap]]
        else:
            sections[s] = [it["text"] for it in active_items]
        section_stats[s] = {
            "active": len(active_items),
            "inPrompt": len(selected_ids),
            "cap": cap,
        }
    return {"sections": sections, "items": items, "updated": updated, "sectionStats": section_stats}
