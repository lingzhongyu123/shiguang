"""Markdown / JSON 备份导出。"""
import json

from .config import MOOD_EMOJI
from .parser import SECTIONS


def to_markdown(data):
    rows = data["rows"]
    L = ["# 拾光 · 个人成长日志备份", "", "导出时间:" + data["now"], ""]
    L += ["## 个人核心记忆档案", ""]
    for s in SECTIONS:
        L.append("### " + s)
        items = data["profile"]["sections"].get(s) or []
        L += (["- " + x for x in items] if items else ["(暂无)"])
        L.append("")
    changed = [item for item in data["profile"].get("items", []) if item.get("revisions")]
    if changed:
        L += ["## 画像沿革", ""]
        for item in changed:
            L += ["### " + item["section"], ""]
            for version in [*item["revisions"], item]:
                status = "（停用）" if version.get("status") == "deprecated" else ""
                when = version.get("updated") or version.get("lastVerified") or "日期未记录"
                L.append(f"- {when} {version['text']}{status}")
            L.append("")
    L += ["## 待审核记忆", ""]
    L += (["- [%s] %s" % (p["cat"], p["text"]) for p in data["pending"] if p.get('status', 'pending') == 'pending'] or ["(无)"])
    L += ["", "## 未完成记录原文", ""]
    for job in data.get('unfinishedJobs', []):
        L += ['### ' + (job.get('date') or job.get('created_at', '')[:10]), job.get('raw') or '(仅执行快捷指令)', '']
    L += ["", "## 行动事项", ""]
    L += (["- [%s] %s%s" % ("x" if t["done"] else " ", t["text"],
                            "(截止 " + t["due"] + ")" if t["due"] else "")
           for t in data["todos"]] or ["(无)"])
    L += ["", "## 目标", ""]
    L += (["- [%s] %s%s" % (g["status"], g["title"],
                            "(截止 " + g["deadline"] + ")" if g["deadline"] else "")
           for g in data.get("goals", [])] or ["(无)"])
    L += ["", "## 事件时间线", ""]
    L += (["- [%s][%s|%d] %s%s" % (ev["date"] or "", ev["type"], ev["importance"],
                                    ev["title"], " — " + ev["description"] if ev["description"] else "")
           for ev in data.get("events", [])] or ["(无)"])
    L += ["", "## 每日心情", ""]
    L += (["- %s %s %s" % (m["date"], MOOD_EMOJI.get(m["mood"], ""), m["mood"])
           for m in data.get("moods", [])] or ["(无)"])
    L += ["", "## 戒色记录", ""]
    abst_lines = []
    for a in data.get("abstinence", []):
        if a.get("active"):
            abst_lines.append("- [进行中] 始于 %s" % a.get("startDate", ""))
        else:
            note_part = (" — " + a["note"]) if a.get("note") else ""
            abst_lines.append("- %s 至 %s（%d 天）%s" % (
                a.get("startDate", ""), a.get("endDate", ""), int(a.get("days") or 0), note_part
            ))
    L += (abst_lines or ["(无)"])
    if data.get("quickNotes"):
        L += ["", "## 随手记", ""]
        for qn in data["quickNotes"]:
            when = qn.get("createdAt") or qn.get("date") or ""
            L.append("- [%s] %s" % (when, (qn.get("content") or "").replace("\n", " ")))
    if data.get("highlights"):
        L += ["", "## 我的摘录", ""]
        for hl in data["highlights"]:
            src = hl.get("entryDate") or "未注明日期"
            note_s = ("（批注：" + hl["note"] + "）") if hl.get("note") else ""
            L.append("- [%s] “%s”%s" % (src, (hl.get("quote") or "").replace("\n", " "), note_s))
    L += ["", "## 日志全文", ""]
    for e in rows:
        L.append("### " + e["date"] + (" " + e["mode"] if e["mode"] else ""))
        L.append("")
        if e["polished"]:
            L += [e["polished"], ""]
        if e.get("understanding"):
            L += ["**理解与回应**", e["understanding"], ""]
        if e.get("perspective"):
            L += ["**另一个值得考虑的角度（推测）**", e["perspective"], ""]
        if e.get("growth"):
            L += ["**成长观察**", e["growth"], ""]
        if e["summary"]:
            L += ["**内容提炼**", e["summary"], ""]
        if e["advice"]:
            L += ["**观察与建议**"] + ["- " + a.replace("\n", "\n  ") for a in e["advice"]] + [""]
        if e.get("adviceRefs"):
            L += ["**参考历史日志**"] + ["- %s (日志 #%s)" % (r.get("date", ""), r.get("id", "")) for r in e["adviceRefs"]] + [""]
        if e.get("takeaway"):
            L += ["**一句话总结**", ">" + e["takeaway"], ""]
        if e["profileDelta"]:
            L += ["**画像变化**", e["profileDelta"], ""]
        if e["raw"]:
            L += ["<details><summary>原始口述</summary>", "", e["raw"], "", "</details>", ""]
    return "\n".join(L)


def to_json(data):
    return json.dumps({
        "formatVersion": 2,
        "exportedAt": data["now"],
        "profile": data["profile"],
        "pending": data["pending"],
        "todos": data["todos"],
        "goals": data.get("goals", []),
        "events": data.get("events", []),
        "moods": data.get("moods", []),
        "abstinence": data.get("abstinence", []),
        "quickNotes": data.get("quickNotes", []),
        "highlights": data.get("highlights", []),
        "futureLetters": data.get("futureLetters", []),
        "chapters": data.get("chapters", []),
        "almanac": data.get("almanac"),
        "entries": data["rows"],
        "unfinishedJobs": data.get("unfinishedJobs", []),
    }, ensure_ascii=False, indent=2)
