"""解析 GLM 输出 —— 优先 JSON 结构化(v1.2),回退六段式(v1.1 及更早)。"""
import json
import re
import math

from .dates import valid_date

SECTIONS = ["长期背景", "当前目标", "长期偏好", "进行中的项目", "经多次观察得到的模式", "近期变化"]


def grab_section(text, idx):
    m = re.search(r"【\s*%d[\.、\s][^\n]*\n?([\s\S]*?)(?=【|$)" % idx, text)
    return m.group(1).strip() if m else ""


def bullet_lines(block):
    out = []
    for line in block.split("\n"):
        line = line.strip()
        line = re.sub(r"^[-•·>\s]+", "", line)
        line = re.sub(r"^\d+[\.、)]\s*", "", line)
        line = line.strip("*").strip()
        if len(line) > 1:
            out.append(line)
    return out


def guess_cat(line):
    rules = [
        ("目标|计划|想要|希望成为", "当前目标"),
        ("习惯|偏好|喜欢|不喜欢|方式", "长期偏好"),
        ("项目|进展|课题|论文|任务", "进行中的项目"),
        ("总是|经常|反复|模式|倾向", "经多次观察得到的模式"),
        ("最近|近期|转为|开始|调整", "近期变化"),
    ]
    for pat, cat in rules:
        if re.search(pat, line):
            return cat
    return "长期背景"


def _loads_repair(s):
    """json.loads + 常见修复(尾逗号);仍失败返回 None。"""
    try:
        return json.loads(s)
    except ValueError:
        pass
    fixed = []
    quoted = escaped = False
    for i, ch in enumerate(s):
        if quoted:
            if escaped: escaped = False
            elif ch == '\\': escaped = True
            elif ch == '"': quoted = False
        elif ch == '"':
            quoted = True
        elif ch == ',' and s[i+1:].lstrip().startswith(('}', ']')):
            continue
        fixed.append(ch)
    try:
        return json.loads(''.join(fixed))
    except ValueError:
        return None


def _extract_json(text, required_keys=("polished",)):
    """从模型输出中抠出第一个可解析的平衡 JSON 对象;失败返回 None。"""
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    pos = 0
    while True:
        start = text.find("{", pos)
        if start < 0:
            return None
        depth = 0
        in_str = False
        esc = False
        end = None
        for i, ch in enumerate(text[start:], start):
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end = i + 1
                    break
        if end is None:
            return None
        d = _loads_repair(text[start:end])
        # A valid nested summary/memory object is NOT a valid top-level response.
        if isinstance(d, dict) and any(k in d for k in required_keys):
            if "polished" not in required_keys or isinstance(d.get("polished"), str):
                return d
        pos = start + 1  # 这个 { 不是合法对象,从下一个继续找


def _unesc(s):
    try:
        return json.loads('"' + s + '"')
    except ValueError:
        return (s.replace("\\n", "\n").replace('\\"', '"')
                .replace("\\/", "/").replace("\\t", "\t"))


_NEXT_KEY = ('summary', 'understanding', 'perspective', 'growth', 'advice', 'takeaway',
             'memories', 'profile_delta', 'evidence', 'events', 'skip_note')


def _salvage_string(text, key):
    """抠出 "key": "..." 的字符串值。先严格匹配(不含裸引号),
    再尝试贪婪匹配到 '", "下一键":' 边界 —— 闪存模型常输出含裸引号/裸换行的正文,
    第一种匹配会提前截断。"""
    # 优先用 ", 下一键": 边界匹配(非贪婪,取最近的边界,不会吞掉后续字段)
    # —— 闪存模型输出常含裸引号,严格匹配会在第一个裸引号处提前截断
    m = re.search(r'"%s"\s*:\s*"(.*?)"\s*,\s*"(?:%s)"\s*:' % (key, "|".join(_NEXT_KEY)),
                  text, re.S)
    if m:
        return _unesc(m.group(1))
    m = re.search(r'"%s"\s*:\s*"((?:[^"\\]|\\.)*)"' % key, text)
    if m:
        return _unesc(m.group(1))
    return None


def _salvage_fields(text):
    """JSON 整体解析失败时逐字段打捞,避免把整坨原始 JSON 当正文存档。"""
    out = {}
    v = _salvage_string(text, "polished")
    if v:
        out["polished"] = v
    v = _salvage_string(text, "theme")
    if v:
        out["theme"] = v
    m = re.search(r'"theme"\s*:\s*"((?:[^"\\]|\\.)*)"', text)
    if m:
        out["theme"] = _unesc(m.group(1))
    for key in ("understanding", "perspective", "growth", "takeaway"):
        v = _salvage_string(text, key)
        if v:
            out[key] = v
    for key in ("advice", "memories", "events"):
        m = re.search(r'"%s"\s*:\s*\[' % key, text)
        if not m:
            continue
        i = m.end() - 1
        depth = 0
        in_str = False
        esc = False
        end = None
        for j, ch in enumerate(text[i:], i):
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
                if depth == 0:
                    end = j + 1
                    break
        if end:
            v = _loads_repair(text[i:end])
            if isinstance(v, list):
                out[key] = v
    return out


VALID_CATS = set(SECTIONS)


def parse_json_result(text, raw, date, mode):
    """优先解析 JSON 结构化输出;整体失败先打捞字段,再回退旧的六段式解析。"""
    d = _extract_json(text)
    recovered = False
    if not isinstance(d, dict) and ('"polished"' in text or text.lstrip().startswith("{")):
        salv = _salvage_fields(text)
        if salv.get("polished"):
            recovered = True
            d = {"polished": salv["polished"],
                 "summary": {"theme": salv.get("theme", ""), "points": []},
                 "understanding": salv.get("understanding", ""),
                 "perspective": salv.get("perspective", ""),
                 "growth": salv.get("growth", ""),
                 "takeaway": salv.get("takeaway", ""),
                 "advice": salv.get("advice", []),
                 "memories": [],
                 "events": []}
    if not isinstance(d, dict):
        if text.lstrip().startswith(('{', '```')) or '"polished"' in text:
            return {"date": date, "mode": mode or "", "raw": raw, "polished": raw,
                    "summary": "", "advice": [], "understanding": "", "perspective": "", "growth": "",
                    "takeaway": "", "memories": [], "profileDelta": "", "evi": "低",
                    "events": [], "skipNote": "", "format": "raw",
                    "warning": "模型格式异常，已保留原文；未提取记忆或事件。"}
        # 回退旧六段式,并归一成 memories 结构
        legacy = parse_result(text, raw, date, mode)
        memories = []
        for line in legacy["memPack"]:
            cat, txt = split_mem_line(line)
            memories.append({"text": txt, "cat": cat or guess_cat(txt),
                             "confidence": None, "note": ""})
        legacy["memories"] = memories
        legacy["skipNote"] = ""
        legacy["format"] = "legacy"
        legacy.setdefault("understanding", "")
        legacy.setdefault("perspective", "")
        legacy.setdefault("growth", "")
        legacy.setdefault("takeaway", "")
        if mode == '/只润色':
            legacy.update(summary='', advice=[], perspective='', memories=[], memPack=[], events=[], profileDelta='', evi='低')
        return legacy

    polished = str(d.get("polished") or "").strip()
    summ = d.get("summary") or {}
    if isinstance(summ, str):
        summary = summ.strip()
    elif isinstance(summ, dict):
        parts = []
        if summ.get("theme"):
            parts.append("主题:" + str(summ["theme"]))
        for p in (summ.get("points") or []):
            parts.append("- " + str(p))
        summary = "\n".join(parts)
    else:
        summary = ""

    advice = []
    raw_advice_refs = []
    for a in _array(d.get("advice")):
        if isinstance(a, str):
            if a.strip():
                advice.append(a.strip())
            continue
        if not isinstance(a, dict):
            continue
        line = ""
        if a.get("observation"):
            line += "观察:" + str(a["observation"]).strip()
        if a.get("suggestion"):
            line += ("\n" if line else "") + "建议:" + str(a["suggestion"]).strip()
        if a.get("purpose"):
            line += ("\n" if line else "") + "目的:" + str(a["purpose"]).strip()
        if line:
            advice.append(line)
            for ref in _array(a.get("references")):
                raw_advice_refs.append(ref)
    for ref in _array(d.get("references")):
        raw_advice_refs.append(ref)

    raw_persp = d.get("perspective")
    perspective = ""
    if isinstance(raw_persp, str):
        perspective = raw_persp.strip()
    elif isinstance(raw_persp, dict):
        perspective = str(raw_persp.get("text") or raw_persp.get("content") or "").strip()
        for ref in _array(raw_persp.get("references")):
            raw_advice_refs.append(ref)

    mem = []
    for m in _array(d.get("memories")):
        if isinstance(m, str):
            m = {"text": m}
        if not isinstance(m, dict):
            continue
        txt = str(m.get("text") or "").strip()
        if not txt:
            continue
        cat = m.get("category") or m.get("cat") or ""
        if cat not in VALID_CATS:
            cat = guess_cat(txt)
        conf = m.get("confidence")
        try:
            conf = round(float(conf), 2)
            conf = max(0.0, min(1.0, conf)) if math.isfinite(conf) else None
        except (TypeError, ValueError):
            conf = None
        mem.append({"text": txt, "cat": cat, "confidence": conf,
                    "note": str(m.get("note") or "").strip()})

    evi = str(d.get("evidence") or "").strip()
    if evi not in ("高", "中", "低"):
        evi = "低" if not d.get("profile_delta") else "中"

    events = []
    for ev in _array(d.get("events")):
        if isinstance(ev, str):
            ev = {"title": ev}
        if not isinstance(ev, dict):
            continue
        title = str(ev.get("title") or "").strip()
        if not title:
            continue
        etype = str(ev.get("type") or "life").lower()
        if etype not in EVENT_TYPES:
            etype = "life"
        try:
            imp = max(1, min(5, int(ev.get("importance") or 1)))
        except (TypeError, ValueError):
            imp = 1
        events.append({"title": title, "type": etype, "importance": imp,
                       "date": valid_date(ev.get("date")) or date,
                       "description": str(ev.get("description") or "").strip()})

    if not polished and not advice and not mem and not d.get("profile_delta"):
        polished = raw

    if mode == "/只润色":
        summary, advice, mem, events = "", [], [], []
        raw_advice_refs = []
        perspective = ""
        for key in ("understanding", "growth", "takeaway", "profile_delta"):
            d[key] = ""

    return {"date": date, "mode": mode or "", "raw": raw,
            "polished": polished, "summary": summary, "advice": advice,
            "adviceRefsRaw": raw_advice_refs if not recovered else [],
            "adviceRefs": [],
            "understanding": str(d.get("understanding") or "").strip(),
            "perspective": perspective,
            "growth": str(d.get("growth") or "").strip(),
            "takeaway": str(d.get("takeaway") or "").strip(),
            "memories": mem, "profileDelta": str(d.get("profile_delta") or "").strip(),
            "evi": evi, "events": events,
            "skipNote": str(d.get("skip_note") or "").strip(),
            "format": "recovered" if recovered else "json",
            "warning": "模型格式异常，正文已尽量恢复；未提取记忆或事件，请核对原文。" if recovered else ""}


def _array(value):
    return value if isinstance(value, list) else []


def parse_result(text, raw, date, mode):
    seg = {"polished": "", "summary": "", "advice": [], "memPack": [], "profileDelta": "", "evi": ""}
    s1 = grab_section(text, 1)
    if s1:
        seg["polished"] = s1
    seg["summary"] = grab_section(text, 2)
    s3 = grab_section(text, 3)
    if s3:
        seg["advice"] = bullet_lines(s3)
    s4 = grab_section(text, 4)
    if s4:
        pm = re.search(r"(记忆更新包|更新包)[:::]?\s*([\s\S]*?)(?=本次不保存|$)", s4)
        if pm:
            seg["memPack"] = bullet_lines(pm.group(2))
        else:
            am = re.search(r"(新增记忆|修订记忆)[:::]?\s*([\s\S]*?)(?=本次不保存|记忆更新包|$)", s4)
            seg["memPack"] = bullet_lines(am.group(2)) if am else bullet_lines(s4)
    s5 = grab_section(text, 5)
    if s5:
        seg["profileDelta"] = s5
        em = re.search(r"证据强度[:::]\s*(高|中|低)", s5)
        if em:
            seg["evi"] = em.group(1)
    seg["events"] = parse_events(grab_section(text, 6))
    if not seg["polished"] and not seg["advice"] and not seg["memPack"] and not seg["profileDelta"]:
        seg["polished"] = text.strip()
    return {"date": date, "mode": mode or "", "raw": raw, **seg}


EVENT_TYPES = ["research", "study", "life", "decision", "relation"]


def parse_events(block):
    """解析第6段 '- 标题 | 类型 | 重要度 | 描述' 行。"""
    out = []
    for line in block.split("\n"):
        line = re.sub(r"^[-•·]\s*", "", line.strip())
        if not line or line == "无" or "|" not in line:
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 2 or not parts[0]:
            continue
        etype = parts[1].lower() if len(parts) > 1 else "life"
        if etype not in EVENT_TYPES:
            etype = "life"
        try:
            imp = max(1, min(5, int(re.sub(r"\D", "", parts[2]) or 1)))
        except (ValueError, IndexError):
            imp = 1
        desc = parts[3] if len(parts) > 3 else ""
        out.append({"title": parts[0], "type": etype, "importance": imp, "description": desc})
    return out


def split_mem_line(line):
    """行内若标注了归入节,拆出 (cat, text);否则返回 (None, line)。"""
    line = re.sub(r"^[-•·>\s]+", "", line)  # 去掉 "- " "> " 等前缀
    # 兼容 "【长期背景|已确认事实】" / "[进行中的项目 | 待观察]" 这类前置标注
    m = re.match(r"^[【\[]?(长期背景|当前目标|长期偏好|进行中的项目|经多次观察得到的模式|近期变化)(?:[】\]]|\s*[|｜][^】\]]*[】\]])?\s*[:::]?\s*(.+)$", line)
    if m:
        return m.group(1), m.group(2)
    return (None, line)


def parse_profile_textarea(txt):
    """解析画像编辑框的 '## 节名' 格式,规则与原型一致。"""
    sections = {s: [] for s in SECTIONS}
    for block in re.split(r"\n(?=## )", txt):
        m = re.match(r"^##\s*(.+)\n?([\s\S]*)$", block)
        if not m:
            continue
        sec = m.group(1).strip()
        if sec not in sections:
            continue
        for line in m.group(2).split("\n"):
            line = re.sub(r"^[-•·]\s*", "", line.strip())
            if line and line != "(暂无)":
                sections[sec].append(line)
    return sections


_ENTRY_REF_RE = re.compile(r"\[?(?:日志|entry)\s*#\s*(\d+)\]?", re.IGNORECASE)


def _coerce_entry_id(val):
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val
    if isinstance(val, str) and val.strip().isdigit():
        return int(val.strip())
    if isinstance(val, dict):
        for k in ("entry_id", "entryId", "id"):
            eid = _coerce_entry_id(val.get(k))
            if eid is not None:
                return eid
    return None


def _sanitize_entry_refs_in_text(text, allowed_ids):
    if not text:
        return text
    def _repl(m):
        eid = int(m.group(1))
        if eid in allowed_ids:
            return m.group(0)
        return ""
    cleaned = _ENTRY_REF_RE.sub(_repl, text)
    return re.sub(r"[ \t]{2,}", " ", cleaned).strip()


_PERIOD_REF = re.compile(r"(?:\[?\d{4}-\d{2}-\d{2}\]?[ \t]*)?" + _ENTRY_REF_RE.pattern, re.I)
_PERIOD_QUOTE = re.compile(
    r"(?:(?:【(?:本人原话|原始口述|修订后正文|整理稿摘录)】|(?:本人原话|原话|原文)[：:])[ \t]*)?"
    r"(?:「[^」\n]+」|『[^』\n]+』|“[^”\n]+”|\"[^\"\n]+\")"
)


def matches_excerpt(quote, text):
    """只接受连续摘录，拒绝紧贴引文左侧、会反转原意的常见否定词。"""
    if not quote or not text:
        return False
    pos = text.find(quote)
    while pos >= 0:
        before = text[max(0, pos - 10):pos].rstrip()
        if not before.endswith(("不", "没", "没有", "并非", "从未", "并未", "不是", "别", "不再")):
            return True
        pos = text.find(quote, pos + 1)
    return False


def _checked_quote(quote, source):
    """逐字比对同一条日志。修订稿优先，避免把已纠正的旧口述重新当作事实。"""
    body = source.get("text") or ""
    if source.get("revised"):
        if matches_excerpt(quote, body):
            return f"【修订后正文】「{quote}」"
    elif matches_excerpt(quote, source.get("raw")):
        return f"「{quote}」"
    elif matches_excerpt(quote, body):
        return f"【整理稿摘录】「{quote}」"
    return f"【AI转述，原文未核实】{quote}"


def check_period_quotes(text, allowed, original_ids=None):
    """核验总结中的逐字摘录，保留可信来源的日期与可点击编号。"""
    if original_ids is None:
        original_ids = {eid: eid for eid in allowed}

    def replace_ref(match):
        eid = original_ids.get(int(match.group(1)))
        if eid not in allowed:
            return ""
        return f"{allowed[eid].get('date') or ''} [日志 #{eid}]".strip()

    lines = []
    for line in (text or "").split("\n"):
        refs = list(_PERIOD_REF.finditer(line))
        quotes = list(_PERIOD_QUOTE.finditer(line))
        if not refs and not quotes and not line.lstrip().startswith(">") and "原话" not in line and not any(
                word in line for word in ("写道", "写过", "你说", "原文：")):
            lines.append(line)
            continue
        if not quotes:
            # 旧总结可能使用未加引号的 Markdown 引用，或直接写“原话：…”。
            prefix = re.search(r"(?:本人原话|原话|原文|你写道|你说)[：:]\s*|^\s*>\s*", line)
            if prefix:
                end = next((r.start() for r in refs if r.start() >= prefix.end()), len(line))
                body = re.sub(r"^(?:本人原话|原话|原文)[：:]\s*", "", line[prefix.end():end]).strip()
                if body and not body.startswith("【AI转述，原文未核实】"):
                    marker = "> " if prefix.group().lstrip().startswith(">") else ""
                    line = line[:prefix.start()] + marker + f"「{body}」 " + line[end:]
                quotes = list(_PERIOD_QUOTE.finditer(line))
                refs = list(_PERIOD_REF.finditer(line))

        for match in reversed(quotes):
            # 一行多个来源时只接受紧邻的编号，不从其他日志猜测出处。
            adjacent = [ref for ref in refs
                        if ref.start() >= match.end() and not line[match.end():ref.start()].strip()]
            if not adjacent and len(refs) == 1 and len(quotes) == 1:
                adjacent = refs
            eid = original_ids.get(int(adjacent[0].group(1))) if adjacent else None
            source = allowed.get(eid, {})
            quote = re.sub(r"^(?:【[^】]+】|(?:本人原话|原话|原文)[：:])\s*", "", match.group(0))[1:-1]
            checked = _checked_quote(quote, source)
            line = line[:match.start()] + checked + line[match.end():]

        line = _PERIOD_REF.sub(replace_ref, line).rstrip()
        if "【AI转述，原文未核实】" in line:
            line = re.sub(r"^\s*>\s*", "", line)
        lines.append(line)
    return "\n".join(lines)


def verify_advice_refs(parsed, allowed_entries):
    """仅保留确实在本次检索上下文(recent/related/period)中出现过的日志引用，并填写真实日期。"""
    if not parsed:
        return []
    allowed = allowed_entries or {}
    period = parsed.get("mode") in ("/周总结", "/月总结")
    if period and parsed.get("format") != "raw":
        parsed["polished"] = check_period_quotes(parsed.get("polished"), allowed)
    if period and parsed.get("format") in ("recovered", "legacy"):
        # 打捞出的正文也需要保留可复核的编号；不信任模型残缺的 references 数组。
        inline = dict.fromkeys(int(m.group(1)) for m in _ENTRY_REF_RE.finditer(parsed["polished"]))
        parsed["adviceRefs"] = [{"id": eid, "date": allowed[eid].get("date", ""),
                                 "title": allowed[eid].get("title", "")} for eid in inline if eid in allowed]
        return parsed["adviceRefs"]
    if parsed.get("mode") == "/只润色" or parsed.get("format") in ("raw", "recovered", "legacy"):
        parsed["adviceRefs"] = []
        return []
    allowed_ids = set(allowed.keys())
    candidates = []
    for ref in parsed.get("adviceRefsRaw") or []:
        eid = _coerce_entry_id(ref)
        if eid is not None:
            candidates.append(eid)
    text_fields = ["understanding", "perspective", "growth"]
    if period:
        text_fields.insert(0, "polished")
    for field in text_fields:
        val = parsed.get(field) or ""
        for m in _ENTRY_REF_RE.finditer(val):
            candidates.append(int(m.group(1)))
        if field != "polished":
            parsed[field] = _sanitize_entry_refs_in_text(val, allowed_ids)
    cleaned_advice = []
    for item in parsed.get("advice") or []:
        for m in _ENTRY_REF_RE.finditer(item):
            candidates.append(int(m.group(1)))
        cleaned_advice.append(_sanitize_entry_refs_in_text(item, allowed_ids))
    parsed["advice"] = cleaned_advice

    verified = []
    seen = set()
    for eid in candidates:
        if eid in allowed_ids and eid not in seen:
            seen.add(eid)
            info = allowed[eid]
            verified.append({
                "id": eid,
                "date": info.get("date") or "",
                "title": info.get("title") or "",
            })
    parsed["adviceRefs"] = verified
    return verified


def parse_ask_result(text, allowed_entries, allowed_moods=None):
    """解析『问问我的日志』JSON 输出，严格校验引用 ID 与自评心情日期，区分事实、推断与建议。"""
    allowed = allowed_entries or {}
    allowed_ids = set(allowed.keys())
    moods = allowed_moods or {}
    allowed_dates = set(moods.keys())
    d = _extract_json(text or "", required_keys=("answer", "answered", "facts", "interpretations", "advice"))
    if not isinstance(d, dict):
        return {
            "answered": False,
            "answer": "未能解析模型返回的结果，请稍后重试。",
            "facts": [],
            "interpretations": [],
            "advice": [],
            "sources": [],
            "moodSources": [],
            "limitations": "模型输出格式异常，未采信任何未验证结论。",
        }

    raw_answer = str(d.get("answer") or "").strip()
    answer = _sanitize_entry_refs_in_text(raw_answer, allowed_ids)
    limitations = _sanitize_entry_refs_in_text(str(d.get("limitations") or "").strip(), allowed_ids)

    def _clean_claims(items, require_evidence=False):
        out = []
        for item in _array(items):
            if isinstance(item, str):
                txt = _sanitize_entry_refs_in_text(item.strip(), allowed_ids)
                eids = [int(m.group(1)) for m in _ENTRY_REF_RE.finditer(item) if int(m.group(1)) in allowed_ids]
                mdates = []
            elif isinstance(item, dict):
                raw_txt = str(item.get("text") or "").strip()
                txt = _sanitize_entry_refs_in_text(raw_txt, allowed_ids)
                eids = []
                for raw_id in _array(item.get("entry_ids") or item.get("entryIds") or item.get("sources")):
                    eid = _coerce_entry_id(raw_id)
                    if eid is not None and eid in allowed_ids and eid not in eids:
                        eids.append(eid)
                for m in _ENTRY_REF_RE.finditer(raw_txt):
                    eid = int(m.group(1))
                    if eid in allowed_ids and eid not in eids:
                        eids.append(eid)
                mdates = []
                for raw_d in _array(item.get("mood_dates") or item.get("moodDates")):
                    vd = valid_date(str(raw_d).strip()) if raw_d is not None else ""
                    if vd and vd in allowed_dates and vd not in mdates:
                        mdates.append(vd)
            else:
                continue
            if not txt:
                continue
            if require_evidence and not eids and not mdates:
                continue
            out.append({"text": txt, "entryIds": eids, "moodDates": mdates})
        return out

    def _clean_advice(items):
        out = []
        for item in _array(items):
            if isinstance(item, str):
                steps = _sanitize_entry_refs_in_text(item.strip(), allowed_ids)
                if not steps:
                    continue
                eids = [int(m.group(1)) for m in _ENTRY_REF_RE.finditer(item) if int(m.group(1)) in allowed_ids]
                out.append({"title": "", "basis": "", "steps": steps, "entryIds": eids})
                continue
            if not isinstance(item, dict):
                continue
            raw_title = str(item.get("title") or "").strip()
            raw_basis = str(item.get("basis") or item.get("observation") or "").strip()
            raw_steps = str(item.get("steps") or item.get("suggestion") or item.get("text") or "").strip()
            title = _sanitize_entry_refs_in_text(raw_title, allowed_ids)
            basis = _sanitize_entry_refs_in_text(raw_basis, allowed_ids)
            steps = _sanitize_entry_refs_in_text(raw_steps, allowed_ids)
            if not (title or basis or steps):
                continue
            eids = []
            for raw_id in _array(item.get("entry_ids") or item.get("entryIds") or item.get("sources")):
                eid = _coerce_entry_id(raw_id)
                if eid is not None and eid in allowed_ids and eid not in eids:
                    eids.append(eid)
            for txt_part in (raw_title, raw_basis, raw_steps):
                for m in _ENTRY_REF_RE.finditer(txt_part):
                    eid = int(m.group(1))
                    if eid in allowed_ids and eid not in eids:
                        eids.append(eid)
            out.append({"title": title, "basis": basis, "steps": steps, "entryIds": eids})
        return out

    facts = _clean_claims(d.get("facts"), require_evidence=True)
    interpretations = _clean_claims(d.get("interpretations"), require_evidence=False)
    advice = _clean_advice(d.get("advice"))

    cited_ids = []
    cited_dates = []
    for c in facts + interpretations:
        for eid in c["entryIds"]:
            if eid not in cited_ids:
                cited_ids.append(eid)
        for md in c["moodDates"]:
            if md not in cited_dates:
                cited_dates.append(md)
    for a in advice:
        for eid in a["entryIds"]:
            if eid not in cited_ids:
                cited_ids.append(eid)
    for m in _ENTRY_REF_RE.finditer(raw_answer):
        eid = int(m.group(1))
        if eid in allowed_ids and eid not in cited_ids:
            cited_ids.append(eid)

    sources = [
        {"id": eid, "date": allowed[eid].get("date") or "", "title": allowed[eid].get("title") or ""}
        for eid in cited_ids if eid in allowed
    ]
    mood_sources = [
        {"date": md, "mood": moods[md]}
        for md in cited_dates if md in moods
    ]
    answered = bool(d.get("answered")) and bool(answer or facts or interpretations or advice)
    if not answered and not answer:
        answer = "在所选时间范围的日志和心情记录中，没有找到足够依据来回答这个问题。"
    return {
        "answered": answered,
        "answer": answer,
        "facts": facts,
        "interpretations": interpretations,
        "advice": advice,
        "sources": sources,
        "moodSources": mood_sources,
        "limitations": limitations,
    }


def _strip_all_entry_refs_in_text(text):
    """正文只保留自然表达，剥离所有 [日志 #id] / [entry #id] 内部编号标记并清理多余空白。"""
    s = re.sub(r"[ \t]*\[(?:日志|entry)\s*#\s*\d+\]", "", text or "", flags=re.IGNORECASE)
    s = re.sub(r"[ \t]*[\(（][ \t]*[\)）]", "", s)
    s = re.sub(r"[ \t]+([，。！？；：、,.!?;:])", r"\1", s)
    s = re.sub(r"(?m)^\s*(?:参考日志|引用日志|记忆依据)\s*[:：]\s*$", "", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def parse_chat_reply(text, allowed_entries, allowed_moods=None):
    """解析自然多轮记忆对话回复：严格校验提取 [日志 #id] 与心情到独立引用区，正文不留编号标记。"""
    allowed = allowed_entries or {}
    allowed_ids = set(allowed.keys())
    moods = allowed_moods or {}
    raw_text = (text or "").strip()

    cited_ids = []
    for m in _ENTRY_REF_RE.finditer(raw_text):
        eid = int(m.group(1))
        if eid in allowed_ids and eid not in cited_ids:
            cited_ids.append(eid)
    sources = [
        {"id": eid, "date": allowed[eid].get("date") or "", "title": allowed[eid].get("title") or ""}
        for eid in cited_ids if eid in allowed
    ]

    answer = _strip_all_entry_refs_in_text(raw_text)

    cited_dates = []
    for d in re.findall(r"\b\d{4}-\d{2}-\d{2}\b", raw_text):
        if d in moods and d not in cited_dates:
            cited_dates.append(d)
    for m_str, d_str in re.findall(r"(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]", raw_text):
        suffix = "-%02d-%02d" % (int(m_str), int(d_str))
        for full_d in moods:
            if full_d.endswith(suffix) and full_d not in cited_dates:
                cited_dates.append(full_d)
    mood_sources = [{"date": d, "mood": moods[d]} for d in cited_dates if d in moods]

    return {
        "answered": bool(answer),
        "answer": answer or "刚才没有收到完整回复，请再试一次。",
        "facts": [],
        "interpretations": [],
        "advice": [],
        "sources": sources,
        "moodSources": mood_sources,
        "limitations": "",
    }
