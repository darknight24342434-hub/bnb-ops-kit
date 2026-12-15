import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tryCreateDraftInquiryFromUserText } from "../src/draftInquiries";
import { guestOnlyExclusionSql, isExcludedFromGuestTreatment } from "../src/internalIdentities";
import type { LineMessageEvent } from "../src/line/router";

const { enqueueAndProcessMock } = vi.hoisted(() => ({
  enqueueAndProcessMock: vi.fn(async () => undefined)
}));

vi.mock("../src/thereInbox", () => ({
  enqueueAndProcess: enqueueAndProcessMock
}));

import { routeLineWebhook } from "../src/line/router";

const internalUser = "U00000000000000000000000000000002";

describe("allowlist-priority guest treatment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes an allowlisted internal text into enqueueAndProcess", async () => {
    const db = new GuestTreatmentD1({ there_reply_allowlist: internalUser });
    const event = textEvent(internalUser, "業主一般回覆");

    const result = await routeLineWebhook({ events: [event] }, guestEnv(db) as never);

    expect(result.handled).toEqual(["text"]);
    expect(enqueueAndProcessMock).toHaveBeenCalledTimes(1);
    expect(enqueueAndProcessMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: event.message.id,
        target: internalUser,
        sourceType: "user",
        messageType: "text",
        payload: "業主一般回覆"
      }),
      undefined
    );
  });

  it("keeps an internal text blocked at the router when the allowlist is empty", async () => {
    const db = new GuestTreatmentD1({ there_reply_allowlist: " , " });

    const result = await routeLineWebhook({ events: [textEvent(internalUser, "業主一般回覆")] }, guestEnv(db) as never);

    expect(result.handled).toEqual(["internal_identity_ignored"]);
    expect(enqueueAndProcessMock).not.toHaveBeenCalled();
  });

  it("creates a draft inquiry for an allowlisted internal identity", async () => {
    const db = new GuestTreatmentD1({ there_reply_allowlist: internalUser });

    const result = await tryCreateDraftInquiryFromUserText(textEvent(internalUser, "我要訂房"), guestEnv(db) as never);

    expect(result).toMatchObject({
      handled: true,
      kind: "draft_inquiry_manager_not_configured",
      draft: { line_user_id: internalUser, matched_keyword: "訂房", status: "pending" }
    });
    expect(db.draftInquiries).toHaveLength(1);
  });

  it("keeps draft inquiry creation blocked for an internal identity when the allowlist is empty", async () => {
    const db = new GuestTreatmentD1({ there_reply_allowlist: "" });

    const result = await tryCreateDraftInquiryFromUserText(textEvent(internalUser, "我要訂房"), guestEnv(db) as never);

    expect(result).toBeNull();
    expect(db.draftInquiries).toHaveLength(0);
  });

  it("keeps guestOnlyExclusionSql equivalent to isExcludedFromGuestTreatment with a non-empty allowlist", async () => {
    const secondInternalUser = "U00000000000000000000000000000001";
    const allowlistedExternalUser = "UallowlistedGuest";
    const externalUser = "Uguest";
    const db = new GuestTreatmentD1({ there_reply_allowlist: `${internalUser}, ${allowlistedExternalUser}` });

    const exclusion = await guestOnlyExclusionSql(db as unknown as D1Database, "line_user_id");

    const quadrants = [
      { label: "internal and allowlisted", lineUserId: internalUser },
      { label: "internal and not allowlisted", lineUserId: secondInternalUser },
      { label: "not internal and allowlisted", lineUserId: allowlistedExternalUser },
      { label: "not internal and not allowlisted", lineUserId: externalUser }
    ];
    for (const { label, lineUserId } of quadrants) {
      const excludedByFunction = await isExcludedFromGuestTreatment(db as unknown as D1Database, lineUserId);
      expect(exclusion.values.includes(lineUserId), label).toBe(excludedByFunction);
    }
    expect(exclusion.sql).toBe("AND COALESCE(line_user_id, '') NOT IN (?)");
    expect(exclusion.values).toEqual([secondInternalUser]);
  });

  it("keeps guestOnlyExclusionSql equivalent to isExcludedFromGuestTreatment with an empty allowlist", async () => {
    const secondInternalUser = "U00000000000000000000000000000001";
    const externalUser = "Uguest";
    const db = new GuestTreatmentD1({ there_reply_allowlist: " , " });

    const exclusion = await guestOnlyExclusionSql(db as unknown as D1Database, "line_user_id");

    const realizableQuadrants = [
      { label: "internal and not allowlisted", lineUserId: internalUser },
      { label: "not internal and not allowlisted", lineUserId: externalUser }
    ];
    for (const { label, lineUserId } of realizableQuadrants) {
      const excludedByFunction = await isExcludedFromGuestTreatment(db as unknown as D1Database, lineUserId);
      expect(exclusion.values.includes(lineUserId), label).toBe(excludedByFunction);
    }
    expect(exclusion.sql).toBe("AND COALESCE(line_user_id, '') NOT IN (?, ?)");
    expect(exclusion.values).toHaveLength(2);
    expect(exclusion.values).toEqual([secondInternalUser, internalUser]);
  });

  it("forbids business files from calling isInternalLineUser directly", () => {
    const sourceRoot = path.resolve(process.cwd(), "src");
    const offenders = listTypeScriptFiles(sourceRoot)
      .filter((file) => path.basename(file) !== "internalIdentities.ts")
      .filter((file) => /\bisInternalLineUser\s*\(/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(sourceRoot, file).replaceAll("\\", "/"));

    expect(offenders).toEqual([]);
  });

  it("keeps the complete guest-treatment touchpoint inventory allowlisted", () => {
    const sourceRoot = path.resolve(process.cwd(), "src");
    const callPattern = /\b(guestOnlyExclusionSql|isExcludedFromGuestTreatment|internalLineIdentitySqlExclusion|listInternalLineIdentities|upsertInternalLineIdentity|removeInternalLineIdentity)\s*\(/g;
    const calls = listTypeScriptFiles(sourceRoot)
      .filter((file) => path.basename(file) !== "internalIdentities.ts")
      .flatMap((file) => {
        const relative = path.relative(sourceRoot, file).replaceAll("\\", "/");
        return [...readFileSync(file, "utf8").matchAll(callPattern)].map((match) => `${relative}:${match[1]}`);
      })
      .sort();

    expect(calls).toEqual(
      [
        "consoleSummary.ts:guestOnlyExclusionSql",
        "consoleSummary.ts:guestOnlyExclusionSql",
        "draftInquiries.ts:guestOnlyExclusionSql",
        "draftInquiries.ts:isExcludedFromGuestTreatment",
        "index.ts:listInternalLineIdentities",
        "index.ts:removeInternalLineIdentity",
        "index.ts:upsertInternalLineIdentity",
        "line/router.ts:isExcludedFromGuestTreatment",
        "thereInbox.ts:isExcludedFromGuestTreatment",
        "thereInbox.ts:isExcludedFromGuestTreatment",
        "watchdog.ts:guestOnlyExclusionSql"
      ].sort()
    );
  });

  it("allows listInternalLineIdentities only in the three management endpoints allowlist", () => {
    const sourceRoot = path.resolve(process.cwd(), "src");
    const directListCalls = listTypeScriptFiles(sourceRoot)
      .filter((file) => path.basename(file) !== "internalIdentities.ts")
      .flatMap((file) => {
        const relative = path.relative(sourceRoot, file).replaceAll("\\", "/");
        return [...readFileSync(file, "utf8").matchAll(/\blistInternalLineIdentities\s*\(/g)].map(() => relative);
      });
    const managementKeySites = listTypeScriptFiles(sourceRoot)
      .filter((file) => path.basename(file) !== "internalIdentities.ts")
      .flatMap((file) => {
        const relative = path.relative(sourceRoot, file).replaceAll("\\", "/");
        return readFileSync(file, "utf8")
          .split(/\r?\n/)
          .filter((line) => /["']internal_line_ids["']/.test(line))
          .map((line) => `${relative}:${line.trim()}`);
      });

    expect(directListCalls).toEqual(["index.ts"]);
    expect(managementKeySites).toEqual([
      'index.ts:return c.json({ ok: true, key: "internal_line_ids", identities });', // GET 讀取管理名單本身；看到內部身分是正確語意，不是客人待遇排除。
      'index.ts:return c.json({ ok: true, key: "internal_line_ids", identities });', // POST 維護後回傳管理名單；看到內部身分是正確語意，不是客人待遇排除。
      'index.ts:return c.json({ ok: true, key: "internal_line_ids", identities });' // DELETE 維護後回傳剩餘管理名單；看到內部身分是正確語意，不是客人待遇排除。
    ]);
  });

  it("removes every retired internal-id exclusion implementation (internalLineIdExclusion, internalLineIdentitySqlExclusion)", () => {
    const sourceRoot = path.resolve(process.cwd(), "src");
    const offenders = listTypeScriptFiles(sourceRoot)
      .filter((file) => /\b(internalLineIdExclusion|internalLineIdentitySqlExclusion)\b/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(sourceRoot, file).replaceAll("\\", "/"));

    expect(offenders).toEqual([]);
  });

  it("forbids business files from importing INTERNAL_LINE_IDS_KEY to build their own queries", () => {
    const sourceRoot = path.resolve(process.cwd(), "src");
    const offenders = listTypeScriptFiles(sourceRoot)
      .filter((file) => path.basename(file) !== "internalIdentities.ts")
      .filter((file) => /\bINTERNAL_LINE_IDS_KEY\b/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(sourceRoot, file).replaceAll("\\", "/"));

    expect(offenders).toEqual([]);
  });
});

function guestEnv(db: GuestTreatmentD1): Record<string, unknown> {
  return {
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    DB: db as unknown as D1Database
  };
}

function textEvent(userId: string, text: string): LineMessageEvent & { message: { type: "text"; id: string; text: string } } {
  return {
    type: "message",
    replyToken: "reply-token",
    source: { type: "user", userId },
    timestamp: Date.parse("2026-08-03T00:00:00.000Z"),
    message: { type: "text", id: `msg-${userId}`, text }
  };
}

class GuestTreatmentD1 {
  readonly settings: Map<string, string>;
  readonly draftInquiries: Array<{
    id: string;
    line_user_id: string;
    text: string;
    matched_keyword: string;
    created_at: string;
    status: string;
  }> = [];

  constructor(settings: Record<string, string>) {
    this.settings = new Map(Object.entries(settings));
  }

  prepare(sql: string): GuestTreatmentStatement {
    return new GuestTreatmentStatement(this, sql);
  }
}

class GuestTreatmentStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: GuestTreatmentD1,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): GuestTreatmentStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("select value from app_settings where key")) {
      const key = String(this.values[0]);
      return (this.db.settings.has(key) ? { value: this.db.settings.get(key) } : null) as T | null;
    }
    if (normalized.startsWith("select * from draft_inquiries where line_user_id")) {
      return null;
    }
    return null;
  }

  async run<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("insert into draft_inquiries")) {
      const [id, lineUserId, text, matchedKeyword, createdAt, status] = this.values.map(String);
      this.db.draftInquiries.push({
        id,
        line_user_id: lineUserId,
        text,
        matched_keyword: matchedKeyword,
        created_at: createdAt,
        status
      });
    }
    return d1Result<T>();
  }
}

function listTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return listTypeScriptFiles(fullPath);
    }
    return entry.isFile() && entry.name.endsWith(".ts") ? [fullPath] : [];
  });
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T>(): D1Result<T> {
  return {
    success: true,
    results: [],
    meta: {
      served_by: "fake",
      duration: 0,
      changes: 1,
      last_row_id: 0,
      changed_db: true,
      size_after: 0,
      rows_read: 0,
      rows_written: 1
    }
  };
}
