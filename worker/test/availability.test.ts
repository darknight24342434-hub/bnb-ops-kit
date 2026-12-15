import { describe, expect, it, vi } from "vitest";
import { fetchAvailabilityRange, fetchDailyAvailability } from "../src/availability";
import { BUILDING_INVENTORY, INVENTORY_TOTALS } from "../src/inventory";

describe("sellable inventory", () => {
  it("keeps the physical inventory master separate from sellable stock", () => {
    expect(BUILDING_INVENTORY.map((building) => ({
      key: building.key,
      rooms: building.rooms.map((room) => [room.type, room.total, Boolean(room.optional)])
    }))).toEqual([
      { key: "1館", rooms: [["雙人房", 2, false], ["四人房", 2, false]] },
      { key: "2館", rooms: [["雙人房", 2, false], ["四人房", 2, false]] },
      { key: "3館", rooms: [["四人房", 4, false], ["雙人雅房", 1, true]] },
      { key: "4館", rooms: [["雙人房", 2, false], ["四人房", 2, false]] }
    ]);
    expect(INVENTORY_TOTALS).toMatchObject({
      buildings: 4,
      fixedRooms: 16,
      optionalRooms: 1,
      fixedDoubleRooms: 6,
      fixedQuadRooms: 10
    });
  });

  it("maps a successful OwlTing day and treats absent products as zero sellable", async () => {
    let requestedUrl = "";
    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      requestedUrl = String(input);
      return Response.json({
        status: 0,
        data: [
          { id: 10001, name: "範例一館", stock_count: [{ date: "2026-08-10", count: 1 }] },
          { id: 10101, name: "雙人房", stock_count: [{ date: "2026-08-10", count: 2 }] }
        ]
      });
    };

    const day = await fetchDailyAvailability("2026-08-10", fetcher);

    expect(day.ok).toBe(true);
    expect(day.buildings.map((building) => [building.key, building.sellableBuildings])).toEqual([
      ["1館", 1], ["2館", 0], ["3館", 0], ["4館", 0]
    ]);
    expect(day.standalone.map((room) => [room.roomType, room.sellableRooms])).toEqual([
      ["雙人房", 2], ["四人房", 0]
    ]);
    expect(requestedUrl).toContain("during_date=2026-08-10%2C2026-08-11");
    expect(requestedUrl).toContain("adult=1");
    expect(requestedUrl).not.toContain("adult=15");
  });

  it("does not hide a sellable lower-capacity building behind a large-party filter", async () => {
    let requestedUrl = "";
    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      requestedUrl = String(input);
      return Response.json({
        status: 0,
        data: [
          {
            id: 10004,
            name: "building 4",
            stock_count: { date: "2026-08-20", count: 1 }
          }
        ]
      });
    };

    const day = await fetchDailyAvailability("2026-08-20", fetcher);

    expect(requestedUrl).toContain("adult=1");
    expect(day.buildings[3]).toMatchObject({ sellableBuildings: 1 });
  });

  it("marks a failed source day as unknown instead of zero", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("during_date=2026-08-11%2C")) {
        throw new Error("temporary upstream failure");
      }
      return Response.json({ status: 0, data: [] });
    });

    const result = await fetchAvailabilityRange("2026-08-10", "2026-08-11", fetcher);

    expect(result.complete).toBe(false);
    expect(result.days[0]).toMatchObject({ date: "2026-08-10", ok: true });
    expect(result.days[1]).toEqual({
      date: "2026-08-11",
      ok: false,
      buildings: [],
      standalone: [],
      error: "source_unavailable"
    });
  });

  it("rejects ranges longer than one month before calling OwlTing", async () => {
    const fetcher = vi.fn(async () => Response.json({ status: 0, data: [] }));

    await expect(fetchAvailabilityRange("2026-08-01", "2026-09-01", fetcher))
      .rejects.toMatchObject({ code: "date_range_too_large" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
