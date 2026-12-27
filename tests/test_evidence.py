"""来源核验和修订后读取使用内存数据库及模拟模型。"""
import json
import unittest
from contextlib import contextmanager
from unittest.mock import patch

if __package__:
    from .test_features import _make_sqlite_db, _ShimConn
else:
    from test_features import _make_sqlite_db, _ShimConn

from app import db, llm, main, parser


class QuoteTests(unittest.TestCase):
    def test_unquoted_claims_missing_refs_and_negation(self):
        allowed = {1: {"date": "2026-12-01", "raw": "我没有去。我不想退组。"}}
        for line in ("原话：我去了 [日志 #1]", "「我去了」", "> 想退组 [日志 #1]"):
            result = parser.check_period_quotes(line, allowed)
            self.assertIn("【AI转述，原文未核实】", result)
            self.assertEqual(parser.check_period_quotes(result, allowed), result)
        for fmt in ("legacy", "recovered"):
            summary = {"mode": "/周总结", "format": fmt, "polished": "原话：我没有去 [日志 #1]"}
            refs = parser.verify_advice_refs(summary, allowed)
            self.assertEqual([r["id"] for r in refs], [1])
            self.assertEqual(summary["polished"], "「我没有去」 2026-12-01 [日志 #1]")

    def test_unverified_quotes_and_real_source_dates(self):
        allowed = {
            1: {"date": "2026-12-01", "raw": "我没  说话", "text": "那天我没有发言"},
            2: {"date": "2026-12-02", "raw": "决定退出", "text": "决定继续", "revised": True},
        }
        polished = "\n".join([
            "> 「我没  说话」 2026-01-01 [日志 #1]",
            "> 「那天我没有发言」 [日志 #1]",
            "> 「决定继续」 2026-12-02 [日志 #2]",
            "> 「决定退出」 2026-12-02 [日志 #2]",
            "> 「我没  说话」 [日志 #2]",
            "> 「无来源」 [日志 #999]",
            "> 「无编号」",
        ])
        for mode in ("/周总结", "/月总结"):
            with self.subTest(mode=mode):
                parsed = parser.parse_json_result(json.dumps({"polished": polished}), "", "2026-12-03", mode)
                refs = parser.verify_advice_refs(parsed, allowed)
                result = parsed["polished"]
                self.assertEqual([r["id"] for r in refs], [1, 2])
                self.assertIn("> 「我没  说话」 2026-12-01 [日志 #1]", result)
                self.assertIn("【整理稿摘录】「那天我没有发言」", result)
                self.assertIn("【修订后正文】「决定继续」", result)
                self.assertEqual(result.count("【AI转述，原文未核实】"), 4)
                self.assertNotIn("999", result)
                self.assertEqual(parser.check_period_quotes(result, allowed), result)

    def test_prompt_uses_revised_text_and_only_available_raw(self):
        records = [
            {"date": "2026-12-01", "id": 1, "text": "整理稿内容", "raw": "原话内容"},
            {"date": "2026-12-02", "id": 2, "text": "纠正后内容", "raw": "已纠正旧义", "revised": True},
        ]
        prompt = llm.build_user_prompt({}, [], [], [], "", "2026-12-03", "/周总结", records)
        self.assertIn("【原始口述】原话内容", prompt)
        self.assertIn("【整理稿】整理稿内容", prompt)
        self.assertIn("【修订后正文】纠正后内容", prompt)
        self.assertNotIn("已纠正旧义", prompt)
        records[0]["text"] = "甲" * (96000 - len(records[1]["text"]))
        prompt = llm.build_user_prompt({}, [], [], [], "", "2026-12-03", "/月总结", records)
        self.assertIn(records[0]["text"], prompt)
        self.assertNotIn("原话内容", prompt)

    def test_daily_prompt_preserves_one_angle_and_excludes_stale_interpretation(self):
        recent = [{"id": 1, "date": "2026-12-01", "raw": "旧口述", "polished": "会后提出疑问",
                   "derivedStale": True, "perspective": "旧猜测"}]
        related = [{"source_type": "entry", "source_id": i, "date": "2026-11-20", "content": f"记录{i}",
                    "derived_stale": True, "prior_ai_note": "旧判断"} for i in range(2, 10)]
        prompt = llm.build_user_prompt({}, [], recent, related, "我总是没想法", "2026-12-02", "")
        self.assertIn("【修订后正文】会后提出疑问", prompt)
        self.assertNotIn("旧猜测", prompt)
        self.assertNotIn("旧判断", prompt)
        self.assertNotIn("旧口述", prompt)
        for i in range(2, 10):
            self.assertIn(f"记录{i}", prompt)
        for instruction in ("独立判断", "真实反例", "允许我纠正", "一次观察不能定性", "不追问", "不强行附建议"):
            self.assertIn(instruction, llm.SYSTEM_PROMPT)


class EvidenceReadTests(unittest.TestCase):
    def setUp(self):
        self.conn = _make_sqlite_db()
        self.addCleanup(self.conn.close)

        @contextmanager
        def local_db():
            yield _ShimConn(self.conn)

        self.enterContext(patch.object(db, "db", local_db))
        self.enterContext(patch.object(db, "vector_ok", return_value=False))

    def test_ask_history_index_and_user_view_suppress_old_analysis(self):
        for i in range(1, 28):
            self.conn.execute(
                "INSERT INTO entries(date,raw,polished,summary,takeaway,understanding,perspective,derived_stale)"
                " VALUES(?, '旧口述', '修订正文', '旧摘要', '旧要点', '旧理解', '旧猜测', 1)",
                (f"2026-12-{i:02}",),
            )
        self.conn.execute("INSERT INTO events(title, source_entry) VALUES('旧事件',1)")
        ctx = main._prepare_ask(main.AskBody(
            question="最近怎么样", history=[{"role": "assistant", "content": "旧回答", "sourceIds": [1]}]))
        self.assertGreater(ctx["digest_count"], 0)
        for prompt in (ctx["prompt"], str(ctx["chat_messages"])):
            self.assertIn("修订正文", prompt)
            self.assertNotIn("旧", prompt)
        self.assertEqual(main.list_events(), [])
        entry = main.get_entry(1)
        self.assertTrue(entry["derivedStale"])
        self.assertEqual(entry["summary"], "")
        self.assertEqual(entry["perspective"], "")
        self.assertEqual(entry["events"], [])
        backup = main._export_data(for_backup=True)
        self.assertEqual(backup["rows"][-1]["summary"], "旧摘要")
        self.assertEqual(backup["rows"][-1]["raw"], "旧口述")
        self.assertEqual(backup["events"][0]["title"], "旧事件")

    def test_old_summary_read_rechecks_sources_and_restores_inline_ids(self):
        self.conn.execute("INSERT INTO entries(id,date,raw,polished) VALUES(11,'2026-12-01','原话','整理稿')")
        self.conn.execute(
            "INSERT INTO entries(id,date,mode,polished,advice_refs) VALUES(12,'2026-12-03','/周总结',?,?)",
            ("> 「原话」 2026-12-01 [日志 #1]\n> 「整理稿」 2026-12-01 [日志 #1]",
             json.dumps([{"id": 11, "originalId": 1, "date": "2026-12-01"}])),
        )
        summary = main.get_entry(12)
        self.assertIn("> 「原话」 2026-12-01 [日志 #11]", summary["polished"])
        self.assertIn("【整理稿摘录】「整理稿」", summary["polished"])
        self.conn.execute("UPDATE entries SET polished='修订',content_version=2 WHERE id=11")
        self.assertNotIn("「原话」", main.get_entry(12)["polished"])
        self.conn.execute("DELETE FROM entries WHERE id=11")
        summary = main.get_entry(12)
        self.assertEqual(summary["adviceRefs"], [])
        self.assertNotIn("[日志 #", summary["polished"])


if __name__ == "__main__":
    unittest.main()
