import { createRequire } from "node:module";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { consoleHtml } from "../src/console";
import { listReplyReviewItems, REPLY_REVIEW_DEFAULT_LIMIT, REPLY_REVIEW_MAX_LIMIT } from "../src/replyAuthority";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

class Storage {
  sql = new DatabaseSync(":memory:");
  constructor() { for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) this.sql.exec(readFileSync(`migrations/${f}`, "utf8")); }
  async batch(statements: { run: () => Promise<unknown> }[]) { return Promise.all(statements.map((s) => s.run())); }
  prepare(query: string) {
    const stmt = this.sql.prepare(query); let params: SQLInputValue[] = [];
    return {
      bind(...p: SQLInputValue[]) { params = p; return this; },
      async first() { return stmt.get(...params) ?? null; },
      async all() { return { results: stmt.all(...params), success: true }; },
      async run() { return { success: true, meta: { changes: Number(stmt.run(...params).changes) } }; }
    };
  }
}

const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minute: number) => new Date(BASE + minute * 60_000).toISOString();

describe("reply-review listing limits on real SQLite migrations", () => {
  let storage: Storage;
  let insert: { run: (...values: SQLInputValue[]) => unknown };
  const add = (id: string, status: string, kind: string, minute: number, source: string | null) =>
    insert.run(id, `U${id}`, source, kind, status, at(minute), at(minute));

  beforeEach(() => {
    storage = new Storage();
    insert = storage.sql.prepare(`INSERT INTO reply_review_items
      (id, conversation_id, source_message_id, source_text, draft_text, draft_kind, status, created_at, updated_at)
      VALUES (?, ?, ?, '客人問題', '回覆內容', ?, ?, ?, ?)`);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  });
  afterEach(() => { storage.sql.close(); vi.unstubAllGlobals(); });

  const request = async (query: string) => {
    const response = await app.request(
      `/admin/reply-review?${query}`,
      { headers: { "x-admin-token": "admin-token" } },
      { ADMIN_API_TOKEN: "admin-token", DB: storage as unknown as D1Database }
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      ok: boolean;
      items: Array<{ id: string; status: string; decided_at: string | null }>;
      limit: number | null;
      truncated: boolean;
    };
  };

  it("caps line_replied at the newest 200 by default, newest first, and honours ?limit up to 1000", async () => {
    for (let i = 0; i < 260; i += 1) add(`auto-${String(i).padStart(3, "0")}`, "pending", "line_oa_auto_reply", i, `msg-${i}`);
    const byDefault = await request("status=line_replied");
    expect(byDefault.limit).toBe(REPLY_REVIEW_DEFAULT_LIMIT);
    expect(byDefault.truncated).toBe(true);
    expect(byDefault.items).toHaveLength(200);
    expect(byDefault.items[0].id).toBe("auto-259");
    expect(byDefault.items[199].id).toBe("auto-060");
    expect(byDefault.items.every((item) => item.status === "line_replied")).toBe(true);

    const small = await request("status=line_replied&limit=3");
    expect(small.items.map((item) => item.id)).toEqual(["auto-259", "auto-258", "auto-257"]);
    expect(small.truncated).toBe(true);

    const all = await request("status=line_replied&limit=5000");
    expect(all.limit).toBe(REPLY_REVIEW_MAX_LIMIT);
    expect(all.items).toHaveLength(260);
    expect(all.truncated).toBe(false);

    expect((await request("status=line_replied&limit=abc")).limit).toBe(REPLY_REVIEW_DEFAULT_LIMIT);
  });

  it("caps owner_replied, rejected and sent the same way", async () => {
    for (let i = 0; i < 5; i += 1) {
      add(`owner-${i}`, "pending", "line_oa_manual_reply", i, `owner-msg-${i}`);
      add(`rejected-${i}`, "rejected", "there_bridge_reply", i, `rejected-msg-${i}`);
    }
    const owner = await request("status=owner_replied&limit=2");
    expect(owner.items.map((item) => item.id)).toEqual(["owner-4", "owner-3"]);
    expect(owner.truncated).toBe(true);
    const rejected = await request("status=rejected&limit=2");
    expect(rejected.items.map((item) => item.id)).toEqual(["rejected-4", "rejected-3"]);
    expect((await request("status=sent")).limit).toBe(REPLY_REVIEW_DEFAULT_LIMIT);
  });

  it("keeps pending and approved complete in their existing oldest-first order, ignoring ?limit", async () => {
    for (let i = 0; i < 250; i += 1) add(`draft-${String(i).padStart(3, "0")}`, "pending", "there_bridge_reply", i, `draft-msg-${i}`);
    for (let i = 0; i < 230; i += 1) add(`approved-${String(i).padStart(3, "0")}`, "approved", "there_bridge_reply", i, `approved-msg-${i}`);
    add("auto-x", "pending", "line_oa_auto_reply", 999, "auto-msg");

    const pending = await request("status=pending&limit=1");
    expect(pending.limit).toBeNull();
    expect(pending.truncated).toBe(false);
    expect(pending.items).toHaveLength(250);
    expect(pending.items[0].id).toBe("draft-000");
    expect(pending.items.at(-1)?.id).toBe("draft-249");
    expect(pending.items.some((item) => item.id === "auto-x")).toBe(false);

    const approved = await request("status=approved");
    expect(approved.limit).toBeNull();
    expect(approved.items).toHaveLength(230);
    expect(approved.items[0].id).toBe("approved-000");
  });

  it("keeps an old draft rejected today in the capped history and the console's reviewed-today panel", async () => {
    const decide = storage.sql.prepare("UPDATE reply_review_items SET decided_at = ? WHERE id = ?");
    for (let i = 0; i < 200; i += 1) {
      const id = `history-${String(i).padStart(3, "0")}`;
      add(id, "rejected", "there_bridge_reply", i + 10, `message-${i}`);
      decide.run(at(500 + i), id);
    }
    add("old-draft-rejected-today", "rejected", "there_bridge_reply", -1440, "old-message");
    decide.run(at(3 * 1440), "old-draft-rejected-today");

    const payload = await request("status=rejected");
    expect(payload.limit).toBe(REPLY_REVIEW_DEFAULT_LIMIT);
    expect(payload.truncated).toBe(true);
    expect(payload.items).toHaveLength(200);
    expect(payload.items[0].id).toBe("old-draft-rejected-today");
    expect(payload.items.at(-1)?.id).toBe("history-001");

    // Execute the shipped console's date/filter functions against the actual
    // API response, so a history cap cannot silently hide today's decision.
    const reviewedTodaySource = consoleHtml.match(/^function buildReviewedToday\(rows\).*$/m)?.[0];
    const taipeiDateSource = consoleHtml.match(/^function taipeiDateOf\(value\).*$/m)?.[0];
    expect(reviewedTodaySource).toBeTruthy();
    expect(taipeiDateSource).toBeTruthy();
    const reviewedToday = new Function("summary", "rows", `${taipeiDateSource}\n${reviewedTodaySource}\nreturn buildReviewedToday(rows);`);
    const shown = reviewedToday({ today: "2026-11-04" }, payload.items) as Array<{ id: string }>;
    expect(shown.map((item) => item.id)).toEqual(["old-draft-rejected-today"]);
  });

  it("orders tied rejection decisions deterministically and falls back for missing legacy timestamps", async () => {
    const decide = storage.sql.prepare("UPDATE reply_review_items SET decided_at = ? WHERE id = ?");
    for (const [id, minute] of [["decided-a", 0], ["decided-b", 0], ["legacy-null", 2], ["legacy-empty", 3]] as const) {
      add(id, "rejected", "there_bridge_reply", minute, `message-${id}`);
    }
    decide.run(at(10), "decided-a");
    decide.run(at(10), "decided-b");
    decide.run("", "legacy-empty");

    const payload = await request("status=rejected");
    expect(payload.items.map((item) => item.id)).toEqual(["decided-b", "decided-a", "legacy-empty", "legacy-null"]);
    expect(payload.truncated).toBe(false);
  });

  it("dedups replied buckets to the earliest pending row per source message, same as the former NOT EXISTS rule", async () => {
    add("dup-b", "pending", "line_oa_auto_reply", 5, "shared");
    add("dup-a", "pending", "line_oa_auto_reply", 5, "shared"); // same time: smaller id wins
    add("dup-late", "pending", "line_oa_auto_reply", 9, "shared");
    add("hidden-by-bridge", "pending", "line_oa_auto_reply", 7, "bridge-first");
    add("bridge-first", "pending", "there_bridge_reply", 6, "bridge-first"); // an earlier pending row of any kind hides it
    add("older-sent", "sent", "line_oa_auto_reply", 1, "only-sent-before");
    add("kept-after-sent", "pending", "line_oa_auto_reply", 8, "only-sent-before");
    add("no-source", "pending", "line_oa_auto_reply", 10, null);

    const items = await listReplyReviewItems(storage as unknown as D1Database, "line_replied");
    expect(items.map((item) => item.id)).toEqual(["dup-a", "kept-after-sent", "no-source"]);

    const formerRule = storage.sql.prepare(`SELECT r.id FROM reply_review_items r
      WHERE r.status = 'pending' AND r.draft_kind = 'line_oa_auto_reply'
        AND (r.source_message_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM reply_review_items AS earlier
           WHERE earlier.source_message_id = r.source_message_id AND earlier.status = r.status
             AND (earlier.created_at < r.created_at OR (earlier.created_at = r.created_at AND earlier.id < r.id))))
      ORDER BY r.created_at ASC, r.id ASC`).all().map((row) => row.id);
    expect(items.map((item) => item.id)).toEqual(formerRule);
  });

  it("lists thousands of imported LINE replies without the quadratic dedup probe", async () => {
    storage.sql.exec("BEGIN");
    for (let i = 0; i < 6000; i += 1) {
      add(`bulk-${String(i).padStart(5, "0")}`, "pending", i % 4 === 0 ? "line_oa_auto_reply" : "line_oa_manual_reply", i, `bulk-msg-${i}`);
    }
    storage.sql.exec("COMMIT");

    const started = performance.now();
    const owner = await request("status=owner_replied");
    const line = await request("status=line_replied");
    const elapsed = performance.now() - started;

    expect(owner.items).toHaveLength(200);
    expect(owner.items[0].id).toBe("bulk-05999");
    expect(line.items).toHaveLength(200);
    expect(line.items[0].id).toBe("bulk-05996");
    expect(elapsed).toBeLessThan(2000);
  });

  it("plans the replied-bucket dedup as one uncorrelated pass over reply_review_items", async () => {
    // node:sqlite plans the former NOT EXISTS faster than the local-node workerd build,
    // so assert the plan shape: no per-row subquery may probe reply_review_items.
    // (Production snapshot 2026-11-04: line_replied 10.8 s -> 0.07 s, owner_replied 33 s -> 0.15 s.)
    const seen: Array<{ query: string; params: SQLInputValue[] }> = [];
    const recording = {
      prepare(query: string) {
        const inner = storage.prepare(query);
        return {
          bind(...p: SQLInputValue[]) { seen.push({ query, params: p }); inner.bind(...p); return this; },
          first: () => inner.first(), all: () => inner.all(), run: () => inner.run()
        };
      }
    };
    for (const status of ["line_replied", "owner_replied"]) {
      seen.length = 0;
      await listReplyReviewItems(recording as unknown as D1Database, status, { limit: 201 });
      const listing = seen.find((entry) => entry.query.includes("FROM reply_review_items r"));
      expect(listing).toBeDefined();
      const plan = storage.sql.prepare(`EXPLAIN QUERY PLAN ${listing!.query}`).all(...listing!.params) as Array<{ id: number; parent: number; detail: string }>;
      const correlated = new Set(plan.filter((row) => row.detail.startsWith("CORRELATED")).map((row) => row.id));
      const probes = plan.filter((row) => correlated.has(row.parent) && /^(SEARCH|SCAN) (earlier|earliest|reply_review_items)/.test(row.detail));
      expect(probes).toEqual([]);
      expect(listing!.query).toMatch(/LIMIT 201/);
    }
  });
});
