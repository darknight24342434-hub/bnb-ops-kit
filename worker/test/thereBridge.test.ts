import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { BRIDGE_PENDING_SQL } from "../src/thereBridge";
import { FAST_TEXT_ACK } from "../src/thereInbox";

const bridgeToken = "unit-test-bridge-token";

describe("bridge pending production SQL", () => {
  it("avoids the nested D1 correlation shape that fails on remote", () => {
    expect(BRIDGE_PENDING_SQL).toContain("WITH candidates AS");
    expect(BRIDGE_PENDING_SQL).toContain("ROW_NUMBER() OVER");
    expect(BRIDGE_PENDING_SQL).not.toContain("SELECT original_time.msg_time");
    expect(BRIDGE_PENDING_SQL).not.toContain("original_time.id=inbox.id");
    expect(BRIDGE_PENDING_SQL).toContain("newer.direction='oa'");
    expect(BRIDGE_PENDING_SQL).toContain("PARTITION BY matched.target");
    expect(BRIDGE_PENDING_SQL).toContain("conversation_rank=1");
    expect(BRIDGE_PENDING_SQL).toContain("inbox.target<>?");
    expect(BRIDGE_PENDING_SQL).toContain("NOT LIKE '%民宿房務%'");
  });
});

interface FakeInboxRow {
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

// SQL-aware 記憶體 mock：涵蓋 app_settings 讀取、pending 拉取（IN 綁參過濾）、
// 歷史查詢、bookings 脈絡、單筆讀取、原子認領 UPDATE 與回滾 UPDATE。
function makeBridgeDb(
  opts: {
    replyAllowlist?: string | null;
    directReplyAllowlist?: string | null;
    autoReplyPaused?: string | null;
    rows?: Partial<FakeInboxRow>[];
    bookings?: Record<string, Record<string, unknown>>;
    beforeReleaseUpdate?: (row: FakeInboxRow | undefined) => void;
    shadowScanRunAt?: string | null;
    shadowOriginalMissing?: boolean;
    shadowNewer?: { id: string; direction: "guest" | "oa"; sender_class: string; msg_time: string; text?: string } | null;
  } = {}
) {
  const rows = new Map<string, FakeInboxRow>();
  for (const partial of opts.rows ?? []) {
    const row: FakeInboxRow = {
      id: "m0",
      target: "Ucustomer",
      source_type: "user",
      message_type: "text",
      payload: "問題",
      status: "pending",
      attempts: 0,
      last_error: null,
      received_at: "2026-07-26T00:00:00.000Z",
      updated_at: "2026-07-26T00:00:00.000Z",
      ...partial
    };
    rows.set(row.id, row);
  }
  const bookings = opts.bookings ?? {};
  const reviews = new Map<string, Record<string, unknown>>();
  const replyAllowlist = Object.prototype.hasOwnProperty.call(opts, "replyAllowlist") ? opts.replyAllowlist : "";
  const directReplyAllowlist = Object.prototype.hasOwnProperty.call(opts, "directReplyAllowlist") ? opts.directReplyAllowlist : "";
  const autoReplyPaused = Object.prototype.hasOwnProperty.call(opts, "autoReplyPaused") ? opts.autoReplyPaused : "0";
  return {
    _rows: rows,
    _reviews: reviews,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (/SELECT run_at FROM console_shadow_scans/.test(sql)) {
                const runAt = Object.prototype.hasOwnProperty.call(opts, "shadowScanRunAt")
                  ? opts.shadowScanRunAt
                  : new Date().toISOString();
                return runAt ? { run_at: runAt } : null;
              }
              if (/SELECT id, chat_id, msg_time FROM console_shadow_messages/.test(sql)) {
                if (opts.shadowOriginalMissing) return null;
                const row = rows.get(String(args[0]));
                return row ? { id: row.id, chat_id: `chat:${row.target}`, msg_time: row.received_at } : null;
              }
              if (/SELECT id, direction, sender_class, msg_time FROM console_shadow_messages/.test(sql)) {
                if (opts.shadowNewer?.direction === "oa" && opts.shadowNewer.text === String(args[2])) return null;
                return opts.shadowNewer ?? null;
              }
              if (/app_settings/.test(sql)) {
                const key = String(args[0]);
                if (key === "there_reply_allowlist") {
                  return replyAllowlist === undefined || replyAllowlist === null ? null : { value: replyAllowlist };
                }
                if (key === "there_direct_reply_allowlist") {
                  return directReplyAllowlist === undefined || directReplyAllowlist === null ? null : { value: directReplyAllowlist };
                }
                if (key === "there_auto_reply_paused") {
                  return autoReplyPaused === undefined || autoReplyPaused === null ? null : { value: autoReplyPaused };
                }
                return null;
              }
              if (/SELECT \* FROM there_inbox WHERE id = \?/.test(sql)) {
                return rows.get(String(args[0])) ?? null;
              }
              if (/SELECT \* FROM conversation_reply_states WHERE conversation_id = \?/.test(sql)) {
                return null;
              }
              if (/SELECT \* FROM reply_review_items WHERE id = \?/.test(sql)) {
                return reviews.get(String(args[0])) ?? null;
              }
              if (/FROM bookings WHERE line_user_id = \?/.test(sql)) {
                return bookings[String(args[0])] ?? null;
              }
              return null;
            },
            async run() {
              if (/UPDATE reply_review_items\s+SET status='rejected'/.test(sql) && /internal_shadow_superseded/.test(sql)) {
                const [blockedReason, updatedAt, authoritativeId, conversationId, sourceMessageId] = args;
                let changes = 0;
                for (const review of reviews.values()) {
                  if (
                    review.id === authoritativeId ||
                    (review.status !== "pending" && review.status !== "approved") ||
                    (
                      review.draft_kind !== "line_oa_shadow_monitor" &&
                      review.draft_kind !== "there_bridge_reply" &&
                      review.draft_kind !== "internal_direct_reply"
                    ) ||
                    review.conversation_id !== conversationId ||
                    review.source_message_id !== sourceMessageId
                  ) {
                    continue;
                  }
                  review.status = "rejected";
                  review.draft_kind = review.draft_kind === "line_oa_shadow_monitor"
                    ? "internal_shadow_superseded"
                    : review.draft_kind === "internal_direct_reply"
                      ? "internal_direct_superseded"
                      : "internal_review_superseded";
                  review.blocked_reason = blockedReason;
                  review.sent_at = null;
                  review.line_status = null;
                  review.updated_at = updatedAt;
                  changes += 1;
                }
                return { meta: { changes } };
              }
              if (/UPDATE there_inbox\s+SET status='done', last_error=\?/.test(sql) && /WHERE target=\?/.test(sql)) {
                const [lastError, updatedAt, target, currentId, burstStart, receivedAt] = args;
                let changes = 0;
                for (const row of rows.values()) {
                  if (
                    row.target === target &&
                    row.source_type === "user" &&
                    row.status === "pending" &&
                    row.id !== currentId &&
                    row.received_at >= String(burstStart) &&
                    row.received_at < String(receivedAt)
                  ) {
                    row.status = "done";
                    row.last_error = String(lastError);
                    row.updated_at = String(updatedAt);
                    changes += 1;
                  }
                }
                return { meta: { changes } };
              }
              if (/UPDATE there_inbox\s+SET status='done', last_error=\?/.test(sql) && /WHERE id=\? AND target=\?/.test(sql)) {
                const [lastError, updatedAt, id, target] = args;
                const row = rows.get(String(id));
                if (!row || row.target !== target || row.source_type !== "user" || row.status !== "pending") {
                  return { meta: { changes: 0 } };
                }
                row.status = "done";
                row.last_error = String(lastError);
                row.updated_at = String(updatedAt);
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='done', last_error='bridge_reply_claimed'/.test(sql)) {
                const row = rows.get(String(args[1]));
                if (!row || row.status !== "pending") return { meta: { changes: 0 } };
                row.status = "done";
                row.last_error = "bridge_reply_claimed";
                row.updated_at = String(args[0]);
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='done', last_error=NULL/.test(sql)) {
                const row = rows.get(String(args[1]));
                if (!row || row.status !== "done" || row.last_error !== "bridge_reply_claimed") return { meta: { changes: 0 } };
                row.last_error = null;
                row.updated_at = String(args[0]);
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='pending', last_error=\?/.test(sql)) {
                const row = rows.get(String(args[2]));
                if (!row) return { meta: { changes: 0 } };
                row.status = "pending";
                row.last_error = String(args[0]);
                row.updated_at = String(args[1]);
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET last_error=\?/.test(sql) && !/SET status=/.test(sql)) {
                const row = rows.get(String(args[2]));
                if (!row || row.status !== "pending") return { meta: { changes: 0 } };
                row.last_error = String(args[0]);
                row.updated_at = String(args[1]);
                return { meta: { changes: 1 } };
              }
              if (/UPDATE there_inbox SET status='done', last_error=\?/.test(sql)) {
                const row = rows.get(String(args[2]));
                if (String(args[0]).startsWith("shadow_freshness_blocked:")) {
                  if (!row || row.status !== "pending") return { meta: { changes: 0 } };
                  row.status = "done";
                  row.last_error = String(args[0]);
                  row.updated_at = String(args[1]);
                  return { meta: { changes: 1 } };
                }
                opts.beforeReleaseUpdate?.(row);
                if (!row || row.status !== "done" || row.last_error !== "bridge_reply_claimed") return { meta: { changes: 0 } };
                row.status = "done";
                row.last_error = String(args[0]);
                row.updated_at = String(args[1]);
                return { meta: { changes: 1 } };
              }
              if (/INSERT INTO reply_review_items/.test(sql)) {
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
              if (/UPDATE reply_review_items\s+SET status = 'sent'/.test(sql)) {
                const [sentAt, lineStatus, finalText, updatedAt, id] = args;
                const row = reviews.get(String(id));
                if (!row) return { meta: { changes: 0 } };
                row.status = "sent";
                row.sent_at = sentAt;
                row.line_status = lineStatus;
                row.final_text = finalText;
                row.blocked_reason = null;
                row.updated_at = updatedAt;
                return { meta: { changes: 1 } };
              }
              if (/SET decision='send_as_is', decided_by='codex_direct_allowlist'/.test(sql)) {
                const [decidedAt, updatedAt, id] = args;
                const row = reviews.get(String(id));
                if (!row || row.status !== "approved" || row.decision !== null) return { meta: { changes: 0 } };
                row.decision = "send_as_is";
                row.decided_by = "codex_direct_allowlist";
                row.decided_at = decidedAt;
                row.updated_at = updatedAt;
                return { meta: { changes: 1 } };
              }
              if (/UPDATE reply_review_items\s+SET status = 'failed'/.test(sql)) {
                const [lineStatus, blockedReason, updatedAt, id] = args;
                const row = reviews.get(String(id));
                if (!row) return { meta: { changes: 0 } };
                row.status = "failed";
                row.line_status = lineStatus;
                row.blocked_reason = blockedReason;
                row.final_text = null;
                row.updated_at = updatedAt;
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async all() {
              if (/WITH candidates/.test(sql) && /status='pending'/.test(sql)) {
                const limit = Number(args[args.length - 1]);
                const priority = String(args[0] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
                const latestByTarget = new Map<string, FakeInboxRow>();
                for (const row of rows.values()) {
                  if (row.status !== "pending" || row.source_type !== "user" || row.target === String(args[1])) continue;
                  const previous = latestByTarget.get(row.target);
                  if (
                    !previous ||
                    row.received_at > previous.received_at ||
                    (row.received_at === previous.received_at && row.id > previous.id)
                  ) {
                    latestByTarget.set(row.target, row);
                  }
                }
                const results = [...latestByTarget.values()]
                  .filter(
                    (row) =>
                      row.status === "pending" &&
                      row.source_type === "user" &&
                      row.target !== String(args[1])
                  )
                  .sort((a, b) => {
                    const priorityDiff = Number(!priority.includes(a.target)) - Number(!priority.includes(b.target));
                    return priorityDiff || a.received_at.localeCompare(b.received_at);
                  })
                  .slice(0, limit)
                  .map((row) => ({
                    id: row.id,
                    target: row.target,
                    message_type: row.message_type,
                    payload: row.payload,
                    received_at: row.received_at
                  }));
                return { results };
              }
              if (/source_type='user' AND status='pending'/.test(sql) && /ORDER BY received_at ASC, id ASC/.test(sql)) {
                const [target, beforeAt, equalAt, throughId, _fastAck, limit] = args;
                const results = [...rows.values()]
                  .filter(
                    (row) =>
                      row.target === String(target) &&
                      row.source_type === "user" &&
                      row.status === "pending" &&
                      (
                        row.received_at < String(beforeAt) ||
                        (row.received_at === String(equalAt) && row.id <= String(throughId))
                      )
                  )
                  .sort((a, b) => a.received_at.localeCompare(b.received_at) || a.id.localeCompare(b.id))
                  .slice(0, Number(limit))
                  .map((row) => ({
                    id: row.id,
                    message_type: row.message_type,
                    payload: row.payload,
                    received_at: row.received_at
                  }));
                return { results };
              }
              if (/ORDER BY received_at DESC/.test(sql)) {
                const [target, excludeId, limit] = args;
                const results = [...rows.values()]
                  .filter((row) => row.target === String(target) && row.id !== String(excludeId))
                  .sort((a, b) => b.received_at.localeCompare(a.received_at))
                  .slice(0, Number(limit))
                  .map((row) => ({
                    id: row.id,
                    message_type: row.message_type,
                    payload: row.payload,
                    received_at: row.received_at
                  }));
                return { results };
              }
              return { results: [] };
            }
          };
        }
      };
    }
  };
}

function env(db: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    THERE_BRIDGE_TOKEN: bridgeToken,
    DB: db,
    ...overrides
  };
}

async function bridgePending(db: unknown, token: string | null = bridgeToken, overrides: Record<string, unknown> = {}) {
  return app.request(
    "/there/bridge/pending",
    { headers: token === null ? {} : { "x-bridge-token": token } },
    env(db, overrides)
  );
}

async function bridgeReply(
  db: unknown,
  body: unknown,
  token: string | null = bridgeToken,
  overrides: Record<string, unknown> = {}
) {
  return app.request(
    "/there/bridge/reply",
    {
      method: "POST",
      headers: token === null ? {} : { "x-bridge-token": token },
      body: JSON.stringify(body)
    },
    env(db, overrides)
  );
}

function pushBodies(fetchMock: ReturnType<typeof vi.fn>): { to: string; text: string }[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.line.me"))
    .map(([, init]) => {
      const payload = JSON.parse(String((init as RequestInit).body));
      return { to: payload.to as string, text: payload.messages[0].text as string };
    });
}

describe("there bridge pull endpoints (AI小幫手拉取橋接契約 2026-07-26)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects requests without a token with 401", async () => {
    const db = makeBridgeDb({ replyAllowlist: "Uallowed" });

    const pending = await bridgePending(db, null);
    expect(pending.status).toBe(401);
    expect(await pending.json()).toMatchObject({ ok: false, error: "unauthorized" });

    const reply = await bridgeReply(db, { id: "m1", reply: "好的" }, null);
    expect(reply.status).toBe(401);
    expect(await reply.json()).toMatchObject({ ok: false, error: "unauthorized" });
  });

  it("rejects requests with a wrong token with 401", async () => {
    const db = makeBridgeDb({ replyAllowlist: "Uallowed" });

    const pending = await bridgePending(db, "bad-token");
    expect(pending.status).toBe(401);

    const reply = await bridgeReply(db, { id: "m1", reply: "好的" }, "bad-token");
    expect(reply.status).toBe(401);
  });

  it("rejects with 500 when two bridge-family secrets collide (五秘密互異檢查)", async () => {
    const db = makeBridgeDb({ replyAllowlist: "Uallowed" });
    const response = await app.request(
      "/there/bridge/pending",
      { headers: { "x-bridge-token": bridgeToken } },
      env(db, { ADMIN_API_TOKEN: bridgeToken })
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false, error: "booking_auth_configuration_invalid" });
  });

  it("returns pending text and media messages with priority members first, plus history and masked booking context", async () => {
    const db = makeBridgeDb({
      replyAllowlist: " Uallowed , Uother ",
      rows: [
        { id: "m-old", target: "Uallowed", payload: "有停車位嗎", received_at: "2026-07-26T01:00:00.000Z" },
        { id: "m-history", target: "Uallowed", payload: "你好想問房型", status: "done", received_at: "2026-07-25T09:00:00.000Z" },
        { id: "m-image", target: "Uallowed", message_type: "image", payload: null, received_at: "2026-07-26T02:00:00.000Z" },
        {
          id: "m-sticker",
          target: "Uallowed",
          message_type: "sticker",
          payload: JSON.stringify({ package_id: "446", sticker_id: "1988", keywords: ["OK"], text: "OK" }),
          received_at: "2026-07-26T03:00:00.000Z"
        },
        { id: "m-outsider", target: "Ustranger", payload: "我也想問", received_at: "2026-07-26T00:30:00.000Z" },
        { id: "m-group", target: "Cgroup", source_type: "group", payload: "群組訊息", received_at: "2026-07-26T00:40:00.000Z" },
        { id: "m-group-mislabeled", target: "Cgroup2", source_type: "user", payload: "誤標為 user 的群組訊息", received_at: "2026-07-26T00:41:00.000Z" }
      ],
      bookings: {
        Uallowed: {
          checkin_date: "2026-08-01",
          checkout_date: "2026-08-02",
          building: "A館",
          room_type_raw: "雙人房",
          total_amount: 4800,
          amount_unpaid: 0,
          payment_status: "已付款"
        }
      }
    });

    const response = await bridgePending(db, bridgeToken, { CLEANING_GROUP_TARGET: "Cgroup2" });
    expect(response.status).toBe(200);
    const body = await response.json<{ ok: boolean; items: Record<string, unknown>[] }>();
    expect(body.ok).toBe(true);
    expect(body).toHaveProperty("media_sync");
    // 同一聊天室只拉最新一筆；較早但仍 pending 的客訊合併在 unanswered_messages。
    // priority 成員仍先排，一般客人也不會被排除。
    expect(body.items.map((item) => item.id)).toEqual(["m-sticker", "m-outsider"]);
    expect(body.items[0]).toMatchObject({
      id: "m-sticker",
      message_type: "sticker",
      received_at: "2026-07-26T03:00:00.000Z",
      sticker: { package_id: "446", sticker_id: "1988", keywords: ["OK"], text: "OK" }
    });
    expect(body.items[0].unanswered_messages).toMatchObject([
      { id: "m-old", message_type: "text", text: "有停車位嗎" },
      { id: "m-image", message_type: "image", text: "[圖片]" },
      { id: "m-sticker", message_type: "sticker", text: "[貼圖] OK；關鍵字：OK；stickerId=1988" }
    ]);
    // 歷史＝客人側單向（含舊文字、圖片、貼圖標記），不含當前這筆
    const history = body.items[0].history as { role: string; text: string; at: string }[];
    expect(history.map((entry) => entry.text)).toEqual([
      "你好想問房型",
      "有停車位嗎",
      "[圖片]"
    ]);
    expect(history.every((entry) => entry.role === "user")).toBe(true);
    // booking_context 已遮罩：無姓名/電話/訂單號
    const context = body.items[0].booking_context as Record<string, unknown>;
    expect(context).toMatchObject({ checkin_date: "2026-08-01", building: "A館", room_type_raw: "雙人房" });
    expect(context).not.toHaveProperty("customer_last_name");
    expect(context).not.toHaveProperty("customer_first_name");
    expect(context).not.toHaveProperty("order_no");
  });

  it("returns at most 10 items, oldest first", async () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `m-${index}`,
      target: `Uallowed-${index}`,
      payload: `問題 ${index}`,
      received_at: `2026-07-26T00:${String(index).padStart(2, "0")}:00.000Z`
    }));
    const db = makeBridgeDb({ replyAllowlist: rows.map((row) => row.target).join(","), rows });

    const response = await bridgePending(db);
    const body = await response.json<{ items: { id: string }[] }>();
    expect(body.items).toHaveLength(10);
    expect(body.items.map((item) => item.id)).toEqual(rows.slice(0, 10).map((row) => row.id));
  });

  it("returns ordinary guests when the priority list is empty", async () => {
    const db = makeBridgeDb({
      replyAllowlist: "",
      autoReplyPaused: "0",
      rows: [{ id: "m-any", target: "Ucustomer", payload: "有空房嗎" }]
    });

    const response = await bridgePending(db);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, items: [{ id: "m-any" }] });
  });

  it("anchors production pending reads to a first-primary D1 session", async () => {
    const sessionDb = makeBridgeDb({
      replyAllowlist: "",
      rows: [{ id: "m-primary", target: "Ucustomer", payload: "有空房嗎" }]
    });
    let sessionConstraint: string | null = null;
    const db = {
      ...sessionDb,
      withSession(constraint: string) {
        sessionConstraint = constraint;
        return sessionDb;
      }
    };

    const response = await bridgePending(db);

    expect(response.status).toBe(200);
    expect(sessionConstraint).toBe("first-primary");
    expect(await response.json()).toMatchObject({ ok: true, items: [{ id: "m-primary" }] });
  });

  it("blocks reply drafting while globally paused and keeps the inbox row pending", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      autoReplyPaused: "1",
      rows: [{ id: "m-reply", target: "Uallowed", payload: "有停車位嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-reply", reply: "有的，門口就有免費車位喔" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: "paused" });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-reply")?.status).toBe("pending");
    expect([...db._reviews.values()]).toHaveLength(0);
  });

  it("blocks a group target even when a legacy row is mislabeled as source_type user", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      autoReplyPaused: "0",
      rows: [{ id: "m-group-user", target: "Cgroup", source_type: "user", payload: "房務派工" }]
    });

    const response = await bridgeReply(
      db,
      { id: "m-group-user", reply: "收到" },
      bridgeToken,
      { CLEANING_GROUP_TARGET: "Cgroup" }
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: "paused" });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect([...db._reviews.values()]).toHaveLength(0);
  });

  it("rejects a duplicate reply with already_replied and does not push twice", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-dup", target: "Uallowed", payload: "可以帶寵物嗎" }]
    });

    const first = await bridgeReply(db, { id: "m-dup", reply: "可以的，歡迎毛孩一起來" });
    expect(first.status).toBe(200);

    const second = await bridgeReply(db, { id: "m-dup", reply: "可以的，歡迎毛孩一起來" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ ok: false, error: "already_replied" });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect([...db._reviews.values()]).toHaveLength(1);
  });

  it("bridge there_inbox claim: two concurrent replies create only one review draft", async () => {
    const fetchMock = vi.fn(async () => {
      await Promise.resolve();
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-race", target: "Uallowed", payload: "可以加棉被嗎" }]
    });

    const results = await Promise.all([
      bridgeReply(db, { id: "m-race", reply: "可以，我們會幫您準備" }),
      bridgeReply(db, { id: "m-race", reply: "可以，我們會幫您準備" })
    ]);

    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect([...db._reviews.values()]).toHaveLength(1);
    expect(db._rows.get("m-race")?.status).toBe("done");
    expect(db._rows.get("m-race")?.last_error).toBeNull();
  });

  it("consolidates image/text placeholders in one burst into the latest review work item", async () => {
    const db = makeBridgeDb({
      rows: [
        {
          id: "m-image-burst",
          target: "Uburst",
          message_type: "image",
          payload: "[圖片]",
          received_at: "2026-08-10T14:08:59.000Z"
        },
        {
          id: "m-text-burst",
          target: "Uburst",
          payload: "請問有收到嗎",
          received_at: "2026-08-10T14:09:07.000Z"
        }
      ]
    });
    db._reviews.set("shadow_review:m-image-burst", {
      id: "shadow_review:m-image-burst",
      conversation_id: "Uburst",
      source_message_id: "m-image-burst",
      draft_kind: "line_oa_shadow_monitor",
      status: "pending"
    });
    db._reviews.set("shadow_review:m-text-burst", {
      id: "shadow_review:m-text-burst",
      conversation_id: "Uburst",
      source_message_id: "m-text-burst",
      draft_kind: "line_oa_shadow_monitor",
      status: "pending"
    });

    const response = await bridgeReply(db, { id: "m-text-burst", reply: "有收到囉，謝謝您🙏" });

    expect(response.status).toBe(200);
    const pending = [...db._reviews.values()].filter((item) => item.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      source_message_id: "m-text-burst",
      draft_kind: "there_bridge_reply"
    });
    expect(db._reviews.get("shadow_review:m-image-burst")).toMatchObject({
      status: "rejected",
      draft_kind: "internal_shadow_superseded"
    });
    expect(db._reviews.get("shadow_review:m-text-burst")).toMatchObject({
      status: "rejected",
      draft_kind: "internal_shadow_superseded"
    });
    expect(db._rows.get("m-image-burst")).toMatchObject({
      status: "done",
      last_error: "bridge_bundled_into_review:m-text-burst"
    });
  });

  it("bridge draft never calls LINE even if the LINE client would throw", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network_after_accept_unknown");
    });
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-fuzzy", target: "Uallowed", payload: "請問有車位嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-fuzzy", reply: "有免費車位" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db._rows.get("m-fuzzy")).toMatchObject({ status: "done", last_error: null });
    expect([...db._reviews.values()]).toMatchObject([{ status: "pending", blocked_reason: "owner_review_required" }]);
  });

  it("queues an exact direct-reply allowlist member for audited OA browser delivery", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Upriority",
      directReplyAllowlist: "Udirect",
      rows: [{ id: "m-direct", target: "Udirect", payload: "10/10 還有房嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-direct", reply: "10/10 目前仍有房，我幫您整理可選房型。" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-direct")).toMatchObject({ status: "done", last_error: null });
    expect([...db._reviews.values()]).toMatchObject([
      {
        conversation_id: "Udirect",
        status: "approved",
        decision: "send_as_is",
        decided_by: "codex_direct_allowlist",
        blocked_reason: "line_oa_browser_fallback_pending:direct_reply_allowlist",
        draft_kind: "internal_direct_reply"
      }
    ]);
  });

  it("guard blocks a door-code pattern reply and keeps the message pending", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-door", target: "Uallowed", payload: "門碼多少" }]
    });

    const response = await bridgeReply(db, { id: "m-door", reply: "大門密碼輸入 2468# 即可進入" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: "guard_rejected", reason: "door_code_pattern" });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-door")?.status).toBe("pending");
  });

  it("guard rejects an over-long reply (>1500)", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-long", target: "Uallowed", payload: "介紹一下民宿" }]
    });

    const response = await bridgeReply(db, { id: "m-long", reply: "好".repeat(1501) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: "guard_rejected", reason: "too_long" });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-long")?.status).toBe("pending");
  });

  it("fails closed with 503 when the shadow scan is stale and keeps the row pending", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      shadowScanRunAt: "2026-01-01T00:00:00.000Z",
      rows: [{ id: "m-stale-scan", target: "Uallowed", payload: "請問有空房嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-stale-scan", reply: "我幫您確認" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "freshness_unavailable",
      reason: "shadow_scan_stale"
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db._rows.get("m-stale-scan")?.status).toBe("pending");
  });

  it("suppresses a reply when LINE OA already has a newer outbound message", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      shadowNewer: {
        id: "oa-1",
        direction: "oa",
        sender_class: "owner_manual",
        msg_time: "2026-07-26T00:01:00.000Z"
      },
      rows: [{ id: "m-manual", target: "Uallowed", payload: "請問有空房嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-manual", reply: "我幫您確認" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "stale_conversation",
      reason: "oa_replied_after_inbound"
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db._rows.get("m-manual")).toMatchObject({
      status: "done",
      last_error: "shadow_freshness_blocked:oa_replied_after_inbound"
    });
  });

  it("invalidates the old draft when a newer guest message arrives and keeps A for the next A+B bundle", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      shadowNewer: {
        id: "guest-2",
        direction: "guest",
        sender_class: "guest",
        msg_time: "2026-07-26T00:01:00.000Z"
      },
      rows: [{ id: "m-before-guest", target: "Uallowed", payload: "第一則客訊" }]
    });

    const response = await bridgeReply(db, { id: "m-before-guest", reply: "已依完整上下文產生草稿" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "stale_conversation",
      reason: "guest_followup_after_inbound"
    });
    expect(db._rows.get("m-before-guest")).toMatchObject({
      status: "pending",
      last_error: "bridge_waiting_for_newer_guest"
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores the Worker fast acknowledgement when checking for a newer OA reply", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      shadowNewer: {
        id: "oa-fast-ack",
        direction: "oa",
        sender_class: "unclassified",
        msg_time: "2026-07-26T00:00:02.000Z",
        text: FAST_TEXT_ACK
      },
      rows: [{ id: "m-fast-ack", target: "Uallowed", payload: "請問有空房嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-fast-ack", reply: "請提供入住日期與人數，我幫您確認" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-fast-ack")).toMatchObject({ status: "done", last_error: null });
  });

  it("accepts an ordinary guest draft even when another guest is prioritized", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-outside", target: "Ustranger", payload: "請問價格" }]
    });

    const response = await bridgeReply(db, { id: "m-outside", reply: "您好，平日雙人房 3600 起" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(pushBodies(fetchMock)).toHaveLength(0);
    expect(db._rows.get("m-outside")).toMatchObject({ status: "done", last_error: null });
    expect([...db._reviews.values()]).toHaveLength(1);
  });

  it("rejects an unknown id with not_found", async () => {
    const db = makeBridgeDb({ replyAllowlist: "Uallowed" });

    const response = await bridgeReply(db, { id: "m-ghost", reply: "您好" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ ok: false, error: "not_found" });
  });

  it("stores a pending review instead of attempting a LINE push", async () => {
    const fetchMock = vi.fn(async () => new Response("err", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = makeBridgeDb({
      replyAllowlist: "Uallowed",
      rows: [{ id: "m-pushfail", target: "Uallowed", payload: "有接駁車嗎" }]
    });

    const response = await bridgeReply(db, { id: "m-pushfail", reply: "有的，火車站可以來接您" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, blocked: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db._rows.get("m-pushfail")).toMatchObject({ status: "done", last_error: null });
    expect([...db._reviews.values()]).toMatchObject([{ status: "pending", blocked_reason: "owner_review_required" }]);
  });
});

