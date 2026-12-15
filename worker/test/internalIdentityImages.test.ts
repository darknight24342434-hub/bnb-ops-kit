import { afterEach, describe, expect, it, vi } from "vitest";
import { routeLineWebhook, type LineHandlerSet, type LineWebhookBody } from "../src/line/router";

const internalUser = "U00000000000000000000000000000001";

describe("internal identity image routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps internal user images on the event path instead of applying guest-treatment exclusion", async () => {
    const db = new FakeD1Database();
    const handlers: LineHandlerSet = {
      onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
      onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
      onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
    };

    const result = await routeLineWebhook(imageWebhook(internalUser), { DB: db as unknown as D1Database }, handlers);

    expect(result.handled).toEqual(["image"]);
    expect(handlers.onImage).toHaveBeenCalledTimes(1);
    expect(handlers.onText).not.toHaveBeenCalled();
  });
});

class FakeD1Database {
  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(sql);
  }
}

class FakeD1PreparedStatement {
  private values: unknown[] = [];

  constructor(private readonly sql: string) {}

  bind(...values: unknown[]): FakeD1PreparedStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const normalized = this.sql.replace(/\s+/g, " ").trim().toLowerCase();
    if (normalized.startsWith("select value from app_settings where key")) {
      return {
        value: JSON.stringify([{ line_user_id: String(this.values[0] ?? internalUser), label: "owner" }])
      } as T;
    }
    return null;
  }
}

function imageWebhook(userId: string): LineWebhookBody {
  return {
    events: [
      {
        type: "message",
        source: {
          type: "user",
          userId
        },
        timestamp: Date.parse("2026-07-28T00:00:00.000Z"),
        message: {
          id: `img-${userId}`,
          type: "image"
        }
      }
    ]
  };
}
