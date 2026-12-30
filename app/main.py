from contextlib import asynccontextmanager
import asyncio
import json
import os
import threading
import time
import uuid
import re
from datetime import datetime, timedelta

import psycopg2.extras
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth, config, db, export, insights, llm, parser, dates, reflections, scenery_meta

BOOT_ID = uuid.uuid4().hex[:16]
_lease_stop = threading.Event()


def _touch_worker_lease(conn, worker_id=BOOT_ID, stopped=0):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO worker_leases(worker_id, stopped, last_seen)"
            " VALUES(%s, %s, to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))"
            " ON CONFLICT(worker_id) DO UPDATE SET stopped=EXCLUDED.stopped, last_seen=EXCLUDED.last_seen",
            (worker_id, stopped),
        )


def _lease_heartbeat():
    while not _lease_stop.wait(15):
        try:
            with db.db() as conn:
                _touch_worker_lease(conn, BOOT_ID, stopped=0)
        except Exception:
            pass


@asynccontextmanager
async def lifespan(_app):
    _lease_stop.clear()
    try:
        with db.db() as conn:
            _touch_worker_lease(conn, BOOT_ID, stopped=0)
    except Exception:
        pass
    t = threading.Thread(target=_lease_heartbeat, daemon=True)
    t.start()
    threading.Thread(target=_backfill_embeddings, kwargs={"batch_limit": 40}, daemon=True).start()
    try:
        yield
    finally:
        _lease_stop.set()
        try:
            with db.db() as conn:
                _touch_worker_lease(conn, BOOT_ID, stopped=1)
                with conn.cursor() as cur:
                    cur.execute(
                        "UPDATE jobs SET status='failed', error='服务重启中断，原文已保存，可重新处理'"
                        " WHERE worker_id=%s AND status IN ('queued','running')",
                        (BOOT_ID,),
                    )
        except Exception:
            pass
        db.close_pool()


app = FastAPI(title="拾光", lifespan=lifespan)
app.include_router(reflections.router)
app.include_router(insights.router)
app.add_middleware(GZipMiddleware, minimum_size=600)


@app.middleware("http")
async def cache_headers(request, call_next):
    """入口 HTML 不缓存；版本化静态 JS/CSS 与风景 WebP 长缓存，减少手机端重复下载。"""
    resp = await call_next(request)
    ct = resp.headers.get("content-type", "")
    path = request.url.path
    if path.startswith("/api/") and "no-store" not in resp.headers.get("Cache-Control", ""):
        resp.headers["Cache-Control"] = "private, no-store"
    elif "text/html" in ct:
        resp.headers["Cache-Control"] = "no-cache"
    elif path.startswith("/scenery/") or path in ("/icon192.png", "/icon512.png"):
        resp.headers["Cache-Control"] = "public, max-age=2592000, immutable"
    elif (path.endswith(".js") or path.endswith(".css")) and request.url.query:
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp

STATIC = os.path.join(os.path.dirname(os.path.dirname(__file__)), "static")


# ---------- 检索 ----------

def _vec_literal(vec):
    return "[" + ",".join("%.6f" % x for x in vec) + "]"


def search_related(conn, query_vec, top_k=5, exclude_entry=None):
    """混合评分检索:0.65*语义 + 0.20*时间衰减(半年衰期) + 0.15*来源权重。

    pgvector 先按 cosine 粗召回 50 条,再在 Python 里精排。"""
    if not db.vector_ok() or query_vec is None:
        return []
    q = ("SELECT e.source_type, e.source_id, e.content, en.date,"
         " CASE WHEN NOT COALESCE(en.derived_stale, FALSE)"
         " THEN COALESCE(NULLIF(en.perspective, ''), LEFT(COALESCE(en.understanding, ''), 240))"
         " ELSE '' END AS prior_ai_note,"
         " (e.embedding <=> %s::vector) AS dist FROM embeddings e "
         "LEFT JOIN entries en ON e.source_type='entry' AND en.id=e.source_id "
         "LEFT JOIN archive ar ON e.source_type='memory' AND ar.id=e.source_id "
         "WHERE ((e.source_type='entry' AND en.id IS NOT NULL"
         " AND ((LEFT(e.content, 200)=LEFT(BTRIM(COALESCE(NULLIF(en.polished,''),en.raw,'')),200)"
         " AND RIGHT(e.content, 200)=RIGHT(BTRIM(COALESCE(NULLIF(en.polished,''),en.raw,'')),200))"
         " OR e.content=LEFT(COALESCE(NULLIF(en.polished,''),en.raw,''),2000)))"
         " OR (e.source_type='memory' AND ar.status='active'"
         " AND NOT COALESCE(ar.review_needed, FALSE) AND e.content=ar.text)) "
         "AND (%s IS NULL OR e.source_id != %s OR e.source_type != 'entry') "
         "ORDER BY dist LIMIT 50")
    with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
        cur.execute(q, (_vec_literal(query_vec), exclude_entry, exclude_entry))
        rows = cur.fetchall()
    today = datetime.fromisoformat(dates.today()).date()
    scored = []
    for r in rows:
        sim = max(0.0, 1.0 - float(r["dist"]))
        days = 365
        if r["date"]:
            try:
                days = abs((today - datetime.strptime(str(r["date"])[:10], "%Y-%m-%d").date()).days)
            except ValueError:
                pass
        decay = 2.718281828 ** (-days / 180.0)
        imp = 0.7 if r["source_type"] == "memory" else 0.4  # 记忆是确认过的高价值内容
        score = 0.65 * sim + 0.20 * decay + 0.15 * imp
        scored.append((score, {"source_type": r["source_type"], "source_id": r["source_id"],
                               "content": r["content"], "date": r["date"] or "",
                               "prior_ai_note": r["prior_ai_note"] or "",
                               "score": round(score, 4)}))
    scored.sort(key=lambda x: -x[0])
    return [item for _, item in scored[:top_k]]


def store_embedding(conn, source_type, source_id, content, vec):
    if not db.vector_ok() or vec is None:
        return
    with conn.cursor() as cur:
        cur.execute("DELETE FROM embeddings WHERE source_type=%s AND source_id=%s",
                    (source_type, source_id))
        cur.execute("INSERT INTO embeddings(source_type,source_id,content,embedding)"
                    " VALUES(%s,%s,%s,%s::vector)",
                    (source_type, source_id, content, _vec_literal(vec)))


def _backfill_embeddings(batch_limit=40):
    """增量补齐缺失向量与旧版截断长日记向量（导入恢复/升级后自动生效，不阻塞主流程）。"""
    if not db.vector_ok() or not config.ZHIPU_API_KEY:
        return {"entries": 0, "memories": 0, "vectorOk": db.vector_ok()}
    done_e = done_m = 0
    try:
        with db.db() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
                cur.execute(
                    "SELECT en.id, en.polished, en.raw, e.content AS emb_content"
                    " FROM entries en"
                    " LEFT JOIN embeddings e ON e.source_type='entry' AND e.source_id=en.id"
                    " WHERE COALESCE(NULLIF(en.polished,''), en.raw, '') <> ''"
                    " ORDER BY en.id DESC"
                )
                candidates = []
                for r in cur.fetchall():
                    content = (r["polished"] or r["raw"] or "").strip()
                    if not content:
                        continue
                    target_excerpt = llm.history_excerpt(content, 2000)
                    if r["emb_content"] != target_excerpt:
                        candidates.append((int(r["id"]), content, target_excerpt))
                        if len(candidates) >= batch_limit:
                            break
                for i in range(0, len(candidates), 10):
                    chunk = candidates[i:i + 10]
                    vecs = llm.embed_texts([llm.embedding_text(c[1], 1500) for c in chunk])
                    for (eid, _c, excerpt), vec in zip(chunk, vecs):
                        store_embedding(conn, "entry", eid, excerpt, vec)
                        done_e += 1
                    conn.commit()
                cur.execute(
                    "SELECT a.id, a.text FROM archive a"
                    " LEFT JOIN embeddings e ON e.source_type='memory' AND e.source_id=a.id"
                    " WHERE a.status='active' AND e.id IS NULL ORDER BY a.id DESC LIMIT %s",
                    (batch_limit,),
                )
                mems = [(int(r["id"]), r["text"]) for r in cur.fetchall() if (r["text"] or "").strip()]
                for i in range(0, len(mems), 10):
                    chunk = mems[i:i + 10]
                    vecs = llm.embed_texts([c[1][:1000] for c in chunk])
                    for (aid, txt), vec in zip(chunk, vecs):
                        store_embedding(conn, "memory", aid, txt, vec)
                        done_m += 1
                    conn.commit()
    except Exception:
        pass
    return {"entries": done_e, "memories": done_m, "vectorOk": db.vector_ok()}


@app.post("/api/embeddings/backfill", dependencies=[Depends(auth.require_login)])
def backfill_embeddings_endpoint(limit: int = 40):
    return _backfill_embeddings(batch_limit=max(1, min(100, limit)))


# ---------- auth ----------

class LoginBody(BaseModel):
    password: str


def _client_ip(request: Request):
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    return request.client.host if request.client else "?"


@app.post("/api/login")
def login(body: LoginBody, request: Request, response: Response):
    ip = _client_ip(request)
    rec = _login_fails.get(ip)
    if rec and rec[0] >= 5 and time.time() - rec[1] < 600:
        raise HTTPException(status_code=429, detail="尝试次数过多,请 10 分钟后再试")
    if not auth.verify_password(body.password):
        fails = (rec[0] + 1) if rec else 1
        _login_fails[ip] = (fails, time.time())
        raise HTTPException(status_code=401, detail="密码不对")
    _login_fails.pop(ip, None)
    response.set_cookie(auth.COOKIE, auth.make_token(), max_age=auth.TTL,
                        httponly=True, samesite="lax", secure=True)
    return {"ok": True}


_login_fails = {}  # ip -> (连续失败次数, 最近失败时间)


@app.get("/api/ping")
def ping(response: Response):
    """极速零查库探活：供外部定时保活与 APK 启动页判断容器是否在线，不占用数据库连接。"""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Cache-Control"] = "no-store"
    return {"ok": True}


@app.get("/api/health")
def health(response: Response):
    """无鉴权健康检查:keepalive 用它保持 Render 唤醒 + Supabase 不休眠(会真实连库)。"""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Cache-Control"] = "no-store"
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
    return {"ok": True, "version": os.environ.get("RENDER_GIT_COMMIT", "local")}


@app.post("/api/logout")
def logout(response: Response):
    response.delete_cookie(auth.COOKIE)
    return {"ok": True}


# ---------- process ----------

class ProcessBody(BaseModel):
    raw: str = ""
    mode: str = ""
    date: str = ""
    request_id: str = ""


def _job_update(jid, status=None, stage=None, error=None, entry_id=None, attempt=None):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE jobs SET status=COALESCE(%s,status), stage=COALESCE(%s,stage),"
                " error=COALESCE(%s,error), entry_id=COALESCE(%s,entry_id),"
                " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                " WHERE id=%s AND (%s IS NULL OR (attempt=%s AND status='running'))",
                (status, stage, error, entry_id, jid, attempt, attempt))


def _reap_stale_jobs(cur, jid=None):
    """仅当所属进程已停止或心跳超时（>60s），或无进程标识且超过 20 分钟时判定中断；不误伤并存的活跃实例。"""
    cur.execute(
        "UPDATE jobs SET status='failed', error='处理已中断，原文已保存，可重新处理'"
        " WHERE status IN ('queued','running')"
        " AND (%s IS NULL OR id=%s)"
        " AND ("
        "   (COALESCE(worker_id, '') <> '' AND EXISTS ("
        "     SELECT 1 FROM worker_leases wl"
        "     WHERE wl.worker_id = jobs.worker_id"
        "       AND (wl.stopped = 1 OR wl.last_seen::timestamp < (now() AT TIME ZONE 'Asia/Shanghai') - INTERVAL '60 seconds')"
        "   ))"
        "   OR ("
        "     (COALESCE(worker_id, '') = '' OR NOT EXISTS (SELECT 1 FROM worker_leases wl WHERE wl.worker_id = jobs.worker_id))"
        "     AND COALESCE(NULLIF(updated_at,''), created_at)::timestamp < (now() AT TIME ZONE 'Asia/Shanghai') - INTERVAL '20 minutes'"
        "   )"
        " )",
        (jid, jid),
    )
    return cur.rowcount


@app.post("/api/process", dependencies=[Depends(auth.require_login)])
def process_log(body: ProcessBody, tasks: BackgroundTasks):
    modes = ('', '/只润色', '/快速', '/深度复盘', '/更新记忆', '/查看画像', '/周总结', '/月总结', '/整理计划')
    if body.mode not in modes:
        raise HTTPException(status_code=400, detail="不支持的处理模式")
    if not body.raw.strip() and body.mode not in ('/查看画像', '/周总结', '/月总结'):
        raise HTTPException(status_code=400, detail="口述内容和模式至少填一个")
    if body.date and not dates.valid_date(body.date):
        raise HTTPException(status_code=400, detail="日志日期须为 YYYY-MM-DD")
    if body.request_id and not re.fullmatch(r'[A-Za-z0-9_-]{16,80}', body.request_id):
        raise HTTPException(status_code=400, detail="提交标识不合法")
    jid = body.request_id or uuid.uuid4().hex
    requested_date = body.date
    body.date = body.date or dates.today()
    # 原文随任务立即落库:处理失败/重启也不丢口述内容(第一原则:原始日志永久保留)
    with db.db() as conn:
        _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("INSERT INTO jobs(id,status,raw,mode,date,worker_id) VALUES(%s,'queued',%s,%s,%s,%s)"
                        " ON CONFLICT(id) DO NOTHING RETURNING id",
                        (jid, body.raw, body.mode, body.date, BOOT_ID))
            if not cur.fetchone():
                cur.execute("SELECT raw,mode,date FROM jobs WHERE id=%s", (jid,))
                old = cur.fetchone()
                if old['raw'] != body.raw or old['mode'] != body.mode or (requested_date and old['date'] != requested_date):
                    raise HTTPException(status_code=409, detail="提交标识已用于不同内容")
                return {"jobId": jid}
    tasks.add_task(_run_process, jid, body)
    return {"jobId": jid}


class BatchImportItem(BaseModel):
    raw: str
    date: str = ""


class BatchImportBody(BaseModel):
    items: list[BatchImportItem]
    analyze: bool = False
    mode: str = ""


def _run_batch_jobs(specs):
    for jid, pbody in specs:
        try:
            _run_process(jid, pbody)
        except Exception:
            pass


def _run_batch_reprocess_jobs(specs):
    for jid, eid, expected_ver, attempt in specs:
        try:
            _run_reprocess(jid, eid, expected_ver, attempt)
        except Exception:
            pass


def _run_mixed_jobs(specs):
    for item in specs:
        try:
            if item[0] == "reprocess":
                _, jid, eid, expected_ver, attempt = item
                _run_reprocess(jid, eid, expected_ver, attempt)
            else:
                _, jid, pbody, attempt = item
                _run_process(jid, pbody, attempt)
        except Exception:
            pass


@app.post("/api/batch-import", dependencies=[Depends(auth.require_login)])
def batch_import(body: BatchImportBody, tasks: BackgroundTasks):
    modes = ('', '/只润色', '/快速', '/深度复盘', '/更新记忆', '/整理计划')
    if body.mode not in modes:
        raise HTTPException(status_code=400, detail="不支持的处理模式")
    if not body.items:
        raise HTTPException(status_code=400, detail="请至少选择一条日志")
    if len(body.items) > 50:
        raise HTTPException(status_code=400, detail="单次最多导入 50 篇，请分批选择")
    cleaned = []
    today = dates.today()
    for idx, item in enumerate(body.items, 1):
        raw = (item.raw or "").replace("\r\n", "\n").strip()
        if not raw:
            continue
        if len(raw) > 200000:
            raise HTTPException(status_code=400, detail=f"第 {idx} 篇超过长度上限")
        d = (item.date or "").strip() or today
        if not dates.valid_date(d):
            raise HTTPException(status_code=400, detail=f"第 {idx} 篇日期须为 YYYY-MM-DD")
        cleaned.append((d, raw))
    if not cleaned:
        raise HTTPException(status_code=400, detail="没有可导入的文字内容")
    # 后端按日期升序（保留同日传入顺序）入库/排队，保证时间轴同日次序和 AI 记忆连贯性
    cleaned = [pair for _, pair in sorted(enumerate(cleaned), key=lambda x: (x[1][0], x[0]))]

    created_entries = []
    job_specs = []
    skipped = 0
    seen_in_batch = set()
    with db.db() as conn:
        if body.analyze:
            _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            for d, raw in cleaned:
                key = (d, raw)
                if key in seen_in_batch:
                    skipped += 1
                    continue
                seen_in_batch.add(key)
                cur.execute(
                    "SELECT id FROM entries WHERE date=%s AND raw=%s LIMIT 1",
                    (d, raw),
                )
                if cur.fetchone():
                    skipped += 1
                    continue
                if body.analyze:
                    cur.execute(
                        "SELECT id FROM jobs WHERE date=%s AND raw=%s AND status IN ('queued','running') LIMIT 1",
                        (d, raw),
                    )
                    if cur.fetchone():
                        skipped += 1
                        continue
                    jid = uuid.uuid4().hex
                    cur.execute(
                        "INSERT INTO jobs(id,status,raw,mode,date,worker_id) VALUES(%s,'queued',%s,%s,%s,%s)",
                        (jid, raw, body.mode, d, BOOT_ID),
                    )
                    job_specs.append((jid, ProcessBody(raw=raw, mode=body.mode, date=d)))
                else:
                    cur.execute(
                        "INSERT INTO entries(date,mode,raw,polished,summary,understanding,perspective,growth,takeaway,advice,mempack,profile_delta,evidence,prompt_version,model)"
                        " VALUES(%s,%s,%s,%s,'','','','','','[]','[]','','','',%s) RETURNING id",
                        (d, body.mode, raw, raw, "import"),
                    )
                    created_entries.append(int(cur.fetchone()["id"]))

    if body.analyze and job_specs:
        tasks.add_task(_run_batch_jobs, job_specs)
    elif created_entries:
        tasks.add_task(_backfill_embeddings, min(40, max(10, len(created_entries))))
    return {
        "ok": True,
        "mode": "queue" if body.analyze else "direct",
        "created": len(job_specs) if body.analyze else len(created_entries),
        "skipped": skipped,
        "entryIds": created_entries,
        "jobIds": [j for j, _ in job_specs],
    }


@app.get("/api/jobs", dependencies=[Depends(auth.require_login)])
def list_jobs():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            _reap_stale_jobs(cur)
            cur.execute("SELECT id,status,stage,error,raw,mode,date,target_entry_id,created_at FROM jobs"
                        " WHERE status IN ('queued','running','failed') ORDER BY created_at DESC")
            return [dict(r) for r in cur.fetchall()]


@app.delete("/api/jobs/{jid}", dependencies=[Depends(auth.require_login)])
def delete_job(jid: str):
    with db.db() as conn:
        with conn.cursor() as cur:
            # DELETE takes the same row lock as archiving. A deleted job cannot
            # pass _process's locked status check and archive a late reply.
            cur.execute("DELETE FROM jobs WHERE id=%s"
                        " AND status IN ('queued','running','failed')"
                        " AND entry_id IS NULL RETURNING id", (jid,))
            if not cur.fetchone():
                cur.execute("SELECT id FROM jobs WHERE id=%s", (jid,))
                if cur.fetchone():
                    raise HTTPException(status_code=409, detail="记录已完成，请到日志页查看或删除")
    return {"ok": True}


@app.post("/api/jobs/retry-all", dependencies=[Depends(auth.require_login)])
def retry_all_failed_jobs(tasks: BackgroundTasks):
    """一键重试全部失败任务（顺序排队执行，单条失败不中断后续任务）。"""
    specs = []
    job_ids = []
    with db.db() as conn:
        _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            _reap_stale_jobs(cur)
            cur.execute(
                "SELECT * FROM jobs WHERE status='failed' AND entry_id IS NULL"
                " ORDER BY created_at ASC LIMIT 50"
            )
            rows = list(cur.fetchall())
            for row in rows:
                jid = row["id"]
                attempt = int(row.get("attempt") or 0) + 1
                target_eid = row.get("target_entry_id")
                if target_eid is not None:
                    cur.execute("SELECT content_version FROM entries WHERE id=%s", (int(target_eid),))
                    ent = cur.fetchone()
                    if not ent:
                        continue
                    expected_ver = int(ent.get("content_version") or 1)
                    cur.execute(
                        "UPDATE jobs SET status='queued',stage='',error='',preview='',attempt=%s,expected_version=%s,worker_id=%s,"
                        " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                        " WHERE id=%s AND status='failed' AND entry_id IS NULL",
                        (attempt, expected_ver, BOOT_ID, jid),
                    )
                    if cur.rowcount:
                        specs.append(("reprocess", jid, int(target_eid), expected_ver, attempt))
                        job_ids.append(jid)
                else:
                    cur.execute(
                        "UPDATE jobs SET status='queued',stage='',error='',preview='',attempt=%s,worker_id=%s,"
                        " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                        " WHERE id=%s AND status='failed' AND entry_id IS NULL",
                        (attempt, BOOT_ID, jid),
                    )
                    if cur.rowcount:
                        pbody = ProcessBody(
                            raw=row["raw"] or "",
                            mode=row["mode"] or "",
                            date=row["date"] or (row["created_at"] or "")[:10],
                        )
                        specs.append(("process", jid, pbody, attempt))
                        job_ids.append(jid)
    if specs:
        tasks.add_task(_run_mixed_jobs, specs)
    return {"ok": True, "retried": len(job_ids), "jobIds": job_ids}


@app.post("/api/entries/analyze-imported", dependencies=[Depends(auth.require_login)])
def analyze_imported_entries(tasks: BackgroundTasks):
    """把尚未生成 AI 理解的极速导入日志（model='import'）加入后台顺序补齐队列。"""
    specs = []
    entry_ids = []
    with db.db() as conn:
        _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            _reap_stale_jobs(cur)
            cur.execute(
                "SELECT id, date, mode, raw, content_version FROM entries"
                " WHERE model='import' AND COALESCE(understanding,'')='' AND COALESCE(summary,'')=''"
                " ORDER BY date DESC, id DESC LIMIT 50"
            )
            rows = list(cur.fetchall())
            for r in rows:
                eid = int(r["id"])
                expected_ver = int(r.get("content_version") or 1)
                cur.execute(
                    "SELECT id FROM jobs WHERE target_entry_id=%s AND status IN ('queued','running') LIMIT 1",
                    (eid,),
                )
                if cur.fetchone():
                    continue
                jid = uuid.uuid4().hex
                cur.execute(
                    "INSERT INTO jobs(id,status,raw,mode,date,target_entry_id,expected_version,worker_id)"
                    " VALUES(%s,'queued',%s,%s,%s,%s,%s,%s)",
                    (jid, r["raw"] or "", r["mode"] or "", r["date"] or dates.today(), eid, expected_ver, BOOT_ID),
                )
                specs.append((jid, eid, expected_ver, 0))
                entry_ids.append(eid)
    if specs:
        tasks.add_task(_run_batch_reprocess_jobs, specs)
    return {"ok": True, "queued": len(specs), "entryIds": entry_ids, "jobIds": [s[0] for s in specs]}


@app.post("/api/jobs/{jid}/retry", dependencies=[Depends(auth.require_login)])
def retry_job(jid: str, tasks: BackgroundTasks):
    with db.db() as conn:
        _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("UPDATE jobs SET status='queued',stage='',error='',preview='',attempt=attempt+1,worker_id=%s,"
                        " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                        " WHERE id=%s AND status='failed' AND entry_id IS NULL RETURNING *", (BOOT_ID, jid))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=409, detail="任务已在处理或已完成，请刷新查看")
            target_eid = row.get('target_entry_id')
            expected_ver = row.get('expected_version')
            if target_eid is not None:
                cur.execute("SELECT content_version FROM entries WHERE id=%s", (int(target_eid),))
                ent = cur.fetchone()
                if not ent:
                    cur.execute("UPDATE jobs SET status='failed', error='原日志已不存在' WHERE id=%s", (jid,))
                    raise HTTPException(status_code=404, detail="原日志已不存在")
                expected_ver = int(ent.get('content_version') or 1)
                cur.execute("UPDATE jobs SET expected_version=%s WHERE id=%s", (expected_ver, jid))
            body = ProcessBody(raw=row['raw'] or '', mode=row['mode'] or '',
                               date=row['date'] or row['created_at'][:10])
    if target_eid is not None:
        tasks.add_task(_run_reprocess, jid, int(target_eid), int(expected_ver or 1), row['attempt'])
    else:
        tasks.add_task(_run_process, jid, body, row['attempt'])
    return {"jobId": jid}


@app.get("/api/jobs/{jid}", dependencies=[Depends(auth.require_login)])
def get_job(jid: str):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM jobs WHERE id=%s", (jid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="任务不存在或已过期")
            if row["status"] in ("queued", "running"):
                if _reap_stale_jobs(cur, jid=jid):
                    conn.commit()
                    cur.execute("SELECT * FROM jobs WHERE id=%s", (jid,))
                    row = cur.fetchone()
            out = {"id": row["id"], "status": row["status"], "stage": row["stage"],
                   "error": row["error"], "entryId": row["entry_id"],
                   "targetEntryId": row.get("target_entry_id"),
                   "raw": row["raw"] or "", "preview": row["preview"] or ""}
            if row["status"] == "done" and row["entry_id"]:
                cur.execute("SELECT * FROM entries WHERE id=%s", (row["entry_id"],))
                e = cur.fetchone()
                if e:
                    cur.execute("SELECT * FROM events WHERE source_entry=%s"
                                " ORDER BY importance DESC", (row["entry_id"],))
                    out["entry"] = db.entry_to_dict(e)
                    out["entry"]["events"] = [] if out["entry"]["derivedStale"] else [
                        db.event_to_dict(r) for r in cur.fetchall()]
                    _check_period_display(cur, [out["entry"]])
            return out


def _run_process(jid, body, attempt=0):
    try:
        with db.db() as conn:
            with conn.cursor() as cur:
                cur.execute("UPDATE jobs SET status='running',"
                            " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                            " WHERE id=%s AND status='queued' AND attempt=%s RETURNING id", (jid, attempt))
                if not cur.fetchone():
                    return
        _process(jid, body, attempt)
    except llm.LLMError as e:
        _job_update(jid, status="failed", error=str(e), attempt=attempt)
    except Exception as e:  # 兜底:任务异常不能丢
        _job_update(jid, status="failed", error="处理异常(%s)，原文已保存，可重新处理" % type(e).__name__, attempt=attempt)


def _process(jid, body, attempt=0):
    date = body.date or dates.today()

    # ① embedding + Context Builder:档案(含本人确认的当前目标) + 最近 3 条 + 语义相关 8 条
    _job_update(jid, stage="embedding", attempt=attempt)
    query_vec = None
    with db.db() as conn:
        sections = db.archive_sections(conn, for_prompt=True)["sections"]
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM entries WHERE mode NOT IN ('/周总结','/月总结','/查看画像')"
                        " ORDER BY date DESC, id DESC LIMIT 3")
            recent = [db.entry_to_dict(r) for r in cur.fetchall()][::-1]
        if body.raw and body.mode != '/只润色' and db.vector_ok():
            try:
                query_vec = llm.embed_texts([llm.embedding_text(body.raw, 1500)])[0]
            except llm.LLMError:
                query_vec = None
        related = search_related(conn, query_vec, top_k=8)  # 跨时间关联是核心能力,多召回几条
        distress_hint = False
        if body.raw and body.mode not in ('/只润色', '/周总结', '/月总结', '/查看画像') and llm.detect_distress(body.raw):
            distress_hint = True
            seen_rel_ids = {r["source_id"] for r in related if r.get("source_type") == "entry"}
            seen_rel_ids.update(r["id"] for r in recent)
            with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
                cur.execute(
                    """SELECT id, date, polished, raw, summary
                       FROM entries
                       WHERE COALESCE(mode, '') NOT IN ('/周总结', '/月总结', '/查看画像')
                         AND NOT COALESCE(derived_stale, FALSE)
                       ORDER BY date DESC, id DESC LIMIT 40"""
                )
                extra_rows = cur.fetchall()
            # 优先补充跨期真实推进与曾渡过的困难时刻，供 AI 有迹可循地温和召回
            progress_cues = ("完成", "联系", "开始", "参加", "突破", "解决", "推进", "坚持", "面谈", "论文", "组会", "尝试")
            added = 0
            for er in extra_rows:
                eid = int(er["id"])
                if eid in seen_rel_ids:
                    continue
                txt = (er["polished"] or er["raw"] or "").strip()
                if not txt:
                    continue
                if any(k in txt for k in progress_cues) or llm.detect_distress(txt):
                    related.append({
                        "source_type": "entry",
                        "source_id": eid,
                        "content": llm.history_excerpt(txt, 900),
                        "date": er["date"] or "",
                        "prior_ai_note": "",
                        "score": 0.55,
                    })
                    seen_rel_ids.add(eid)
                    added += 1
                    if added >= 4:
                        break
        # 周/月总结按日期范围取全量记录:语义检索召回的只是相关子集,总结必须覆盖整个期间
        period_entries = None
        if body.mode in ("/周总结", "/月总结"):
            since, until = dates.period_window(body.mode, date)
            with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
                cur.execute("SELECT id, date, polished, raw, content_version, derived_stale FROM entries WHERE date >= %s AND date <= %s"
                            " AND COALESCE(NULLIF(mode,''),'') NOT IN ('/周总结','/月总结','/查看画像')"
                            " ORDER BY date, id", (since, until))
                period_entries = _period_records(cur.fetchall())

    prompt = llm.build_user_prompt(sections, [], recent, related,
                                   body.raw.strip(), date, body.mode,
                                   period_entries=period_entries,
                                   period_range=dates.period_window(body.mode, date) if period_entries is not None else None)
    if distress_hint:
        prompt += "\n\n【补充提示：本次日记表达了明显的挫败或停滞感。请在理解与回应中先接住感受，优先从上面真实提供的历史日志中温和召回过去类似难关或近期确实发生过的具体推进（注明日期与 [日志 #编号]）；所有安慰必须有迹可循，同时允许作者此刻只是想倾诉。】"
    allowed_entries = _build_allowed_entries(recent, related, period_entries)
    deep = body.mode in llm.DEEP_MODES
    _job_update(jid, stage="generating", attempt=attempt)
    last_preview = [0.0, '']
    def save_preview(text):
        if not text or text == last_preview[1] or time.monotonic()-last_preview[0] < 2:
            return
        try:
            with db.db() as connection:
                with connection.cursor() as cursor:
                    cursor.execute("UPDATE jobs SET preview=%s WHERE id=%s AND status='running' AND attempt=%s",
                                   (text, jid, attempt))
            last_preview[:] = [time.monotonic(), text]
        except Exception:
            pass  # Preview failure must not discard the final result.
    # 总结引用需等完整段落和来源编号齐备后才能展示。
    preview = save_preview if period_entries is None else None
    reply = llm.call_glm(prompt, deep=deep, on_preview=preview, mode=body.mode)  # LLMError 由 _run_process 记入 jobs
    _job_update(jid, stage="saving", attempt=attempt)
    parsed = parser.parse_json_result(reply, body.raw, date, body.mode)
    parser.verify_advice_refs(parsed, allowed_entries)

    # ② 入库:entry + 待审核记忆 + 事件,同一事务;向量入库在事务提交后单独尝试
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            # Lock the job through the save transaction; obsolete attempts cannot archive.
            cur.execute("SELECT status,attempt FROM jobs WHERE id=%s FOR UPDATE", (jid,))
            job = cur.fetchone()
            if not job or job['status'] != 'running' or job['attempt'] != attempt:
                return None
            cur.execute(
                "INSERT INTO entries(date,mode,raw,polished,summary,understanding,perspective,growth,takeaway,advice,advice_refs,mempack,profile_delta,evidence,llm_reply,prompt_version,model)"
                " VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *",
                (parsed["date"], parsed["mode"], parsed["raw"], parsed["polished"],
                 parsed["summary"], parsed.get("understanding", ""),
                 parsed.get("perspective", ""),
                 parsed.get("growth", ""), parsed.get("takeaway", ""),
                 json.dumps(parsed["advice"], ensure_ascii=False),
                 json.dumps(parsed.get("adviceRefs", []), ensure_ascii=False),
                 json.dumps([m["text"] for m in parsed["memories"]], ensure_ascii=False),
                 parsed["profileDelta"], parsed["evi"], reply,
                 llm.PROMPT_VERSION, llm.model_for(deep)))
            row = cur.fetchone()
            entry_id = row["id"]
            cover_slug = scenery_meta.pick_cover_scenery(parsed["polished"] or parsed["raw"], parsed["mode"], entry_id)
            cur.execute("UPDATE entries SET processing_warning=%s, cover_scenery=%s WHERE id=%s",
                        (parsed.get('warning', ''), cover_slug, entry_id))
            for m in parsed["memories"]:
                cur.execute(
                    "INSERT INTO pending_memories(text,cat,src_entry,evi,confidence,note)"
                    " VALUES(%s,%s,%s,%s,%s,%s)",
                    (m["text"], m["cat"], entry_id, parsed["evi"],
                     m.get("confidence"), m.get("note", "")))
            for ev in parsed["events"]:
                cur.execute(
                    "INSERT INTO events(title,description,event_type,date,importance,source_entry)"
                    " VALUES(%s,%s,%s,%s,%s,%s)",
                    (ev["title"], ev["description"], ev["type"],
                     ev.get('date') or parsed["date"], ev["importance"], entry_id))
            cur.execute("UPDATE jobs SET status='done',stage='saving',entry_id=%s,error='',"
                        " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                        " WHERE id=%s", (entry_id, jid))
        conn.commit()  # 核心数据先落库;下面的向量写入失败不回滚它们
        content = parsed["polished"] or parsed["raw"]
        if content and db.vector_ok():
            embed_input = llm.embedding_text(content, 1500)
            raw_embed_input = llm.embedding_text(body.raw, 1500)
            vec = query_vec if (query_vec is not None and embed_input == raw_embed_input) else None
            if vec is None:
                try:
                    vec = llm.embed_texts([embed_input])[0]
                except llm.LLMError:
                    vec = None
            try:
                store_embedding(conn, "entry", entry_id, llm.history_excerpt(content, 2000), vec)
                conn.commit()
            except Exception:
                conn.rollback()  # 只回滚向量部分
        out = db.entry_to_dict(row)
        out["events"] = parsed["events"]
        return out


def _period_records(rows):
    return [
        {"id": row["id"], "date": row["date"], "text": row["polished"] or row["raw"] or "",
         "raw": row["raw"] or "", "revised": bool(row["derived_stale"] or (row["content_version"] or 1) > 1)}
        for row in rows
    ]


def _build_allowed_entries(recent, related, period_entries=None):
    allowed = {}
    for e in recent:
        if e.get("id") is not None:
            eid = int(e["id"])
            title = (e.get("polished") or e.get("raw") or "").strip().split("\n")[0][:50]
            allowed[eid] = {"id": eid, "date": e.get("date") or "", "title": title}
    for r in related:
        if r.get("source_type") == "entry" and r.get("source_id") is not None:
            eid = int(r["source_id"])
            if eid not in allowed:
                title = (r.get("content") or "").strip().split("\n")[0][:50]
                allowed[eid] = {"id": eid, "date": r.get("date") or "", "title": title}
    if period_entries:
        for pe in period_entries:
            if pe.get("id") is not None:
                eid = int(pe["id"])
                title = (pe.get("text") or "").strip().split("\n")[0][:50]
                # 同一条也可能在 recent 或 related，引用核验始终使用期间全量记录。
                allowed[eid] = {**pe, "title": title}
    return allowed


def _run_reprocess(jid, eid, expected_version, attempt=0):
    try:
        with db.db() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE jobs SET status='running',"
                    " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                    " WHERE id=%s AND status='queued' AND attempt=%s RETURNING id",
                    (jid, attempt),
                )
                if not cur.fetchone():
                    return
        _process_reprocess(jid, eid, expected_version, attempt)
    except llm.LLMError as e:
        _job_update(jid, status="failed", error=str(e), attempt=attempt)
    except Exception as e:
        _job_update(jid, status="failed", error="重新分析异常(%s)，可稍后重试" % type(e).__name__, attempt=attempt)


def _process_reprocess(jid, eid, expected_version, attempt=0):
    _job_update(jid, stage="embedding", attempt=attempt)
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM entries WHERE id=%s", (eid,))
            entry = cur.fetchone()
            if not entry:
                _job_update(jid, status="failed", error="原日志已不存在", attempt=attempt)
                return None
            if int(entry.get("content_version") or 1) != expected_version:
                _job_update(jid, status="failed", error="生成期间正文已再次修改，旧结果未覆盖新版本，请重新分析", attempt=attempt)
                return None
            date = entry["date"] or dates.today()
            mode = entry["mode"] or ""
            revised_text = (entry["polished"] or entry["raw"] or "").strip()
            sections = db.archive_sections(conn, for_prompt=True)["sections"]
            cur.execute("SELECT * FROM entries WHERE id != %s AND mode NOT IN ('/周总结','/月总结','/查看画像')"
                        " ORDER BY date DESC, id DESC LIMIT 3", (eid,))
            recent = [db.entry_to_dict(r) for r in cur.fetchall()][::-1]
        query_vec = None
        if revised_text and mode != "/只润色" and db.vector_ok():
            try:
                query_vec = llm.embed_texts([llm.embedding_text(revised_text, 1500)])[0]
            except llm.LLMError:
                query_vec = None
        related = search_related(conn, query_vec, top_k=8, exclude_entry=eid)
        period_entries = None
        if mode in ("/周总结", "/月总结"):
            since, until = dates.period_window(mode, date)
            with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
                cur.execute("SELECT id, date, polished, raw, content_version, derived_stale FROM entries WHERE id != %s AND date >= %s AND date <= %s"
                            " AND COALESCE(NULLIF(mode,''),'') NOT IN ('/周总结','/月总结','/查看画像')"
                            " ORDER BY date, id", (eid, since, until))
                period_entries = _period_records(cur.fetchall())

    prompt = llm.build_user_prompt(
        sections, [], recent, related, revised_text, date, mode,
        period_entries=period_entries,
        period_range=dates.period_window(mode, date) if period_entries is not None else None,
        reprocess=True,
    )
    allowed_entries = _build_allowed_entries(recent, related, period_entries)
    deep = mode in llm.DEEP_MODES
    _job_update(jid, stage="generating", attempt=attempt)
    reply = llm.call_glm(prompt, deep=deep, mode=mode)
    _job_update(jid, stage="saving", attempt=attempt)
    parsed = parser.parse_json_result(reply, revised_text, date, mode)
    if period_entries is not None:
        # 重析保留用户正文，引用须对应实际展示的正文。
        parsed["polished"] = revised_text
    parser.verify_advice_refs(parsed, allowed_entries)

    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT status, attempt FROM jobs WHERE id=%s FOR UPDATE", (jid,))
            job = cur.fetchone()
            if not job or job["status"] != "running" or job["attempt"] != attempt:
                return None
            cur.execute("SELECT id, content_version FROM entries WHERE id=%s FOR UPDATE", (eid,))
            cur_entry = cur.fetchone()
            if not cur_entry or int(cur_entry.get("content_version") or 1) != expected_version:
                cur.execute(
                    "UPDATE jobs SET status='failed', error='生成期间正文已再次修改，已保留新版本，请重新分析',"
                    " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                    " WHERE id=%s", (jid,))
                return None
            cur.execute(
                "UPDATE entries SET summary=%s, understanding=%s, perspective=%s, growth=%s, takeaway=%s,"
                " advice=%s, advice_refs=%s, mempack=%s, profile_delta=%s, evidence=%s,"
                " llm_reply=%s, prompt_version=%s, model=%s, processing_warning=%s, derived_stale=FALSE"
                " WHERE id=%s RETURNING *",
                (
                    parsed["summary"], parsed.get("understanding", ""),
                    parsed.get("perspective", ""),
                    parsed.get("growth", ""), parsed.get("takeaway", ""),
                    json.dumps(parsed["advice"], ensure_ascii=False),
                    json.dumps(parsed.get("adviceRefs", []), ensure_ascii=False),
                    json.dumps([m["text"] for m in parsed["memories"]], ensure_ascii=False),
                    parsed["profileDelta"], parsed["evi"], reply,
                    llm.PROMPT_VERSION, llm.model_for(deep), parsed.get("warning", ""),
                    eid,
                ),
            )
            row = cur.fetchone()
            cur.execute("DELETE FROM pending_memories WHERE src_entry=%s AND status='pending'", (eid,))
            for m in parsed["memories"]:
                cur.execute(
                    "INSERT INTO pending_memories(text,cat,src_entry,evi,confidence,note)"
                    " VALUES(%s,%s,%s,%s,%s,%s)",
                    (m["text"], m["cat"], eid, parsed["evi"], m.get("confidence"), m.get("note", "")),
                )
            cur.execute("DELETE FROM events WHERE source_entry=%s", (eid,))
            for ev in parsed["events"]:
                cur.execute(
                    "INSERT INTO events(title,description,event_type,date,importance,source_entry)"
                    " VALUES(%s,%s,%s,%s,%s,%s)",
                    (ev["title"], ev["description"], ev["type"], ev.get("date") or date, ev["importance"], eid),
                )
            cur.execute("UPDATE archive SET review_needed=TRUE WHERE %s = ANY(source_entries)", (eid,))
            cur.execute(
                "UPDATE jobs SET status='done', stage='saving', entry_id=%s, error='',"
                " updated_at=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                " WHERE id=%s", (eid, jid),
            )
        conn.commit()
        if revised_text and db.vector_ok():
            vec = query_vec
            if vec is None:
                try:
                    vec = llm.embed_texts([llm.embedding_text(revised_text, 1500)])[0]
                except llm.LLMError:
                    vec = None
            try:
                store_embedding(conn, "entry", eid, llm.history_excerpt(revised_text, 2000), vec)
                conn.commit()
            except Exception:
                conn.rollback()
        out = db.entry_to_dict(row)
        out["events"] = parsed["events"]
        return out


# ---------- entries ----------

_ENTRY_COLS = (
    "id,date,mode,raw,polished,summary,understanding,perspective,growth,takeaway,"
    "advice,advice_refs,mempack,profile_delta,evidence,prompt_version,model,"
    "created_at,processing_warning,derived_stale,content_version,cover_scenery"
)


def _check_period_display(cur, entries):
    """批量复核旧总结及已修改、已删除来源，避免按条额外查询。"""
    # 人工修订后尚未重新分析的正文应原样返回，不要用已隐藏的旧分析编号改写它。
    periods = [e for e in entries if e["mode"] in ("/周总结", "/月总结") and not e["derivedStale"]]
    if not periods:
        return
    ids = {ref["id"] for entry in periods for ref in entry["adviceRefs"]
           if isinstance(ref, dict) and type(ref.get("id")) is int}
    sources = {}
    if ids:
        cur.execute("SELECT id, date, polished, raw, content_version, derived_stale FROM entries"
                    " WHERE id = ANY(%s) AND COALESCE(mode,'') NOT IN ('/周总结','/月总结','/查看画像')",
                    (list(ids),))
        sources = {e["id"]: e for e in _period_records(cur.fetchall())}
    for entry in periods:
        refs = {r["id"]: r for r in entry["adviceRefs"] if isinstance(r, dict) and type(r.get("id")) is int}
        allowed = {eid: sources[eid] for eid in refs if eid in sources}
        # 备份还原后正文沿用原编号，引用按映射后的日志复核和展示。
        original_ids = {refs[eid].get("originalId", eid): eid for eid in allowed}
        entry["polished"] = parser.check_period_quotes(entry["polished"], allowed, original_ids)
        entry["adviceRefs"] = [
            {"id": eid, "date": source["date"], "title": source["text"].strip().split("\n")[0][:50]}
            for eid, source in allowed.items()
        ]


def _entries_with_events(conn, limit=500, offset=0, exact_date="", month="", *, for_backup=False):
    """limit=None 时不截断(备份导出必须全量); 显式列名跳过未用的大字段 llm_reply，减少数据库传输。"""
    with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
        if exact_date:
            cur.execute(f"SELECT {_ENTRY_COLS} FROM entries WHERE date=%s ORDER BY id DESC", (exact_date,))
        elif month:
            cur.execute(f"SELECT {_ENTRY_COLS} FROM entries WHERE date LIKE %s ORDER BY date DESC, id DESC",
                        (month + "-%",))
        elif limit is not None:
            cur.execute(f"SELECT {_ENTRY_COLS} FROM entries ORDER BY date DESC, id DESC LIMIT %s OFFSET %s", (limit, offset))
        else:
            cur.execute(f"SELECT {_ENTRY_COLS} FROM entries ORDER BY date DESC, id DESC")
        entries = [db.entry_to_dict(r, for_backup=for_backup) for r in cur.fetchall()]
        if not for_backup:
            _check_period_display(cur, entries)
        if exact_date or limit is not None:
            eids = [e["id"] for e in entries]
            if eids:
                cur.execute("SELECT * FROM events WHERE source_entry = ANY(%s) ORDER BY importance DESC, id", (eids,))
                events = [db.event_to_dict(r) for r in cur.fetchall()]
            else:
                events = []
        else:
            cur.execute("SELECT * FROM events ORDER BY importance DESC, id")
            events = [db.event_to_dict(r) for r in cur.fetchall()]
    by_src = {}
    for ev in events:
        by_src.setdefault(ev["src"], []).append(ev)
    for e in entries:
        e["events"] = [] if e["derivedStale"] and not for_backup else by_src.get(e["id"], [])
    return entries


def _valid_month(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}", value):
        return ""
    return value if dates.valid_date(value + "-01") else ""


def _excerpt_around_words(text, words, radius=65):
    text = re.sub(r"\s+", " ", (text or "").strip())
    if not text:
        return ""
    if not words:
        return text[:150] + ("…" if len(text) > 150 else "")
    low = text.lower()
    positions = [low.find(w.lower()) for w in words]
    positions = [p for p in positions if p >= 0]
    if not positions:
        return ""
    pos = min(positions)
    start = max(0, pos - radius)
    end = min(len(text), pos + radius + 40)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(text) else ""
    return prefix + text[start:end].strip() + suffix


def _build_search_snippet(raw, polished, words):
    polished_low = (polished or "").lower()
    raw_low = (raw or "").lower()
    in_polished = bool(words) and any(w.lower() in polished_low for w in words)
    in_raw = bool(words) and any(w.lower() in raw_low for w in words)
    if not words:
        snippet = _excerpt_around_words(polished or raw, [])
        return snippet, "polished" if polished else "raw"
    p_snip = _excerpt_around_words(polished, words) if in_polished else ""
    r_snip = _excerpt_around_words(raw, words) if in_raw else ""
    missing_from_polished = [w for w in words if w.lower() not in polished_low]
    if p_snip and not missing_from_polished:
        return p_snip, "both" if in_raw else "polished"
    if p_snip and r_snip:
        return p_snip + " | 原文: " + r_snip, "both"
    if r_snip:
        return r_snip, "raw"
    return p_snip or _excerpt_around_words(polished or raw, []), "polished"


@app.get("/api/entries", dependencies=[Depends(auth.require_login)])
def list_entries(date: str = "", limit: int = 500, offset: int = 0, month: str = ""):
    if month:
        if date or not _valid_month(month):
            raise HTTPException(status_code=400, detail="请单独选择一个月份（YYYY-MM）")
        with db.db() as conn:
            return _entries_with_events(conn, month=month)
    if date:
        valid = dates.valid_date(date)
        if not valid:
            raise HTTPException(status_code=400, detail="日期须为 YYYY-MM-DD")
        with db.db() as conn:
            return _entries_with_events(conn, exact_date=valid)
    limit = max(1, min(500, limit))
    offset = max(0, offset)
    with db.db() as conn:
        return _entries_with_events(conn, limit=limit, offset=offset)


@app.get("/api/entries/search", dependencies=[Depends(auth.require_login)])
def search_entries(q: str = "", start: str = "", end: str = "", page: int = 1, page_size: int = 20):
    start = start.strip()
    end = end.strip()
    if start and not dates.valid_date(start):
        raise HTTPException(status_code=400, detail="起始日期须为 YYYY-MM-DD")
    if end and not dates.valid_date(end):
        raise HTTPException(status_code=400, detail="结束日期须为 YYYY-MM-DD")
    if start and end and start > end:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")
    page = max(1, page)
    page_size = max(1, min(50, page_size))
    words = list(dict.fromkeys(w for w in q.strip().split() if w))

    conds = []
    params = []
    if start:
        conds.append("date >= %s")
        params.append(start)
    if end:
        conds.append("date <= %s")
        params.append(end)
    for w in words:
        conds.append("(STRPOS(LOWER(COALESCE(raw,'')), LOWER(%s)) > 0 OR STRPOS(LOWER(COALESCE(polished,'')), LOWER(%s)) > 0)")
        params.extend([w, w])
    where = ("WHERE " + " AND ".join(conds)) if conds else ""
    offset = (page - 1) * page_size

    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT COUNT(*) FROM entries " + where, params)
            total = int(cur.fetchone()[0])
            cur.execute(
                "SELECT id, date, mode, raw, polished, summary, derived_stale, created_at FROM entries "
                + where + " ORDER BY date DESC, id DESC LIMIT %s OFFSET %s",
                params + [page_size, offset],
            )
            rows = cur.fetchall()

    items = []
    for r in rows:
        raw = r["raw"] or ""
        polished = r["polished"] or ""
        first_line = (polished or raw or _current_summary(r)).strip().split("\n")[0]
        title = re.sub(r"^#{1,6}\s+", "", first_line).strip()[:80] or "(无标题)"
        snippet, match_in = _build_search_snippet(raw, polished, words)
        items.append({
            "id": r["id"],
            "date": r["date"] or "",
            "mode": r["mode"] or "",
            "title": title,
            "snippet": snippet,
            "matchIn": match_in,
        })
    return {
        "items": items,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "hasMore": offset + len(items) < total,
        "words": words,
    }


@app.get("/api/memory-revisit", dependencies=[Depends(auth.require_login)])
def memory_revisit(response: Response, previous: int = 0, another: bool = False):
    """Prefer anniversaries, then sample the journal archive."""
    response.headers["Cache-Control"] = "private, no-store"
    today = dates.today()
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """SELECT id, date, LEFT(BTRIM(polished), 800),
                          CASE WHEN NOT COALESCE(derived_stale, FALSE) THEN summary END
                   FROM entries
                   WHERE date < %s AND date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                     AND COALESCE(mode, '') NOT IN ('/周总结','/月总结','/查看画像')
                     AND NULLIF(BTRIM(polished), '') IS NOT NULL
                   ORDER BY (%s AND id = %s), (RIGHT(date, 5) = %s) DESC,
                            (id = %s), RANDOM()
                   LIMIT 1""",
                (today, another, previous, today[-5:], previous),
            )
            row = cur.fetchone()
    if row is None:
        return None
    return {"id": row[0], "date": row[1], "excerpt": row[2], "summary": row[3] or "",
            "anniversary": row[1][-5:] == today[-5:]}


@app.get("/api/entries/{eid}", dependencies=[Depends(auth.require_login)])
def get_entry(eid: int):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(f"SELECT {_ENTRY_COLS} FROM entries WHERE id=%s", (eid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="日志不存在")
            e = db.entry_to_dict(row)
            cur.execute("SELECT * FROM events WHERE source_entry=%s ORDER BY importance DESC", (eid,))
            e["events"] = [] if e["derivedStale"] else [db.event_to_dict(r) for r in cur.fetchall()]
            _check_period_display(cur, [e])
            return e


class EntryPatch(BaseModel):
    polished: str
    contentVersion: int | None = None


@app.patch("/api/entries/{eid}", dependencies=[Depends(auth.require_login)])
def patch_entry(eid: int, body: EntryPatch):
    """正文纠错:只改 polished,raw 原口述保留;递增版本并标记关联长期记忆待复核,向量同步重建。"""
    text = body.polished.strip()
    if not text:
        raise HTTPException(status_code=400, detail="正文不能为空")
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE entries SET polished=%s,derived_stale=TRUE,content_version=COALESCE(content_version,1)+1"
                " WHERE id=%s AND COALESCE(content_version,1)=COALESCE(%s,content_version,1) RETURNING id",
                (text, eid, body.contentVersion))
            if not cur.fetchone():
                cur.execute("SELECT 1 FROM entries WHERE id=%s", (eid,))
                if cur.fetchone():
                    raise HTTPException(status_code=409, detail="这篇日志已有更新，请重新打开并核对草稿。")
                raise HTTPException(status_code=404, detail="日志不存在")
            cur.execute("UPDATE archive SET review_needed=TRUE WHERE %s = ANY(source_entries)", (eid,))
        conn.commit()
        if db.vector_ok():
            try:
                with conn.cursor() as cur:
                    cur.execute("DELETE FROM embeddings WHERE source_type='entry' AND source_id=%s", (eid,))
                conn.commit()
                vec = llm.embed_texts([llm.embedding_text(text, 1500)])[0]
                store_embedding(conn, "entry", eid, llm.history_excerpt(text, 2000), vec)
                conn.commit()
            except Exception:
                conn.rollback()  # 只回滚向量部分
    return {"ok": True}


@app.post("/api/entries/{eid}/reprocess", dependencies=[Depends(auth.require_login)])
def reprocess_entry(eid: int, tasks: BackgroundTasks):
    """按修订后的正文重新生成同一篇日志的复盘、建议、引用、待审记忆和事件，保留口述原文。"""
    with db.db() as conn:
        _touch_worker_lease(conn, BOOT_ID, stopped=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            _reap_stale_jobs(cur)
            cur.execute("SELECT id, date, mode, raw, polished, content_version FROM entries WHERE id=%s", (eid,))
            entry = cur.fetchone()
            if not entry:
                raise HTTPException(status_code=404, detail="日志不存在")
            expected_ver = int(entry.get("content_version") or 1)
            cur.execute(
                "SELECT id FROM jobs WHERE target_entry_id=%s AND expected_version=%s AND status IN ('queued','running') LIMIT 1",
                (eid, expected_ver),
            )
            existing = cur.fetchone()
            if existing:
                return {"jobId": existing["id"]}
            jid = uuid.uuid4().hex
            cur.execute(
                "INSERT INTO jobs(id,status,raw,mode,date,target_entry_id,expected_version,worker_id)"
                " VALUES(%s,'queued',%s,%s,%s,%s,%s,%s)",
                (jid, entry["raw"] or "", entry["mode"] or "", entry["date"] or dates.today(),
                 eid, expected_ver, BOOT_ID),
            )
    tasks.add_task(_run_reprocess, jid, eid, expected_ver, 0)
    return {"jobId": jid}


@app.delete("/api/entries/{eid}", dependencies=[Depends(auth.require_login)])
def delete_entry(eid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM entries WHERE id=%s", (eid,))
            if db.vector_ok():
                cur.execute("DELETE FROM embeddings WHERE source_type='entry' AND source_id=%s", (eid,))
    return {"ok": True}


# ---------- pending memories ----------

def _text_bigrams(text):
    cleaned = re.sub(r"\s+", "", (text or "").lower())
    if not cleaned:
        return set()
    if len(cleaned) == 1:
        return {cleaned}
    return {cleaned[i:i + 2] for i in range(len(cleaned) - 1)}


def _similar_archive_for(pending_text, active_items, limit=2):
    p_bg = _text_bigrams(pending_text)
    if not p_bg:
        return []
    scored = []
    for item in active_items:
        a_bg = _text_bigrams(item.get("text") or "")
        if not a_bg:
            continue
        inter = len(p_bg & a_bg)
        if not inter:
            continue
        jaccard = inter / len(p_bg | a_bg)
        overlap = inter / min(len(p_bg), len(a_bg))
        score = max(jaccard, overlap * 0.85)
        if score >= 0.28:
            scored.append((score, {
                "id": item["id"],
                "section": item["section"],
                "text": item["text"],
                "lastVerified": item.get("lastVerified") or "",
                "sourcesCount": len(item.get("sources") or []),
            }))
    scored.sort(key=lambda x: -x[0])
    return [s for _, s in scored[:limit]]


@app.get("/api/pending", dependencies=[Depends(auth.require_login)])
def list_pending():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM pending_memories WHERE status='pending' ORDER BY id DESC")
            pending = [db.pending_to_dict(r) for r in cur.fetchall()]
        active_archive = [it for it in db.archive_sections(conn)["items"] if it["status"] == "active"]
    for p in pending:
        p["similarArchive"] = _similar_archive_for(p["text"], active_archive)
    return pending


class ConfirmBody(BaseModel):
    cat: str
    text: str | None = None
    merge_archive_id: int | None = None


@app.post("/api/pending/{pid}/confirm", dependencies=[Depends(auth.require_login)])
def confirm_pending(pid: int, body: ConfirmBody):
    if body.cat not in config.SECTIONS:
        raise HTTPException(status_code=400, detail="归类不合法")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM pending_memories WHERE id=%s AND status='pending' FOR UPDATE", (pid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="待审核记忆不存在")
            row = dict(row)
            if body.text is not None:
                if not body.text.strip():
                    raise HTTPException(status_code=400, detail="记忆内容不能为空")
                row['text'] = body.text.strip()
            if row['src_entry']:
                cur.execute("SELECT derived_stale FROM entries WHERE id=%s", (row['src_entry'],))
                source = cur.fetchone()
                if source and source['derived_stale'] and body.text is None:
                    raise HTTPException(status_code=409, detail="来源正文已修改，请核对并提交记忆文字")
            today = dates.today()
            existing = None
            rebuild_vec = False
            if body.merge_archive_id is not None:
                cur.execute("SELECT * FROM archive WHERE id=%s AND status='active' FOR UPDATE",
                            (body.merge_archive_id,))
                target = cur.fetchone()
                if not target:
                    raise HTTPException(status_code=404, detail="要合并的已有记忆不存在或已停用")
                srcs = list(target["source_entries"] or [])
                if row["src_entry"] and row["src_entry"] not in srcs:
                    srcs.append(row["src_entry"])
                if (target["text"] != row["text"] or target["section"] != body.cat
                        or srcs != list(target["source_entries"] or [])):
                    db.save_archive_revision(cur, target)
                cur.execute(
                    "UPDATE archive SET section=%s, text=%s, source_entries=%s, last_verified=%s,"
                    " status='active', review_needed=FALSE,"
                    " updated=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                    " WHERE id=%s",
                    (body.cat, row["text"], srcs, today, target["id"]),
                )
                aid = target["id"]
                rebuild_vec = True
            else:
                cur.execute("SELECT * FROM archive WHERE section=%s AND text=%s FOR UPDATE",
                            (body.cat, row["text"]))
                existing = cur.fetchone()
                # Semantic similarity cannot prove equivalence (especially negation).
                # Only exact, same-section matches are merged automatically.
                if existing:
                    # 同一记忆再次被确认:累积证据链而不是跳过
                    srcs = list(existing["source_entries"] or [])
                    if row["src_entry"] and row["src_entry"] not in srcs:
                        srcs.append(row["src_entry"])
                    if srcs != list(existing["source_entries"] or []) or existing["status"] != "active":
                        db.save_archive_revision(cur, existing)
                    cur.execute("UPDATE archive SET source_entries=%s, last_verified=%s,status='active',review_needed=FALSE,"
                                " updated=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') WHERE id=%s",
                                (srcs, today, existing["id"]))
                    aid = existing["id"]
                else:
                    src = [row["src_entry"]] if row["src_entry"] else []
                    cur.execute(
                        "INSERT INTO archive(section,text,source_entries,confidence,last_verified)"
                        " VALUES(%s,%s,%s,%s,%s) RETURNING id",
                        (body.cat, row["text"], src, row["confidence"], today))
                    aid = cur.fetchone()["id"]
                    rebuild_vec = True
            cur.execute("UPDATE pending_memories SET status='archived', cat=%s,text=%s WHERE id=%s",
                        (body.cat, row['text'], pid))
        conn.commit()  # 核心数据(确认的记忆)先落库;向量只是索引,失败不应回滚事实
        if rebuild_vec and db.vector_ok():
            # 记忆也进向量库,供语义检索;独立事务,失败可接受
            try:
                vec = llm.embed_texts([row["text"][:1000]])[0]
                store_embedding(conn, "memory", aid, row["text"], vec)
                conn.commit()
            except Exception:
                conn.rollback()
    return {"ok": True}


@app.post("/api/pending/{pid}/skip", dependencies=[Depends(auth.require_login)])
def skip_pending(pid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("UPDATE pending_memories SET status='discarded' WHERE id=%s", (pid,))
    return {"ok": True}


# ---------- archive lifecycle ----------

class ArchiveStatusBody(BaseModel):
    status: str  # active | deprecated


@app.post("/api/archive/{aid}/status", dependencies=[Depends(auth.require_login)])
def set_archive_status(aid: int, body: ArchiveStatusBody):
    if body.status not in ("active", "deprecated"):
        raise HTTPException(status_code=400, detail="状态不合法")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM archive WHERE id=%s FOR UPDATE", (aid,))
            old = cur.fetchone()
            if not old:
                raise HTTPException(status_code=404, detail="记忆不存在")
            if old["status"] == body.status:
                return {"ok": True}
            db.save_archive_revision(cur, old)
            cur.execute("UPDATE archive SET status=%s,"
                        " updated=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                        " WHERE id=%s", (body.status, aid))
            if body.status == "deprecated" and db.vector_ok():
                cur.execute("DELETE FROM embeddings WHERE source_type='memory' AND source_id=%s", (aid,))
    return {"ok": True}


class ArchiveVerifyBody(BaseModel):
    text: str | None = None


@app.post("/api/archive/{aid}/verify", dependencies=[Depends(auth.require_login)])
def verify_archive_item(aid: int, body: ArchiveVerifyBody):
    today = dates.today()
    new_text = body.text.strip() if body.text is not None else None
    if body.text is not None and not new_text:
        raise HTTPException(status_code=400, detail="记忆内容不能为空")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM archive WHERE id=%s FOR UPDATE", (aid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="记忆不存在")
            final_text = new_text if new_text is not None else row["text"]
            if final_text != row["text"]:
                db.save_archive_revision(cur, row)
            cur.execute(
                "UPDATE archive SET text=%s, review_needed=FALSE, last_verified=%s,"
                " updated=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"
                " WHERE id=%s",
                (final_text, today, aid),
            )
        conn.commit()
        if new_text is not None and new_text != row["text"] and db.vector_ok():
            try:
                vec = llm.embed_texts([final_text[:1000]])[0]
                store_embedding(conn, "memory", aid, final_text, vec)
                conn.commit()
            except Exception:
                conn.rollback()
    return {"ok": True}


# ---------- events ----------

_CURRENT_EVENTS = "NOT EXISTS (SELECT 1 FROM entries WHERE id=events.source_entry AND derived_stale)"


@app.get("/api/events", dependencies=[Depends(auth.require_login)])
def list_events():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(f"SELECT * FROM events WHERE {_CURRENT_EVENTS} ORDER BY date DESC, importance DESC LIMIT 500")
            return [db.event_to_dict(r) for r in cur.fetchall()]


@app.delete("/api/events/{eid}", dependencies=[Depends(auth.require_login)])
def delete_event(eid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM events WHERE id=%s", (eid,))
    return {"ok": True}


# ---------- goals ----------

_goal_vec_cache = {}


class GoalBody(BaseModel):
    title: str
    description: str = ""
    deadline: str = ""


class GoalPatch(BaseModel):
    title: str | None = None
    description: str | None = None
    status: str | None = None
    progress: int | None = None
    deadline: str | None = None


@app.get("/api/goals", dependencies=[Depends(auth.require_login)])
def list_goals():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM goals ORDER BY status='active' DESC, id DESC")
            goals = [db.goal_to_dict(r) for r in cur.fetchall()]
        # 停滞检测:每个活跃目标,检索最相关的 3 条日志,看最近一条距今几天
        today = datetime.now().date()
        for g in goals:
            g["daysIdle"] = None
            if g["status"] != "active" or not db.vector_ok():
                continue
            key = (g["id"], g["title"])
            if key not in _goal_vec_cache:
                try:
                    _goal_vec_cache[key] = llm.embed_texts([g["title"][:500]])[0]
                except llm.LLMError:
                    continue
            hits = search_related(conn, _goal_vec_cache[key], top_k=3)
            dates = []
            for h in hits:
                if h["source_type"] == "entry" and h["date"]:
                    try:
                        dates.append(datetime.strptime(h["date"][:10], "%Y-%m-%d").date())
                    except ValueError:
                        pass
            if dates:
                g["daysIdle"] = (today - max(dates)).days
    return goals


@app.post("/api/goals", dependencies=[Depends(auth.require_login)])
def add_goal(body: GoalBody):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("INSERT INTO goals(title,description,deadline) VALUES(%s,%s,%s) RETURNING *",
                        (body.title.strip(), body.description, body.deadline))
            return db.goal_to_dict(cur.fetchone())


@app.patch("/api/goals/{gid}", dependencies=[Depends(auth.require_login)])
def patch_goal(gid: int, body: GoalPatch):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM goals WHERE id=%s", (gid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="目标不存在")
            vals = {k: getattr(body, k) if getattr(body, k) is not None else row[k]
                    for k in ("title", "description", "status", "progress", "deadline")}
            if vals["status"] not in ("active", "paused", "done", "abandoned"):
                raise HTTPException(status_code=400, detail="状态不合法")
            cur.execute("UPDATE goals SET title=%s,description=%s,status=%s,progress=%s,deadline=%s"
                        " WHERE id=%s RETURNING *",
                        (vals["title"], vals["description"], vals["status"],
                         vals["progress"], vals["deadline"], gid))
            return db.goal_to_dict(cur.fetchone())


@app.delete("/api/goals/{gid}", dependencies=[Depends(auth.require_login)])
def delete_goal(gid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM goals WHERE id=%s", (gid,))
    return {"ok": True}


# ---------- todos ----------

class TodoBody(BaseModel):
    text: str
    due: str = ""
    src_entry: int | None = None


class TodoPatch(BaseModel):
    text: str | None = None
    due: str | None = None
    done: bool | None = None


@app.get("/api/todos", dependencies=[Depends(auth.require_login)])
def list_todos():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM todos ORDER BY done, id")
            return [db.todo_to_dict(r) for r in cur.fetchall()]


@app.post("/api/todos", dependencies=[Depends(auth.require_login)])
def add_todo(body: TodoBody):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("INSERT INTO todos(text,due,src_entry) VALUES(%s,%s,%s) RETURNING *",
                        (body.text.strip(), body.due, body.src_entry))
            return db.todo_to_dict(cur.fetchone())


@app.patch("/api/todos/{tid}", dependencies=[Depends(auth.require_login)])
def patch_todo(tid: int, body: TodoPatch):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM todos WHERE id=%s", (tid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="待办不存在")
            text = body.text if body.text is not None else row["text"]
            due = body.due if body.due is not None else row["due"]
            done = (1 if body.done else 0) if body.done is not None else row["done"]
            cur.execute("UPDATE todos SET text=%s,due=%s,done=%s WHERE id=%s RETURNING *",
                        (text, due, done, tid))
            return db.todo_to_dict(cur.fetchone())


@app.delete("/api/todos/{tid}", dependencies=[Depends(auth.require_login)])
def delete_todo(tid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM todos WHERE id=%s", (tid,))
    return {"ok": True}


# ---------- profile ----------

def _build_profile(conn):
    prof = db.archive_sections(conn)
    all_srcs = list({int(sid) for item in prof["items"] for sid in (item.get("sources") or []) if sid is not None})
    by_id = {}
    if all_srcs:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id, date, polished, raw, summary, derived_stale FROM entries WHERE id = ANY(%s)", (all_srcs,))
            by_id = {r["id"]: r for r in cur.fetchall()}
    for item in prof["items"]:
        srcs = item.get("sources") or []
        item["evidence"] = [
            {"id": sid, "date": by_id[sid]["date"],
             "title": ((by_id[sid]["polished"] or by_id[sid]["raw"] or _current_summary(by_id[sid]))
                       .strip().split("\n")[0][:50])}
            for sid in srcs if sid in by_id]
    return prof


@app.get("/api/profile", dependencies=[Depends(auth.require_login)])
def get_profile():
    with db.db() as conn:
        return _build_profile(conn)


@app.get("/api/bootstrap", dependencies=[Depends(auth.require_login)])
def get_bootstrap(response: Response, limit: int = 60, month: str = "", previous_revisit: int = 0):
    """一次连接打包首屏所需全部数据，将启动阶段的多次网络往返合并为 1 次。"""
    response.headers["Cache-Control"] = "private, no-store"
    limit = max(1, min(500, limit))
    today = dates.today()
    target_month = _valid_month(month.strip()) if month else today[:7]
    if not target_month:
        target_month = today[:7]
    prefix = target_month + "-%"

    with db.db() as conn:
        profile = _build_profile(conn)
        entries = _entries_with_events(conn, limit=limit, offset=0)
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            _reap_stale_jobs(cur)
            cur.execute(
                "SELECT id,status,stage,error,raw,mode,date,target_entry_id,created_at FROM jobs"
                " WHERE status IN ('queued','running','failed') ORDER BY created_at DESC"
            )
            jobs = [dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM pending_memories WHERE status='pending' ORDER BY id DESC")
            pending = [db.pending_to_dict(r) for r in cur.fetchall()]
            cur.execute(f"SELECT * FROM events WHERE {_CURRENT_EVENTS} ORDER BY date DESC, importance DESC LIMIT 500")
            events = [db.event_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT date, mood, updated_at FROM daily_moods ORDER BY date DESC")
            mood_items = [db.mood_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT date, COUNT(*) AS cnt FROM entries WHERE date LIKE %s GROUP BY date ORDER BY date", (prefix,))
            entry_counts = {r["date"]: int(r["cnt"]) for r in cur.fetchall()}
            cur.execute(
                "SELECT t.id, t.title, t.created_at, t.updated_at,"
                " (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS msg_count"
                " FROM chat_threads t ORDER BY t.updated_at DESC, t.id DESC LIMIT 50"
            )
            chats = [
                {
                    "id": int(r["id"]),
                    "title": r["title"],
                    "createdAt": r["created_at"],
                    "updatedAt": r["updated_at"],
                    "messageCount": int(r["msg_count"] or 0),
                }
                for r in cur.fetchall()
            ]
            cur.execute("SELECT id, date, content, merged_entry_id, created_at FROM quick_notes ORDER BY id DESC LIMIT 60")
            quick_notes = [db.quick_note_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT id, entry_id, entry_date, quote, note, created_at FROM highlights ORDER BY id DESC LIMIT 100")
            highlights = [db.highlight_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM future_letters ORDER BY open_date ASC, id DESC LIMIT 50")
            future_letters = [db.future_letter_to_dict(r, today=today) for r in cur.fetchall()]
            cur.execute("SELECT * FROM life_chapters ORDER BY start_date ASC, id ASC")
            chapters = [db.chapter_to_dict(r) for r in cur.fetchall()]
        parallel_moments = insights.build_parallel_moments(conn)
        almanac = insights.build_almanac_payload(
            conn,
            prefetched={
                "mood_items": mood_items,
                "chapters": chapters,
                "highlights": highlights,
            },
        )
        with conn.cursor() as cur:
            cur.execute(
                """SELECT id, date, LEFT(BTRIM(polished), 800),
                          CASE WHEN NOT COALESCE(derived_stale, FALSE) THEN summary END
                   FROM entries
                   WHERE date < %s AND date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                     AND COALESCE(mode, '') NOT IN ('/周总结','/月总结','/查看画像')
                     AND NULLIF(BTRIM(polished), '') IS NOT NULL
                   ORDER BY (FALSE AND id = %s), (RIGHT(date, 5) = %s) DESC,
                            (id = %s), RANDOM()
                   LIMIT 1""",
                (today, previous_revisit, today[-5:], previous_revisit),
            )
            rev_row = cur.fetchone()
        abstinence = _abstinence_summary(conn)

    active_archive = [it for it in profile["items"] if it["status"] == "active"]
    for p in pending:
        p["similarArchive"] = _similar_archive_for(p["text"], active_archive)
    moods_by_date = {m["date"]: m["mood"] for m in mood_items}
    cal_moods = {d: m for d, m in moods_by_date.items() if d.startswith(target_month + "-")}
    revisit = None
    if rev_row is not None:
        revisit = {
            "id": rev_row[0],
            "date": rev_row[1],
            "excerpt": rev_row[2],
            "summary": rev_row[3] or "",
            "anniversary": rev_row[1][-5:] == today[-5:],
        }
    return {
        "profile": profile,
        "entries": entries,
        "hasMoreEntries": len(entries) >= limit,
        "pending": pending,
        "events": events,
        "moods": {"items": mood_items, "byDate": moods_by_date},
        "calendar": {
            "month": target_month,
            "entryDates": sorted(entry_counts.keys()),
            "entryCounts": entry_counts,
            "moods": cal_moods,
        },
        "abstinence": abstinence,
        "quickNotes": quick_notes,
        "highlights": highlights,
        "futureLetters": future_letters,
        "chapters": chapters,
        "parallelMoments": parallel_moments,
        "almanac": almanac,
        "jobs": jobs,
        "chats": chats,
        "revisit": revisit,
    }


class ProfileBody(BaseModel):
    text: str  # "## 节名" 格式的整段文本,服务端解析


@app.put("/api/profile", dependencies=[Depends(auth.require_login)])
def put_profile(body: ProfileBody):
    if any('## ' + section not in body.text for section in config.SECTIONS):
        raise HTTPException(status_code=400, detail="请保留全部六个节标题，避免误清空档案")
    sections = parser.parse_profile_textarea(body.text)
    now = datetime.now(dates.SHANGHAI).strftime("%Y-%m-%d %H:%M")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM archive FOR UPDATE")
            previous = list(cur.fetchall())
            kept = set()
            aids = []
            for sec, items in sections.items():
                for item in dict.fromkeys(items):
                    old = next((r for r in previous if r['section'] == sec and r['text'] == item), None)
                    if old:
                        kept.add(old['id'])
                        if old["status"] != "active":
                            db.save_archive_revision(cur, old)
                            cur.execute("UPDATE archive SET status='active',updated=%s WHERE id=%s", (now, old['id']))
                        continue
                    cur.execute("INSERT INTO archive(section,text,updated) VALUES(%s,%s,%s) RETURNING id",
                                (sec, item, now))
                    aids.append((cur.fetchone()["id"], item))
            for old in previous:
                if old['id'] not in kept and old['status'] == 'active':
                    db.save_archive_revision(cur, old)
                    cur.execute("UPDATE archive SET status='deprecated',updated=%s WHERE id=%s", (now, old['id']))
                    if db.vector_ok():
                        cur.execute("DELETE FROM embeddings WHERE source_type='memory' AND source_id=%s", (old['id'],))
        conn.commit()  # 档案本体先落库;向量重建失败不回滚档案
        if db.vector_ok():
            for aid, item in aids:
                try:
                    vec = llm.embed_texts([item[:1000]])[0]
                    store_embedding(conn, "memory", aid, item, vec)
                    conn.commit()
                except Exception:
                    conn.rollback()
    return {"ok": True}


# ---------- moods & calendar ----------

class MoodBody(BaseModel):
    mood: str | None = None


@app.get("/api/moods", dependencies=[Depends(auth.require_login)])
def list_moods(month: str = ""):
    if month:
        month = _valid_month(month.strip())
        if not month:
            raise HTTPException(status_code=400, detail="月份须为 YYYY-MM")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            if month:
                cur.execute("SELECT date, mood, updated_at FROM daily_moods WHERE date LIKE %s ORDER BY date DESC",
                            (month + "-%",))
            else:
                cur.execute("SELECT date, mood, updated_at FROM daily_moods ORDER BY date DESC")
            items = [db.mood_to_dict(r) for r in cur.fetchall()]
    return {"items": items, "byDate": {m["date"]: m["mood"] for m in items}}


@app.put("/api/moods/{date_str}", dependencies=[Depends(auth.require_login)])
def set_mood(date_str: str, body: MoodBody):
    valid = dates.valid_date(date_str)
    if not valid:
        raise HTTPException(status_code=400, detail="日期须为 YYYY-MM-DD")
    mood = (body.mood or "").strip()
    if not mood:
        with db.db() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM daily_moods WHERE date=%s", (valid,))
        return {"ok": True, "date": valid, "mood": None}
    if mood not in config.MOOD_LABELS:
        raise HTTPException(status_code=400, detail="不支持的心情选项")
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO daily_moods(date, mood, updated_at)"
                " VALUES(%s, %s, to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS'))"
                " ON CONFLICT (date) DO UPDATE SET mood=EXCLUDED.mood, updated_at=EXCLUDED.updated_at",
                (valid, mood),
            )
    return {"ok": True, "date": valid, "mood": mood}


@app.delete("/api/moods/{date_str}", dependencies=[Depends(auth.require_login)])
def clear_mood(date_str: str):
    valid = dates.valid_date(date_str)
    if not valid:
        raise HTTPException(status_code=400, detail="日期须为 YYYY-MM-DD")
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM daily_moods WHERE date=%s", (valid,))
    return {"ok": True, "date": valid, "mood": None}


@app.get("/api/calendar", dependencies=[Depends(auth.require_login)])
def get_calendar(month: str = ""):
    target = _valid_month(month.strip()) if month else dates.today()[:7]
    if not target:
        raise HTTPException(status_code=400, detail="月份须为 YYYY-MM")
    prefix = target + "-%"
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT date, COUNT(*) FROM entries WHERE date LIKE %s GROUP BY date ORDER BY date",
                        (prefix,))
            entry_counts = {r[0]: int(r[1]) for r in cur.fetchall()}
            cur.execute("SELECT date, mood FROM daily_moods WHERE date LIKE %s ORDER BY date",
                        (prefix,))
            moods = {r[0]: r[1] for r in cur.fetchall()}
    return {"month": target, "entryDates": sorted(entry_counts.keys()), "entryCounts": entry_counts, "moods": moods}


# ---------- abstinence (戒色天数记录，默认不主动发给 AI) ----------

class AbstinenceStartBody(BaseModel):
    startDate: str = ""


class AbstinenceResetBody(BaseModel):
    date: str = ""
    note: str = ""


def _days_between(start_str, end_str):
    try:
        d1 = datetime.strptime(str(start_str)[:10], "%Y-%m-%d").date()
        d2 = datetime.strptime(str(end_str)[:10], "%Y-%m-%d").date()
        return max(0, (d2 - d1).days)
    except ValueError:
        return 0


def _abstinence_summary(conn):
    today = dates.today()
    with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
        cur.execute("SELECT * FROM abstinences ORDER BY active DESC, end_date DESC, id DESC")
        rows = [db.abstinence_to_dict(r) for r in cur.fetchall()]
    active_row = next((r for r in rows if r["active"]), None)
    history = [r for r in rows if not r["active"]]
    current_days = _days_between(active_row["startDate"], today) if active_row else 0
    if active_row:
        active_row = {**active_row, "days": current_days}
    best_days = max([current_days] + [h["days"] for h in history]) if (active_row or history) else 0
    return {
        "active": active_row,
        "currentDays": current_days,
        "bestDays": best_days,
        "totalRelapses": len(history),
        "history": history,
        "today": today,
    }


@app.get("/api/abstinence", dependencies=[Depends(auth.require_login)])
def get_abstinence():
    with db.db() as conn:
        return _abstinence_summary(conn)


@app.put("/api/abstinence/start", dependencies=[Depends(auth.require_login)])
def set_abstinence_start(body: AbstinenceStartBody):
    today = dates.today()
    raw_date = (body.startDate or "").strip()
    start_date = dates.valid_date(raw_date) if raw_date else today
    if not start_date:
        raise HTTPException(status_code=400, detail="起始日期须为 YYYY-MM-DD")
    if start_date > today:
        raise HTTPException(status_code=400, detail="起始日期不能晚于今天")
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id FROM abstinences WHERE active=1 ORDER BY id DESC LIMIT 1")
            existing = cur.fetchone()
            if existing:
                cur.execute("UPDATE abstinences SET start_date=%s WHERE id=%s", (start_date, existing["id"]))
            else:
                cur.execute(
                    "INSERT INTO abstinences(start_date, end_date, days, note, active) VALUES(%s, '', 0, '', 1)",
                    (start_date,),
                )
        return _abstinence_summary(conn)


@app.post("/api/abstinence/reset", dependencies=[Depends(auth.require_login)])
def reset_abstinence(body: AbstinenceResetBody):
    today = dates.today()
    raw_date = (body.date or "").strip()
    reset_date = dates.valid_date(raw_date) if raw_date else today
    if not reset_date:
        raise HTTPException(status_code=400, detail="日期须为 YYYY-MM-DD")
    if reset_date > today:
        raise HTTPException(status_code=400, detail="日期不能晚于今天")
    note = (body.note or "").strip()[:300]
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id, start_date FROM abstinences WHERE active=1 ORDER BY id DESC LIMIT 1")
            existing = cur.fetchone()
            if existing:
                if reset_date < existing["start_date"]:
                    raise HTTPException(status_code=400, detail="重新计时日期不能早于本轮起始日期")
                elapsed = _days_between(existing["start_date"], reset_date)
                cur.execute(
                    "UPDATE abstinences SET active=0, end_date=%s, days=%s, note=%s WHERE id=%s",
                    (reset_date, elapsed, note, existing["id"]),
                )
            cur.execute(
                "INSERT INTO abstinences(start_date, end_date, days, note, active) VALUES(%s, '', 0, '', 1)",
                (reset_date,),
            )
        return _abstinence_summary(conn)


@app.delete("/api/abstinence/{aid}", dependencies=[Depends(auth.require_login)])
def delete_abstinence(aid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM abstinences WHERE id=%s", (aid,))
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="记录不存在")
        return _abstinence_summary(conn)


# ---------- ask my journals ----------

class AskBody(BaseModel):
    question: str
    start: str = ""
    end: str = ""
    followup: dict | None = None
    history: list[dict] | None = None
    thread_id: int | None = None
    save_thread: bool = False
    deep: bool = True


class ChatThreadCreateBody(BaseModel):
    title: str = ""


def _chat_title_from_text(text):
    t = re.sub(r"\s+", " ", (text or "").strip())
    if not t:
        return "新对话"
    return (t[:24] + "…") if len(t) > 24 else t


def _load_thread_history(cur, thread_id):
    cur.execute(
        "SELECT role, content, meta_json FROM chat_messages"
        " WHERE thread_id=%s ORDER BY id DESC LIMIT 16",
        (thread_id,),
    )
    rows = list(reversed(cur.fetchall()))
    out = []
    for r in rows:
        item = {"role": r["role"], "content": r["content"]}
        if r["role"] == "assistant" and r.get("meta_json"):
            try:
                meta = json.loads(r["meta_json"])
                item["sourceIds"] = [s["id"] for s in (meta.get("sources") or []) if isinstance(s, dict) and "id" in s]
            except Exception:
                pass
        out.append(item)
    return out


@app.get("/api/chats", dependencies=[Depends(auth.require_login)])
def list_chat_threads():
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(
                "SELECT t.id, t.title, t.created_at, t.updated_at,"
                " (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS msg_count"
                " FROM chat_threads t"
                " ORDER BY t.updated_at DESC, t.id DESC"
                " LIMIT 50"
            )
            rows = cur.fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "title": r["title"],
                    "createdAt": r["created_at"],
                    "updatedAt": r["updated_at"],
                    "messageCount": int(r["msg_count"] or 0),
                }
                for r in rows
            ]


@app.post("/api/chats", dependencies=[Depends(auth.require_login)])
def create_chat_thread(body: ChatThreadCreateBody):
    title = _chat_title_from_text(body.title)
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(
                "INSERT INTO chat_threads(title) VALUES(%s) RETURNING id, title, created_at, updated_at",
                (title,),
            )
            r = cur.fetchone()
            return {
                "id": int(r["id"]),
                "title": r["title"],
                "createdAt": r["created_at"],
                "updatedAt": r["updated_at"],
                "messageCount": 0,
            }


@app.get("/api/chats/{tid}", dependencies=[Depends(auth.require_login)])
def get_chat_thread(tid: int):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(
                "SELECT id, title, created_at, updated_at FROM chat_threads WHERE id=%s",
                (tid,),
            )
            t = cur.fetchone()
            if not t:
                raise HTTPException(status_code=404, detail="对话不存在")
            cur.execute(
                "SELECT id, role, content, meta_json, created_at FROM chat_messages"
                " WHERE thread_id=%s ORDER BY id ASC",
                (tid,),
            )
            msgs = []
            for m in cur.fetchall():
                try:
                    meta = json.loads(m["meta_json"] or "{}")
                except Exception:
                    meta = {}
                msgs.append({
                    "id": int(m["id"]),
                    "role": m["role"],
                    "content": m["content"],
                    "meta": meta,
                    "createdAt": m["created_at"],
                })
            return {
                "id": int(t["id"]),
                "title": t["title"],
                "createdAt": t["created_at"],
                "updatedAt": t["updated_at"],
                "messages": msgs,
            }


@app.delete("/api/chats/{tid}", dependencies=[Depends(auth.require_login)])
def delete_chat_thread(tid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM chat_threads WHERE id=%s", (tid,))
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="对话不存在")
    return {"ok": True}


_ASK_STOP_CHARS = set("我你他她它的是了在有和与就都也很这那什么哪怎么为什么吗呢吧啊请总结回顾最近月周天年")


def _ask_keywords(question):
    words = [w.lower() for w in re.findall(r"[A-Za-z0-9_]+", question) if len(w) >= 2]
    cjk_runs = re.findall(r"[\u4e00-\u9fff]+", question)
    tokens = list(words)
    for run in cjk_runs:
        cleaned = "".join(ch for ch in run if ch not in _ASK_STOP_CHARS)
        src = cleaned or run
        if len(src) <= 2:
            if src:
                tokens.append(src)
            continue
        for i in range(len(src) - 1):
            tokens.append(src[i:i + 2])
    return list(dict.fromkeys(tokens))


def _ask_explicit_date_matchers(question):
    exact_dates = set(re.findall(r"\b\d{4}-\d{2}-\d{2}\b", question))
    month_days = set()
    for m, d in re.findall(r"(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]", question):
        if 1 <= int(m) <= 12 and 1 <= int(d) <= 31:
            month_days.add("-%02d-%02d" % (int(m), int(d)))
    year_months = set()
    for y, m in re.findall(r"(\d{4})\s*[年-]\s*(\d{1,2})\s*月?", question):
        if 1 <= int(m) <= 12:
            year_months.add("%s-%02d-" % (y, int(m)))
    months_only = set()
    for m in re.findall(r"(?<!\d)(\d{1,2})\s*月(?!\s*\d)", question):
        if 1 <= int(m) <= 12:
            months_only.add("-%02d-" % int(m))
    return exact_dates, month_days, year_months, months_only


def _date_matches_question(date_str, matchers):
    if not date_str:
        return False
    exact_dates, month_days, year_months, months_only = matchers
    if date_str in exact_dates:
        return True
    if any(date_str.endswith(md) for md in month_days):
        return True
    if any(date_str.startswith(ym) for ym in year_months):
        return True
    if any(mo in date_str for mo in months_only):
        return True
    return False


def _is_advice_question(question):
    return bool(re.search(r"怎么办|咋办|建议|如何|怎么(?:做|选|办|安排|调整|应对|改善|解决)|要不要|该不该|纠结|规划|帮我想|有什么办法", question))


def _is_narrow_history_lookup(question):
    return bool(re.search(r"写了什么|记了什么|记录了什么|哪天|哪几天|什么时候|有没有写|查一下|查证|有哪些(?:日记|日志|记录)", question))


def _current_summary(row):
    return "" if row.get("derived_stale") else (row.get("summary") or "")


def _select_ask_entries(conn, rows, question, mood_by_date=None, priority_ids=None, max_entries=24, max_chars=40000):
    if not rows:
        return []
    mood_by_date = mood_by_date or {}
    priority_ids = set(priority_ids or [])
    matched_moods = {m for m in config.MOOD_LABELS if m in question}
    asks_about_mood = bool(matched_moods) or any(w in question for w in ("心情", "情绪", "状态", "感受"))
    date_matchers = _ask_explicit_date_matchers(question)
    prepared = []
    for r in rows:
        text = (r["polished"] or r["raw"] or "").strip()
        summary = _current_summary(r)
        first_line = (text or summary).strip().split("\n")[0]
        title = re.sub(r"^#{1,6}\s+", "", first_line).strip()[:60] or "(无标题)"
        sum_line = re.sub(r"\s+", " ", summary.strip())[:100]
        prepared.append({
            "id": int(r["id"]),
            "date": r["date"] or "",
            "title": title,
            "summary": sum_line,
            "text": text,
            "dateMatch": _date_matches_question(r["date"] or "", date_matchers),
        })
    if len(prepared) <= max_entries and sum(len(e["text"]) for e in prepared) <= max_chars:
        return sorted(prepared, key=lambda e: (e["date"], e["id"]))

    sem_scores = {}
    if db.vector_ok() and config.ZHIPU_API_KEY:
        try:
            q_vec = llm.embed_texts([question[:1000]])[0]
            id_set = [e["id"] for e in prepared]
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT source_id, (embedding <=> %s::vector) AS dist"
                    " FROM embeddings WHERE source_type='entry' AND source_id = ANY(%s)"
                    " ORDER BY dist LIMIT 50",
                    (_vec_literal(q_vec), id_set),
                )
                for sid, dist in cur.fetchall():
                    sem_scores[int(sid)] = max(0.0, 1.0 - float(dist))
        except Exception:
            sem_scores = {}

    kws = _ask_keywords(question)
    scored = []
    for idx, e in enumerate(prepared):
        low = e["text"].lower()
        kw_hits = sum(1 for k in kws if k in low)
        kw_score = kw_hits / max(1, len(kws)) if kws else 0.0
        s_score = sem_scores.get(e["id"], 0.0)
        recency = 1.0 - (idx / max(1, len(prepared)))
        day_mood = mood_by_date.get(e["date"], "")
        mood_boost = 0.0
        if day_mood and day_mood in matched_moods:
            mood_boost = 0.45
        elif asks_about_mood and day_mood:
            mood_boost = 0.20
        date_boost = 0.50 if e["dateMatch"] else 0.0
        prio_boost = 0.60 if e["id"] in priority_ids else 0.0
        total_score = 0.55 * s_score + 0.35 * kw_score + 0.10 * recency + mood_boost + date_boost + prio_boost
        scored.append((total_score, idx, e))

    # Priority: follow-up source IDs -> explicit date matches -> explicit mood matches -> top relevance -> evenly spaced coverage.
    chosen_ids = set()
    chosen = []
    total_chars = 0

    def _try_add(entry):
        nonlocal total_chars
        if entry["id"] in chosen_ids or len(chosen) >= max_entries:
            return False
        cost = min(len(entry["text"]), 1800)
        if chosen and total_chars + cost > max_chars:
            return False
        chosen_ids.add(entry["id"])
        chosen.append(entry)
        total_chars += cost
        return True

    if priority_ids:
        for _, _, entry in sorted(scored, key=lambda x: (-x[0], x[1])):
            if entry["id"] in priority_ids:
                _try_add(entry)
    for _, _, entry in sorted(scored, key=lambda x: (-x[0], x[1])):
        if entry["dateMatch"]:
            _try_add(entry)
    if matched_moods:
        for _, _, entry in sorted(scored, key=lambda x: (-x[0], x[1])):
            if mood_by_date.get(entry["date"]) in matched_moods:
                _try_add(entry)
    # 始终常驻最近 5 篇日记，让 AI 始终了解用户近况
    for entry in prepared[:5]:
        _try_add(entry)
    scored_sorted = sorted(scored, key=lambda x: (-x[0], x[1]))
    for _, _, entry in scored_sorted[:16]:
        _try_add(entry)
    if len(prepared) > len(chosen):
        step = max(1, len(prepared) // 8)
        for i in range(0, len(prepared), step):
            _try_add(prepared[i])
        _try_add(prepared[-1])
    for _, _, entry in scored_sorted:
        if len(chosen) >= max_entries:
            break
        _try_add(entry)

    return sorted(chosen, key=lambda e: (e["date"], e["id"]))


def _sanitize_followup(raw_followup):
    if not isinstance(raw_followup, dict):
        return None
    pq = str(raw_followup.get("question") or "").strip()[:300]
    pa = str(raw_followup.get("answer") or "").strip()[:1200]
    raw_ids = raw_followup.get("sourceIds") or raw_followup.get("source_ids") or []
    sids = []
    if isinstance(raw_ids, list):
        for x in raw_ids[:10]:
            try:
                if not isinstance(x, bool):
                    sids.append(int(x))
            except (TypeError, ValueError):
                pass
    if not (pq or pa or sids):
        return None
    return {"question": pq, "answer": pa, "sourceIds": list(dict.fromkeys(sids))}


def _sanitize_ask_history(raw_history):
    if not isinstance(raw_history, list):
        return [], []
    turns = []
    source_ids = []
    for item in raw_history[-16:]:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        if role not in ("user", "assistant"):
            continue
        limit = 600 if role == "user" else 1200
        content = str(item.get("content") or "").strip()[:limit]
        raw_ids = item.get("sourceIds") or item.get("source_ids") or []
        turn_ids = []
        if isinstance(raw_ids, list):
            for x in raw_ids[:10]:
                try:
                    if not isinstance(x, bool):
                        turn_ids.append(int(x))
                except (TypeError, ValueError):
                    pass
        source_ids.extend(turn_ids)
        if content:
            turns.append({"role": role, "content": content, "sourceIds": turn_ids})
    return turns, list(dict.fromkeys(source_ids))[-16:]


def _entry_essence(row, limit=88):
    """为未展开全文的历史日志提取高密度一句话精华，兼顾 AI 已提炼摘要与极速导入原文。"""
    raw_text = (row.get("polished") or row.get("raw") or "").strip()
    first_line = raw_text.split("\n")[0].strip() if raw_text else ""
    title = re.sub(r"^#{1,6}\s+", "", first_line).strip()[:36]
    summary = re.sub(r"\s+", " ", _current_summary(row).strip())
    takeaway = "" if row.get("derived_stale") else re.sub(r"\s+", " ", (row.get("takeaway") or "").strip())
    parts = []
    if title:
        parts.append(title)
    if summary and summary != title:
        parts.append(summary)
    if takeaway and takeaway not in summary and takeaway != title:
        parts.append("要点：" + takeaway)
    if not parts:
        body = re.sub(r"\s+", " ", raw_text)
        parts.append(body[:limit] or "(无正文)")
    elif len(parts) == 1 and len(parts[0]) < 24 and raw_text:
        body = re.sub(r"\s+", " ", raw_text[len(first_line):].strip())
        if body:
            parts.append(body)
    joined = "｜".join(parts)
    return (joined[:limit - 1] + "…") if len(joined) > limit else joined


def _prepare_ask(body: AskBody):
    question = (body.question or "").strip()
    if not question:
        raise HTTPException(status_code=400, detail="请输入想聊的内容")
    if len(question) > 1000:
        raise HTTPException(status_code=400, detail="内容过长，请精简到 1000 字以内")
    start = (body.start or "").strip()
    end = (body.end or "").strip()
    if start and not dates.valid_date(start):
        raise HTTPException(status_code=400, detail="起始日期须为 YYYY-MM-DD")
    if end and not dates.valid_date(end):
        raise HTTPException(status_code=400, detail="结束日期须为 YYYY-MM-DD")
    if start and end and start > end:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")
    followup = _sanitize_followup(body.followup)
    history, history_ids = _sanitize_ask_history(body.history)
    priority_ids = list(dict.fromkeys((followup["sourceIds"] if followup else []) + history_ids))

    with db.db() as conn:
        profile_sections = db.archive_sections(conn, for_prompt=True)["sections"]
        has_profile = any(profile_sections.values())
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            if not history and body.thread_id is not None:
                loaded_hist = _load_thread_history(cur, body.thread_id)
                if loaded_hist:
                    history, extra_ids = _sanitize_ask_history(loaded_hist)
                    priority_ids = list(dict.fromkeys(priority_ids + extra_ids))
            cur.execute(
                "SELECT id, date, mode, raw, polished, summary, takeaway, derived_stale FROM entries"
                " WHERE COALESCE(mode, '') NOT IN ('/周总结', '/月总结', '/查看画像')"
                " AND (%s = '' OR date >= %s) AND (%s = '' OR date <= %s)"
                " ORDER BY date DESC, id DESC",
                (start, start, end, end),
            )
            rows = list(cur.fetchall())
            if priority_ids:
                existing_ids = {int(r["id"]) for r in rows}
                missing_ids = [sid for sid in priority_ids if sid not in existing_ids]
                if missing_ids:
                    cur.execute(
                        "SELECT id, date, mode, raw, polished, summary, takeaway, derived_stale FROM entries WHERE id = ANY(%s)",
                        (missing_ids,),
                    )
                    rows.extend(cur.fetchall())
            # 保留追问和来源定位，跳过依赖已修订日志的旧回答。
            stale_ids = {r["id"] for r in rows if r["derived_stale"]}
            if stale_ids:
                history = [turn for turn in history
                           if turn["role"] != "assistant" or not stale_ids.intersection(turn["sourceIds"])]
                if followup and stale_ids.intersection(followup["sourceIds"]):
                    followup["answer"] = ""
            cur.execute(
                "SELECT date, mood FROM daily_moods"
                " WHERE (%s = '' OR date >= %s) AND (%s = '' OR date <= %s)"
                " ORDER BY date ASC",
                (start, start, end, end),
            )
            mood_rows = [dict(r) for r in cur.fetchall()]
            cur.execute(
                "SELECT date, event_type, title, description, importance FROM events"
                f" WHERE {_CURRENT_EVENTS}"
                " AND (%s = '' OR date >= %s) AND (%s = '' OR date <= %s)"
                " ORDER BY importance DESC, date DESC, id DESC LIMIT 30",
                (start, start, end, end),
            )
            events_rows = [dict(r) for r in cur.fetchall()]
            if not events_rows and (start or end):
                cur.execute(
                    "SELECT date, event_type, title, description, importance FROM events"
                    f" WHERE {_CURRENT_EVENTS}"
                    " ORDER BY importance DESC, date DESC, id DESC LIMIT 15"
                )
                events_rows = [dict(r) for r in cur.fetchall()]
        total_in_range = len(rows)
        is_advice = _is_advice_question(question) or bool(followup)
        has_dialog_ctx = bool(history or followup)
        if (
            total_in_range == 0
            and not mood_rows
            and not is_advice
            and not has_dialog_ctx
            and not has_profile
            and not events_rows
            and _is_narrow_history_lookup(question)
        ):
            return {
                "short_circuit": {
                    "answered": False,
                    "answer": "在所选日期范围内还没有找到可检索的日志或每日心情记录。",
                    "facts": [],
                    "interpretations": [],
                    "advice": [],
                    "sources": [],
                    "moodSources": [],
                    "limitations": "所选范围内没有日志与自评心情，未调用分析。",
                    "coverage": {
                        "start": start,
                        "end": end,
                        "examinedCount": 0,
                        "totalInRange": 0,
                        "moodCount": 0,
                        "eventCount": 0,
                        "usedProfile": False,
                        "usedEvents": False,
                        "mode": "empty",
                    },
                }
            }
        mood_by_date = {m["date"]: m["mood"] for m in mood_rows}
        entry_dates_with_entries = {r["date"] for r in rows if r["date"]}
        retrieval_query = question
        if history and len(question) < 28:
            prev_user = [t["content"] for t in history if t.get("role") == "user"]
            if prev_user:
                retrieval_query = (prev_user[-1][:200] + " " + question).strip()
        examined = _select_ask_entries(conn, rows, retrieval_query, mood_by_date=mood_by_date, priority_ids=priority_ids)
        examined_ids = {e["id"] for e in examined}
        unselected_summaries = []
        if total_in_range > len(examined):
            for r in sorted(rows, key=lambda x: (x["date"] or "", int(x["id"]))):
                rid = int(r["id"])
                if rid in examined_ids:
                    continue
                first_line = re.sub(r"^#{1,6}\s+", "", ((r["polished"] or r["raw"] or _current_summary(r)).strip().split("\n")[0])).strip()[:40]
                essence = _entry_essence(dict(r), limit=88)
                unselected_summaries.append({"id": rid, "date": r["date"] or "", "title": first_line or "(无标题)", "summary": essence})

    allowed_entries = {e["id"]: {"id": e["id"], "date": e["date"], "title": e["title"]} for e in examined}
    chat_allowed_entries = dict(allowed_entries)
    for u in unselected_summaries[:500]:
        chat_allowed_entries[u["id"]] = {"id": u["id"], "date": u["date"], "title": u["title"]}
    kws = _ask_keywords(retrieval_query)
    recent_ids = {int(r["id"]) for r in rows[:5]}
    recent_entries = [e for e in examined if e["id"] in recent_ids]
    prompt = llm.build_ask_prompt(
        question, examined, (start, end), total_in_range,
        mood_rows=mood_rows, entry_dates_with_entries=entry_dates_with_entries,
        profile_sections=profile_sections, unselected_summaries=unselected_summaries,
        keywords=kws, followup=followup, events=events_rows, history=history,
    )
    chat_messages = llm.build_chat_messages(
        question, examined, (start, end), total_in_range,
        mood_rows=mood_rows, entry_dates_with_entries=entry_dates_with_entries,
        profile_sections=profile_sections, unselected_summaries=unselected_summaries,
        keywords=kws, followup=followup, events=events_rows, history=history,
        recent_entries=recent_entries,
    )
    return {
        "question": question,
        "start": start,
        "end": end,
        "prompt": prompt,
        "chat_messages": chat_messages,
        "allowed_entries": allowed_entries,
        "chat_allowed_entries": chat_allowed_entries,
        "digest_count": min(len(unselected_summaries), 500),
        "mood_by_date": mood_by_date,
        "examined": examined,
        "total_in_range": total_in_range,
        "mood_rows": mood_rows,
        "events_rows": events_rows,
        "has_profile": has_profile,
        "is_advice": is_advice,
    }


def _finalize_ask(body: AskBody, ctx: dict, reply: str, natural_chat: bool = False):
    if natural_chat:
        result = parser.parse_chat_reply(reply, ctx["chat_allowed_entries"], allowed_moods=ctx["mood_by_date"])
    else:
        result = parser.parse_ask_result(reply, ctx["allowed_entries"], allowed_moods=ctx["mood_by_date"])
    total_in_range = ctx["total_in_range"]
    mood_rows = ctx["mood_rows"]
    examined = ctx["examined"]
    events_rows = ctx["events_rows"]
    digest_count = ctx.get("digest_count", 0)
    if total_in_range == 0 and not mood_rows:
        cov_mode = "advice_only" if ctx["is_advice"] else "memory_chat"
    elif total_in_range == 0:
        cov_mode = "moods_only"
    elif len(examined) == total_in_range:
        cov_mode = "full"
    elif natural_chat and len(examined) + digest_count >= total_in_range:
        cov_mode = "digest_full"
    else:
        cov_mode = "sampled"
    result["coverage"] = {
        "start": ctx["start"],
        "end": ctx["end"],
        "examinedCount": len(examined),
        "digestCount": digest_count if natural_chat else 0,
        "totalInRange": total_in_range,
        "moodCount": len(mood_rows),
        "eventCount": len(events_rows),
        "usedProfile": ctx["has_profile"],
        "usedEvents": bool(events_rows),
        "mode": cov_mode,
        "model": llm.model_for(deep=bool(body.deep) if natural_chat else False),
        "deep": bool(body.deep) if natural_chat else False,
    }
    if body.save_thread or body.thread_id is not None:
        now_str = datetime.now(dates.SHANGHAI).strftime("%Y-%m-%d %H:%M:%S")
        question = ctx["question"]
        thread_title = _chat_title_from_text(question)
        meta = {
            "answered": result.get("answered", True),
            "facts": result.get("facts", []),
            "interpretations": result.get("interpretations", []),
            "advice": result.get("advice", []),
            "sources": result.get("sources", []),
            "moodSources": result.get("moodSources", []),
            "limitations": result.get("limitations", ""),
            "coverage": result["coverage"],
        }
        with db.db() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
                tid = body.thread_id
                if tid is not None:
                    cur.execute("SELECT id, title FROM chat_threads WHERE id=%s", (tid,))
                    existing_t = cur.fetchone()
                    if existing_t:
                        thread_title = existing_t["title"]
                        cur.execute("UPDATE chat_threads SET updated_at=%s WHERE id=%s", (now_str, tid))
                    else:
                        tid = None
                if tid is None:
                    cur.execute(
                        "INSERT INTO chat_threads(title, created_at, updated_at) VALUES(%s, %s, %s) RETURNING id, title",
                        (thread_title, now_str, now_str),
                    )
                    new_t = cur.fetchone()
                    tid = int(new_t["id"])
                    thread_title = new_t["title"]
                cur.execute(
                    "INSERT INTO chat_messages(thread_id, role, content, meta_json, created_at) VALUES(%s, 'user', %s, '{}', %s)",
                    (tid, question, now_str),
                )
                cur.execute(
                    "INSERT INTO chat_messages(thread_id, role, content, meta_json, created_at) VALUES(%s, 'assistant', %s, %s, %s)",
                    (tid, result.get("answer") or "", json.dumps(meta, ensure_ascii=False), now_str),
                )
        result["threadId"] = tid
        result["threadTitle"] = thread_title
    return result


@app.post("/api/ask", dependencies=[Depends(auth.require_login)])
def ask_journals(body: AskBody):
    ctx = _prepare_ask(body)
    if "short_circuit" in ctx:
        return ctx["short_circuit"]
    try:
        reply = llm.ask_glm(ctx["prompt"])
    except llm.LLMError as exc:
        msg = str(exc)
        raise HTTPException(status_code=504 if "超时" in msg else 502, detail=msg)
    return _finalize_ask(body, ctx, reply)


def _sse(event, payload):
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


@app.post("/api/ask/stream", dependencies=[Depends(auth.require_login)])
async def ask_journals_stream(body: AskBody):
    ctx = await asyncio.to_thread(_prepare_ask, body)
    if "short_circuit" in ctx:
        async def immediate():
            yield _sse("done", ctx["short_circuit"])
        return StreamingResponse(
            immediate(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()

    def worker():
        last_sent = ""
        def on_preview(text):
            nonlocal last_sent
            if text and text != last_sent:
                last_sent = text
                loop.call_soon_threadsafe(queue.put_nowait, ("preview", {"text": text}))
        try:
            reply = llm.chat_stream(ctx["chat_messages"], on_preview=on_preview, deep=bool(body.deep))
            result = _finalize_ask(body, ctx, reply, natural_chat=True)
            loop.call_soon_threadsafe(queue.put_nowait, ("done", result))
        except llm.LLMError as exc:
            loop.call_soon_threadsafe(queue.put_nowait, ("error", {"detail": str(exc)}))
        except Exception:
            loop.call_soon_threadsafe(queue.put_nowait, ("error", {"detail": "对话服务暂时异常，请稍后重试"}))
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=worker, daemon=True).start()

    async def event_gen():
        yield ": ok\n\n"
        while True:
            item = await queue.get()
            if item is None:
                break
            ev, payload = item
            yield _sse(ev, payload)

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ---------- export / import ----------

def _export_data(*, for_backup=False):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT * FROM pending_memories ORDER BY id")
            pending = [db.pending_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM todos ORDER BY id")
            todos = [db.todo_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM events ORDER BY id" if for_backup else
                        f"SELECT * FROM events WHERE {_CURRENT_EVENTS} ORDER BY id")
            events = [db.event_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM goals ORDER BY id")
            goals = [db.goal_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT date, mood, updated_at FROM daily_moods ORDER BY date DESC")
            moods = [db.mood_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM abstinences ORDER BY id")
            abstinence = [db.abstinence_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM quick_notes ORDER BY id")
            quick_notes = [db.quick_note_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM highlights ORDER BY id")
            highlights = [db.highlight_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM future_letters ORDER BY id")
            future_letters = [db.future_letter_to_dict(r, today="") for r in cur.fetchall()]
            cur.execute("SELECT * FROM life_chapters ORDER BY start_date ASC, id ASC")
            chapters = [db.chapter_to_dict(r) for r in cur.fetchall()]
            cur.execute("SELECT id,raw,mode,date,created_at FROM jobs WHERE status IN ('queued','running','failed') AND target_entry_id IS NULL")
            unfinished = [dict(r) for r in cur.fetchall()]
            rows = _entries_with_events(conn, limit=None, for_backup=for_backup)  # 备份必须全量,不截断
        saved_almanac = insights._read_saved_almanac(conn)
        almanac_out = None
        if saved_almanac and saved_almanac.get("generatedAt"):
            snap = insights._almanac_entry_snapshot(conn)
            valid_cards = insights._sanitize_almanac_cards(saved_almanac.get("cards"), snap.live_sources, limit=6)
            if valid_cards and snap.total_entries > 0:
                almanac_out = {**saved_almanac, "cards": valid_cards}
        return {
            "now": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "profile": db.archive_sections(conn),
            "pending": pending, "todos": todos, "events": events, "goals": goals,
            "moods": moods,
            "abstinence": abstinence,
            "quickNotes": quick_notes,
            "highlights": highlights,
            "futureLetters": future_letters,
            "chapters": chapters,
            "almanac": almanac_out,
            "rows": rows,
            "unfinishedJobs": unfinished,
        }


@app.get("/api/export/md", dependencies=[Depends(auth.require_login)])
def export_md():
    md = export.to_markdown(_export_data())
    return PlainTextResponse(
        md, media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="shiguang-backup.md"'})


@app.get("/api/export/json", dependencies=[Depends(auth.require_login)])
def export_json():
    js = export.to_json(_export_data(for_backup=True))
    return PlainTextResponse(
        js, media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="shiguang-backup.json"'})


def _import_event(cur, ev, fallback_date, entry_id):
    """导入单条事件,(title,date,description) 判重 —— 删除过日志后重导入不翻倍。"""
    title = ev.get("title", "")
    date = ev.get("date") or fallback_date or ""
    desc = ev.get("description", "")
    cur.execute("SELECT 1 FROM events WHERE title=%s AND COALESCE(date,'')=%s"
                " AND COALESCE(description,'')=%s", (title, date, desc))
    if cur.fetchone():
        return False
    cur.execute(
        "INSERT INTO events(title,description,event_type,date,importance,source_entry)"
        " VALUES(%s,%s,%s,%s,%s,%s)",
        (title, desc, ev.get("type", "life"), date,
         int(ev.get("importance", 1) or 1), entry_id))
    return True


def _restore_revisions(item, entry_map):
    revisions = []
    for version in item.get("revisions") or []:
        if (not isinstance(version, dict) or version.get("section") not in config.SECTIONS
                or not isinstance(version.get("text"), str) or not version["text"].strip()):
            raise HTTPException(status_code=400, detail="画像历史格式不正确，请检查备份。")
        revisions.append({
            "section": version["section"], "text": version["text"],
            "updated": str(version.get("updated") or ""),
            "lastVerified": str(version.get("lastVerified") or ""),
            "status": "deprecated" if version.get("status") == "deprecated" else "active",
            "sources": [entry_map[s] for s in version.get("sources") or [] if isinstance(s, int) and s in entry_map],
        })
    return json.dumps(revisions, ensure_ascii=False)


@app.post("/api/import", dependencies=[Depends(auth.require_login)])
async def import_backup(request: Request, tasks: BackgroundTasks):
    try:
        d = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="JSON 解析失败")
    if not isinstance(d, dict) or "entries" not in d or "profile" not in d:
        raise HTTPException(status_code=400, detail="不是有效的拾光备份格式")
    n_entries = n_pending = n_todos = n_moods = n_abst = n_chapters = n_almanac = 0
    entry_map = {}
    entry_dates = {}
    pending_ref_remaps = []
    imported_events = {
        (ev.get('title', ''), ev.get('description', ''), ev.get('date') or '')
        for entry in d.get('entries', []) for ev in entry.get('events', [])
    }  # 顶层是内嵌事件的副本；兼容旧备份两处都缺日期的情形。
    # (含各日志内嵌的),同一次导入不能插两遍
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            for e in d.get("entries", []):
                # 幂等:同一 (date, raw) 的日志已存在则跳过,重复导入不翻倍;
                # 纯模式条目(raw 为空)用 (date, polished) 判重
                if e.get("raw"):
                    cur.execute("SELECT id FROM entries WHERE date=%s AND raw=%s AND mode=%s ORDER BY id LIMIT 1",
                                (e.get("date", ""), e.get("raw", ""), e.get('mode', '')))
                    existing = cur.fetchone()
                    if existing:
                        entry_map[e.get('id')] = existing['id']
                        entry_dates[existing['id']] = e.get("date", "")
                        continue
                elif e.get("polished"):
                    cur.execute("SELECT id FROM entries WHERE date=%s AND polished=%s AND mode=%s ORDER BY id LIMIT 1",
                                (e.get("date", ""), e.get("polished", ""), e.get('mode', '')))
                    existing = cur.fetchone()
                    if existing:
                        entry_map[e.get('id')] = existing['id']
                        entry_dates[existing['id']] = e.get("date", "")
                        continue
                cur.execute(
                    "INSERT INTO entries(date,mode,raw,polished,summary,understanding,perspective,growth,takeaway,advice,mempack,profile_delta,evidence,prompt_version,model)"
                    " VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                    (e.get("date", ""), e.get("mode", ""), e.get("raw", ""),
                     e.get("polished", ""), e.get("summary", ""),
                     e.get("understanding", ""), e.get("perspective", ""),
                     e.get("growth", ""),
                     e.get("takeaway", ""),
                     json.dumps(e.get("advice", []), ensure_ascii=False),
                     json.dumps(e.get("memPack", e.get("mempack", [])), ensure_ascii=False),
                     e.get("profileDelta", e.get("profile_delta", "")),
                     e.get("evi", e.get("evidence", "")),
                     e.get("promptVersion", e.get("prompt_version", "")),
                     e.get("model", "")))
                entry_id = cur.fetchone()["id"]
                entry_map[e.get('id')] = entry_id
                entry_dates[entry_id] = e.get("date", "")
                raw_refs = e.get("adviceRefs", e.get("advice_refs", []))
                if isinstance(raw_refs, list) and raw_refs:
                    pending_ref_remaps.append((entry_id, raw_refs, e.get("mode")))
                cur.execute("UPDATE entries SET processing_warning=%s,derived_stale=%s,content_version=%s WHERE id=%s",
                            (e.get('warning', ''), bool(e.get('derivedStale')), int(e.get('contentVersion') or 1), entry_id))
                n_entries += 1
                for m in (e.get("memPack", e.get("mempack", [])) if d.get('formatVersion', 1) < 2 else []):
                    line = m if isinstance(m, str) else m.get("text", "")
                    cat, line = parser.split_mem_line(line)
                    if cat is None:
                        cat = parser.guess_cat(line)
                    # 判重不看 status:删除过日志/确认过记忆后重导入,同文本不复活
                    cur.execute("SELECT 1 FROM pending_memories WHERE text=%s", (line,))
                    if not cur.fetchone():
                        cur.execute(
                            "INSERT INTO pending_memories(text,cat,src_entry) VALUES(%s,%s,%s)",
                            (line, cat, entry_id))
                        n_pending += 1
                for ev in e.get("events", []):
                    if _import_event(cur, ev, e.get("date", ""), entry_id):
                        imported_events.add((ev.get("title", ""), ev.get("description", ""), ev.get('date') or e.get('date','')))
            for new_entry_id, raw_refs, mode in pending_ref_remaps:
                remapped = []
                seen_ids = set()
                for ref in raw_refs:
                    old_rid = ref.get("id") if isinstance(ref, dict) else ref
                    mapped_rid = entry_map.get(old_rid)
                    if mapped_rid is None or mapped_rid in seen_ids:
                        continue
                    seen_ids.add(mapped_rid)
                    remapped.append({
                        "id": mapped_rid,
                        "date": entry_dates.get(mapped_rid) or (ref.get("date", "") if isinstance(ref, dict) else ""),
                        "title": ref.get("title", "") if isinstance(ref, dict) else "",
                    })
                    if mode in ("/周总结", "/月总结"):
                        original_id = ref.get("originalId", old_rid) if isinstance(ref, dict) else old_rid
                        if type(original_id) is int and original_id != mapped_rid:
                            remapped[-1]["originalId"] = original_id
                if remapped:
                    cur.execute("UPDATE entries SET advice_refs=%s WHERE id=%s",
                                (json.dumps(remapped, ensure_ascii=False), new_entry_id))
            # 顶层 events:导入未被任何日志吸收的孤儿事件(删除过日志的遗留,
            # _entries_with_events 只把挂在现存日志上的事件放进 entries[].events)
            for ev in d.get("events", []):
                if (ev.get("title", ""), ev.get("description", ""), ev.get('date') or '') in imported_events:
                    continue
                _import_event(cur, ev, "", entry_map.get(ev.get('src')))
            prof = d.get("profile", {})
            # 优先用带证据链的 items(v1.2 备份),保真 source/confidence/lastVerified/status
            if isinstance(prof.get("items"), list) and prof["items"]:
                for item in prof["items"]:
                    if item.get("section") not in config.SECTIONS or not item.get("text"):
                        continue
                    cur.execute("SELECT 1 FROM archive WHERE section=%s AND text=%s",
                                (item["section"], item["text"]))
                    if not cur.fetchone():
                        cur.execute(
                            "INSERT INTO archive(section,text,source_entries,confidence,last_verified,status,review_needed,revisions,updated)"
                            " VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                            (item["section"], item["text"],
                             list(dict.fromkeys(entry_map[s] for s in (item.get("sources") or []) if s in entry_map and s is not None)), item.get("confidence"),
                             item.get("lastVerified") or "", item.get("status") or "active",
                             bool(item.get("reviewNeeded")), _restore_revisions(item, entry_map),
                             item.get("updated") or item.get("lastVerified") or ""))
            else:
                old_sections = prof.get("sections") or prof  # 兼容原型格式 {节名: [..]}
                for sec, items in old_sections.items():
                    if sec not in config.SECTIONS or not isinstance(items, list):
                        continue
                    for item in items:
                        cur.execute("SELECT 1 FROM archive WHERE section=%s AND text=%s",
                                    (sec, item))
                        if not cur.fetchone():
                            cur.execute("INSERT INTO archive(section,text) VALUES(%s,%s)",
                                        (sec, item))
            for p in d.get("pending", []):
                if p.get("text"):
                    # 判重不看 status:已确认/已跳过的记忆重导入时不复活
                    cur.execute("SELECT 1 FROM pending_memories WHERE text=%s",
                                (p.get("text", ""),))
                    if not cur.fetchone():
                        status = p.get('status', 'pending')
                        if status not in ('pending', 'archived', 'discarded'): status = 'pending'
                        cur.execute("INSERT INTO pending_memories(text,cat,src_entry,status,evi,confidence,note) VALUES(%s,%s,%s,%s,%s,%s,%s)",
                                    (p.get("text", ""), p.get("cat", "长期背景"), entry_map.get(p.get('src')),
                                     status, p.get('evi',''), p.get('confidence'), p.get('note','')))
                        n_pending += 1
            for t in d.get("todos", []):
                if t.get("text"):
                    cur.execute("SELECT 1 FROM todos WHERE text=%s AND due=%s",
                                (t.get("text", ""), t.get("due", "")))
                    if not cur.fetchone():
                        cur.execute("INSERT INTO todos(text,due,done,src_entry) VALUES(%s,%s,%s,%s)",
                                    (t.get("text", ""), t.get("due", ""),
                                     1 if t.get("done") else 0, entry_map.get(t.get('src'))))
                        n_todos += 1
            for g in d.get("goals", []):
                if g.get("title"):
                    # 判重只看 title:目标推进到 done 后重导入不产生重复的 active 目标
                    cur.execute("SELECT 1 FROM goals WHERE title=%s",
                                (g.get("title", ""),))
                    if cur.fetchone():
                        continue
                cur.execute("INSERT INTO goals(title,description,status,progress,deadline) VALUES(%s,%s,%s,%s,%s)",
                            (g.get("title", ""), g.get("description", ""),
                             g.get("status", "active"), int(g.get("progress", 0) or 0),
                             g.get("deadline", "")))
            for job in d.get('unfinishedJobs', []):
                jid = job.get('id', '')
                if not isinstance(jid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', jid):
                    continue
                cur.execute("INSERT INTO jobs(id,status,raw,mode,date,error) VALUES(%s,'failed',%s,%s,%s,%s)"
                            " ON CONFLICT(id) DO NOTHING",
                            (jid, job.get('raw',''), job.get('mode',''), job.get('date') or dates.today(),
                             '从备份找回的未完成记录，请核对后重新处理'))
            raw_moods = d.get("moods", [])
            mood_pairs = []
            if isinstance(raw_moods, list):
                for m in raw_moods:
                    if isinstance(m, dict):
                        mood_pairs.append((m.get("date", ""), m.get("mood", "")))
            elif isinstance(raw_moods, dict):
                mood_pairs.extend(raw_moods.items())
            for m_date, m_val in mood_pairs:
                valid_m_date = dates.valid_date(m_date)
                m_val = (m_val or "").strip() if isinstance(m_val, str) else ""
                if not valid_m_date or m_val not in config.MOOD_LABELS:
                    continue
                cur.execute(
                    "INSERT INTO daily_moods(date, mood) VALUES(%s, %s) ON CONFLICT(date) DO NOTHING RETURNING date",
                    (valid_m_date, m_val),
                )
                if cur.fetchone():
                    n_moods += 1
            for a in d.get("abstinence", []):
                if not isinstance(a, dict):
                    continue
                s_date = dates.valid_date(str(a.get("startDate") or "").strip())
                if not s_date:
                    continue
                is_active = 1 if a.get("active") else 0
                e_date = "" if is_active else (dates.valid_date(str(a.get("endDate") or "").strip()) or s_date)
                note = str(a.get("note") or "").strip()[:300]
                try:
                    days_val = max(0, int(a.get("days") or 0)) if not is_active else 0
                except (TypeError, ValueError):
                    days_val = 0
                if is_active:
                    cur.execute("SELECT 1 FROM abstinences WHERE active=1 LIMIT 1")
                    if cur.fetchone():
                        continue
                else:
                    cur.execute(
                        "SELECT 1 FROM abstinences WHERE active=0 AND start_date=%s AND end_date=%s AND note=%s LIMIT 1",
                        (s_date, e_date, note),
                    )
                    if cur.fetchone():
                        continue
                cur.execute(
                    "INSERT INTO abstinences(start_date, end_date, days, note, active) VALUES(%s, %s, %s, %s, %s)",
                    (s_date, e_date, days_val, note, is_active),
                )
                n_abst += 1
            for qn in d.get("quickNotes", []):
                if not isinstance(qn, dict):
                    continue
                q_content = str(qn.get("content") or "").strip()
                if not q_content:
                    continue
                q_date = dates.valid_date(str(qn.get("date") or "").strip()) or dates.today()
                cur.execute("SELECT 1 FROM quick_notes WHERE date=%s AND content=%s LIMIT 1", (q_date, q_content))
                if cur.fetchone():
                    continue
                merged_id = entry_map.get(qn.get("mergedEntryId"))
                cur.execute(
                    "INSERT INTO quick_notes(date, content, merged_entry_id, created_at) VALUES(%s, %s, %s, COALESCE(NULLIF(%s,''), to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')))",
                    (q_date, q_content, merged_id, str(qn.get("createdAt") or "")),
                )
            for hl in d.get("highlights", []):
                if not isinstance(hl, dict):
                    continue
                h_quote = str(hl.get("quote") or "").strip()
                if not h_quote:
                    continue
                h_date = str(hl.get("entryDate") or "").strip()[:10]
                h_note = str(hl.get("note") or "").strip()[:500]
                mapped_eid = entry_map.get(hl.get("entryId"))
                if mapped_eid is not None:
                    cur.execute("SELECT 1 FROM highlights WHERE quote=%s AND entry_id=%s LIMIT 1", (h_quote, mapped_eid))
                else:
                    cur.execute("SELECT 1 FROM highlights WHERE entry_id IS NULL AND quote=%s AND entry_date=%s AND note=%s LIMIT 1",
                                (h_quote, h_date, h_note))
                if cur.fetchone():
                    continue
                cur.execute(
                    "INSERT INTO highlights(entry_id, entry_date, quote, note, created_at) VALUES(%s, %s, %s, %s, COALESCE(NULLIF(%s,''), to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')))",
                    (mapped_eid, h_date, h_quote, h_note, str(hl.get("createdAt") or "")),
                )
            for ch in d.get("chapters") or []:
                if not isinstance(ch, dict):
                    continue
                start = dates.valid_date(ch.get("startDate"))
                end = dates.valid_date(ch.get("endDate"))
                title = str(ch.get("title") or "").strip()
                if not start or not end or start > end or not title:
                    raise HTTPException(status_code=400, detail="人生章节缺少标题或日期范围无效")
                cur.execute("SELECT 1 FROM life_chapters WHERE start_date=%s AND end_date=%s AND title=%s LIMIT 1",
                            (start, end, title))
                if cur.fetchone():
                    continue
                mapped = list(dict.fromkeys(entry_map[i] for i in ch.get("representativeIds") or []
                                            if type(i) is int and i in entry_map))
                db.insert_chapter(cur, {**ch, "title": title, "representativeIds": mapped})
                n_chapters += 1
            for fl in d.get("futureLetters", []):
                if not isinstance(fl, dict) or not fl.get("content") or not dates.valid_date(str(fl.get("openDate") or "")):
                    continue
                cur.execute("SELECT 1 FROM future_letters WHERE open_date=%s AND content=%s LIMIT 1",
                            (fl["openDate"], fl["content"]))
                if cur.fetchone():
                    continue
                cur.execute(
                    "INSERT INTO future_letters(title, content, source_entry_id, open_date, opened_at) VALUES(%s,%s,%s,%s,%s)",
                    (str(fl.get("title") or "写给未来的信")[:120], str(fl["content"])[:12000],
                     entry_map.get(fl.get("sourceEntryId")), fl["openDate"], str(fl.get("openedAt") or "")),
                )
            raw_almanac = d.get("almanac")
            if isinstance(raw_almanac, dict) and isinstance(raw_almanac.get("cards"), list):
                remapped_cards = []
                for card in raw_almanac["cards"]:
                    if not isinstance(card, dict) or not isinstance(card.get("refs"), list):
                        continue
                    new_refs = []
                    for ref in card["refs"]:
                        if not isinstance(ref, dict):
                            continue
                        old_id = ref.get("id")
                        if type(old_id) is not int or old_id not in entry_map:
                            continue
                        mapped_id = entry_map[old_id]
                        new_refs.append({
                            **ref,
                            "id": mapped_id,
                            "date": entry_dates.get(mapped_id) or (ref.get("date") if isinstance(ref.get("date"), str) else ""),
                        })
                    if new_refs:
                        remapped_cards.append({**card, "refs": new_refs})
                snap = insights._almanac_entry_snapshot(conn)
                valid_cards = insights._sanitize_almanac_cards(remapped_cards, snap.live_sources, limit=6)
                if valid_cards and snap.total_entries > 0:
                    raw_hl = raw_almanac.get("headline")
                    headline = raw_hl.strip()[:48] if isinstance(raw_hl, str) else ""
                    if not headline:
                        headline = valid_cards[0]["title"]
                    raw_gen_at = raw_almanac.get("generatedAt")
                    gen_at = raw_gen_at.strip()[:32] if isinstance(raw_gen_at, str) else ""
                    if not gen_at:
                        gen_at = datetime.now(dates.SHANGHAI).strftime("%Y-%m-%d %H:%M:%S")
                    raw_count = raw_almanac.get("entryCount")
                    raw_latest = raw_almanac.get("latestEntryDate")
                    raw_ref_total = sum(
                        len(c["refs"])
                        for c in raw_almanac["cards"]
                        if isinstance(c, dict) and isinstance(c.get("refs"), list)
                    )
                    valid_ref_total = sum(len(c["refs"]) for c in valid_cards)
                    faithful = (
                        len(valid_cards) == len(raw_almanac["cards"])
                        and valid_ref_total == raw_ref_total
                        and (raw_count is None or (type(raw_count) is int and raw_count == snap.total_entries))
                        and (not raw_latest or (isinstance(raw_latest, str) and raw_latest[:10] == snap.latest_date))
                    )
                    if faithful:
                        entry_count = snap.total_entries
                        latest_date = snap.latest_date
                        fingerprint = snap.fingerprint
                    else:
                        entry_count = raw_count if type(raw_count) is int and raw_count >= 0 else 0
                        latest_date = raw_latest[:10] if isinstance(raw_latest, str) else ""
                        fingerprint = ""
                    existing_alm = insights._read_saved_almanac(conn, for_update=True)
                    if not existing_alm or not existing_alm.get("generatedAt") or gen_at >= existing_alm["generatedAt"]:
                        same = (
                            existing_alm
                            and existing_alm.get("generatedAt") == gen_at
                            and existing_alm.get("headline") == headline
                            and existing_alm.get("cards") == valid_cards
                            and (existing_alm.get("sourceFingerprint") or "") == fingerprint
                        )
                        if not same:
                            cur.execute(
                                """INSERT INTO growth_almanac(id, headline, cards_json, entry_count, latest_entry_date, source_fingerprint, generated_at)
                                   VALUES(1, %s, %s, %s, %s, %s, %s)
                                   ON CONFLICT(id) DO UPDATE SET
                                     headline=excluded.headline,
                                     cards_json=excluded.cards_json,
                                     entry_count=excluded.entry_count,
                                     latest_entry_date=excluded.latest_entry_date,
                                     source_fingerprint=excluded.source_fingerprint,
                                     generated_at=excluded.generated_at""",
                                (
                                    headline,
                                    json.dumps(valid_cards, ensure_ascii=False),
                                    entry_count,
                                    latest_date,
                                    fingerprint,
                                    gen_at,
                                ),
                            )
                            n_almanac = 1
    if (n_entries or prof.get("items")) and db.vector_ok() and config.ZHIPU_API_KEY:
        tasks.add_task(_backfill_embeddings, 60)
    return {"entries": n_entries, "pending": n_pending, "todos": n_todos, "moods": n_moods,
            "abstinence": n_abst, "chapters": n_chapters, "almanac": n_almanac}


class QuickNoteCreate(BaseModel):
    content: str
    date: str = ""


class QuickNotePatch(BaseModel):
    content: str | None = None
    mergedEntryId: int | None = None


@app.get("/api/quick-notes", dependencies=[Depends(auth.require_login)])
def list_quick_notes(limit: int = 100):
    limit = max(1, min(300, limit))
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id, date, content, merged_entry_id, created_at FROM quick_notes ORDER BY id DESC LIMIT %s", (limit,))
            return [db.quick_note_to_dict(r) for r in cur.fetchall()]


@app.post("/api/quick-notes", dependencies=[Depends(auth.require_login)])
def create_quick_note(body: QuickNoteCreate):
    content = (body.content or "").strip()
    if not content:
        raise HTTPException(status_code=400, detail="随手记内容不能为空")
    if len(content) > 2000:
        raise HTTPException(status_code=400, detail="随手记最多 2000 字，长内容可直接写正式日记")
    day = dates.valid_date((body.date or "").strip()) or dates.today()
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(
                "INSERT INTO quick_notes(date, content) VALUES(%s, %s) RETURNING id, date, content, merged_entry_id, created_at",
                (day, content),
            )
            return db.quick_note_to_dict(cur.fetchone())


@app.patch("/api/quick-notes/{qid}", dependencies=[Depends(auth.require_login)])
def patch_quick_note(qid: int, body: QuickNotePatch):
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id, date, content, merged_entry_id, created_at FROM quick_notes WHERE id=%s", (qid,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="随手记不存在")
            new_content = row["content"] if body.content is None else body.content.strip()
            if not new_content:
                raise HTTPException(status_code=400, detail="随手记内容不能为空")
            new_merged = row["merged_entry_id"] if body.mergedEntryId is None else body.mergedEntryId
            cur.execute(
                "UPDATE quick_notes SET content=%s, merged_entry_id=%s WHERE id=%s RETURNING id, date, content, merged_entry_id, created_at",
                (new_content, new_merged, qid),
            )
            return db.quick_note_to_dict(cur.fetchone())


@app.delete("/api/quick-notes/{qid}", dependencies=[Depends(auth.require_login)])
def delete_quick_note(qid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM quick_notes WHERE id=%s", (qid,))
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="随手记不存在")
    return {"ok": True}


class HighlightCreate(BaseModel):
    quote: str
    entryId: int | None = None
    entryDate: str = ""
    note: str = ""


class HighlightPatch(BaseModel):
    note: str = ""


@app.get("/api/highlights", dependencies=[Depends(auth.require_login)])
def list_highlights(limit: int = 200):
    limit = max(1, min(500, limit))
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute("SELECT id, entry_id, entry_date, quote, note, created_at FROM highlights ORDER BY id DESC LIMIT %s", (limit,))
            return [db.highlight_to_dict(r) for r in cur.fetchall()]


@app.post("/api/highlights", dependencies=[Depends(auth.require_login)])
def create_highlight(body: HighlightCreate):
    quote = (body.quote or "").strip()
    if not quote:
        raise HTTPException(status_code=400, detail="摘录句子不能为空")
    quote = quote[:600]
    note = (body.note or "").strip()[:500]
    entry_date = (body.entryDate or "").strip()[:10]
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            entry_id = body.entryId
            if entry_id is not None:
                cur.execute("SELECT id, date FROM entries WHERE id=%s", (entry_id,))
                erow = cur.fetchone()
                if erow:
                    entry_date = (erow["date"] or "")[:10]
                else:
                    entry_id = None
            if entry_id is not None:
                cur.execute("SELECT * FROM highlights WHERE quote=%s AND entry_id=%s LIMIT 1", (quote, entry_id))
            else:
                cur.execute("SELECT * FROM highlights WHERE entry_id IS NULL AND quote=%s AND entry_date=%s LIMIT 1",
                            (quote, entry_date))
            existing = cur.fetchone()
            if existing:
                if note and note != (existing["note"] or ""):
                    cur.execute(
                        "UPDATE highlights SET note=%s WHERE id=%s RETURNING id, entry_id, entry_date, quote, note, created_at",
                        (note, existing["id"]),
                    )
                    return db.highlight_to_dict(cur.fetchone())
                return db.highlight_to_dict(existing)
            cur.execute(
                "INSERT INTO highlights(entry_id, entry_date, quote, note) VALUES(%s, %s, %s, %s)"
                " RETURNING id, entry_id, entry_date, quote, note, created_at",
                (entry_id, entry_date, quote, note),
            )
            return db.highlight_to_dict(cur.fetchone())


@app.patch("/api/highlights/{hid}", dependencies=[Depends(auth.require_login)])
def patch_highlight(hid: int, body: HighlightPatch):
    note = (body.note or "").strip()[:500]
    with db.db() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.DictCursor) as cur:
            cur.execute(
                "UPDATE highlights SET note=%s WHERE id=%s RETURNING id, entry_id, entry_date, quote, note, created_at",
                (note, hid),
            )
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="摘录不存在")
            return db.highlight_to_dict(row)


@app.delete("/api/highlights/{hid}", dependencies=[Depends(auth.require_login)])
def delete_highlight(hid: int):
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM highlights WHERE id=%s", (hid,))
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="摘录不存在")
    return {"ok": True}


@app.get("/sw.js")
def service_worker():
    return FileResponse(os.path.join(STATIC, "sw.js"), media_type="application/javascript", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
