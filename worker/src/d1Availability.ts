import { fetchAvailabilityRange, type DailyAvailability } from "./availability";
import { BUILDING_INVENTORY, INVENTORY_TOTALS } from "./inventory";

const IMPORT_META_KEY = "odin_booking_import_meta";
const MAX_IMPORT_AGE_MS = 3 * 60 * 1000;
const MAX_QUERY_DAYS = 31;
const RELEASED_STATUS = /(已取消|取消|付款失敗|付訂逾期|已退款|退款完成)/;
const AVAILABILITY_INTENT = /(空房|有房|房況|房源|可訂|可以訂|能訂|還能訂|剩.*房|哪.*有房)/;
const IMPLICIT_AVAILABILITY_INTENT = /(可以嗎|可以住|能住|包棟|入住|訂房|住得下)/;
const DATE_TOKEN = /(?:(\d{4})[年/.\-])?(\d{1,2})(?:月|[/.\-])(\d{1,2})日?/g;

type AvailabilityFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface ImportMeta {
  imported_at: string;
  coverage_from: string;
  coverage_to: string;
  rows: number;
}

interface BookingOccupancyRow {
  order_no: string;
  checkin_date: string | null;
  checkout_date: string | null;
  building: string | null;
  room_type_raw: string | null;
  payment_status: string | null;
}

interface DateToken {
  iso: string;
  index: number;
  length: number;
}

interface RequestedDates {
  dates: string[];
  from: string;
  to: string;
  interpretation: "single_date" | "checkout_range" | "listed_dates" | "month" | "relative_date";
}

export interface AvailabilityAnswerContext {
  requested: true;
  source: "d1_calendar" | "owlting_live_fallback" | "needs_date" | "blocked";
  source_label: string;
  safe_to_answer: boolean;
  requested_dates: string[];
  interpretation?: RequestedDates["interpretation"];
  checked_at: string;
  final_booking_requires_live_recheck: true;
  d1_health?: {
    ok: boolean;
    reason: string | null;
    imported_at?: string;
    age_seconds?: number;
    coverage_from?: string;
    coverage_to?: string;
  };
  days?: Array<{
    date: string;
    buildings: Array<{ key: string; name: string; sellable: number }>;
    fixed_double_rooms: number;
    fixed_quad_rooms: number;
    optional_double_tatami_rooms: number;
  }>;
  instruction: string;
}

export async function buildD1AvailabilityContext(
  db: D1Database,
  currentText: string,
  historyTexts: string[],
  fetcher: AvailabilityFetch = fetch,
  now = new Date()
): Promise<AvailabilityAnswerContext | null> {
  const history = historyTexts.slice(-8).join("\n");
  const currentHasIntent = AVAILABILITY_INTENT.test(currentText);
  const priorHasIntent = AVAILABILITY_INTENT.test(history);
  const dateLikeFollowUp = hasDateLanguage(currentText);
  const implicitCurrentIntent = dateLikeFollowUp && IMPLICIT_AVAILABILITY_INTENT.test(currentText);
  if (!currentHasIntent && !implicitCurrentIntent && !(priorHasIntent && dateLikeFollowUp)) return null;

  const requested = parseRequestedDates(currentText, history, now);
  if (!requested) {
    return {
      requested: true,
      source: "needs_date",
      source_label: "尚缺查房日期",
      safe_to_answer: false,
      requested_dates: [],
      checked_at: now.toISOString(),
      final_booking_requires_live_recheck: true,
      instruction: "只詢問客人入住日期與退房日期；不得猜日期或回答有房、滿房。"
    };
  }

  const health = await readD1Health(db, requested, now);
  if (health.ok) {
    try {
      const rows =
        (
          await db
            .prepare(
              `SELECT order_no, checkin_date, checkout_date, building, room_type_raw, payment_status
               FROM bookings
               WHERE checkin_date <= ? AND checkout_date > ?
               ORDER BY checkin_date ASC, order_no ASC`
            )
            .bind(requested.to, requested.from)
            .all<BookingOccupancyRow>()
        ).results ?? [];
      const derived = deriveD1Days(requested.dates, rows);
      if (derived.ok) {
        return {
          requested: true,
          source: "d1_calendar",
          source_label: "改寫後 D1 訂房日曆",
          safe_to_answer: true,
          requested_dates: requested.dates,
          interpretation: requested.interpretation,
          checked_at: now.toISOString(),
          final_booking_requires_live_recheck: true,
          d1_health: health,
          days: derived.days,
          instruction: "可依 days 回答目前可售狀況；客人要正式下訂前仍須即時重查奧丁丁。"
        };
      }
      health.ok = false;
      health.reason = derived.reason;
    } catch (error) {
      health.ok = false;
      health.reason = `d1_query_failed:${error instanceof Error ? error.message : "unknown"}`;
    }
  }

  try {
    const fallback = await fetchAvailabilityRange(requested.from, requested.to, fetcher);
    const wanted = new Set(requested.dates);
    const days = fallback.days.filter((day) => wanted.has(day.date));
    if (fallback.complete && days.length === requested.dates.length && days.every((day) => day.ok)) {
      return {
        requested: true,
        source: "owlting_live_fallback",
        source_label: "奧丁丁官網即時可售庫存（D1 異常降級）",
        safe_to_answer: true,
        requested_dates: requested.dates,
        interpretation: requested.interpretation,
        checked_at: now.toISOString(),
        final_booking_requires_live_recheck: true,
        d1_health: health,
        days: days.map(mapLiveDay),
        instruction: "D1 日曆異常，本次已改用奧丁丁即時庫存；只可依 days 回答，正式下訂前仍須再確認。"
      };
    }
  } catch (error) {
    console.error("d1_availability.live_fallback_failed", {
      message: error instanceof Error ? error.message : "unknown_error"
    });
  }

  return {
    requested: true,
    source: "blocked",
    source_label: "查房資料不可用",
    safe_to_answer: false,
    requested_dates: requested.dates,
    interpretation: requested.interpretation,
    checked_at: now.toISOString(),
    final_booking_requires_live_recheck: true,
    d1_health: health,
    instruction: "D1 與奧丁丁備援皆未通過驗證；只能告知客人會立即確認，不得回答有房、沒房、房數或館別。"
  };
}

function hasDateLanguage(text: string): boolean {
  return DATE_TOKEN.test(resetRegex(text)) || /(今天|明天|後天|隔天|週末|周末|星期|禮拜|\d{1,2}月)/.test(text);
}

function resetRegex(text: string): string {
  DATE_TOKEN.lastIndex = 0;
  return text;
}

export function parseRequestedDates(currentText: string, historyText: string, now = new Date()): RequestedDates | null {
  const today = taipeiDate(now);
  const currentTokens = extractDateTokens(currentText, today);
  const historyTokens = extractDateTokens(historyText, today);

  const relative = relativeDate(currentText, today, historyTokens.at(-1)?.iso ?? null);
  if (relative) {
    return {
      dates: [relative],
      from: relative,
      to: relative,
      interpretation: "relative_date"
    };
  }

  if (currentTokens.length === 0) {
    const month = parseMonthOnly(currentText, today);
    if (month) return month;
    return null;
  }

  const unique = currentTokens.filter((token, index, all) => all.findIndex((item) => item.iso === token.iso) === index);
  if (unique.length >= 2) {
    const first = unique[0];
    const second = unique[1];
    const between = currentText.slice(first.index + first.length, second.index);
    if ((/(到|至|~|～|—|–|^-$)/.test(between.trim()) || /入住.*退房/.test(currentText)) && first.iso < second.iso) {
      const dates = dateRange(first.iso, addDays(second.iso, -1));
      return {
        dates,
        from: dates[0],
        to: dates.at(-1)!,
        interpretation: "checkout_range"
      };
    }
  }

  const dates = unique.map((token) => token.iso).sort().slice(0, MAX_QUERY_DAYS);
  return {
    dates,
    from: dates[0],
    to: dates.at(-1)!,
    interpretation: dates.length === 1 ? "single_date" : "listed_dates"
  };
}

function extractDateTokens(text: string, today: string): DateToken[] {
  const tokens: DateToken[] = [];
  DATE_TOKEN.lastIndex = 0;
  for (const match of text.matchAll(DATE_TOKEN)) {
    const explicitYear = match[1] ? Number(match[1]) : null;
    const month = Number(match[2]);
    const day = Number(match[3]);
    const iso = inferredIsoDate(explicitYear, month, day, today);
    if (!iso || match.index === undefined) continue;
    tokens.push({ iso, index: match.index, length: match[0].length });
  }
  return tokens;
}

function inferredIsoDate(year: number | null, month: number, day: number, today: string): string | null {
  let chosenYear = year ?? Number(today.slice(0, 4));
  let value = validIso(chosenYear, month, day);
  if (!value) return null;
  if (year === null && value < today) {
    chosenYear += 1;
    value = validIso(chosenYear, month, day);
  }
  return value;
}

function validIso(year: number, month: number, day: number): string | null {
  const value = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function relativeDate(text: string, today: string, priorDate: string | null): string | null {
  if (text.includes("後天")) return addDays(today, 2);
  if (text.includes("明天")) return addDays(today, 1);
  if (text.includes("今天")) return today;
  if (text.includes("隔天") && priorDate) return addDays(priorDate, 1);
  return null;
}

function parseMonthOnly(text: string, today: string): RequestedDates | null {
  const match = text.match(/(?:(\d{4})年)?(\d{1,2})月(?!\d)/);
  if (!match) return null;
  let year = match[1] ? Number(match[1]) : Number(today.slice(0, 4));
  const month = Number(match[2]);
  let first = validIso(year, month, 1);
  if (!first) return null;
  if (!match[1] && addDays(endOfMonth(first), 0) < today) {
    year += 1;
    first = validIso(year, month, 1);
  }
  if (!first) return null;
  const from = first < today ? today : first;
  const to = endOfMonth(first);
  const dates = dateRange(from, to);
  return { dates, from, to, interpretation: "month" };
}

async function readD1Health(
  db: D1Database,
  requested: RequestedDates,
  now: Date
): Promise<NonNullable<AvailabilityAnswerContext["d1_health"]>> {
  try {
    const row = await db
      .prepare("SELECT value, updated_at FROM app_settings WHERE key = ?")
      .bind(IMPORT_META_KEY)
      .first<{ value: string; updated_at: string }>();
    if (!row) return { ok: false, reason: "import_metadata_missing" };
    const meta = JSON.parse(row.value) as Partial<ImportMeta>;
    const importedAt = String(meta.imported_at ?? row.updated_at ?? "");
    const age = now.getTime() - Date.parse(importedAt);
    const base = {
      imported_at: importedAt,
      age_seconds: Number.isFinite(age) ? Math.max(0, Math.round(age / 1000)) : undefined,
      coverage_from: String(meta.coverage_from ?? ""),
      coverage_to: String(meta.coverage_to ?? "")
    };
    if (!Number.isFinite(age)) return { ok: false, reason: "import_timestamp_invalid", ...base };
    if (age > MAX_IMPORT_AGE_MS) return { ok: false, reason: "import_stale", ...base };
    if (age < -60_000) return { ok: false, reason: "import_timestamp_in_future", ...base };
    if (!Number.isFinite(Number(meta.rows)) || Number(meta.rows) <= 0) {
      return { ok: false, reason: "import_row_count_invalid", ...base };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base.coverage_from) || !/^\d{4}-\d{2}-\d{2}$/.test(base.coverage_to)) {
      return { ok: false, reason: "coverage_invalid", ...base };
    }
    if (requested.from < base.coverage_from || requested.to > base.coverage_to) {
      return { ok: false, reason: "requested_date_outside_coverage", ...base };
    }
    return { ok: true, reason: null, ...base };
  } catch (error) {
    return {
      ok: false,
      reason: `health_check_failed:${error instanceof Error ? error.message : "unknown"}`
    };
  }
}

function deriveD1Days(
  dates: string[],
  rows: BookingOccupancyRow[]
):
  | { ok: true; days: NonNullable<AvailabilityAnswerContext["days"]> }
  | { ok: false; reason: string } {
  const days: NonNullable<AvailabilityAnswerContext["days"]> = [];
  for (const date of dates) {
    const occupied = new Map<string, string>();
    let standaloneDouble = 0;
    let standaloneQuad = 0;
    for (const row of rows) {
      if (!row.checkin_date || !row.checkout_date || row.checkin_date > date || row.checkout_date <= date) continue;
      if (RELEASED_STATUS.test(row.payment_status ?? "")) continue;
      const label = `${row.building ?? ""} ${row.room_type_raw ?? ""}`;
      const buildingKeys = BUILDING_INVENTORY.filter(
        (building) => label.includes(building.key) || label.includes(building.officialName)
      ).map((building) => building.key);
      if (buildingKeys.length > 0) {
        for (const key of buildingKeys) {
          const prior = occupied.get(key);
          if (prior && prior !== row.order_no) return { ok: false, reason: `overlapping_building_booking:${date}:${key}` };
          occupied.set(key, row.order_no);
        }
        continue;
      }
      const double = roomQuantity(label, "雙人房");
      const quad = roomQuantity(label, "四人房");
      if (double === 0 && quad === 0) return { ok: false, reason: `unmapped_active_booking:${row.order_no}` };
      standaloneDouble += double;
      standaloneQuad += quad;
    }

    let fixedDouble = 0;
    let fixedQuad = 0;
    let optionalTatami = 0;
    for (const building of BUILDING_INVENTORY) {
      if (occupied.has(building.key)) continue;
      fixedDouble += building.rooms.find((room) => room.type === "雙人房")?.total ?? 0;
      fixedQuad += building.rooms.find((room) => room.type === "四人房")?.total ?? 0;
      optionalTatami += building.rooms.find((room) => room.type === "雙人雅房")?.total ?? 0;
    }
    fixedDouble -= standaloneDouble;
    fixedQuad -= standaloneQuad;
    if (fixedDouble < 0 || fixedQuad < 0) return { ok: false, reason: `negative_inventory:${date}` };

    days.push({
      date,
      buildings: BUILDING_INVENTORY.map((building) => ({
        key: building.key,
        name: building.officialName,
        sellable: occupied.has(building.key) ? 0 : 1
      })),
      fixed_double_rooms: fixedDouble,
      fixed_quad_rooms: fixedQuad,
      optional_double_tatami_rooms: optionalTatami
    });
  }
  return { ok: true, days };
}

function roomQuantity(text: string, roomType: "雙人房" | "四人房"): number {
  const match = text.match(new RegExp(`${roomType}\\s*[*×xX＊]\\s*(\\d+)`));
  return match ? Number(match[1]) : 0;
}

function mapLiveDay(day: DailyAvailability): NonNullable<AvailabilityAnswerContext["days"]>[number] {
  const fixedDoubleRooms = day.buildings.reduce(
    (sum, building) => sum + building.sellableBuildings * (building.rooms.find((room) => room.type === "雙人房")?.total ?? 0),
    0
  ) + (day.standalone.find((room) => room.roomType === "雙人房")?.sellableRooms ?? 0);
  const fixedQuadRooms = day.buildings.reduce(
    (sum, building) => sum + building.sellableBuildings * (building.rooms.find((room) => room.type === "四人房")?.total ?? 0),
    0
  ) + (day.standalone.find((room) => room.roomType === "四人房")?.sellableRooms ?? 0);
  const optionalTatami = day.buildings.find((building) => building.key === "3館")?.sellableBuildings ?? 0;
  return {
    date: day.date,
    buildings: day.buildings.map((building) => ({
      key: building.key,
      name: building.officialName,
      sellable: building.sellableBuildings
    })),
    fixed_double_rooms: fixedDoubleRooms,
    fixed_quad_rooms: fixedQuadRooms,
    optional_double_tatami_rooms: optionalTatami
  };
}

function taipeiDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
}

function addDays(value: string, count: number): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function endOfMonth(first: string): string {
  const date = new Date(`${first}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

function dateRange(from: string, to: string): string[] {
  if (from > to) return [];
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    dates.push(date);
    if (dates.length >= MAX_QUERY_DAYS) break;
  }
  return dates;
}

export const D1_AVAILABILITY_CONSTANTS = {
  importMetaKey: IMPORT_META_KEY,
  maxImportAgeMs: MAX_IMPORT_AGE_MS,
  canonicalFixedRooms: INVENTORY_TOTALS.fixedRooms
} as const;
