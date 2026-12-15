import { describe, expect, it } from "vitest";
import { buildD1AvailabilityContext, parseRequestedDates } from "../src/d1Availability";

const now = new Date("2026-08-09T01:00:00.000Z");

interface FakeOptions {
  importedAt?: string;
  coverageFrom?: string;
  coverageTo?: string;
  rows?: Array<Record<string, unknown>>;
  metadataMissing?: boolean;
}

function makeDb(options: FakeOptions = {}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("FROM app_settings")) {
                if (options.metadataMissing) return null;
                const importedAt = options.importedAt ?? "2026-08-09T00:59:30.000Z";
                return {
                  value: JSON.stringify({
                    imported_at: importedAt,
                    coverage_from: options.coverageFrom ?? "2026-08-02",
                    coverage_to: options.coverageTo ?? "2027-08-09",
                    rows: 100
                  }),
                  updated_at: importedAt
                };
              }
              return null;
            },
            async all() {
              if (sql.includes("FROM bookings")) return { results: options.rows ?? [] };
              return { results: [] };
            }
          };
        }
      };
    }
  } as unknown as D1Database;
}

function liveResponse(ok = true): Promise<Response> {
  if (!ok) return Promise.resolve(new Response("unavailable", { status: 503 }));
  return Promise.resolve(
    Response.json({
      status: 0,
      data: [
        { id: 10001, stock_count: [{ date: "2026-08-20", count: 1 }] },
        { id: 10002, stock_count: [{ date: "2026-08-20", count: 1 }] },
        { id: 10003, stock_count: [{ date: "2026-08-20", count: 1 }] },
        { id: 10004, stock_count: [{ date: "2026-08-20", count: 1 }] },
        { id: 10101, stock_count: [{ date: "2026-08-20", count: 0 }] },
        { id: 10102, stock_count: [{ date: "2026-08-20", count: 0 }] }
      ]
    })
  );
}

describe("D1-first availability context", () => {
  it("uses fresh covered D1 data and deducts an occupied building", async () => {
    const context = await buildD1AvailabilityContext(
      makeDb({
        rows: [
          {
            order_no: "OBE-4",
            checkin_date: "2026-08-20",
            checkout_date: "2026-08-21",
            building: "範例四館",
            room_type_raw: "4館-簡約小清新",
            payment_status: "待結清"
          }
        ]
      }),
      "8/20還有空房嗎？",
      [],
      () => liveResponse(false),
      now
    );

    expect(context?.source).toBe("d1_calendar");
    expect(context?.safe_to_answer).toBe(true);
    expect(context?.days?.[0].buildings.find((item) => item.key === "4館")?.sellable).toBe(0);
    expect(context?.days?.[0].fixed_double_rooms).toBe(4);
    expect(context?.days?.[0].fixed_quad_rooms).toBe(8);
  });

  it("treats a dated 'is that okay' question as an availability lookup", async () => {
    const context = await buildD1AvailabilityContext(
      makeDb(),
      "8/20可以嗎？",
      [],
      () => liveResponse(false),
      now
    );
    expect(context?.source).toBe("d1_calendar");
    expect(context?.requested_dates).toEqual(["2026-08-20"]);
  });

  it("falls back to live OwlTing stock when D1 import is stale", async () => {
    const context = await buildD1AvailabilityContext(
      makeDb({ importedAt: "2026-08-09T00:50:00.000Z" }),
      "8/20有房嗎？",
      [],
      () => liveResponse(true),
      now
    );

    expect(context?.source).toBe("owlting_live_fallback");
    expect(context?.safe_to_answer).toBe(true);
    expect(context?.d1_health?.reason).toBe("import_stale");
    expect(context?.days?.[0].buildings.every((item) => item.sellable === 1)).toBe(true);
  });

  it("blocks availability claims when D1 conflicts and live fallback also fails", async () => {
    const rows = ["A", "B"].map((orderNo) => ({
      order_no: orderNo,
      checkin_date: "2026-08-20",
      checkout_date: "2026-08-21",
      building: "範例一館",
      room_type_raw: "1館-範例風格一",
      payment_status: "待結清"
    }));
    const context = await buildD1AvailabilityContext(
      makeDb({ rows }),
      "8/20有空房嗎？",
      [],
      () => liveResponse(false),
      now
    );

    expect(context?.source).toBe("blocked");
    expect(context?.safe_to_answer).toBe(false);
    expect(context?.d1_health?.reason).toContain("overlapping_building_booking");
  });

  it("asks for dates instead of guessing when an availability question has no date", async () => {
    const context = await buildD1AvailabilityContext(
      makeDb(),
      "請問還有空房嗎？",
      [],
      () => liveResponse(false),
      now
    );
    expect(context?.source).toBe("needs_date");
    expect(context?.safe_to_answer).toBe(false);
  });

  it("treats the second date as checkout only for an explicit stay range", () => {
    expect(parseRequestedDates("8/20 到 8/22 有房嗎", "", now)?.dates).toEqual([
      "2026-08-20",
      "2026-08-21"
    ]);
    expect(parseRequestedDates("8/20、8/22 哪天有房", "", now)?.dates).toEqual([
      "2026-08-20",
      "2026-08-22"
    ]);
    expect(parseRequestedDates("8/20-8/22 有房嗎", "", now)?.dates).toEqual([
      "2026-08-20",
      "2026-08-21"
    ]);
  });

  it("resolves a follow-up 'next day' from the prior customer date", () => {
    expect(parseRequestedDates("那隔天呢？", "8/20有空房嗎", now)?.dates).toEqual(["2026-08-21"]);
  });
});
