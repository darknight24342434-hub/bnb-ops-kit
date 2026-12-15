import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { app } from "../src/index";
import { textMessage } from "../src/line/client";
import {
  approveReplyReviewItem,
  classifyLineOaBrowserFallbackFailure,
  decideAndSendReplyReviewItem,
  decideReplyReviewItem,
  failLineOaBrowserFallbackReviewItem,
  getReplyAuthorityState,
  reconcileSupersededShadowReviewItems,
  sendApprovedReplyReviewItem,
  sendCustomerPush,
  setReplyAuthorityState
} from "../src/replyAuthority";
import { FAST_TEXT_ACK } from "../src/replyConstants";

const lineToken = "line-token";

describe("reply authority", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    vi.stubGlobal("crypto", { randomUUID: makeUuidFactory() });
  });

  it("keeps operational-group holds intact when old UI actions try to approve or send", async () => {
    const db = new FakeD1();
    for (const status of ["pending", "approved"]) {
      const item = review({ id: "group-held", status, draft_kind: "internal_group_hold", blocked_reason: "operational_group_excluded" });
      db.reviews.set("group-held", item);
      const before = JSON.stringify(item);
      if (status === "pending") {
        await expect(approveReplyReviewItem(db as unknown as D1Database, { id: "group-held", actor: "owner" })).rejects.toThrow("review_item_not_pending");
        await expect(decideAndSendReplyReviewItem(env(db), db as unknown as D1Database, { id: "group-held", actor: "owner" })).rejects.toThrow("review_item_not_pending");
      } else {
        await expect(sendApprovedReplyReviewItem(env(db), db as unknown as D1Database, "group-held")).rejects.toThrow("review_item_not_pending");
      }
      expect(JSON.stringify(db.reviews.get("group-held"))).toBe(before);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never auto-retries an OA browser delivery with an uncertain outcome", () => {
    expect(classifyLineOaBrowserFallbackFailure("delivery_uncertain:oa_ui_echo_timeout")).toBe("uncertain");
    expect(classifyLineOaBrowserFallbackFailure("delivery_uncertain:oa_exception_TimeoutError")).toBe("uncertain");
    expect(classifyLineOaBrowserFallbackFailure("oa_ui_input_unavailable")).toBe("retry");
    expect(classifyLineOaBrowserFallbackFailure("preflight_stale:guest_followup_after_inbound")).toBe("superseded");
  });

  it("rejects a claimed browser draft when the live LINE preflight sees a newer guest message", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "review-live-stale",
      review({
        id: "review-live-stale",
        draft_kind: "internal_direct_reply",
        status: "sending",
        blocked_reason: "line_oa_browser_fallback_claimed"
      })
    );

    const item = await failLineOaBrowserFallbackReviewItem(
      db as unknown as D1Database,
      "review-live-stale",
      "preflight_stale:guest_followup_after_inbound"
    );

    expect(item).toMatchObject({
      status: "rejected",
      draft_kind: "internal_direct_superseded",
      blocked_reason: "review_freshness_blocked:guest_followup_after_inbound"
    });
  });

  it("successful auto guest push without state row leaves a sent ledger row with the actual final text", async () => {
    const db = new FakeD1();

    const result = await sendCustomerPush(env(db), db as unknown as D1Database, {
      conversationId: "Uauto",
      sourceMessageId: "msg-auto",
      sourceText: "guest question",
      messages: [textMessage("line 1"), textMessage("line 2")],
      draftKind: "system_auto_reply",
      recordSentDraft: true
    });

    expect(result).toMatchObject({ ok: true, sent: true, lineStatus: 200 });
    expect(db.states.size).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([...db.reviews.values()]).toMatchObject([
      {
        conversation_id: "Uauto",
        source_message_id: "msg-auto",
        draft_text: "line 1\nline 2",
        status: "sent",
        final_text: "line 1\nline 2",
        line_status: 200
      }
    ]);
  });

  it("does not resend when completion ledger update fails after LINE accepted the push and leaves sending", async () => {
    const db = new FakeD1();
    db.failReviewSentUpdate = true;
    const result = await sendCustomerPush(env(db), db as unknown as D1Database, {
      conversationId: "Uauto",
      sourceMessageId: "msg-update-fail",
      sourceText: "guest question",
      messages: [textMessage("answer text")],
      draftKind: "system_auto_reply",
      recordSentDraft: true
    });

    expect(result).toMatchObject({ ok: true, sent: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([...db.reviews.values()]).toMatchObject([
      {
        conversation_id: "Uauto",
        source_message_id: "msg-update-fail",
        draft_text: "answer text",
        status: "sending",
        final_text: null
      }
    ]);
  });

  it("does not send when the pre-send ledger insert fails", async () => {
    const db = new FakeD1();
    db.failReviewInsert = true;

    await expect(
      sendCustomerPush(env(db), db as unknown as D1Database, {
        conversationId: "Uauto",
        messages: [textMessage("answer text")],
        draftKind: "system_auto_reply",
        recordSentDraft: true
      })
    ).rejects.toThrow("D1_ERROR: reply_review_items insert failed");

    expect(fetch).not.toHaveBeenCalled();
    expect(db.reviews.size).toBe(0);
  });

  it("marks the ledger row failed without resend when LINE rejects the push", async () => {
    const db = new FakeD1();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 500 })));
    const result = await sendCustomerPush(env(db), db as unknown as D1Database, {
      conversationId: "Uauto",
      sourceMessageId: "msg-line-fail",
      sourceText: "guest question",
      messages: [textMessage("answer text")],
      draftKind: "system_auto_reply",
      recordSentDraft: true
    });

    expect(result).toMatchObject({ ok: true, sent: false, failed: true, error: "line_push_500" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([...db.reviews.values()]).toMatchObject([
      {
        conversation_id: "Uauto",
        source_message_id: "msg-line-fail",
        draft_text: "answer text",
        status: "failed",
        final_text: null,
        line_status: 500,
        blocked_reason: "line_push_500"
      }
    ]);
  });

  it("forces every bridge draft into owner review without a LINE push", async () => {
    const db = new FakeD1();

    const result = await sendCustomerPush(env(db), db as unknown as D1Database, {
      conversationId: "Uauto",
      sourceMessageId: "msg-hold",
      sourceText: "guest question",
      messages: [textMessage("draft answer")],
      draftKind: "there_bridge_reply",
      recordSentDraft: true
    });

    expect(result).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(fetch).not.toHaveBeenCalled();
    expect([...db.reviews.values()]).toMatchObject([
      {
        conversation_id: "Uauto",
        source_message_id: "msg-hold",
        source_text: "guest question",
        draft_text: "draft answer",
        draft_kind: "there_bridge_reply",
        status: "pending",
        final_text: null,
        blocked_reason: "owner_review_required"
      }
    ]);
  });

  it("writes and reads back human claim names", async () => {
    const db = new FakeD1();

    const state = await setReplyAuthorityState(db as unknown as D1Database, {
      conversationId: "Uclaim",
      status: "human",
      actor: "operator-a",
      claimedBy: "operator-a",
      reason: "console_claim"
    });
    const readBack = await getReplyAuthorityState(db as unknown as D1Database, "Uclaim");

    expect(state).toMatchObject({ conversation_id: "Uclaim", status: "human", claimed_by: "operator-a" });
    expect(readBack).toMatchObject({ conversation_id: "Uclaim", status: "human", claimed_by: "operator-a" });
    expect(db.events[0]).toMatchObject({
      conversation_id: "Uclaim",
      from_status: "auto",
      to_status: "human",
      actor: "operator-a"
    });
  });

  it("approve endpoint atomically approves and sends with the operator annotation", async () => {
    const db = new FakeD1();
    db.reviews.set("review-mark", review({ id: "review-mark", conversation_id: "Ureview" }));

    const response = await app.request(
      "/admin/reply-review/review-mark/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ actor: "operator-a", annotation: "晚一點再由發送流程處理" })
      },
      env(db)
    );
    const payload = (await response.json()) as { item: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(payload.item).toMatchObject({
      id: "review-mark",
      status: "sent",
      decision: "send_as_is",
      decided_by: "operator-a",
      annotation: "晚一點再由發送流程處理",
      sent_at: expect.any(String),
      final_text: expect.any(String),
      line_status: 200
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("blocks a stale open review when LINE OA already replied after the guest message", async () => {
    const db = new FakeD1();
    db.reviews.set("review-owner-already-replied", review({ id: "review-owner-already-replied" }));
    db.shadowNewer = {
      id: "oa-manual-after",
      direction: "oa",
      sender_class: "owner_manual",
      msg_time: "2026-08-10T14:10:00.000Z"
    };

    const response = await app.request(
      "/admin/reply-review/review-owner-already-replied/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ actor: "operator-a" })
      },
      env(db)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "review_already_answered" });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.reviews.get("review-owner-already-replied")).toMatchObject({
      status: "rejected",
      draft_kind: "internal_review_superseded",
      blocked_reason: "review_freshness_blocked:oa_replied_after_inbound"
    });
  });

  it("allows the final answer after the Worker fast acknowledgement", async () => {
    const db = new FakeD1();
    db.reviews.set("review-after-fast-ack", review({ id: "review-after-fast-ack" }));
    db.shadowNewer = {
      id: "oa-fast-ack",
      direction: "oa",
      sender_class: "unclassified",
      msg_time: "2026-08-10T14:10:00.000Z",
      text: FAST_TEXT_ACK
    };

    const response = await app.request(
      "/admin/reply-review/review-after-fast-ack/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ actor: "operator-a" })
      },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-after-fast-ack")?.status).toBe("sent");
  });

  it("retires an earlier draft when the guest has already sent a newer message", async () => {
    const db = new FakeD1();
    db.reviews.set("review-before-new-guest", review({ id: "review-before-new-guest" }));
    db.shadowNewer = {
      id: "newer-guest-message",
      direction: "guest",
      sender_class: "guest",
      msg_time: "2026-08-10T14:10:00.000Z"
    };

    const response = await app.request(
      "/admin/reply-review/review-before-new-guest/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ actor: "operator-a" })
      },
      env(db)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "review_already_answered" });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.reviews.get("review-before-new-guest")).toMatchObject({
      status: "rejected",
      draft_kind: "internal_review_superseded",
      blocked_reason: "review_freshness_blocked:guest_followup_after_inbound"
    });
  });

  it("routes a stale shadow-card click to the authoritative Codex draft", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:source-stale-card",
      review({
        id: "shadow_review:source-stale-card",
        source_message_id: "source-stale-card",
        draft_kind: "internal_shadow_superseded",
        status: "rejected"
      })
    );
    db.reviews.set(
      "codex-authoritative-card",
      review({
        id: "codex-authoritative-card",
        source_message_id: "source-stale-card",
        draft_kind: "there_bridge_reply",
        draft_text: "Codex 正式答案",
        created_at: "2026-08-10T14:11:00.000Z"
      })
    );

    const response = await app.request(
      "/admin/reply-review/shadow_review%3Asource-stale-card/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-a" })
      },
      env(db)
    );
    const payload = (await response.json()) as { ok: boolean; item: { id: string; status: string } };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ ok: true, item: { id: "codex-authoritative-card", status: "sent" } });
    expect(db.reviews.get("codex-authoritative-card")?.status).toBe("sent");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("draft endpoint skips a second pending draft for the same conversation", async () => {
    const db = new FakeD1();
    const response = await app.request(
      "/admin/reply-review/drafts",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({
          items: [
            {
              conversation_id: "Uduplicate",
              source_message_id: "msg-1",
              source_text: "第一則",
              draft_text: "第一份草稿",
              draft_kind: "manual"
            },
            {
              conversation_id: "Uduplicate",
              source_message_id: "msg-2",
              source_text: "第二則",
              draft_text: "第二份草稿",
              draft_kind: "manual"
            }
          ]
        })
      },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, inserted: 1, skipped: 1 });
    expect([...db.reviews.values()].filter((item) => item.conversation_id === "Uduplicate")).toHaveLength(1);
  });

  it("reject endpoint marks only a pending item and returns conflict on a repeated decision", async () => {
    const db = new FakeD1();
    db.reviews.set("review-reject", review({ id: "review-reject", conversation_id: "Ureview" }));
    const request = () =>
      app.request(
        "/admin/reply-review/review-reject/reject",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
          body: JSON.stringify({ actor: "operator-c", annotation: "內容不可使用" })
        },
        env(db)
      );

    const first = await request();
    const firstPayload = (await first.json()) as { item: Record<string, unknown> };
    const second = await request();

    expect(first.status).toBe(200);
    expect(firstPayload.item).toMatchObject({
      status: "rejected",
      decision: "reject_to_human",
      decided_by: "operator-c",
      annotation: "內容不可使用"
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ ok: false, error: "review_item_not_pending" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reject endpoint requires a non-empty owner reason", async () => {
    const db = new FakeD1();
    db.reviews.set("review-reject-no-reason", review({ id: "review-reject-no-reason" }));

    const response = await app.request(
      "/admin/reply-review/review-reject-no-reason/reject",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ actor: "operator-c", annotation: "   " })
      },
      env(db)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "reject_reason_required" });
    expect(db.reviews.get("review-reject-no-reason")?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("viewer can list pending reviews but cannot approve them", async () => {
    const db = new FakeD1();
    db.reviews.set("review-viewer", review({ id: "review-viewer" }));
    const viewerEnv = { ...env(db), VIEWER_API_TOKEN: "viewer-token" };

    const listResponse = await app.request(
      "/admin/reply-review?status=pending",
      { headers: { "x-admin-token": "viewer-token" } },
      viewerEnv
    );
    const approveResponse = await app.request(
      "/admin/reply-review/review-viewer/approve",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "viewer-token" },
        body: JSON.stringify({ actor: "viewer" })
      },
      viewerEnv
    );

    expect(listResponse.status).toBe(200);
    expect(approveResponse.status).toBe(401);
    expect(db.reviews.get("review-viewer")?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("approval with edited text never calls LINE or another send path", async () => {
    const db = new FakeD1();
    db.reviews.set("review-edited", review({ id: "review-edited", conversation_id: "Ureview" }));

    const item = await approveReplyReviewItem(db as unknown as D1Database, {
      id: "review-edited",
      actor: "operator-b",
      editedText: "核可後待發的新草稿"
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(item).toMatchObject({
      status: "approved",
      decision: "send_edited",
      draft_text: "核可後待發的新草稿",
      sent_at: null,
      line_status: null,
      final_text: null
    });
  });

  it("send endpoint atomically claims an approved item, pushes its draft, and records delivery", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "review-send",
      review({
        id: "review-send",
        conversation_id: "Usend",
        draft_text: "正式核可回覆",
        status: "approved",
        decision: "send_edited",
        decided_by: "operator-a",
        decided_at: "2026-08-03T01:00:00.000Z",
        annotation: "核可備註"
      })
    );

    const response = await app.request(
      "/admin/reply-review/review-send/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );
    const payload = (await response.json()) as { item: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(payload.item).toMatchObject({
      status: "sent",
      sent_at: expect.any(String),
      line_status: 200,
      final_text: "正式核可回覆",
      decision: "send_edited",
      decided_by: "operator-a",
      decided_at: "2026-08-03T01:00:00.000Z",
      annotation: "核可備註"
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("https://api.line.me/v2/bot/message/push");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init?.body))).toEqual({
      to: "Usend",
      messages: [{ type: "text", text: "正式核可回覆" }]
    });
  });

  it("closes a same-source shadow placeholder after the authoritative reply is sent", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:msg-duplicate",
      review({
        id: "shadow_review:msg-duplicate",
        conversation_id: "Uduplicate",
        source_message_id: "msg-duplicate",
        draft_text: "pending answer placeholder",
        draft_kind: "line_oa_shadow_monitor"
      })
    );
    db.reviews.set(
      "review-send-duplicate",
      review({
        id: "review-send-duplicate",
        conversation_id: "Uduplicate",
        source_message_id: "msg-duplicate",
        draft_text: "authoritative answer",
        draft_kind: "there_bridge_reply",
        status: "approved"
      })
    );

    const response = await app.request(
      "/admin/reply-review/review-send-duplicate/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-send-duplicate")).toMatchObject({
      status: "sent",
      final_text: "authoritative answer"
    });
    expect(db.reviews.get("shadow_review:msg-duplicate")).toMatchObject({
      status: "sent",
      draft_kind: "internal_shadow_superseded",
      line_status: 200,
      blocked_reason: "superseded_by_review:review-send-duplicate",
      final_text: null,
      sent_at: expect.any(String)
    });
  });

  it("reconciles an orphaned shadow placeholder once and is idempotent", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:msg-orphan",
      review({
        id: "shadow_review:msg-orphan",
        source_message_id: "msg-orphan",
        draft_kind: "line_oa_shadow_monitor"
      })
    );
    db.reviews.set(
      "review-sent-orphan",
      review({
        id: "review-sent-orphan",
        source_message_id: "msg-orphan",
        draft_kind: "there_bridge_reply",
        status: "sent",
        sent_at: "2026-08-08T10:46:23.429Z",
        line_status: 200
      })
    );

    const first = await reconcileSupersededShadowReviewItems(db as unknown as D1Database);
    const second = await reconcileSupersededShadowReviewItems(db as unknown as D1Database);

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(db.reviews.get("shadow_review:msg-orphan")).toMatchObject({
      status: "sent",
      draft_kind: "internal_shadow_superseded",
      line_status: 200,
      sent_at: "2026-08-08T10:46:23.429Z",
      blocked_reason: "superseded_by_review:review-sent-orphan"
    });
  });

  it("does not reconcile a shadow placeholder without authoritative LINE 2xx evidence", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:msg-no-proof",
      review({
        id: "shadow_review:msg-no-proof",
        source_message_id: "msg-no-proof",
        draft_kind: "line_oa_shadow_monitor"
      })
    );
    db.reviews.set(
      "review-sent-no-proof",
      review({
        id: "review-sent-no-proof",
        source_message_id: "msg-no-proof",
        draft_kind: "there_bridge_reply",
        status: "sent",
        sent_at: "2026-08-08T10:46:23.429Z",
        line_status: null
      })
    );

    const changes = await reconcileSupersededShadowReviewItems(db as unknown as D1Database);

    expect(changes).toBe(0);
    expect(db.reviews.get("shadow_review:msg-no-proof")).toMatchObject({
      status: "pending",
      draft_kind: "line_oa_shadow_monitor",
      line_status: null,
      sent_at: null,
      blocked_reason: null
    });
  });

  it("send endpoint resolves a shadow review through its native webhook inbox target", async () => {
    const db = new FakeD1();
    db.inbox.set(
      "msg-shadow",
      inbox({ id: "msg-shadow", target: "Uwebhook", source_type: "user" })
    );
    db.reviews.set(
      "shadow_review:msg-shadow",
      review({
        id: "shadow_review:msg-shadow",
        conversation_id: "Uoa-manager",
        source_message_id: "msg-shadow",
        status: "approved"
      })
    );

    const response = await app.request(
      "/admin/reply-review/shadow_review%3Amsg-shadow/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({ to: "Uwebhook" });
  });

  it("send endpoint reopens a shadow review when no native webhook target exists", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:msg-missing",
      review({
        id: "shadow_review:msg-missing",
        conversation_id: "Uoa-manager",
        source_message_id: "msg-missing",
        status: "approved"
      })
    );

    const response = await app.request(
      "/admin/reply-review/shadow_review%3Amsg-missing/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "shadow_delivery_target_unresolved" });
    expect(db.reviews.get("shadow_review:msg-missing")).toMatchObject({
      status: "pending",
      blocked_reason: "shadow_delivery_target_unresolved"
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("send endpoint rejects a non-approved item without pushing", async () => {
    const db = new FakeD1();
    db.reviews.set("review-not-approved", review({ id: "review-not-approved", status: "pending" }));

    const response = await app.request(
      "/admin/reply-review/review-not-approved/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "review_item_not_approved" });
    expect(db.reviews.get("review-not-approved")?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("send endpoint reopens pending and keeps approval decision fields when LINE rejects the push", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "review-send-fail",
      review({
        id: "review-send-fail",
        status: "approved",
        decision: "send_as_is",
        decided_by: "operator-b",
        decided_at: "2026-08-03T02:00:00.000Z"
      })
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 500 })));

    const response = await app.request(
      "/admin/reply-review/review-send-fail/send",
      { method: "POST", headers: { "x-admin-token": "admin-token" } },
      env(db)
    );

    expect(response.status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-send-fail")).toMatchObject({
      status: "pending",
      blocked_reason: "line_review_push_500",
      decision: "send_as_is",
      decided_by: "operator-b",
      decided_at: "2026-08-03T02:00:00.000Z"
    });
  });

  it("send endpoint returns conflict on a repeated call after the atomic approved claim", async () => {
    const db = new FakeD1();
    db.reviews.set("review-send-once", review({ id: "review-send-once", status: "approved" }));
    const request = () =>
      app.request(
        "/admin/reply-review/review-send-once/send",
        { method: "POST", headers: { "x-admin-token": "admin-token" } },
        env(db)
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ ok: false, error: "review_item_not_approved" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-send-once")?.status).toBe("sent");
  });

  it("decide-send approve immediately sends a pending review", async () => {
    const db = new FakeD1();
    db.reviews.set("review-decide-send", review({ id: "review-decide-send", conversation_id: "Udecide" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-send/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-a" })
      },
      env(db)
    );
    const payload = (await response.json()) as { item: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(payload.item).toMatchObject({
      status: "sent",
      decision: "send_as_is",
      decided_by: "operator-a",
      sent_at: expect.any(String),
      line_status: 200,
      final_text: "draft answer"
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("queues an OA-only chat for browser delivery when Messaging API profile returns 404", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "review-oa-only",
      review({ id: "review-oa-only", conversation_id: "Uoa-chat-only" })
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const oaEnv = {
      ...env(db),
      LINE_RELAY_URL: "https://relay.example.test",
      LINE_RELAY_TOKEN: "relay-token"
    };

    const response = await app.request(
      "/admin/reply-review/review-oa-only/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-a" })
      },
      oaEnv
    );
    const payload = (await response.json()) as { ok: boolean; item: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      ok: true,
      item: {
        status: "approved",
        decision: "send_as_is",
        line_status: 404,
        blocked_reason: "line_oa_browser_fallback_pending:profile_404"
      }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("decide-send approve sends edited_text when provided", async () => {
    const db = new FakeD1();
    db.reviews.set("review-decide-edited", review({ id: "review-decide-edited", conversation_id: "Uedited" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-edited/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({
          action: "approve",
          actor: "operator-b",
          edited_text: "修改後直接發送",
          annotation: "小修改"
        })
      },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(db.reviews.get("review-decide-edited")).toMatchObject({
      status: "sent",
      decision: "send_edited",
      draft_text: "修改後直接發送",
      final_text: "修改後直接發送",
      annotation: "小修改"
    });
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      to: "Uedited",
      messages: [{ type: "text", text: "修改後直接發送" }]
    });
  });

  it("decide-send routes a pending shadow review to the native webhook target", async () => {
    const db = new FakeD1();
    db.inbox.set(
      "msg-shadow-decide",
      inbox({ id: "msg-shadow-decide", target: "Uwebhook-decide", source_type: "user" })
    );
    db.reviews.set(
      "shadow_review:msg-shadow-decide",
      review({
        id: "shadow_review:msg-shadow-decide",
        conversation_id: "Uoa-manager",
        source_message_id: "msg-shadow-decide"
      })
    );

    const response = await app.request(
      "/admin/reply-review/shadow_review%3Amsg-shadow-decide/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-shadow" })
      },
      env(db)
    );

    expect(response.status).toBe(200);
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({ to: "Uwebhook-decide" });
  });

  it("decide-send keeps a shadow review pending when its webhook target is unresolved", async () => {
    const db = new FakeD1();
    db.reviews.set(
      "shadow_review:msg-shadow-unresolved",
      review({
        id: "shadow_review:msg-shadow-unresolved",
        conversation_id: "Uoa-manager",
        source_message_id: "msg-shadow-unresolved"
      })
    );

    const response = await app.request(
      "/admin/reply-review/shadow_review%3Amsg-shadow-unresolved/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-shadow" })
      },
      env(db)
    );
    const payload = (await response.json()) as { error: string; item: Record<string, unknown> };

    expect(response.status).toBe(409);
    expect(payload.error).toBe("shadow_delivery_target_unresolved");
    expect(payload.item).toMatchObject({
      status: "pending",
      blocked_reason: "shadow_delivery_target_unresolved"
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decide-send reject does not push to LINE", async () => {
    const db = new FakeD1();
    db.reviews.set("review-decide-reject", review({ id: "review-decide-reject", conversation_id: "Ureject" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-reject/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "reject", actor: "operator-c", annotation: "不可發" })
      },
      env(db)
    );

    expect(response.status).toBe(200);
    expect(db.reviews.get("review-decide-reject")).toMatchObject({
      status: "rejected",
      decision: "reject_to_human",
      annotation: "不可發"
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decide-send reject requires a non-empty owner reason", async () => {
    const db = new FakeD1();
    db.reviews.set("review-decide-reject-no-reason", review({ id: "review-decide-reject-no-reason" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-reject-no-reason/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "reject", actor: "operator-c" })
      },
      env(db)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "reject_reason_required" });
    expect(db.reviews.get("review-decide-reject-no-reason")?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decide-send rejects non-pending items with 409", async () => {
    const db = new FakeD1();
    db.reviews.set("review-decide-conflict", review({ id: "review-decide-conflict", status: "approved" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-conflict/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-d" })
      },
      env(db)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "review_item_not_pending" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decide-send leaves the item pending when global LINE pause returns 423", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "1");
    db.reviews.set("review-decide-paused", review({ id: "review-decide-paused", conversation_id: "Upaused" }));

    const response = await app.request(
      "/admin/reply-review/review-decide-paused/decide-send",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ action: "approve", actor: "operator-e" })
      },
      env(db)
    );
    const payload = (await response.json()) as { ok: false; error: string; item: Record<string, unknown> };

    expect(response.status).toBe(423);
    expect(payload.error).toBe("line_review_push_423");
    expect(payload.item).toMatchObject({
      status: "pending",
      decision: "send_as_is",
      decided_by: "operator-e",
      sent_at: null,
      final_text: null,
      line_status: 423,
      blocked_reason: "line_review_push_423"
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("review approval claim: normal claim sends once and records the approved decision", async () => {
    const db = new FakeD1();
    db.reviews.set("review-ok", review({ id: "review-ok", conversation_id: "Ureview", draft_text: "approved text" }));

    const item = await decideReplyReviewItem(env(db), db as unknown as D1Database, {
      id: "review-ok",
      decision: "send_as_is",
      actor: "operator-a"
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(item).toMatchObject({
      id: "review-ok",
      status: "approved",
      decision: "send_as_is",
      decided_by: "operator-a",
      final_text: "approved text",
      line_status: 200
    });
  });

  it("review approval claim: already claimed review item does not send", async () => {
    const db = new FakeD1();
    db.reviews.set("review-claimed", review({ id: "review-claimed", conversation_id: "Ureview", status: "sending" }));

    await expect(
      decideReplyReviewItem(env(db), db as unknown as D1Database, {
        id: "review-claimed",
        decision: "send_as_is",
        actor: "operator-b"
      })
    ).rejects.toThrow("review_item_not_pending");

    expect(fetch).not.toHaveBeenCalled();
  });

  it("review approval claim: completion write failure after LINE accepted does not reopen pending", async () => {
    const db = new FakeD1();
    db.failReviewDecisionComplete = true;
    db.reviews.set("review-complete-fail", review({ id: "review-complete-fail", conversation_id: "Ureview" }));

    await expect(
      decideReplyReviewItem(env(db), db as unknown as D1Database, {
        id: "review-complete-fail",
        decision: "send_as_is",
        actor: "operator-a"
      })
    ).rejects.toThrow("review_decision_completion_not_claimed");

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-complete-fail")).toMatchObject({
      status: "failed",
      decision: "send_as_is",
      blocked_reason: "review_decision_completion_not_claimed"
    });
  });

  it("review approval claim: two concurrent approvals produce only one LINE push", async () => {
    const db = new FakeD1();
    db.reviews.set("review-race", review({ id: "review-race", conversation_id: "Ureview", draft_text: "race text" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await Promise.resolve();
        return new Response("{}", { status: 200 });
      })
    );

    const results = await Promise.allSettled([
      decideReplyReviewItem(env(db), db as unknown as D1Database, {
        id: "review-race",
        decision: "send_as_is",
        actor: "operator-a"
      }),
      decideReplyReviewItem(env(db), db as unknown as D1Database, {
        id: "review-race",
        decision: "send_edited",
        actor: "operator-b",
        editedText: "edited race text"
      })
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(db.reviews.get("review-race")?.status).toMatch(/approved|edited/);
  });
});

function env(db: FakeD1): Env {
  return {
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    ADMIN_API_TOKEN: "admin-token",
    DB: db as unknown as D1Database
  };
}

function inbox(overrides: Partial<InboxRow> = {}): InboxRow {
  return {
    id: "msg",
    target: "Uuser",
    source_type: "user",
    message_type: "text",
    payload: "guest question",
    status: "pending",
    attempts: 0,
    last_error: null,
    received_at: "2026-07-28T00:00:00.000Z",
    updated_at: "2026-07-28T00:00:00.000Z",
    ...overrides
  };
}

function review(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "review",
    conversation_id: "Ureview",
    source_message_id: "msg-review",
    source_text: "guest question",
    draft_text: "draft answer",
    draft_kind: "there_bridge_reply",
    status: "pending",
    decision: null,
    decided_by: null,
    decided_at: null,
    sent_at: null,
    line_status: null,
    blocked_reason: null,
    final_text: null,
    annotation: null,
    created_at: "2026-07-28T00:00:00.000Z",
    updated_at: "2026-07-28T00:00:00.000Z",
    ...overrides
  };
}

interface InboxRow {
  id: string;
  target: string;
  source_type: string;
  message_type: string;
  payload: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
  received_at: string;
  updated_at: string;
}

class FakeD1 {
  inbox = new Map<string, InboxRow>();
  settings = new Map<string, string>();
  states = new Map<string, Record<string, unknown>>();
  reviews = new Map<string, Record<string, unknown>>();
  events: Array<Record<string, unknown>> = [];
  failReviewInsert = false;
  failReviewSentUpdate = false;
  failReviewDecisionComplete = false;
  shadowScanRunAt: string | null = new Date().toISOString();
  shadowOriginalMissing = false;
  shadowNewer: { id: string; direction: "guest" | "oa"; sender_class: string; msg_time: string; text?: string } | null = null;

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }
}

class FakeStatement {
  values: unknown[] = [];

  constructor(private readonly db: FakeD1, private readonly sql: string) {}

  bind(...values: unknown[]): FakeStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalize(this.sql);
    if (normalized.startsWith("select run_at from console_shadow_scans")) {
      return (this.db.shadowScanRunAt ? { run_at: this.db.shadowScanRunAt } : null) as T | null;
    }
    if (normalized.startsWith("select id, chat_id, msg_time from console_shadow_messages")) {
      if (this.db.shadowOriginalMissing) return null;
      const sourceMessageId = String(this.values[0]);
      const sourceReview = [...this.db.reviews.values()].find(
        (item) => item.source_message_id === sourceMessageId
      );
      const inboxRow = this.db.inbox.get(sourceMessageId);
      return {
        id: sourceMessageId,
        chat_id: `chat:${String(inboxRow?.target ?? sourceReview?.conversation_id ?? "Ureview")}`,
        msg_time: String(inboxRow?.received_at ?? sourceReview?.created_at ?? "2026-07-28T00:00:00.000Z")
      } as T;
    }
    if (normalized.startsWith("select id, msg_time from console_shadow_messages")) {
      const row = this.db.inbox.get(String(this.values[1]));
      return (row ? { id: row.id, msg_time: row.received_at } : null) as T | null;
    }
    if (normalized.startsWith("select id, direction, sender_class, msg_time from console_shadow_messages")) {
      if (this.db.shadowNewer?.direction === "oa" && this.db.shadowNewer.text === String(this.values[2])) return null;
      return this.db.shadowNewer as T | null;
    }
    if (normalized.startsWith("select * from there_inbox where id = ?")) {
      return clone(this.db.inbox.get(String(this.values[0])) ?? null) as T | null;
    }
    if (normalized.startsWith("select target from there_inbox where id = ? and source_type = 'user'")) {
      const row = this.db.inbox.get(String(this.values[0]));
      return (row?.source_type === "user" ? { target: row.target } : null) as T | null;
    }
    if (normalized.startsWith("select * from conversation_reply_states where conversation_id = ?")) {
      return clone(this.db.states.get(String(this.values[0])) ?? null) as T | null;
    }
    if (normalized.startsWith("select * from reply_review_items where id = ?")) {
      return clone(this.db.reviews.get(String(this.values[0])) ?? null) as T | null;
    }
    if (normalized.startsWith("select * from reply_review_items") && normalized.includes("source_message_id = ?")) {
      const [sourceMessageId, excludedId] = this.values.map(String);
      const row = [...this.db.reviews.values()]
        .filter((item) =>
          item.source_message_id === sourceMessageId &&
          item.id !== excludedId &&
          item.draft_kind === "there_bridge_reply" &&
          item.status === "pending"
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)))[0];
      return clone(row ?? null) as T | null;
    }
    if (normalized.startsWith("select id from reply_review_items where conversation_id = ?")) {
      const conversationId = String(this.values[0]);
      const row = [...this.db.reviews.values()].find(
        (item) => item.conversation_id === conversationId && item.status === "pending"
      );
      return (row ? { id: row.id } : null) as T | null;
    }
    if (normalized.startsWith("select value from app_settings where key = ?")) {
      const key = String(this.values[0]);
      if (key === "there_auto_reply_paused") {
        return { value: this.db.settings.get(key) ?? "0" } as T;
      }
      const value = this.db.settings.get(key);
      return (value === undefined ? null : { value }) as T | null;
    }
    return null;
  }

  async all<T>(): Promise<D1Result<T>> {
    return { results: [] as T[], success: true, meta: {} as D1Meta & Record<string, unknown> };
  }

  async run(): Promise<D1Result> {
    const normalized = normalize(this.sql);
    if (
      normalized.startsWith("update reply_review_items set status=?") &&
      normalized.includes("line_oa_browser_fallback_claimed")
    ) {
      const [status, failureClass, _failureClassAgain, blockedReason, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (
        !row ||
        row.status !== "sending" ||
        row.blocked_reason !== "line_oa_browser_fallback_claimed"
      ) {
        return result(0);
      }
      row.status = status;
      if (failureClass === "superseded") {
        row.draft_kind = row.draft_kind === "internal_direct_reply"
          ? "internal_direct_superseded"
          : "internal_review_superseded";
      }
      row.blocked_reason = blockedReason;
      row.final_text = null;
      row.updated_at = updatedAt;
      return result(1);
    }
    if (normalized.startsWith("update reply_review_items set status='rejected'") && normalized.includes("internal_review_superseded")) {
      const [blockedReason, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (!row || (row.status !== "pending" && row.status !== "approved")) return result(0);
      row.status = "rejected";
      row.draft_kind = "internal_review_superseded";
      row.sent_at = null;
      row.line_status = null;
      row.blocked_reason = blockedReason;
      row.updated_at = updatedAt;
      return result(1);
    }
    if (
      normalized.startsWith("update reply_review_items set blocked_reason=?") &&
      normalized.includes("where id=? and status='approved'")
    ) {
      const [blockedReason, lineStatus, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "approved") {
        row.blocked_reason = blockedReason;
        row.line_status = lineStatus ?? row.line_status;
        row.final_text = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set blocked_reason=?")) {
      const [blockedReason, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (!row || (row.status !== "pending" && row.status !== "approved")) return result(0);
      row.blocked_reason = blockedReason;
      row.updated_at = updatedAt;
      return result(1);
    }
    if (normalized.startsWith("update reply_review_items as shadow set status = 'sent'")) {
      const [updatedAt] = this.values;
      let changes = 0;
      for (const shadow of this.db.reviews.values()) {
        if (
          (shadow.status !== "pending" && shadow.status !== "approved") ||
          shadow.draft_kind !== "line_oa_shadow_monitor"
        ) {
          continue;
        }
        const sent = [...this.db.reviews.values()]
          .filter(
            (item) =>
              item.source_message_id === shadow.source_message_id &&
              item.draft_kind === "there_bridge_reply" &&
              item.status === "sent" &&
              typeof item.line_status === "number" &&
              item.line_status >= 200 &&
              item.line_status < 300
          )
          .sort((a, b) => String(b.sent_at ?? "").localeCompare(String(a.sent_at ?? "")))[0];
        if (!sent) continue;
        shadow.status = "sent";
        shadow.draft_kind = "internal_shadow_superseded";
        shadow.sent_at = shadow.sent_at ?? sent.sent_at;
        shadow.line_status = sent.line_status;
        shadow.blocked_reason = `superseded_by_review:${sent.id}`;
        shadow.final_text = null;
        shadow.updated_at = updatedAt;
        changes += 1;
      }
      return result(changes);
    }
    if (normalized.startsWith("insert into conversation_reply_states")) {
      const [conversationId, status, claimedBy, reason, createdAt, updatedAt] = this.values;
      const existing = this.db.states.get(String(conversationId));
      this.db.states.set(String(conversationId), {
        conversation_id: String(conversationId),
        status,
        claimed_by: claimedBy,
        reason,
        created_at: existing?.created_at ?? createdAt,
        updated_at: updatedAt
      });
      return result(1);
    }
    if (normalized.startsWith("insert into conversation_reply_state_events")) {
      const [id, conversationId, fromStatus, toStatus, actor, reason, createdAt] = this.values;
      this.db.events.push({
        id,
        conversation_id: conversationId,
        from_status: fromStatus,
        to_status: toStatus,
        actor,
        reason,
        created_at: createdAt
      });
      return result(1);
    }
    if (normalized.startsWith("insert into reply_review_items")) {
      if (this.db.failReviewInsert) {
        throw new Error("D1_ERROR: reply_review_items insert failed");
      }
      if (normalized.includes("where not exists")) {
        const conversationId = String(this.values[this.values.length - 1]);
        const pending = [...this.db.reviews.values()].some(
          (item) => item.conversation_id === conversationId && item.status === "pending"
        );
        if (pending) {
          return result(0);
        }
        const [id, insertedConversationId, sourceMessageId, sourceText, draftText, draftKind, createdAt, updatedAt] =
          this.values;
        this.db.reviews.set(String(id), {
          id,
          conversation_id: insertedConversationId,
          source_message_id: sourceMessageId,
          source_text: sourceText,
          draft_text: draftText,
          draft_kind: draftKind,
          status: "pending",
          decision: null,
          decided_by: null,
          decided_at: null,
          sent_at: null,
          line_status: null,
          blocked_reason: null,
          final_text: null,
          annotation: null,
          created_at: createdAt,
          updated_at: updatedAt
        });
        return result(1);
      }
      const [
        id,
        conversationId,
        sourceMessageId,
        sourceText,
        draftText,
        draftKind,
        status,
        sentAt,
        lineStatus,
        blockedReason,
        finalText,
        annotation,
        createdAt,
        updatedAt
      ] = this.values;
      this.db.reviews.set(String(id), {
        id,
        conversation_id: conversationId,
        source_message_id: sourceMessageId,
        source_text: sourceText,
        draft_text: draftText,
        draft_kind: draftKind,
        status,
        decision: null,
        decided_by: null,
        decided_at: null,
        sent_at: sentAt,
        line_status: lineStatus,
        blocked_reason: blockedReason,
        final_text: finalText,
        annotation,
        created_at: createdAt,
        updated_at: updatedAt
      });
      return result(1);
    }
    if (normalized.startsWith("update reply_review_items set status = 'approved'")) {
      const [decision, decidedBy, decidedAt, draftText, annotation, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "pending") {
        row.status = "approved";
        row.decision = decision;
        row.decided_by = decidedBy;
        row.decided_at = decidedAt;
        row.draft_text = draftText ?? row.draft_text;
        row.annotation = annotation;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set status = 'rejected'")) {
      const [decidedBy, decidedAt, annotation, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "pending") {
        row.status = "rejected";
        row.decision = "reject_to_human";
        row.decided_by = decidedBy;
        row.decided_at = decidedAt;
        row.annotation = annotation;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (
      normalized.startsWith("update reply_review_items set status = 'sent'") &&
      normalized.includes("draft_kind = 'internal_shadow_superseded'")
    ) {
      const [resolvedAt, lineStatus, blockedReason, updatedAt, sourceMessageId, authoritativeId] = this.values;
      let changes = 0;
      for (const row of this.db.reviews.values()) {
        if (
          row.source_message_id === sourceMessageId &&
          row.id !== authoritativeId &&
          (row.status === "pending" || row.status === "approved") &&
          row.draft_kind === "line_oa_shadow_monitor"
        ) {
          row.status = "sent";
          row.draft_kind = "internal_shadow_superseded";
          row.sent_at = row.sent_at ?? resolvedAt;
          row.line_status = lineStatus;
          row.blocked_reason = blockedReason;
          row.final_text = null;
          row.updated_at = updatedAt;
          changes += 1;
        }
      }
      return result(changes);
    }
    if (normalized.startsWith("update reply_review_items set status = 'sent'")) {
      if (this.db.failReviewSentUpdate) {
        throw new Error("D1_ERROR: sent update failed");
      }
      const [sentAt, lineStatus, finalText, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "sending") {
        row.status = "sent";
        row.sent_at = sentAt;
        row.line_status = lineStatus;
        row.final_text = finalText;
        row.blocked_reason = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set status = 'sending'")) {
      if (normalized.includes("where id = ? and status = 'approved'")) {
        const [draftText, updatedAt, id] = this.values;
        const row = this.db.reviews.get(String(id));
        if (row && row.status === "approved") {
          row.status = "sending";
          row.draft_text = draftText;
          row.updated_at = updatedAt;
          return result(1);
        }
        return result(0);
      }
      const [decision, decidedBy, decidedAt, draftText, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "pending") {
        row.status = "sending";
        row.decision = decision;
        row.decided_by = decidedBy;
        row.decided_at = decidedAt;
        row.draft_text = draftText;
        row.final_text = null;
        row.annotation = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set status = ?") && normalized.includes("blocked_reason = null")) {
      if (this.db.failReviewDecisionComplete) {
        return result(0);
      }
      const [status, sentAt, lineStatus, finalText, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "sending") {
        row.status = status;
        row.sent_at = sentAt;
        row.line_status = lineStatus;
        row.final_text = finalText;
        row.blocked_reason = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set status = 'failed'")) {
      const values = normalized.includes("line_status = coalesce")
        ? [this.values[0], this.values[1], this.values[2], this.values[3]]
        : [null, this.values[0], this.values[1], this.values[2]];
      const [lineStatus, blockedReason, updatedAt, id] = values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "sending") {
        row.status = "failed";
        row.line_status = lineStatus ?? row.line_status;
        row.blocked_reason = blockedReason;
        row.final_text = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set blocked_reason = ?")) {
      const [blockedReason, lineStatus, updatedAt, id] = this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "sending") {
        row.status = "pending";
        row.line_status = lineStatus ?? row.line_status;
        row.blocked_reason = blockedReason;
        row.final_text = null;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update reply_review_items set status = ?")) {
      const [status, decision, decidedBy, decidedAt, sentAt, lineStatus, draftText, finalText, annotation, updatedAt, id] =
        this.values;
      const row = this.db.reviews.get(String(id));
      if (row && row.status === "pending") {
        row.status = status;
        row.decision = decision;
        row.decided_by = decidedBy;
        row.decided_at = decidedAt;
        row.sent_at = sentAt ?? row.sent_at;
        row.line_status = lineStatus ?? row.line_status;
        row.draft_text = draftText ?? row.draft_text;
        row.final_text = finalText;
        row.annotation = annotation ?? row.annotation;
        row.updated_at = updatedAt;
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update there_inbox set status='done', last_error='bridge_reply_claimed'")) {
      const [updatedAt, id] = this.values;
      const row = this.db.inbox.get(String(id));
      if (row && row.status === "pending") {
        row.status = "done";
        row.last_error = "bridge_reply_claimed";
        row.updated_at = String(updatedAt);
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update there_inbox set status='done', last_error=?")) {
      const [lastError, updatedAt, id] = this.values;
      const row = this.db.inbox.get(String(id));
      if (row && row.status === "done" && row.last_error === "bridge_reply_claimed") {
        row.status = "done";
        row.last_error = String(lastError);
        row.updated_at = String(updatedAt);
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update there_inbox set status='done', last_error=null")) {
      const [updatedAt, id] = this.values;
      const row = this.db.inbox.get(String(id));
      if (row && row.status === "done" && row.last_error === "bridge_reply_claimed") {
        row.status = "done";
        row.last_error = null;
        row.updated_at = String(updatedAt);
        return result(1);
      }
      return result(0);
    }
    if (normalized.startsWith("update there_inbox set status='pending'")) {
      const [lastError, updatedAt, id] = this.values;
      const row = this.db.inbox.get(String(id));
      if (row) {
        row.status = "pending";
        row.last_error = String(lastError);
        row.updated_at = String(updatedAt);
      }
      return result(row ? 1 : 0);
    }
    return result(0);
  }
}

function normalize(sql: string): string {
  return sql.trim().replace(/\s+/g, " ").toLowerCase();
}

function clone<T>(value: T): T {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function result(changes: number): D1Result {
  return { success: true, results: [], meta: { changes } as D1Meta & Record<string, unknown> };
}

function makeUuidFactory(): () => string {
  let i = 0;
  return () => `00000000-0000-4000-8000-${String(++i).padStart(12, "0")}`;
}
