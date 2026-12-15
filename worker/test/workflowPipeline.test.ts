import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { approveWorkflowReply, captureWorkflow, processWorkflow, sendWorkflowReplies } from "../src/workflow/pipeline";
import type { LineEvent, LineWebhookBody } from "../src/line/router";
import { WorkflowD1 } from "./workflowD1";

const USER = `U${"a".repeat(32)}`;
const USER_2 = `U${"b".repeat(32)}`;
const PILOT = `${USER},${USER_2}`;

function envFor(db: D1Database): Env {
  return { DB: db, LINE_WORKFLOW_ENABLED: "1", LINE_WORKFLOW_TEST_USERS: PILOT, LINE_CHANNEL_ACCESS_TOKEN: "fake-line-token" };
}

function event(id: string, input: string, user = USER, timestamp = Date.now()): LineEvent {
  return {
    webhookEventId: id,
    type: "message",
    replyToken: `secret-reply-token-${id}`,
    source: { type: "user", userId: user },
    timestamp,
    message: { type: "text", id: `message-${id}`, text: input }
  };
}

async function capture(dbEnv: Env, events: LineEvent[]) {
  return captureWorkflow(dbEnv, { events });
}

async function completeInquiry(dbEnv: Env, start = "complete") {
  const inputs = ["booking:start", "2099-02-01 2099-02-03", "成人 2，兒童 0；兒童年齡：無", "無", "確認"];
  await capture(dbEnv, inputs.map((text, index) => event(`${start}_${index}`, text, USER, Date.now() - 1000 + index)));
  const processed = await processWorkflow(dbEnv);
  const finalId = `${start}_4`;
  const outbox = dbEnv.DB!.prepare("SELECT id FROM workflow_outbox WHERE event_id=?").bind(finalId);
  const row = await outbox.first<{ id: string }>();
  if (!row) throw new Error("test setup did not create final outbox row");
  return { processed, outboxId: row.id };
}

describe("workflow pipeline with SQLite-backed D1", () => {
  it("recovers an expired sending lease after acceptance persistence fails using the original key", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "crash");
      await approveWorkflowReply(env, outboxId);
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      fixture.sqlite.exec(`CREATE TRIGGER fail_accept BEFORE UPDATE ON workflow_outbox WHEN NEW.status='accepted'
        BEGIN SELECT RAISE(ABORT,'disk failure'); END`);
      await expect(sendWorkflowReplies(env)).rejects.toThrow();
      expect(fixture.sqlite.prepare("SELECT status FROM workflow_outbox WHERE id=?").get(outboxId)?.status).toBe("sending");
      const key = new Headers(fetchMock.mock.calls[0][1]?.headers).get("X-Line-Retry-Key");
      fixture.sqlite.exec("DROP TRIGGER fail_accept");
      fixture.sqlite.prepare("UPDATE workflow_outbox SET lease_until=0 WHERE id=?").run(outboxId);
      fetchMock.mockImplementationOnce(async () => new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "original" } }));
      expect(await sendWorkflowReplies({ ...env })).toMatchObject({ accepted: 1 });
      expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("X-Line-Retry-Key")).toBe(key);
    } finally { fixture.close(); }
  });

  it("does not revive stale approval after takeover or after an inbound event exhausts retries", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "held");
      await approveWorkflowReply(env, outboxId);
      fixture.sqlite.prepare("INSERT INTO conversation_reply_states VALUES (?, 'human')").run(USER);
      const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
      await sendWorkflowReplies(env);
      fixture.sqlite.prepare("UPDATE conversation_reply_states SET status='auto'").run();
      await sendWorkflowReplies(env);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.sqlite.prepare("SELECT status FROM workflow_outbox WHERE id=?").get(outboxId)?.status).toBe("blocked");
      // Simulate a separately approved reply with a failed newer inbound.
      fixture.sqlite.prepare("UPDATE workflow_outbox SET status='ready' WHERE id=?").run(outboxId);
      await capture(env, [event("held_failed", "更新需求")]);
      fixture.sqlite.prepare("UPDATE workflow_inbound SET status='needs_review',attempts=5 WHERE event_id='held_failed'").run();
      await sendWorkflowReplies(env);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { fixture.close(); }
  });
  afterEach(() => vi.unstubAllGlobals());

  it("captures pilot events idempotently without persisting reply tokens and returns non-pilot events to legacy", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const pilot = event("capture_1", "booking:start");
      const legacy = event("capture_legacy", "hello", `U${"c".repeat(32)}`);
      const first = await captureWorkflow(env, { events: [pilot, legacy] });
      const duplicate = await captureWorkflow(env, { events: [pilot] });
      expect(first.captured).toBe(1);
      expect(duplicate.captured).toBe(0);
      expect(first.legacy.events).toEqual([legacy]);
      const stored = fixture.sqlite.prepare("SELECT payload FROM workflow_inbound WHERE event_id='capture_1'").get() as { payload: string };
      expect(stored.payload).not.toContain("replyToken");
      expect(stored.payload).not.toContain("secret-reply-token");
    } finally { fixture.close(); }
  });

  it("processes the full confirmation into one existing draft inquiry and one completion outbox row", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { processed } = await completeInquiry(env, "happy");
      expect(processed).toEqual({ processed: 5, review: 0, busy: false });
      expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM draft_inquiries").get()).toMatchObject({ n: 1 });
      expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM workflow_outbox WHERE event_id='happy_4'").get()).toMatchObject({ n: 1 });
      const draft = fixture.sqlite.prepare("SELECT line_user_id,matched_keyword,status,text FROM draft_inquiries").get() as Record<string, string>;
      expect(draft).toMatchObject({ line_user_id: USER, matched_keyword: "固定訂房詢問", status: "pending" });
      expect(draft.text).toContain('"step":"done"');
      const reply = fixture.sqlite.prepare("SELECT text FROM workflow_outbox WHERE event_id='happy_4'").get() as { text: string };
      expect(reply.text).toBe("已收到訂房詢問，房況與報價待確認，尚未成立訂單。");
    } finally { fixture.close(); }
  });

  it("rolls back a failed D1 batch, keeps the event retryable, and succeeds on retry", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      await capture(env, [event("rollback_1", "booking:start")]);
      fixture.sqlite.exec(`CREATE TRIGGER fail_workflow_outbox BEFORE INSERT ON workflow_outbox BEGIN SELECT RAISE(ABORT,'injected'); END`);
      expect(await processWorkflow(env)).toMatchObject({ processed: 0, review: 0, busy: false });
      expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM workflow_sessions").get()).toMatchObject({ n: 0 });
      expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM workflow_commits").get()).toMatchObject({ n: 0 });
      expect(fixture.sqlite.prepare("SELECT status,attempts FROM workflow_inbound WHERE event_id='rollback_1'").get()).toMatchObject({ status: "pending", attempts: 1 });
      fixture.sqlite.exec("DROP TRIGGER fail_workflow_outbox");
      expect(await processWorkflow(env)).toMatchObject({ processed: 1, review: 0, busy: false });
      expect(fixture.sqlite.prepare("SELECT status FROM workflow_inbound WHERE event_id='rollback_1'").get()).toMatchObject({ status: "processed" });
      expect(fixture.sqlite.prepare("SELECT state_json FROM workflow_sessions WHERE conversation_id=?").get(USER)).toMatchObject({ state_json: '{"step":"dates"}' });
    } finally { fixture.close(); }
  });

  it("requires approval before fetch and reuses the same retry key when LINE reports 409 accepted", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "retry");
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("temporary", { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await approveWorkflowReply(env, outboxId)).toBe(true);
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 1, accepted: 0 });
      const firstInit = fetchMock.mock.calls[0]![1] as RequestInit;
      const retryKey = (firstInit.headers as Record<string, string>)["X-Line-Retry-Key"];
      expect(retryKey).toBeTruthy();
      fixture.sqlite.prepare("UPDATE workflow_outbox SET next_attempt_at=0 WHERE id=?").run(outboxId);
      fetchMock.mockImplementationOnce(async () => new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "accepted-on-first-attempt" } }));
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 1, accepted: 1 });
      const secondInit = fetchMock.mock.calls[1]![1] as RequestInit;
      expect((secondInit.headers as Record<string, string>)["X-Line-Retry-Key"]).toBe(retryKey);
      expect(fixture.sqlite.prepare("SELECT status,request_id,attempts FROM workflow_outbox WHERE id=?").get(outboxId)).toMatchObject({ status: "accepted", request_id: "accepted-on-first-attempt", attempts: 2 });
    } finally { fixture.close(); }
  });

  it("treats a successful 2xx LINE response as accepted", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "accepted");
      await approveWorkflowReply(env, outboxId);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200, headers: { "x-line-request-id": "line-request" } })));
      expect(await sendWorkflowReplies(env)).toMatchObject({ accepted: 1, attempted: 1 });
      expect(fixture.sqlite.prepare("SELECT status,request_id FROM workflow_outbox WHERE id=?").get(outboxId)).toMatchObject({ status: "accepted", request_id: "line-request" });
    } finally { fixture.close(); }
  });

  it("blocks a queued reply after human ownership changes", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "owner");
      expect(await approveWorkflowReply(env, outboxId)).toBe(true);
      fixture.sqlite.prepare("INSERT INTO conversation_reply_states(conversation_id,status) VALUES (?, 'human')").run(USER);
      const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 0, blocked: 1 });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { fixture.close(); }
  });

  it("blocks a queued reply while the global pause is active", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId } = await completeInquiry(env, "pause");
      expect(await approveWorkflowReply(env, outboxId)).toBe(true);
      fixture.sqlite.prepare("UPDATE app_settings SET value='1' WHERE key='there_auto_reply_paused'").run();
      const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 0, blocked: 1 });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { fixture.close(); }
  });

  it("blocks pending new inbound messages and supersedes an older outbox revision", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const { outboxId: pendingId } = await completeInquiry(env, "pending");
      expect(await approveWorkflowReply(env, pendingId)).toBe(true);
      await capture(env, [event("pending_new", "額外需求", USER, Date.now())]);
      const pendingFetch = vi.fn(); vi.stubGlobal("fetch", pendingFetch);
      expect(await sendWorkflowReplies(env)).toMatchObject({ attempted: 0, blocked: 1 });
      expect(pendingFetch).not.toHaveBeenCalled();
      await processWorkflow(env);
      expect(fixture.sqlite.prepare("SELECT status FROM workflow_outbox WHERE id=?").get(pendingId)).toMatchObject({ status: "blocked" });
      expect(await approveWorkflowReply(env, pendingId)).toBe(false);
    } finally { fixture.close(); }
  });

  it("preserves non-pilot events for legacy handling instead of enqueueing them", async () => {
    const fixture = new WorkflowD1();
    try {
      const env = envFor(fixture.db);
      const nonPilot = event("legacy_only", "booking:start", `U${"c".repeat(32)}`);
      const captureResult = await capture(env, [nonPilot]);
      expect(captureResult.captured).toBe(0);
      expect(captureResult.legacy.events).toEqual([nonPilot]);
      expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM workflow_inbound").get()).toMatchObject({ n: 0 });
    } finally { fixture.close(); }
  });
});
