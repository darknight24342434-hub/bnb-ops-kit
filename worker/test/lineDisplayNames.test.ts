import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleHtml } from "../src/console";
import { app } from "../src/index";

describe("reply-review LINE display names", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses a cached display name without calling the LINE profile API", async () => {
    const db = new DisplayNameD1();
    db.displayNames.set("U1234567890", "林小姐");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await listReviews(db);
    const payload = (await response.json()) as { items: Array<{ display_name: string | null }> };

    expect(response.status).toBe(200);
    expect(payload.items[0].display_name).toBe("林小姐");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the latest LINE OA nickname captured with the source conversation", async () => {
    const db = new DisplayNameD1();
    db.displayNames.set("U1234567890", "LINE 原始名稱");
    db.reviews[0].source_display_name = "8/14-16 5房+1床 王詩晴-3";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await listReviews(db);
    const payload = (await response.json()) as { items: Array<{ display_name: string | null }> };

    expect(response.status).toBe(200);
    expect(payload.items[0].display_name).toBe("8/14-16 5房+1床 王詩晴-3");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the review list available when the LINE profile API fails", async () => {
    const db = new DisplayNameD1();
    const fetchMock = vi.fn(async () => new Response("profile unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await listReviews(db);
    const payload = (await response.json()) as {
      ok: boolean;
      items: Array<{ id: string; display_name: string | null }>;
    };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      ok: true,
      items: [{ id: "review-1", display_name: null }]
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.line.me/v2/bot/profile/U1234567890",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("escapes a hostile display name in both review-card UIs", async () => {
    const hostile = '\"><img src=x onerror="alert(1)">';
    const consoleLabel = compileBrowserHelper(consoleHtml, "eh", "reviewGuestLabel")({
      conversation_id: "U123456abcdef",
      display_name: hostile
    });

    const pageResponse = await app.request("/admin/reply-review/page");
    const pageHtml = await pageResponse.text();
    const pageLabel = compileBrowserHelper(pageHtml, "esc", "guestLabel")({
      conversation_id: "U123456abcdef",
      display_name: hostile
    });

    for (const label of [consoleLabel, pageLabel]) {
      expect(label).toContain("&lt;img");
      expect(label).toContain("&quot;");
      expect(label).toContain("（abcdef）");
      expect(label).not.toContain("<img");
    }
  });
});

async function listReviews(db: DisplayNameD1): Promise<Response> {
  return app.request(
    "/admin/reply-review?status=pending",
    { headers: { "x-admin-token": "admin-token" } },
    {
      ADMIN_API_TOKEN: "admin-token",
      LINE_CHANNEL_ACCESS_TOKEN: "line-token",
      DB: db as unknown as D1Database
    }
  );
}

function compileBrowserHelper(html: string, escapeName: string, helperName: string): (value: unknown) => string {
  const escapeSource = extractFunction(html, escapeName);
  const helperSource = extractFunction(html, helperName);
  return new Function(`${escapeSource}\n${helperSource}\nreturn ${helperName};`)() as (value: unknown) => string;
}

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) {
    throw new Error(`function not found: ${name}`);
  }
  let depth = 0;
  let bodyStarted = false;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") {
      depth += 1;
      bodyStarted = true;
    } else if (source[index] === "}") {
      depth -= 1;
      if (bodyStarted && depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  throw new Error(`function not closed: ${name}`);
}

class DisplayNameD1 {
  readonly displayNames = new Map<string, string>();
  readonly reviews = [
    {
      id: "review-1",
      conversation_id: "U1234567890",
      source_message_id: "message-1",
      source_text: "請問還有房嗎？",
      draft_text: "有的，歡迎預訂。",
      draft_kind: "there_bridge_reply",
      status: "pending",
      source_display_name: null as string | null,
      created_at: "2026-08-03T00:00:00.000Z",
      updated_at: "2026-08-03T00:00:00.000Z"
    }
  ];

  prepare(sql: string): DisplayNameStatement {
    return new DisplayNameStatement(this, sql);
  }
}

class DisplayNameStatement {
  private values: unknown[] = [];

  constructor(private readonly db: DisplayNameD1, private readonly sql: string) {}

  bind(...values: unknown[]): DisplayNameStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (normalize(this.sql).startsWith("select display_name from line_display_names")) {
      const displayName = this.db.displayNames.get(String(this.values[0]));
      return (displayName === undefined ? null : { display_name: displayName }) as T | null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    if (normalize(this.sql).includes("from reply_review_items r")) {
      return d1Result(this.db.reviews as T[]);
    }
    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }

  async run(): Promise<D1Result> {
    if (normalize(this.sql).startsWith("insert into line_display_names")) {
      this.db.displayNames.set(String(this.values[0]), String(this.values[1]));
      return d1Result();
    }
    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T = unknown>(results: T[] = []): D1Result<T> {
  return {
    success: true,
    results,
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
