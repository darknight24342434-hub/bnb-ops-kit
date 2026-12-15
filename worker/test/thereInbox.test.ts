import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enqueueAndProcess,
  notifyPendingInboxBacklogIfNeeded,
  notifyStuckBridgeReplyClaimsIfNeeded,
  processInboxItem,
  runInboxRetry
} from "../src/thereInbox";

const bridgeToken = "unit-test-bridge-token";
const bridgeUrl = "https://bridge.example";

// SQL-aware 記憶體 mock：涵蓋 app_settings 讀取、inbox 冪等 INSERT、狀態 UPDATE、pending 撈取。
function makeInboxDb(
  opts: {
    bridgeUrl?: string | null;
    autoReplyPaused?: string | null;
    replyAllowlist?: string | null;
    fastAckedTargets?: Set<string>;
    existing?: Set<string>;
    pendingRows?: unknown[];
    reviewedSourceMessageIds?: Set<string>;
    supersededSourceMessageIds?: Set<string>;
    conversationStates?: Record<string, { status: string; claimed_by?: string | null; reason?: string | null }>;
  } = {}
) {
  const existing = opts.existing ?? new Set<string>();
  const store = new Map<string, { id: string; status: string; attempts: number; last_error: string | null }>();
  const settings = new Map<string, string>();
  const notificationLogs: Array<{ id: string; order_no: string; kind: string; target: string; sent_at: string; updated_at: string; payload_preview: string; status: string; error: string | null }> = [];
  const reviews = new Map<string, Record<string, unknown>>();
  const fastAckLog = opts.fastAckedTargets ?? new Set<string>();
  const url = opts.bridgeUrl === undefined ? bridgeUrl : opts.bridgeUrl;
  const autoReplyPaused = Object.prototype.hasOwnProperty.call(opts, "autoReplyPaused") ? opts.autoReplyPaused : "0";
  const replyAllowlist = Object.prototype.hasOwnProperty.call(opts, "replyAllowlist") ? opts.replyAllowlist : "Ucustomer";
  return {
    _store: store,
    _notificationLogs: notificationLogs,
    _reviews: reviews,
    _fastAckLog: fastAckLog,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (/last_error='bridge_reply_claimed'/i.test(sql) && /GROUP_CONCAT\(target\)/i.test(sql)) {
                const thresholdIso = String(args[0]);
                const rows = (opts.pendingRows ?? []) as Array<{
                  status?: string;
                  target?: string;
                  last_error?: string | null;
                  updated_at: string;
                }>;
                const stuck = rows
                  .filter(
                    (row) =>
                      row.status === "done" &&
                      row.last_error === "bridge_reply_claimed" &&
                      row.updated_at <= thresholdIso
                  )
                  .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
                  .slice(0, 20);
                return {
                  count: stuck.length,
                  oldest_updated_at: stuck[0]?.updated_at ?? null,
                  conversation_ids: stuck.map((row) => row.target ?? "").join(",")
                };
              }
              if (/SELECT COUNT\(\*\) AS count, MIN\(received_at\) AS oldest_received_at/i.test(sql)) {
                const thresholdIso = String(args[0]);
                const rows = (opts.pendingRows ?? []) as Array<{
                  id?: string;
                  status?: string;
                  source_type?: string;
                  message_type?: string;
                  received_at: string;
                }>;
                const overdue = rows.filter(
                  (row) =>
                    (row.status ?? "pending") === "pending" &&
                    (row.source_type ?? "user") === "user" &&
                    (row.message_type ?? "text") === "text" &&
                    row.received_at <= thresholdIso &&
                    !opts.reviewedSourceMessageIds?.has(String(row.id)) &&
                    !opts.supersededSourceMessageIds?.has(String(row.id))
                );
                const oldest =
                  overdue
                    .map((row) => row.received_at)
                    .sort((a, b) => a.localeCompare(b))[0] ?? null;
                return { count: overdue.length, oldest_received_at: oldest };
              }
              if (/app_settings/.test(sql)) {
                const key = String(args[0]);
                if (key === "there_bridge_url") return url ? { value: url } : null;
                if (key === "there_auto_reply_paused") {
                  return autoReplyPaused === undefined || autoReplyPaused === null ? null : { value: autoReplyPaused };
                }
                if (key === "there_reply_allowlist") {
                  return replyAllowlist === undefined || replyAllowlist === null ? null : { value: replyAllowlist };
                }
                if (settings.has(key)) return { value: settings.get(key) };
              }
              if (/SELECT id, status FROM notification_log/i.test(sql)) {
                const [orderNo, kind, target] = args.map(String);
                const row = notificationLogs.find((log) => log.order_no === orderNo && log.kind === kind && log.target === target);
                return row ? { id: row.id, status: row.status } : null;
              }
              if (/SELECT \* FROM conversation_reply_states WHERE conversation_id = \?/i.test(sql)) {
                const conversationId = String(args[0]);
                const state = opts.conversationStates?.[conversationId];
                return state
                  ? {
                      conversation_id: conversationId,
                      status: state.status,
                      claimed_by: state.claimed_by ?? null,
                      reason: state.reason ?? null,
                      created_at: "2026-07-28T00:00:00.000Z",
                      updated_at: "2026-07-28T00:00:00.000Z"
                    }
                  : null;
              }
              if (/SELECT \* FROM reply_review_items WHERE id = \?/i.test(sql)) {
                return reviews.get(String(args[0])) ?? null;
              }
              return null;
            },
            async run() {
              if (/INSERT OR IGNORE INTO fast_ack_log/i.test(sql)) {
                const target = String(args[0]);
                if (fastAckLog.has(target)) return { meta: { changes: 0 } };
                fastAckLog.add(target);
                return { meta: { changes: 1 } };
              }
              if (/INSERT INTO app_settings/.test(sql)) {
                settings.set(String(args[0]), String(args[1]));
                return { meta: { changes: 1 } };
              }
              if (/INSERT OR IGNORE INTO there_inbox/.test(sql)) {
                const id = String(args[0]);
                if (existing.has(id)) return { meta: { changes: 0 } };
                existing.add(id);
                store.set(id, { id, status: "pending", attempts: 0, last_error: null });
                return { meta: { changes: 1 } };
              }
              if (/INSERT OR IGNORE INTO notification_log|INSERT INTO notification_log/.test(sql)) {
                const [id, orderNo, kind, target, sentAt, updatedAt, payloadPreview, status, error] = args.map((value) =>
                  value === null || value === undefined ? value : String(value)
                );
                if (
                  /INSERT OR IGNORE INTO notification_log/.test(sql) &&
                  notificationLogs.some((log) => log.order_no === orderNo && log.kind === kind && log.target === target)
                ) {
                  return { meta: { changes: 0 } };
                }
                notificationLogs.push({
                  id: String(id),
                  order_no: String(orderNo),
                  kind: String(kind),
                  target: String(target),
                  sent_at: String(sentAt),
                  updated_at: String(updatedAt),
                  payload_preview: String(payloadPreview),
                  status: String(status),
                  error: error === null || error === undefined ? null : String(error)
                });
                return { meta: { changes: 1 } };
              }
              if (/UPDATE notification_log/i.test(sql)) {
                const [sentAt, updatedAt, payloadPreview, status, error, id] = args;
                const row = notificationLogs.find((log) => log.id === String(id));
                if (row) {
                  row.sent_at = String(sentAt);
                  row.updated_at = String(updatedAt);
                  row.payload_preview = String(payloadPreview);
                  row.status = String(status);
                  row.error = error === null || error === undefined ? null : String(error);
                }
                return { meta: { changes: row ? 1 : 0 } };
              }
              if (/INSERT INTO reply_review_items/i.test(sql)) {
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
                ] = args;
                reviews.set(String(id), {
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
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='done'/.test(sql)) {
                const id = String(args[args.length - 1]);
                const before = store.get(id);
                store.set(id, { id, status: "done", attempts: before?.attempts ?? 0, last_error: before?.last_error ?? null });
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='pending', attempts=\?, last_error=NULL/.test(sql)) {
                const id = String(args[args.length - 1]);
                const before = store.get(id);
                if (/attempts < 1/.test(sql) && (!before || before.status !== "pending" || before.attempts >= 1)) {
                  return { meta: { changes: 0 } };
                }
                store.set(id, { id, status: "pending", attempts: Number(args[0]), last_error: null });
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='pending', attempts=\?, last_error=\?/.test(sql)) {
                const id = String(args[args.length - 1]);
                const before = store.get(id);
                store.set(id, { id, status: "pending", attempts: Number(args[0]), last_error: String(args[1]) });
                return { meta: { changes: before ? 1 : 0 } };
              }
              if (/UPDATE there_inbox SET status=\?, last_error=\?/.test(sql)) {
                const id = String(args[args.length - 1]);
                store.set(id, { id, status: String(args[0]), attempts: store.get(id)?.attempts ?? 0, last_error: String(args[1]) });
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status=\?/.test(sql)) {
                const id = String(args[args.length - 1]);
                store.set(id, { id, status: String(args[0]), attempts: store.get(id)?.attempts ?? 0, last_error: String(args[2]) });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async all() {
              if (/SELECT \* FROM there_inbox WHERE status='pending'/.test(sql)) {
                return { results: opts.pendingRows ?? [] };
              }
              return { results: [] };
            }
          };
        }
      };
    }
  };
}

function inboxEnv(db: unknown): Record<string, unknown> {
  return {
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    THERE_BRIDGE_TOKEN: bridgeToken,
    MANAGER_NOTIFY_TARGET: "Umanager",
    DB: db
  };
}

function bridgeHits(fetchMock: ReturnType<typeof vi.fn>, path = "bridge.example"): unknown[] {
  return fetchMock.mock.calls.filter(([u]) => String(u).includes(path));
}

function managerPushes(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(
    ([u, init]) => String(u).includes("api.line.me") && String((init as RequestInit)?.body ?? "").includes("Umanager")
  ).length;
}

function managerPushTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter(([u, init]) => String(u).includes("api.line.me") && String((init as RequestInit)?.body ?? "").includes("Umanager"))
    .map(([, init]) => {
      const payload = JSON.parse(String((init as RequestInit).body)) as { messages: Array<{ text: string }> };
      return payload.messages[0].text;
    });
}

function customerPushes(fetchMock: ReturnType<typeof vi.fn>, target = "Ucustomer"): unknown[] {
  return fetchMock.mock.calls.filter(
    ([u, init]) => String(u).includes("api.line.me/v2/bot/message/push") && String((init as RequestInit)?.body ?? "").includes(target)
  );
}

describe("there inbox queue (R12 v7)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("notifies the manager once when a pending message exceeds the backlog threshold", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "overdue-1",
          target: "Ucustomer",
          source_type: "user",
          message_type: "text",
          payload: "有空房嗎",
          status: "pending",
          attempts: 1,
          last_error: null,
          received_at: "2026-07-28T01:40:00.000Z",
          updated_at: "2026-07-28T01:40:00.000Z"
        }
      ]
    });

    const status = await notifyPendingInboxBacklogIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:00:00.000Z")
    );

    expect(status).toBe("sent");
    expect(managerPushTexts(fetchMock)).toEqual([
      expect.stringContaining("There 待答積壓提醒")
    ]);
    expect(managerPushTexts(fetchMock)[0]).toContain("超過 15 分鐘未處理：1 件");
    expect(managerPushTexts(fetchMock)[0]).toContain("最舊一筆等待：約 20 分鐘");
  });

  it("does not repeat a pending backlog notification inside the same hourly window", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "overdue-2",
          target: "Ucustomer",
          source_type: "user",
          message_type: "text",
          payload: "可停車嗎",
          status: "pending",
          attempts: 1,
          last_error: null,
          received_at: "2026-07-28T01:40:00.000Z",
          updated_at: "2026-07-28T01:40:00.000Z"
        }
      ]
    });

    const first = await notifyPendingInboxBacklogIfNeeded(inboxEnv(db) as never, new Date("2026-07-28T02:00:00.000Z"));
    const second = await notifyPendingInboxBacklogIfNeeded(inboxEnv(db) as never, new Date("2026-07-28T02:30:00.000Z"));

    expect(first).toBe("sent");
    expect(second).toBe("already_sent");
    expect(managerPushes(fetchMock)).toBe(1);
  });

  it("notifies again in the next hourly window while backlog remains uncleared", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "overdue-3",
          target: "Ucustomer",
          source_type: "user",
          message_type: "text",
          payload: "有早餐嗎",
          status: "pending",
          attempts: 1,
          last_error: null,
          received_at: "2026-07-28T01:40:00.000Z",
          updated_at: "2026-07-28T01:40:00.000Z"
        }
      ]
    });

    const first = await notifyPendingInboxBacklogIfNeeded(inboxEnv(db) as never, new Date("2026-07-28T02:00:00.000Z"));
    const second = await notifyPendingInboxBacklogIfNeeded(inboxEnv(db) as never, new Date("2026-07-28T03:00:00.000Z"));

    expect(first).toBe("sent");
    expect(second).toBe("sent");
    expect(managerPushes(fetchMock)).toBe(2);
  });

  it("does not notify when no pending message exceeds the backlog threshold", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "fresh-1",
          target: "Ucustomer",
          source_type: "user",
          message_type: "text",
          payload: "剛剛送進來",
          status: "pending",
          attempts: 1,
          last_error: null,
          received_at: "2026-07-28T01:50:01.000Z",
          updated_at: "2026-07-28T01:50:01.000Z"
        }
      ]
    });

    const status = await notifyPendingInboxBacklogIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:05:00.000Z")
    );

    expect(status).toBe("not_needed");
    expect(managerPushes(fetchMock)).toBe(0);
  });

  it("does not count reviewed, superseded, or non-text pending rows as actionable backlog", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      reviewedSourceMessageIds: new Set(["reviewed-text"]),
      supersededSourceMessageIds: new Set(["superseded-text"]),
      pendingRows: [
        {
          id: "reviewed-text",
          source_type: "user",
          message_type: "text",
          status: "pending",
          received_at: "2026-07-28T01:30:00.000Z"
        },
        {
          id: "superseded-text",
          source_type: "user",
          message_type: "text",
          status: "pending",
          received_at: "2026-07-28T01:31:00.000Z"
        },
        {
          id: "old-image",
          source_type: "user",
          message_type: "image",
          status: "pending",
          received_at: "2026-07-28T01:32:00.000Z"
        },
        {
          id: "old-group-text",
          source_type: "group",
          message_type: "text",
          status: "pending",
          received_at: "2026-07-28T01:33:00.000Z"
        }
      ]
    });

    const status = await notifyPendingInboxBacklogIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:00:00.000Z")
    );

    expect(status).toBe("not_needed");
    expect(managerPushes(fetchMock)).toBe(0);
  });

  it("notifies the manager when a bridge reply claim remains stuck over 10 minutes", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "claimed-old",
          target: "Ustuck",
          source_type: "user",
          message_type: "text",
          payload: "請問可停車嗎",
          status: "done",
          attempts: 1,
          last_error: "bridge_reply_claimed",
          received_at: "2026-07-28T01:40:00.000Z",
          updated_at: "2026-07-28T01:49:00.000Z"
        }
      ]
    });

    const status = await notifyStuckBridgeReplyClaimsIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:00:00.000Z")
    );

    expect(status).toBe("sent");
    expect(managerPushTexts(fetchMock)).toEqual([
      expect.stringContaining("There bridge reply claim stuck")
    ]);
    expect(managerPushTexts(fetchMock)[0]).toContain("stuck claims over 10 minutes: 1");
    expect(managerPushTexts(fetchMock)[0]).toContain("oldest stuck for about 11 minutes");
    expect(managerPushTexts(fetchMock)[0]).toContain("conversations: Ustuck");
    expect(db._notificationLogs).toEqual([
      expect.objectContaining({
        order_no: "bridge_reply_claim_stuck:2026-07-28T02",
        kind: "bridge_reply_claim_stuck",
        target: "Umanager",
        status: "sent",
        error: null
      })
    ]);
  });

  it("does not notify for a bridge reply claim that is newer than 10 minutes", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "claimed-fresh",
          target: "Ufresh",
          status: "done",
          last_error: "bridge_reply_claimed",
          received_at: "2026-07-28T01:50:00.000Z",
          updated_at: "2026-07-28T01:51:00.001Z"
        }
      ]
    });

    const status = await notifyStuckBridgeReplyClaimsIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:01:00.000Z")
    );

    expect(status).toBe("not_needed");
    expect(managerPushes(fetchMock)).toBe(0);
    expect(db._notificationLogs).toHaveLength(0);
  });

  it("does not notify for a completed bridge reply whose claim marker was released", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "claimed-released",
          target: "Udone",
          status: "done",
          last_error: null,
          received_at: "2026-07-28T01:00:00.000Z",
          updated_at: "2026-07-28T01:20:00.000Z"
        }
      ]
    });

    const status = await notifyStuckBridgeReplyClaimsIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:00:00.000Z")
    );

    expect(status).toBe("not_needed");
    expect(managerPushes(fetchMock)).toBe(0);
    expect(db._notificationLogs).toHaveLength(0);
  });

  it("records a skipped notification log when a stuck bridge claim alert is blocked by reply authority hold", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      conversationStates: {
        Umanager: { status: "hold", reason: "line_pause" }
      },
      pendingRows: [
        {
          id: "claimed-hold",
          target: "Ustuck",
          status: "done",
          last_error: "bridge_reply_claimed",
          received_at: "2026-07-28T01:30:00.000Z",
          updated_at: "2026-07-28T01:40:00.000Z"
        }
      ]
    });

    const status = await notifyStuckBridgeReplyClaimsIfNeeded(
      inboxEnv(db) as never,
      new Date("2026-07-28T02:00:00.000Z")
    );

    expect(status).toBe("skipped");
    expect(managerPushes(fetchMock)).toBe(0);
    expect(db._notificationLogs).toEqual([
      expect.objectContaining({
        order_no: "bridge_reply_claim_stuck:2026-07-28T02",
        kind: "bridge_reply_claim_stuck",
        target: "Umanager",
        status: "skipped",
        error: "reply_authority_blocked"
      })
    ]);
    expect([...db._reviews.values()]).toEqual([
      expect.objectContaining({
        conversation_id: "Umanager",
        draft_kind: "notification:bridge_reply_claim_stuck",
        status: "pending",
        blocked_reason: "reply_authority_hold"
      })
    ]);
  });

  it("enqueues a fresh text message without sending before owner review", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb();

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m1",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "有停車位嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m1")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("does not revive the retired fast-ack route for historically acked conversations", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", fastAckedTargets: new Set(["Ucustomer"]) });
    db._store.set("m-acked", { id: "m-acked", status: "pending", attempts: 0, last_error: null });

    const result = await processInboxItem(inboxEnv(db) as never, {
      id: "m-acked",
      target: "Ucustomer",
      source_type: "user",
      message_type: "text",
      payload: "有停車位嗎",
      status: "pending",
      attempts: 0,
      last_error: null,
      received_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    expect(result).toBe("retry");
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set(["Ucustomer"]));
    expect(db._store.get("m-acked")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("does not call LINE from the inbox path even when LINE would fail", async () => {
    const fetchMock = vi.fn(async () => new Response("bad", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0" });
    db._store.set("m-fast-fail", { id: "m-fast-fail", status: "pending", attempts: 0, last_error: null });

    const result = await processInboxItem(inboxEnv(db) as never, {
      id: "m-fast-fail",
      target: "Ucustomer",
      source_type: "user",
      message_type: "text",
      payload: "有早餐嗎",
      status: "pending",
      attempts: 0,
      last_error: null,
      received_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    expect(result).toBe("retry");
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-fast-fail")).toMatchObject({
      status: "pending",
      attempts: 0,
      last_error: null
    });
  });

  it("keeps concurrent messages pending without sending an acknowledgement", async () => {
    const fetchMock = vi.fn(async () => {
      await Promise.resolve();
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0" });
    db._store.set("m-fast-race-1", { id: "m-fast-race-1", status: "pending", attempts: 0, last_error: null });
    db._store.set("m-fast-race-2", { id: "m-fast-race-2", status: "pending", attempts: 0, last_error: null });
    const firstRow = {
      id: "m-fast-race-1",
      target: "Ucustomer",
      source_type: "user" as const,
      message_type: "text" as const,
      payload: "可寄放行李嗎",
      status: "pending" as const,
      attempts: 0,
      last_error: null,
      received_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    const secondRow = { ...firstRow, id: "m-fast-race-2" };

    const results = await Promise.all([
      processInboxItem(inboxEnv(db) as never, firstRow),
      processInboxItem(inboxEnv(db) as never, secondRow)
    ]);

    expect(results).toEqual(["retry", "retry"]);
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-fast-race-1")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
    expect(db._store.get("m-fast-race-2")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("defaults to paused: enqueues the message but does not dispatch to the bridge", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: null });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-paused-default",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "有空房嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(db._store.get("m-paused-default")).toMatchObject({
      status: "paused_skip",
      last_error: "auto_reply_paused"
    });
  });

  it("processes every guest when the priority list is empty and the global pause is off", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: "" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-resumed",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "可延後退房嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-resumed")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("allowlist priority enqueue: an allowlisted internal identity is inserted and follows the customer flow", async () => {
    const internalTarget = "U00000000000000000000000000000002";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: internalTarget });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-allowlisted-internal-enqueue",
      target: internalTarget,
      sourceType: "user",
      messageType: "text",
      payload: "業主測試訊息",
      receivedAt: new Date().toISOString()
    });

    expect(db._store.get("m-allowlisted-internal-enqueue")).toMatchObject({
      status: "pending",
      attempts: 0,
      last_error: null
    });
    expect(customerPushes(fetchMock, internalTarget)).toHaveLength(0);
  });

  it("allowlist priority process: an allowlisted internal identity is not skipped as internal_identity", async () => {
    const internalTarget = "U00000000000000000000000000000002";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: internalTarget });
    db._store.set("m-allowlisted-internal-process", {
      id: "m-allowlisted-internal-process",
      status: "pending",
      attempts: 0,
      last_error: null
    });

    const result = await processInboxItem(inboxEnv(db) as never, {
      id: "m-allowlisted-internal-process",
      target: internalTarget,
      source_type: "user",
      message_type: "text",
      payload: "業主處理測試",
      status: "pending",
      attempts: 0,
      last_error: null,
      received_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    expect(result).toBe("retry");
    expect(db._store.get("m-allowlisted-internal-process")).toMatchObject({
      status: "pending",
      attempts: 0,
      last_error: null
    });
    expect(customerPushes(fetchMock, internalTarget)).toHaveLength(0);
  });

  it("allowlist priority safety: an internal identity is still not inserted when the allowlist is empty", async () => {
    const internalTarget = "U00000000000000000000000000000002";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: " , " });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-internal-empty-allowlist",
      target: internalTarget,
      sourceType: "user",
      messageType: "text",
      payload: "內部測試訊息",
      receivedAt: new Date().toISOString()
    });

    expect(db._store.has("m-internal-empty-allowlist")).toBe(false);
    expect(customerPushes(fetchMock, internalTarget)).toHaveLength(0);
  });

  it("allowlist priority regression: an allowlisted ordinary guest keeps the existing customer flow", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: "Uordinary" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-allowlisted-ordinary",
      target: "Uordinary",
      sourceType: "user",
      messageType: "text",
      payload: "一般客人訊息",
      receivedAt: new Date().toISOString()
    });

    expect(db._store.get("m-allowlisted-ordinary")).toMatchObject({
      status: "pending",
      attempts: 0,
      last_error: null
    });
    expect(customerPushes(fetchMock, "Uordinary")).toHaveLength(0);
  });

  it("does not bypass review for a priority user", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: " Uallowed , Uother " });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-allowlisted",
      target: "Uallowed",
      sourceType: "user",
      messageType: "text",
      payload: "可寄放行李嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock, "Uallowed")).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-allowlisted")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("processes an ordinary guest even when another guest is in the priority list", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: "Uallowed" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-not-allowlisted",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "有停車位嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock, "Ucustomer")).toHaveLength(0);
    expect(db._store.get("m-not-allowlisted")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("records the global pause reason regardless of whether the priority list is empty", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "1", replyAllowlist: " , " });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-empty-allowlist-paused",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "有空房嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(db._store.get("m-empty-allowlist-paused")).toMatchObject({
      status: "paused_skip",
      last_error: "auto_reply_paused"
    });
  });

  it("blocks an allowlisted user when the global pause flag is enabled", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "1", replyAllowlist: "Ucustomer" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-allowlisted-paused",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "可以帶寵物嗎",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._store.get("m-allowlisted-paused")).toMatchObject({
      status: "paused_skip",
      attempts: 0,
      last_error: "auto_reply_paused"
    });
  });

  it("keeps a simple greeting for review without invoking the bridge or LINE", async () => {
    const fetchMock = vi.fn(async (_u: unknown, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0", replyAllowlist: "Ucustomer" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-fast-greeting",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "hi",
      receivedAt: new Date().toISOString()
    });

    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-fast-greeting")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("keeps repeated messages for review without sending either one", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({ autoReplyPaused: "0" });

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-fast-first",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "first",
      receivedAt: new Date().toISOString()
    });

    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._store.get("m-fast-first")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
    fetchMock.mockClear();

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m-fast-second",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "second",
      receivedAt: new Date().toISOString()
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(db._fastAckLog).toEqual(new Set());
    expect(db._store.get("m-fast-second")).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("is idempotent — a resent webhook (same message id) does not dispatch twice", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb();
    const input = {
      id: "m2",
      target: "Ucustomer",
      sourceType: "user" as const,
      messageType: "text" as const,
      payload: "問題",
      receivedAt: new Date().toISOString()
    };

    await enqueueAndProcess(inboxEnv(db) as never, input);
    await enqueueAndProcess(inboxEnv(db) as never, input); // 重送

    expect(customerPushes(fetchMock)).toHaveLength(0);
    expect(bridgeHits(fetchMock)).toHaveLength(0);
  });

  it("keeps the message pending and does NOT nag the manager on a transient failure", async () => {
    const fetchMock = vi.fn(async (u: unknown) =>
      String(u).includes("bridge.example") ? new Response("err", { status: 502 }) : new Response("{}", { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb();

    await enqueueAndProcess(inboxEnv(db) as never, {
      id: "m3",
      target: "Ucustomer",
      sourceType: "user",
      messageType: "text",
      payload: "有停車位嗎",
      receivedAt: new Date().toISOString()
    });

    expect(db._store.get("m3")?.status).toBe("pending"); // 留佇列等 cron 重試
    expect(managerPushes(fetchMock)).toBe(0); // 重試中不吵管家
  });

  it("cron retry gives up and notifies the manager once after max attempts", async () => {
    const fetchMock = vi.fn(async (u: unknown) =>
      String(u).includes("bridge.example") ? new Response("err", { status: 502 }) : new Response("{}", { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "m4",
          target: "Ucustomer",
          source_type: "user",
          message_type: "text",
          payload: "有停車位嗎",
          status: "pending",
          attempts: 11, // +1 = 12 = 上限
          last_error: null,
          received_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      ]
    });

    const summary = await runInboxRetry(inboxEnv(db) as never);

    expect(summary).toMatchObject({ scanned: 1, retry: 1, failed: 0 });
    expect(db._store.get("m4")).toBeUndefined();
    expect(managerPushes(fetchMock)).toBe(0);
    expect(bridgeHits(fetchMock)).toHaveLength(0);
  });

  it("never re-dispatches a legacy pending group message to legacy bridge", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeInboxDb({
      pendingRows: [
        {
          id: "m5",
          target: "Cgroup",
          source_type: "group",
          message_type: "text",
          payload: "明天還有房嗎",
          status: "pending",
          attempts: 2,
          last_error: "result_failed",
          received_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      ]
    });

    const summary = await runInboxRetry(inboxEnv(db) as never);

    expect(summary).toMatchObject({ scanned: 1, paused_skip: 1 });
    expect(bridgeHits(fetchMock, "bridge.example/reply-async")).toHaveLength(0);
    expect(db._store.get("m5")?.status).toBe("paused_skip");
    expect(db._store.get("m5")?.last_error).toBe("group_reply_disabled");
  });
});

