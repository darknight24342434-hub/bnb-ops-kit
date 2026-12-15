"""Offline checks: no model invocation, credentials, database or messages."""
import unittest
import pathlib
import sys
from unittest import mock
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import ai_poller as m


class ReplyGuardTests(unittest.TestCase):
    def test_payment_claims_are_replaced(self):
        for reply in ["已確認收到匯款 $24,200，謝謝您", "您的訂金已入帳", "已收款，訂房完成", "尾款已經收到", "已經入帳囉"]:
            with self.subTest(reply=reply):
                self.assertIn("請管家協助查核", m.apply_payment_reply_guard(reply))

    def test_non_payment_answers_and_pending_verification_are_preserved(self):
        for reply in ["會請管家查核匯款是否入帳", "目前尚未入帳，需再查核", "早餐九點可以", "謝謝您提供資料", "已收到您的入住需求"]:
            with self.subTest(reply=reply):
                self.assertEqual(m.apply_payment_reply_guard(reply), reply)

    def test_generation_applies_payment_guard_and_logs_reason(self):
        with mock.patch.object(m, 'enrich_item_with_local_history', side_effect=lambda x: x), \
             mock.patch.object(m.bridge, 'build_prompt', return_value='fixture'), \
             mock.patch.object(m, 'load_codex_config', return_value={}), \
             mock.patch.object(m, 'media_paths', return_value=[]), \
             mock.patch.object(m, 'run_codex', return_value='已確認收到匯款 $24,200'), \
             mock.patch.object(m.bridge, 'log_event') as log:
            reply = m.generate_codex_reply({}, {'id': 'fixture', 'text': '已匯款', 'message_type': 'text'})
        self.assertIn('請管家協助查核', reply)
        self.assertEqual(log.call_args.kwargs['reason'], 'payment_confirmation_requires_owner')

    def test_llm_history_is_not_labeled_owner(self):
        self.assertEqual(m._local_history_role_label({'direction': 'oa', 'biz_id': '__LLM_RESPONSE'}), 'LINE 自動回覆')

    def test_closing_ack_does_not_hide_other_unanswered_questions(self):
        item = {'text': '謝謝', 'unanswered_messages': [{'text': '早餐幾點'}, {'text': '謝謝'}]}
        self.assertEqual(m.apply_contextual_reply_guard(item, '早餐由管家協助確認'), '早餐由管家協助確認')


    def test_change_requests_cannot_be_reported_as_completed(self):
        for reply in ["可以的～那晚餐就改為燒肉，方便拍攝燒肉的部分😊", "已幫您更改晚餐", "房型已調整好了", "已替您安排加床"]:
            with self.subTest(reply=reply):
                self.assertIn("請管家協助確認", m.apply_booking_change_reply_guard(reply))

    def test_change_guard_preserves_other_answers_and_pending_language(self):
        reply="退房時間是11點。晚餐已幫您改成燒肉。"
        guarded=m.apply_booking_change_reply_guard(reply)
        self.assertTrue(guarded.startswith("退房時間是11點。"))
        self.assertNotIn("已幫您改成",guarded)
        for text in ["會請管家確認能否改為燒肉", "房型尚未更改", "已收到您的需求", "可以加床，每張1000元"]:
            self.assertEqual(m.apply_booking_change_reply_guard(text),text)

    def test_post_inbound_ai_evidence_is_separate_from_guest_question(self):
        item={"line_ai_replies":[{"at":"fixture-time","text":"官網日期反灰不能判斷滿房"}]}
        context=m.line_ai_followup_context(item)
        self.assertIn("客人本題之後",context)
        self.assertIn("官網日期反灰不能判斷滿房",context)
        self.assertIn("已提供的日期、人數或需求不可重問",context)
        self.assertEqual(m.line_ai_followup_context({}),"")
        self.assertLess(len(m.line_ai_followup_context({"line_ai_replies":[{"text":"字"*10000}]*30})),6600)

    def test_followup_evidence_is_in_real_prompt_and_within_existing_budget(self):
        context=m.line_ai_followup_context({"line_ai_replies":[{"text":"錯誤答案"*500,"at":"fixture"}]*10})
        item={"text":"假日優惠券能用嗎", "_line_ai_followup_context":context,
              "history":[{"role":"user","text":"歷史"*1000}]*20}
        with mock.patch.object(m.bridge,'select_relevant_knowledge',return_value='優惠券需確認適用條件'):
            prompt=m.bridge.build_prompt({},item)
        self.assertIn("客人本題之後",prompt)
        self.assertIn("假日優惠券能用嗎",prompt)
        self.assertLessEqual(len(prompt),m.bridge.PROMPT_BUDGET_CHARS+2000)

    def test_generation_supplies_followup_context_and_guards_change_promise(self):
        item={"id":"fixture","text":"晚餐改為燒肉可以嗎","message_type":"text",
              "line_ai_replies":[{"text":"錯誤答案","at":"fixture-time"}]}
        with mock.patch.object(m, 'enrich_item_with_local_history', side_effect=lambda x:x), \
             mock.patch.object(m.bridge, 'build_prompt', return_value='fixture') as build, \
             mock.patch.object(m, 'load_codex_config', return_value={}), \
             mock.patch.object(m, 'media_paths', return_value=[]), \
             mock.patch.object(m, 'run_codex', return_value='那晚餐就改為燒肉'), \
             mock.patch.object(m.bridge, 'log_event') as log:
            reply=m.generate_codex_reply({},item)
        self.assertIn('請管家協助確認',reply)
        self.assertIn('錯誤答案',build.call_args.args[1]['_line_ai_followup_context'])
        self.assertEqual(log.call_args.kwargs['reason'],'booking_change_requires_owner')


if __name__ == '__main__':
    unittest.main()
