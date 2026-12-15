# -*- coding: utf-8 -*-
"""AI小幫手拉取橋接輪詢器單元測試（假資料、假端點；不碰網路、不碰 hermes、不碰雲端）。

驗四件事（派工單指定）＋授權熔斷加測：
  1. token 缺失即熔斷（load_token 拋 CircuitOpen；main 全流程寫熔斷檔且一發請求都沒送）
  2. HTTP 200 但 body 非 ok 一律當失敗（pending 與 reply 兩端都測）
  3. 生成錯誤不外送（generate 失敗時 post_reply 一次都不被叫）
  4. 執行鎖互斥（O_CREAT|O_EXCL：第二支拿不到；過期鎖可接手）
"""
from __future__ import annotations

import json
import hashlib
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import poller  # noqa: E402


def fake_config(tmp: pathlib.Path, **overrides) -> dict:
    config = {
        "worker_base_url": "https://fake-endpoint.invalid",
        "poll_interval_sec": 20,
        "token_path": str(tmp / "no_such_token.secret"),
        "hermes_exe": str(tmp / "no_such_hermes.exe"),
        "hermes_timeout_sec": 5,
        "http_timeout_sec": 5,
        "knowledge_dir": str(tmp / "knowledge"),
    }
    config.update(overrides)
    return config


def fake_config_with_qa(tmp: pathlib.Path, **overrides) -> dict:
    knowledge = tmp / "knowledge"
    knowledge.mkdir(exist_ok=True)
    (knowledge / "qa.md").write_text(
        "# QA\n價目表：淡季平日 10000 元。\n\n### Q1. 停車位\n每棟兩個車位。\n\n"
        "### Q6. 寵物入住\n寵物規則答案。\n\n"
        "### Q7. 匯款確認\n由管家查核。\n\n"
        "### Q12. 尾款\n尾款規則。\n\n"
        "### Q57. 夜衝\n原則 5 折，實際金額轉管家，不得自行套算。\n",
        encoding="utf-8",
    )
    (knowledge / "core.md").write_text("核心規則", encoding="utf-8")
    return fake_config(
        tmp,
        knowledge_dir=str(knowledge),
        qa_file="qa.md",
        knowledge_always_files=["core.md"],
        **overrides,
    )


class PollerTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._tmpdir.name)
        self._saved = {
            name: getattr(poller, name)
            for name in ("BREAKER_PATH", "LOCK_PATH", "LOG_PATH", "AGENTS_PATH", "USAGE_PATH")
        }
        poller.BREAKER_PATH = self.tmp / "circuit_breaker.json"
        poller.LOCK_PATH = self.tmp / "poller.lock"
        poller.reset_item_backoff()
        poller._MEDIA_SYNCED_IDS.clear()
        poller.LOG_PATH = self.tmp / "poller.log"
        poller.AGENTS_PATH = self.tmp / "AGENTS.md"
        poller.USAGE_PATH = self.tmp / "last_usage.json"

    def tearDown(self) -> None:
        for name, value in self._saved.items():
            setattr(poller, name, value)
        self._tmpdir.cleanup()


# --------------------------------------------------------------------------- #
# 1. token 缺失即熔斷
# --------------------------------------------------------------------------- #
class TokenMissingTripsBreaker(PollerTestBase):
    def test_load_token_missing_raises_circuit_open(self) -> None:
        config = fake_config(self.tmp)
        with self.assertRaises(poller.CircuitOpen) as ctx:
            poller.load_token(config)
        self.assertEqual(ctx.exception.reason, "token_missing")

    def test_main_writes_breaker_and_sends_nothing_when_token_missing(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "load_config", return_value=config), \
             mock.patch.object(poller, "http_json") as fake_http:
            exit_code = poller.main(["--once"])
        self.assertEqual(exit_code, 2)
        self.assertTrue(poller.BREAKER_PATH.exists(), "熔斷檔必須落地")
        breaker = json.loads(poller.BREAKER_PATH.read_text(encoding="utf-8"))
        self.assertEqual(breaker["reason"], "token_missing")
        fake_http.assert_not_called()
        # 熔斷檔在場時，下一次啟動直接不跑（保活排程不會變重試風暴）
        with mock.patch.object(poller, "load_config", return_value=config), \
             mock.patch.object(poller, "http_json") as fake_http_2:
            self.assertEqual(poller.main(["--once"]), 3)
        fake_http_2.assert_not_called()

    def test_unreadable_token_raises_circuit_open(self) -> None:
        bad = self.tmp / "empty.secret"
        bad.write_text("   \n", encoding="utf-8")
        config = fake_config(self.tmp, token_path=str(bad))
        with self.assertRaises(poller.CircuitOpen) as ctx:
            poller.load_token(config)
        self.assertEqual(ctx.exception.reason, "token_unreadable")


class LocalWorkerConfig(PollerTestBase):
    def test_load_config_accepts_local_loopback_http_only(self) -> None:
        config_path = self.tmp / "config.json"
        config_path.write_text(
            json.dumps(fake_config(self.tmp, worker_base_url="http://127.0.0.1:8787")),
            encoding="utf-8",
        )
        with mock.patch.object(poller, "CONFIG_PATH", config_path):
            self.assertEqual(
                poller.load_config()["worker_base_url"],
                "http://127.0.0.1:8787",
            )

    def test_load_config_rejects_non_loopback_http(self) -> None:
        config_path = self.tmp / "config.json"
        config_path.write_text(
            json.dumps(fake_config(self.tmp, worker_base_url="http://192.0.2.10:8787")),
            encoding="utf-8",
        )
        with mock.patch.object(poller, "CONFIG_PATH", config_path):
            with self.assertRaises(poller.CircuitOpen) as ctx:
                poller.load_config()
        self.assertEqual(ctx.exception.reason, "config_bad_base_url")


# --------------------------------------------------------------------------- #
# 2. HTTP 200 但 body 非 ok 一律當失敗
# --------------------------------------------------------------------------- #
class Http200NotOkIsFailure(PollerTestBase):
    def test_pending_200_ok_false_is_round_failure(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "http_json", return_value=(200, {"ok": False, "error": "boom"})):
            with self.assertRaises(poller.RoundFailure):
                poller.fetch_pending(config, "fake-token")

    def test_pending_200_non_json_is_round_failure(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "http_json", return_value=(200, None)):
            with self.assertRaises(poller.RoundFailure):
                poller.fetch_pending(config, "fake-token")

    def test_pending_200_ok_true_returns_items(self) -> None:
        config = fake_config(self.tmp)
        items = [{"id": "a1", "text": "hi"}]
        with mock.patch.object(poller, "http_json", return_value=(200, {"ok": True, "items": items})):
            self.assertEqual(poller.fetch_pending(config, "fake-token"), items)

    def test_pending_response_archives_media_even_when_no_reply_item_exists(self) -> None:
        config = fake_config(self.tmp)
        media_sync = [{"id": "image-1", "media": {"download_path": "/there/bridge/media/image-1"}}]
        with mock.patch.object(
            poller,
            "http_json",
            return_value=(200, {"ok": True, "items": [], "media_sync": media_sync}),
        ), mock.patch.object(poller, "download_media_reference", return_value=self.tmp / "image-1.jpg") as download:
            self.assertEqual(poller.fetch_pending(config, "fake-token"), [])

        download.assert_called_once_with(config, "fake-token", "image-1", media_sync[0]["media"])

    def test_reply_200_ok_false_is_item_failure(self) -> None:
        config = fake_config(self.tmp)
        body = {"ok": False, "error": "guard_rejected"}
        with mock.patch.object(poller, "http_json", return_value=(200, body)):
            with self.assertRaises(poller.ItemFailure) as ctx:
                poller.post_reply(config, "fake-token", "a1", "回覆文字")
        self.assertIn("guard_rejected", str(ctx.exception))

    def test_reply_200_ok_true_but_not_sent_is_item_failure(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "http_json", return_value=(200, {"ok": True, "sent": False})):
            with self.assertRaises(poller.ItemFailure):
                poller.post_reply(config, "fake-token", "a1", "回覆文字")

    def test_reply_200_review_handoff_succeeds(self) -> None:
        config = fake_config(self.tmp)
        response = {
            "ok": True,
            "sent": False,
            "blocked": True,
            "review_item_id": "review-1",
        }
        with mock.patch.object(poller, "http_json", return_value=(200, response)):
            body = poller.post_reply(config, "fake-token", "a1", "draft")
        self.assertFalse(body["sent"])
        self.assertEqual(body["review_item_id"], "review-1")

    def test_reply_200_ok_true_sent_true_succeeds(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "http_json", return_value=(200, {"ok": True, "sent": True})):
            body = poller.post_reply(config, "fake-token", "a1", "回覆文字")
        self.assertTrue(body["sent"])

    def test_unauthorized_trips_circuit_from_both_endpoints(self) -> None:
        config = fake_config(self.tmp)
        with mock.patch.object(poller, "http_json", return_value=(401, {"ok": False, "error": "unauthorized"})):
            with self.assertRaises(poller.CircuitOpen):
                poller.fetch_pending(config, "fake-token")
            with self.assertRaises(poller.CircuitOpen):
                poller.post_reply(config, "fake-token", "a1", "回覆文字")
        # body 說 unauthorized 但狀態碼 200：一樣熔斷（別只看狀態碼）
        with mock.patch.object(poller, "http_json", return_value=(200, {"ok": False, "error": "unauthorized"})):
            with self.assertRaises(poller.CircuitOpen):
                poller.fetch_pending(config, "fake-token")


# --------------------------------------------------------------------------- #
# 3. 生成錯誤不外送
# --------------------------------------------------------------------------- #
class GenerationErrorNeverSent(PollerTestBase):
    def test_generate_failure_skips_post(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "a1", "text": "請問今晚有空房嗎"}
        with mock.patch.object(
            poller, "generate_reply", side_effect=poller.GenerationError("hermes rc=1")
        ), mock.patch.object(poller, "post_reply") as fake_post:
            handled = poller.process_item(config, "fake-token", item)
        self.assertFalse(handled)
        fake_post.assert_not_called()
        log_text = poller.LOG_PATH.read_text(encoding="utf-8")
        self.assertIn("generate_failed", log_text)
        # 日誌只記 id 與錯誤，不記客人訊息內容
        self.assertNotIn("請問今晚有空房嗎", log_text)

    def test_hermes_rc_nonzero_or_empty_stdout_is_generation_error(self) -> None:
        config = fake_config_with_qa(self.tmp)
        item = {"id": "a1", "text": "hi", "history": [], "booking_context": {}}
        fake_proc = mock.Mock(returncode=1, stdout=b"", stderr=b"agent failed: x")
        with mock.patch.object(poller, "call_hermes", return_value=fake_proc) as fake_call:
            with self.assertRaises(poller.GenerationError):
                poller.generate_reply(config, item)
        fake_call.assert_called_once()
        fake_proc_empty = mock.Mock(returncode=0, stdout=b"   \n", stderr=b"")
        with mock.patch.object(poller, "call_hermes", return_value=fake_proc_empty) as fake_call_empty:
            with self.assertRaises(poller.GenerationError):
                poller.generate_reply(config, item)
        fake_call_empty.assert_called_once()

    def test_generate_success_posts_reply(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "a1", "text": "hi"}
        with mock.patch.object(poller, "generate_reply", return_value="您好，還有空房喔"), \
             mock.patch.object(poller, "post_reply", return_value={"ok": True, "sent": True}) as fake_post:
            handled = poller.process_item(config, "fake-token", item)
        self.assertTrue(handled)
        fake_post.assert_called_once_with(config, "fake-token", "a1", "您好，還有空房喔")


    def test_generate_successful_review_handoff_is_not_retried(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "a1", "text": "hi"}
        outcome = {"ok": True, "sent": False, "blocked": True, "review_item_id": "review-1"}
        with mock.patch.object(poller, "generate_reply", return_value="draft"), \
             mock.patch.object(poller, "post_reply", return_value=outcome):
            handled = poller.process_item(config, "fake-token", item)
        self.assertTrue(handled)
        self.assertIn("review_drafted", poller.LOG_PATH.read_text(encoding="utf-8"))


class KnowledgeSelection(PollerTestBase):
    def _write_qa(self) -> dict:
        return fake_config_with_qa(self.tmp)

    def _write_occupancy_qa(self) -> dict:
        config = self._write_qa()
        qa_path = pathlib.Path(config["knowledge_dir"]) / config["qa_file"]
        with qa_path.open("a", encoding="utf-8") as handle:
            handle.write(
                "\n### Q2. 烤肉\n烤肉規則。\n"
                "\n### Q3. 早餐\n早餐規則。\n"
                "\n### Q4. 訂房\n訂房規則。\n"
                "\n### Q5. 包棟\n包棟規則。\n"
                "\n### Q10. 人數調整費用\n依實際入住房型計費；增房依核定折扣重算，不能低於最低包棟房型價。\n"
                "\n### Q25. 人數\n房型人數規則。\n"
                "\n### Q26. 加床\n不增房只加單人床，每床1000元，每棟最多4床；計價期間待確認，不自行推定每晚。\n"
                "\n### Q27. 小孩\n兒童不佔床規則。\n"
                "\n### Q28. 報價\n報價規則。\n"
                "\n### Q31. 早餐與晚餐\n餐飲規則。\n"
                "\n### Q33. 套餐多一個人費用\n套餐依餐飲規則確認。\n"
                "\n### Q37. 烤肉瓦斯\n瓦斯規則。\n"
            )
        return config

    def test_occupancy_adjustments_always_include_room_and_bed_pricing(self) -> None:
        config = self._write_occupancy_qa()
        for query in (
            "加人的費用怎算？", "加人費用", "多一個人", "多1位", "多兩個大人",
            "多一張單人床", "多一床", "只要多一床不增加房間", "可以加單人床嗎",
            "調整人數", "增房", "增加房型", "可以加床嗎",
        ):
            with self.subTest(query=query):
                context = poller.select_relevant_knowledge(config, query)
                self.assertIn("### Q10.", context)
                self.assertIn("### Q26.", context)
                self.assertIn("每床1000元", context)
                self.assertIn("每棟最多4床", context)
                self.assertIn("不自行推定每晚", context)

    def test_occupancy_pair_survives_multi_topic_section_cap(self) -> None:
        config = self._write_occupancy_qa()
        context = poller.select_relevant_knowledge(config, "訂房想問早餐、烤肉、包棟、帶狗及加人費用")
        headings = [line for line in context.splitlines() if line.startswith("### Q")]
        self.assertTrue(headings[0].startswith("### Q10."))
        self.assertTrue(headings[1].startswith("### Q26."))
        self.assertEqual(len(headings), 6)

    def test_meal_and_bedding_adjustments_do_not_select_occupancy_pricing(self) -> None:
        config = self._write_occupancy_qa()
        for query in (
            "早餐多一份", "套餐多一個人", "套餐加人費用怎算？", "烤肉人數調整",
            "額外一床被子", "多一床棉被", "可以加床單嗎", "早餐加一位", "包棟的套餐多一個人",
        ):
            with self.subTest(query=query):
                context = poller.select_relevant_knowledge(config, query)
                self.assertNotIn("### Q10.", context)
                self.assertNotIn("### Q26.", context)

    def test_child_non_bed_rule_is_preserved_with_occupancy_pair(self) -> None:
        config = self._write_occupancy_qa()
        context = poller.select_relevant_knowledge(config, "加人是一個小孩，不佔床怎麼算？")
        self.assertIn("### Q10.", context)
        self.assertIn("### Q26.", context)
        self.assertIn("### Q27.", context)
        self.assertIn("兒童不佔床規則", context)

    def test_lodging_and_meal_in_separate_clauses_keep_occupancy_pair(self) -> None:
        config = self._write_occupancy_qa()
        context = poller.select_relevant_knowledge(config, "包棟多一個人，早餐多一份")
        self.assertIn("### Q10.", context)
        self.assertIn("### Q26.", context)
        self.assertIn("### Q3.", context)

    def test_explicit_lodging_and_breakfast_in_same_clause_keep_pair(self) -> None:
        config = self._write_occupancy_qa()
        context = poller.select_relevant_knowledge(config, "包棟多一個人要加多少 早餐也有嗎")
        self.assertIn("### Q10.", context)
        self.assertIn("### Q26.", context)
        self.assertIn("### Q3.", context)

    def test_ordinary_booking_and_food_queries_do_not_gain_occupancy_pair(self) -> None:
        config = self._write_occupancy_qa()
        for query in ("如何訂房", "烤肉需要什麼", "包棟怎麼訂", "有早餐嗎", "帶狗入住可以嗎"):
            with self.subTest(query=query):
                context = poller.select_relevant_knowledge(config, query)
                self.assertNotIn("### Q10.", context)
                self.assertNotIn("### Q26.", context)

    def test_unanswered_bundle_keeps_earlier_occupancy_pricing(self) -> None:
        config = self._write_occupancy_qa()
        prompt = poller.build_prompt(config, {
            "text": "另外早餐多一份",
            "unanswered_messages": [
                {"text": "加人的費用怎算？"},
                {"text": "另外早餐多一份"},
            ],
        })
        self.assertIn("### Q10.", prompt)
        self.assertIn("### Q26.", prompt)
        self.assertIn("### Q3.", prompt)
        self.assertIn("每床1000元", prompt)

    def test_qa_content_is_reread_for_each_query_without_restart(self) -> None:
        config = self._write_occupancy_qa()
        with mock.patch.object(poller, "_read_doc", side_effect=[
            "### Q10. 人數\n房型規則。\n### Q26. 加床\n舊版單人床說明。\n",
            "### Q10. 人數\n房型規則。\n### Q26. 加床\n新版單人床說明。\n",
        ]) as read_doc:
            before = poller.select_relevant_knowledge(config, "加人費用")
            after = poller.select_relevant_knowledge(config, "加人費用")
        self.assertIn("舊版單人床說明", before)
        self.assertIn("新版單人床說明", after)
        self.assertNotIn("舊版單人床說明", after)
        self.assertEqual(read_doc.call_count, 2)

    def test_pet_alias_selects_pet_question(self) -> None:
        config = self._write_qa()
        context = poller.select_relevant_knowledge(config, "請問可以帶狗入住嗎？")
        self.assertIn("Q6", context)
        self.assertIn("寵物規則答案", context)

    def test_payment_selects_both_payment_questions(self) -> None:
        config = self._write_qa()
        context = poller.select_relevant_knowledge(config, "我已經匯款了")
        self.assertIn("Q7", context)
        self.assertIn("Q12", context)

    def test_night_rush_never_includes_price_preamble(self) -> None:
        config = self._write_qa()
        context = poller.select_relevant_knowledge(config, "夜衝是多少錢？")
        self.assertIn("Q57", context)
        self.assertIn("不得自行套算", context)
        self.assertNotIn("淡季平日 10000", context)

    def test_agents_uses_only_always_files(self) -> None:
        config = self._write_qa()
        knowledge = pathlib.Path(config["knowledge_dir"])
        (knowledge / "core.md").write_text("核心規則", encoding="utf-8")
        config["knowledge_always_files"] = ["core.md"]
        result = poller.ensure_knowledge_file(config).read_text(encoding="utf-8")
        self.assertIn("核心規則", result)
        self.assertNotIn("寵物規則答案", result)


class ItemBackoffSafety(PollerTestBase):
    def test_failure_backoff_then_success_clears_state(self) -> None:
        with mock.patch.object(poller.time, "time", return_value=1000.0):
            poller._note_failure("a1", "generate_failed")
            self.assertTrue(poller._should_skip("a1"))
        self.assertEqual(poller._ITEM_ATTEMPTS["a1"], 1)
        poller._note_success("a1")
        self.assertFalse(poller._should_skip("a1"))
        self.assertNotIn("a1", poller._ITEM_ATTEMPTS)

    def test_max_attempts_gives_up_without_next_try(self) -> None:
        with mock.patch.object(poller.time, "time", return_value=1000.0):
            for _ in range(poller.ITEM_MAX_ATTEMPTS):
                poller._note_failure("a1", "reply_rejected")
        self.assertTrue(poller._should_skip("a1"))
        self.assertNotIn("a1", poller._ITEM_NEXT_TRY)

    def test_tracking_is_bounded(self) -> None:
        old_limit = poller.ITEM_TRACKING_MAX
        poller.ITEM_TRACKING_MAX = 3
        try:
            for number in range(5):
                poller._note_failure(f"id-{number}", "test")
            self.assertLessEqual(len(poller._ITEM_ATTEMPTS), 3)
            self.assertNotIn("id-0", poller._ITEM_ATTEMPTS)
        finally:
            poller.ITEM_TRACKING_MAX = old_limit

    def test_reply_unauthorized_reaches_main_breaker(self) -> None:
        config = fake_config_with_qa(self.tmp)
        token = self.tmp / "token.secret"
        token.write_text("placeholder", encoding="utf-8")
        config["token_path"] = str(token)
        item = {"id": "a1", "text": "停車"}
        with mock.patch.object(poller, "load_config", return_value=config), \
             mock.patch.object(poller, "load_token", return_value="fake-token"), \
             mock.patch.object(poller, "fetch_pending", return_value=[item]), \
             mock.patch.object(poller, "generate_reply", return_value="回覆"), \
             mock.patch.object(poller, "post_reply", side_effect=poller.CircuitOpen("unauthorized")):
            exit_code = poller.main(["--once"])
        self.assertEqual(exit_code, 2)
        breaker = json.loads(poller.BREAKER_PATH.read_text(encoding="utf-8"))
        self.assertEqual(breaker["reason"], "unauthorized")


class SupersededWorkSafety(PollerTestBase):
    def test_exact_worker_decisions_preserve_structured_details(self) -> None:
        config = fake_config(self.tmp)
        for error, reason in (
            ("already_replied", None),
            ("stale_conversation", "guest_followup_after_inbound"),
            ("stale_conversation", "oa_replied_after_inbound"),
        ):
            with self.subTest(error=error, reason=reason):
                body = {"ok": False, "error": error, "reason": reason}
                with mock.patch.object(poller, "http_json", return_value=(409, body)):
                    with self.assertRaises(poller.DeferredWork) as raised:
                        poller.post_reply(config, "fake-token", "a1", "draft")
                self.assertEqual(raised.exception.status, 409)
                self.assertEqual(raised.exception.error_code, error)
                self.assertEqual(raised.exception.reason, reason or "")

    def test_other_responses_are_not_terminal_decisions(self) -> None:
        config = fake_config(self.tmp)
        for status, body in (
            (409, {"ok": False, "error": "paused"}),
            (503, {"ok": False, "error": "freshness_unavailable"}),
            (409, {"ok": False, "error": "stale_conversation"}),
            (409, {"ok": False, "error": "stale_conversation", "reason": "unknown"}),
            (409, {"ok": True, "error": "already_replied"}),
            (409, None),
            (200, {"ok": False, "error": "already_replied"}),
            (200, {"ok": False, "error": "stale_conversation", "reason": "guest_followup_after_inbound"}),
            (500, {"ok": False, "error": "already_replied"}),
        ):
            with self.subTest(status=status, body=body):
                with mock.patch.object(poller, "http_json", return_value=(status, body)):
                    with self.assertRaises(poller.ItemFailure) as raised:
                        poller.post_reply(config, "fake-token", "a1", "draft")
                self.assertNotIsInstance(raised.exception, poller.DeferredWork)

    def test_superseded_same_id_is_not_regenerated_or_reported_as_delivered(self) -> None:
        config = fake_config(self.tmp)
        for error, reason in (
            ("already_replied", ""),
            ("stale_conversation", "guest_followup_after_inbound"),
            ("stale_conversation", "oa_replied_after_inbound"),
        ):
            with self.subTest(error=error, reason=reason):
                poller.reset_item_backoff()
                item = {"id": "late-a", "text": "[圖片]", "message_type": "image"}
                body = {"ok": False, "error": error, "reason": reason}
                with mock.patch.object(poller, "prepare_item_media") as media, \
                     mock.patch.object(poller, "generate_reply", return_value="draft") as generate, \
                     mock.patch.object(poller, "http_json", return_value=(409, body)) as http, \
                     mock.patch.object(poller, "log_event") as log:
                    self.assertFalse(poller.process_item(config, "fake-token", item))
                    with mock.patch.object(poller.time, "time", return_value=10**12):
                        self.assertFalse(poller.process_item(config, "fake-token", item))
                media.assert_called_once()
                generate.assert_called_once()
                http.assert_called_once()
                self.assertNotIn("late-a", poller._ITEM_ATTEMPTS)
                self.assertNotIn("late-a", poller._ITEM_NEXT_TRY)
                self.assertEqual([call.args[0] for call in log.call_args_list], ["item_deferred"])
                self.assertFalse(log.call_args.kwargs["sent"])
                self.assertEqual(log.call_args.kwargs["scope"], "current_process")
                self.assertEqual(
                    log.call_args.kwargs["reconciliation_required"],
                    reason == "guest_followup_after_inbound",
                )

    def test_newer_id_still_processes_and_keeps_earlier_context(self) -> None:
        config = fake_config(self.tmp)
        a = {"id": "late-a", "text": "請問停車？"}
        b = {
            "id": "new-b", "text": "另外可以帶狗吗？",
            "unanswered_messages": [dict(a), {"id": "new-b", "text": "另外可以帶狗吗？"}],
        }
        with mock.patch.object(poller, "prepare_item_media"), \
             mock.patch.object(poller, "generate_reply", return_value="draft") as generate, \
             mock.patch.object(poller, "post_reply", side_effect=[
                 poller.DeferredWork(409, "stale_conversation", "guest_followup_after_inbound"),
                 {"ok": True, "sent": False, "blocked": True, "review_item_id": "review-b"},
             ]) as post:
            self.assertFalse(poller.process_item(config, "fake-token", a))
            self.assertTrue(poller.process_item(config, "fake-token", b))
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(post.call_count, 2)
        self.assertEqual([m["id"] for m in generate.call_args.args[1]["unanswered_messages"]], ["late-a", "new-b"])
        self.assertTrue(poller._should_skip("late-a"))
        self.assertFalse(poller._should_skip("new-b"))

    def test_paused_freshness_and_transport_still_use_normal_backoff(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "retry-a", "text": "question"}
        outcomes = (
            (409, {"ok": False, "error": "paused"}),
            (503, {"ok": False, "error": "freshness_unavailable"}),
            poller.TransportError("connection refused"),
        )
        for outcome in outcomes:
            with self.subTest(outcome=outcome):
                poller.reset_item_backoff()
                http_args = {"side_effect": outcome} if isinstance(outcome, Exception) else {"return_value": outcome}
                with mock.patch.object(poller, "prepare_item_media"), \
                     mock.patch.object(poller, "generate_reply", return_value="draft") as generate, \
                     mock.patch.object(poller, "http_json", **http_args), \
                     mock.patch.object(poller.time, "time", return_value=1000.0):
                    self.assertFalse(poller.process_item(config, "fake-token", item))
                    self.assertFalse(poller.process_item(config, "fake-token", item))
                generate.assert_called_once()
                self.assertEqual(poller._ITEM_ATTEMPTS["retry-a"], 1)
                self.assertNotIn("retry-a", poller._ITEM_DEFERRED)
                with mock.patch.object(poller.time, "time", return_value=1061.0):
                    self.assertFalse(poller._should_skip("retry-a"))

    def test_deferred_tracking_is_bounded_and_resettable(self) -> None:
        with mock.patch.object(poller, "ITEM_TRACKING_MAX", 3), \
             mock.patch.object(poller, "log_event"):
            for number in range(5):
                poller._note_deferred(str(number), poller.DeferredWork(409, "already_replied"))
            self.assertEqual(len(poller._ITEM_DEFERRED), 3)
            self.assertNotIn("0", poller._ITEM_DEFERRED)
            poller.reset_item_backoff()
            self.assertEqual(poller._ITEM_DEFERRED, {})
            self.assertFalse(poller._should_skip("4"))


# --------------------------------------------------------------------------- #
# 4. 執行鎖互斥
# --------------------------------------------------------------------------- #
class LockMutualExclusion(PollerTestBase):
    def test_second_acquire_fails_while_lock_fresh(self) -> None:
        lock = self.tmp / "mutex.lock"
        self.assertTrue(poller.acquire_lock(lock))
        self.assertFalse(poller.acquire_lock(lock), "鎖還新鮮時第二支必須拿不到")
        poller.release_lock(lock)
        self.assertTrue(poller.acquire_lock(lock), "釋放後要拿得回來")
        poller.release_lock(lock)

    def test_stale_lock_can_be_taken_over(self) -> None:
        lock = self.tmp / "stale.lock"
        self.assertTrue(poller.acquire_lock(lock))
        ancient = 1_000_000_000  # 2001 年
        os.utime(lock, (ancient, ancient))
        self.assertTrue(
            poller.acquire_lock(lock, max_age_sec=60),
            "鎖齡超過上限＝上一支已死，必須可接手",
        )
        poller.release_lock(lock)

    def test_main_skips_round_when_lock_busy(self) -> None:
        config = fake_config(self.tmp)
        self.assertTrue(poller.acquire_lock(poller.LOCK_PATH))
        try:
            with mock.patch.object(poller, "load_config", return_value=config), \
                 mock.patch.object(poller, "http_json") as fake_http:
                exit_code = poller.main(["--once"])
            self.assertEqual(exit_code, poller.EXIT_LOCK_BUSY)
            fake_http.assert_not_called()
            self.assertTrue(poller.LOCK_PATH.exists(), "別人的鎖不准被搶走或刪掉")
        finally:
            poller.release_lock(poller.LOCK_PATH)

    def test_lock_busy_exit_code_is_distinct_and_pinned(self) -> None:
        # 外層 run_codex_line_bridge.vbs 硬寫 4；改這個值必須同步改 VBS。
        self.assertEqual(poller.EXIT_LOCK_BUSY, 4)
        self.assertNotIn(poller.EXIT_LOCK_BUSY, (0, 2, 3))

    def test_lock_busy_logs_exactly_one_event(self) -> None:
        config = fake_config(self.tmp)
        self.assertTrue(poller.acquire_lock(poller.LOCK_PATH))
        try:
            with mock.patch.object(poller, "load_config", return_value=config):
                self.assertEqual(poller.main([]), 4)
            lines = [json.loads(x) for x in poller.LOG_PATH.read_text(encoding="utf-8").splitlines()]
            self.assertEqual([x["event"] for x in lines].count("lock_busy"), 1)
        finally:
            poller.release_lock(poller.LOCK_PATH)

    def test_open_breaker_still_returns_3_before_lock_is_considered(self) -> None:
        config = fake_config(self.tmp)
        self.assertTrue(poller.acquire_lock(poller.LOCK_PATH))
        try:
            with mock.patch.object(poller, "load_config", return_value=config), \
                 mock.patch.object(poller, "breaker_is_open", return_value=True):
                self.assertEqual(poller.main([]), 3)
        finally:
            poller.release_lock(poller.LOCK_PATH)

    def test_stale_lock_is_taken_over_by_main_and_released_on_exit(self) -> None:
        config = fake_config(self.tmp)
        self.assertTrue(poller.acquire_lock(poller.LOCK_PATH))
        ancient = 1_000_000_000
        os.utime(poller.LOCK_PATH, (ancient, ancient))
        with mock.patch.object(poller, "load_config", return_value=config), \
             mock.patch.object(poller, "load_token", return_value="t"), \
             mock.patch.object(poller, "ensure_knowledge_file"), \
             mock.patch.object(poller, "run_round") as fake_round:
            self.assertEqual(poller.main(["--once"]), 0)
        fake_round.assert_called_once()
        self.assertFalse(poller.LOCK_PATH.exists(), "跑完要釋放自己拿到的鎖")

    def test_lock_inside_max_age_is_not_taken(self) -> None:
        lock = self.tmp / "edge.lock"
        self.assertTrue(poller.acquire_lock(lock))
        recent = os.stat(lock).st_mtime - (poller.LOCK_MAX_AGE_SEC - 30)
        os.utime(lock, (recent, recent))
        self.assertFalse(poller.acquire_lock(lock), "未滿鎖齡上限不得接手")
        poller.release_lock(lock)

    def test_lock_file_records_pid(self) -> None:
        lock = self.tmp / "pid.lock"
        self.assertTrue(poller.acquire_lock(lock))
        self.assertIn(f"pid={os.getpid()} ", lock.read_text(encoding="utf-8"))
        poller.release_lock(lock)


class MediaHandoff(PollerTestBase):
    def test_local_oa_original_is_preferred_when_cloud_manifest_is_missing(self) -> None:
        media_dir = self.tmp / "media"
        media_dir.mkdir(parents=True)
        expected = media_dir / "image-local.jpg"
        expected.write_bytes(b"local-original")
        config = fake_config(self.tmp, media_archive_dir=str(media_dir))
        item = {"id": "image-local", "message_type": "image", "history": []}

        with mock.patch.object(poller, "download_media_reference") as cloud_download:
            paths = poller.prepare_item_media(config, "token", item)

        self.assertEqual(paths, [expected])
        self.assertEqual(item["_local_media_path"], str(expected))
        cloud_download.assert_not_called()

    def test_downloads_chunks_verifies_hash_and_archives_image(self) -> None:
        content = b"first-part" + b"second-part"
        digest = hashlib.sha256(content).hexdigest()
        config = fake_config(self.tmp, media_archive_dir=str(self.tmp / "media"))
        media = {
            "mime_type": "image/png",
            "byte_length": len(content),
            "sha256": digest,
            "chunk_count": 2,
            "download_path": "/there/bridge/media/image-1",
        }
        responses = [(200, b"first-part"), (200, b"second-part")]
        with mock.patch.object(poller, "http_bytes", side_effect=responses) as fake_http:
            path = poller.download_media_reference(config, "token", "image-1", media)

        self.assertEqual(path.read_bytes(), content)
        self.assertEqual(path.suffix, ".png")
        self.assertEqual(fake_http.call_count, 2)
        self.assertIn("part=0", fake_http.call_args_list[0].args[0])
        self.assertIn("part=1", fake_http.call_args_list[1].args[0])

    def test_prepare_media_covers_current_and_history_images(self) -> None:
        config = fake_config(self.tmp)
        item = {
            "id": "current",
            "message_type": "image",
            "media": {"download_path": "/there/bridge/media/current"},
            "history": [
                {"id": "old", "message_type": "image", "media": {"download_path": "/there/bridge/media/old"}},
                {"id": "text", "message_type": "text", "text": "hello"},
            ],
        }
        expected = [self.tmp / "current.jpg", self.tmp / "old.jpg"]
        with mock.patch.object(poller, "download_media_reference", side_effect=expected) as fake_download:
            paths = poller.prepare_item_media(config, "token", item)

        self.assertEqual(paths, expected)
        self.assertEqual(item["_local_media_path"], str(expected[0]))
        self.assertEqual(item["history"][0]["_local_media_path"], str(expected[1]))
        self.assertEqual(fake_download.call_count, 2)

    def test_current_image_without_manifest_still_fails_closed(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "current", "message_type": "image", "history": []}

        with self.assertRaisesRegex(poller.MediaError, "image_not_ready:current"):
            poller.prepare_item_media(config, "token", item)

    def test_current_sticker_downloads_preview_and_enables_vision(self) -> None:
        config = fake_config_with_qa(self.tmp, media_archive_dir=str(self.tmp / "media"))
        item = {
            "id": "sticker-message-1",
            "message_type": "sticker",
            "text": "[貼圖] stickerId=68688595",
            "sticker": {"package_id": "12069", "sticker_id": "68688595"},
            "history": [],
            "booking_context": {},
        }
        expected = self.tmp / "media" / "sticker_68688595.png"
        png = b"\x89PNG\r\n\x1a\n" + b"preview"
        with mock.patch.object(poller, "http_public_bytes", return_value=(200, png)) as fake_http:
            paths = poller.prepare_item_media(config, "token", item)

        self.assertEqual(paths, [expected])
        self.assertEqual(expected.read_bytes(), png)
        self.assertEqual(item["_local_media_path"], str(expected))
        self.assertIn("/68688595/ANDROID/sticker.png", fake_http.call_args.args[0])
        prompt = poller.build_prompt(config, item)
        self.assertIn("客人貼圖附件", prompt)
        self.assertIn("vision_analyze", prompt)
        self.assertIn("禁止說收到貼圖", prompt)

    def test_current_sticker_without_metadata_fails_closed(self) -> None:
        config = fake_config(self.tmp)
        item = {"id": "sticker-message-2", "message_type": "sticker", "text": "[貼圖]", "history": []}

        with self.assertRaisesRegex(poller.MediaError, "sticker_not_ready:sticker-message-2"):
            poller.prepare_item_media(config, "token", item)

    def test_generic_sticker_ack_is_blocked_before_review_handoff(self) -> None:
        config = fake_config_with_qa(self.tmp)
        item = {
            "id": "sticker-message-3",
            "message_type": "sticker",
            "text": "[貼圖] stickerId=13",
            "_local_media_path": str(self.tmp / "sticker_13.png"),
            "history": [],
            "booking_context": {},
        }
        proc = mock.Mock(
            returncode=0,
            stdout="我這邊收到貼圖囉～可以直接打字告訴我".encode("utf-8"),
            stderr=b"",
        )
        with mock.patch.object(poller, "call_hermes", return_value=proc):
            with self.assertRaisesRegex(poller.GenerationError, "sticker_generic_ack_blocked"):
                poller.generate_reply(config, item)

    def test_missing_historical_image_does_not_block_current_text(self) -> None:
        config = fake_config_with_qa(self.tmp)
        item = {
            "id": "current-text",
            "message_type": "text",
            "text": "new question",
            "history": [
                {"id": "legacy-image", "message_type": "image", "text": "[圖片]"},
            ],
            "booking_context": {},
        }

        with mock.patch.object(poller, "download_media_reference") as fake_download:
            paths = poller.prepare_item_media(config, "token", item)

        self.assertEqual(paths, [])
        fake_download.assert_not_called()
        self.assertTrue(item["history"][0]["_media_unavailable"])
        prompt = poller.build_prompt(config, item)
        self.assertIn("歷史圖片未封存，無法判讀內容", prompt)

    def test_broken_historical_media_download_does_not_block_current_text(self) -> None:
        config = fake_config(self.tmp)
        item = {
            "id": "current-text",
            "message_type": "text",
            "text": "new question",
            "history": [
                {
                    "id": "broken-image",
                    "message_type": "image",
                    "text": "[圖片]",
                    "media": {"download_path": "/there/bridge/media/broken-image"},
                },
            ],
        }

        with mock.patch.object(
            poller, "download_media_reference", side_effect=poller.MediaError("media_sha256_mismatch")
        ):
            paths = poller.prepare_item_media(config, "token", item)

        self.assertEqual(paths, [])
        self.assertTrue(item["history"][0]["_media_unavailable"])

    def test_prompt_and_hermes_enable_vision_when_image_is_present(self) -> None:
        config = fake_config_with_qa(self.tmp)
        image_path = self.tmp / "guest.jpg"
        item = {
            "id": "image-1",
            "message_type": "image",
            "text": "[圖片]",
            "_local_media_path": str(image_path),
            "history": [],
            "booking_context": {},
        }
        prompt = poller.build_prompt(config, item)
        self.assertIn(str(image_path), prompt)
        self.assertIn("vision_analyze", prompt)

        proc = mock.Mock(returncode=0, stdout="看到了圖片".encode("utf-8"), stderr=b"")
        with mock.patch.object(poller, "call_hermes", return_value=proc) as fake_call:
            self.assertEqual(poller.generate_reply(config, item), "看到了圖片")
        self.assertTrue(fake_call.call_args.kwargs["needs_vision"])

    def test_prompt_bundles_repeated_or_different_followups_without_dropping_a_question(self) -> None:
        config = fake_config_with_qa(self.tmp)
        item = {
            "id": "message-b",
            "message_type": "text",
            "text": "另外可以帶狗嗎？",
            "history": [],
            "unanswered_messages": [
                {
                    "id": "message-a",
                    "message_type": "text",
                    "text": "請問明天有空房嗎？",
                    "at": "2026-08-20T10:00:00Z",
                },
                {
                    "id": "message-b",
                    "message_type": "text",
                    "text": "另外可以帶狗嗎？",
                    "at": "2026-08-20T10:00:20Z",
                },
            ],
            "booking_context": {},
        }

        prompt = poller.build_prompt(config, item)

        self.assertIn("本輪仍未回答的客訊（舊到新）", prompt)
        self.assertIn("請問明天有空房嗎？", prompt)
        self.assertIn("另外可以帶狗嗎？", prompt)
        self.assertIn("催問、重複或補充同一題", prompt)
        self.assertIn("提出不同問題", prompt)


if __name__ == "__main__":
    unittest.main(verbosity=2)
