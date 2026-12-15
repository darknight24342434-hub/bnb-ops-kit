import {
  BUILDING_INVENTORY,
  INVENTORY_TOTALS,
  STANDALONE_INVENTORY,
  type BuildingInventory
} from "./inventory";

const OWLTING_ROOMS_URL = "https://www.owlting.com/booking/v2/hotels/example-bnb/rooms";
const MAX_RANGE_DAYS = 31;
const FETCH_BATCH_SIZE = 6;

type AvailabilityFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface OwlTingRoom {
  id?: unknown;
  name?: unknown;
  stock_count?: unknown;
}

interface OwlTingRoomsPayload {
  status?: unknown;
  msg?: unknown;
  data?: unknown;
}

export interface DailyBuildingAvailability {
  key: BuildingInventory["key"];
  officialName: string;
  styleName: string;
  totalBuildings: number;
  sellableBuildings: number;
  rooms: BuildingInventory["rooms"];
}

export interface DailyStandaloneAvailability {
  roomType: "雙人房" | "四人房";
  sellableRooms: number;
  allocationNote: string;
}

export interface DailyAvailability {
  date: string;
  ok: boolean;
  buildings: DailyBuildingAvailability[];
  standalone: DailyStandaloneAvailability[];
  error?: "source_unavailable";
}

export interface AvailabilityRangeResult {
  source: "owlting_public_sellable_inventory";
  sourceLabel: string;
  fetchedAt: string;
  complete: boolean;
  inventory: {
    buildings: readonly BuildingInventory[];
    totals: typeof INVENTORY_TOTALS;
  };
  days: DailyAvailability[];
}

export class AvailabilityInputError extends Error {
  constructor(readonly code: "invalid_date_range" | "date_range_too_large", message: string) {
    super(message);
    this.name = "AvailabilityInputError";
  }
}

export async function fetchAvailabilityRange(
  from: string,
  to: string,
  fetcher: AvailabilityFetch = fetch
): Promise<AvailabilityRangeResult> {
  const dates = inclusiveDates(from, to);
  const days: DailyAvailability[] = [];

  for (let index = 0; index < dates.length; index += FETCH_BATCH_SIZE) {
    const batch = dates.slice(index, index + FETCH_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (date): Promise<DailyAvailability> => {
        try {
          return await fetchDailyAvailability(date, fetcher);
        } catch (error) {
          console.error("availability.day.failed", {
            date,
            message: error instanceof Error ? error.message : "unknown error"
          });
          return {
            date,
            ok: false,
            buildings: [],
            standalone: [],
            error: "source_unavailable"
          };
        }
      })
    );
    days.push(...batchResults);
  }

  return {
    source: "owlting_public_sellable_inventory",
    sourceLabel: "奧丁丁官網逐日可售庫存",
    fetchedAt: new Date().toISOString(),
    complete: days.every((day) => day.ok),
    inventory: {
      buildings: BUILDING_INVENTORY,
      totals: INVENTORY_TOTALS
    },
    days
  };
}

export async function fetchDailyAvailability(
  date: string,
  fetcher: AvailabilityFetch = fetch
): Promise<DailyAvailability> {
  assertIsoDate(date);
  const checkout = addUtcDays(date, 1);
  const url = new URL(OWLTING_ROOMS_URL);
  url.searchParams.set("lang", "zh_TW");
  url.searchParams.set("during_date", `${date},${checkout}`);
  // OwlTing filters room products by the requested party size. Use the
  // smallest valid party so a sellable lower-capacity building is not
  // mistaken for zero stock during inventory discovery.
  url.searchParams.set("adult", "1");
  url.searchParams.set("child", "0");
  url.searchParams.set("infant", "0");

  const response = await fetcher(url, {
    headers: {
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-TW,zh;q=0.9"
    }
  });
  if (!response.ok) {
    throw new Error(`OwlTing availability HTTP ${response.status}`);
  }

  const payload = await response.json() as OwlTingRoomsPayload;
  if (payload.status !== 0 || !Array.isArray(payload.data)) {
    throw new Error(`OwlTing availability rejected: ${String(payload.status ?? "unknown")}`);
  }

  const stockByRoomId = new Map<number, number>();
  for (const candidate of payload.data as OwlTingRoom[]) {
    const roomId = Number(candidate.id);
    if (!Number.isInteger(roomId)) continue;
    stockByRoomId.set(roomId, stockCountForDate(candidate.stock_count, date));
  }

  return {
    date,
    ok: true,
    buildings: BUILDING_INVENTORY.map((building) => ({
      key: building.key,
      officialName: building.officialName,
      styleName: building.styleName,
      totalBuildings: building.totalBuildings,
      sellableBuildings: stockByRoomId.get(building.owltingRoomConfigId) ?? 0,
      rooms: building.rooms
    })),
    standalone: STANDALONE_INVENTORY.map((room) => ({
      roomType: room.roomType,
      sellableRooms: stockByRoomId.get(room.owltingRoomConfigId) ?? 0,
      allocationNote: room.allocationNote
    }))
  };
}

function inclusiveDates(from: string, to: string): string[] {
  assertIsoDate(from);
  assertIsoDate(to);
  if (from > to) {
    throw new AvailabilityInputError("invalid_date_range", "from must be on or before to");
  }

  const dates: string[] = [];
  for (let date = from; date <= to; date = addUtcDays(date, 1)) {
    dates.push(date);
    if (dates.length > MAX_RANGE_DAYS) {
      throw new AvailabilityInputError(
        "date_range_too_large",
        `availability range cannot exceed ${MAX_RANGE_DAYS} days`
      );
    }
  }
  return dates;
}

function assertIsoDate(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AvailabilityInputError("invalid_date_range", "dates must use YYYY-MM-DD");
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AvailabilityInputError("invalid_date_range", "dates must be valid calendar dates");
  }
}

function addUtcDays(value: string, days: number): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function nonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function stockCountForDate(value: unknown, date: string): number {
  if (!Array.isArray(value)) {
    if (value && typeof value === "object") {
      const candidate = value as Record<string, unknown>;
      const candidateDate = String(candidate.date ?? "").slice(0, 10);
      if (!candidateDate || candidateDate === date) {
        return nonNegativeInteger(candidate.count);
      }
      return 0;
    }
    return nonNegativeInteger(value);
  }
  const matching = value.find((candidate) => {
    if (!candidate || typeof candidate !== "object") return false;
    return String((candidate as Record<string, unknown>).date ?? "").slice(0, 10) === date;
  });
  if (!matching || typeof matching !== "object") {
    return 0;
  }
  return nonNegativeInteger((matching as Record<string, unknown>).count);
}
