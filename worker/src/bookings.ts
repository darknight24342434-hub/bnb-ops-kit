import * as XLSX from "xlsx";

export interface Booking {
  order_no: string;
  ordered_at: string | null;
  checkin_date: string | null;
  checkout_date: string | null;
  customer_last_name: string | null;
  customer_first_name: string | null;
  customer_phone?: string | null;
  checkin_status?: string | null;
  checkin_status_synced_at?: string | null;
  room_type_raw: string | null;
  building: string | null;
  project_amount: number | null;
  room_revenue: number | null;
  venue_consumption: number | null;
  resale_product: number | null;
  extra_item: number | null;
  other_amount: number | null;
  addon_amount: number | null;
  discount_amount: number | null;
  total_amount: number | null;
  amount_received: number | null;
  amount_unpaid: number | null;
  refund_amount: number | null;
  self_cancel_fee: number | null;
  owlting_fee: number | null;
  booking_source: string | null;
  source: string | null;
  ota_order_no: string | null;
  customer_source: string | null;
  payment_method: string | null;
  payment_status: string | null;
  line_user_id: string | null;
  door_code: string | null;
  has_bbq: number | null;
  has_breakfast: number | null;
  breakfast_count: number | null;
  manual_note?: string | null;
}

export interface StoredBooking extends Booking {
  imported_at: string;
  created_at: string;
}

export interface BookingStore {
  findCreatedAt(orderNo: string): Promise<string | null>;
  upsert(booking: Booking, timestamps: { importedAt: string; createdAt: string }): Promise<void>;
}

export interface ImportSummary {
  ok: true;
  imported: number;
  updated: number;
  total: number;
}

export interface BookingMealPatch {
  has_bbq?: number | null;
  has_breakfast?: number | null;
  breakfast_count?: number | null;
}

export interface BookingListFilters {
  checkinFrom?: string | null;
  checkinTo?: string | null;
  /** Return stays that overlap this inclusive date range. */
  stayFrom?: string | null;
  stayTo?: string | null;
  source?: string | null;
  q?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface ManualBookingInput {
  customer_name: string;
  customer_phone?: string | null;
  building?: string | null;
  checkin_date: string;
  checkout_date?: string | null;
  room_type_raw?: string | null;
  total_amount?: number | null;
  amount_received?: number | null;
  amount_unpaid?: number | null;
  customer_source?: string | null;
  note?: string | null;
}

export interface BookingEnrichment {
  order_no: string;
  customer_phone?: string | null;
  checkin_status?: "checked_in" | "not_checked_in" | "checked_out" | "unknown" | null;
}

type RawRow = Record<string, unknown>;

const REQUIRED_HEADERS = [
  "訂單編號",
  "訂購時間",
  "入住日期",
  "退房日期",
  "姓",
  "名",
  "客房類別",
  "專案金額",
  "客房收入",
  "館內消費",
  "代售商品",
  "額外項目",
  "其他",
  "加購項目",
  "折扣金額",
  "總金額",
  "已收",
  "未收",
  "退款",
  "自主取消手續費",
  "奧丁丁體驗費用",
  "OTA 訂單編號",
  "官網金流",
  "付款狀態"
] as const;

const MONEY_FIELDS = {
  project_amount: "專案金額",
  room_revenue: "客房收入",
  venue_consumption: "館內消費",
  resale_product: "代售商品",
  extra_item: "額外項目",
  other_amount: "其他",
  addon_amount: "加購項目",
  discount_amount: "折扣金額",
  total_amount: "總金額",
  amount_received: "已收",
  amount_unpaid: "未收",
  refund_amount: "退款",
  self_cancel_fee: "自主取消手續費",
  owlting_fee: "奧丁丁體驗費用"
} as const;

const BOOKING_COLUMNS = [
  "order_no",
  "ordered_at",
  "checkin_date",
  "checkout_date",
  "customer_last_name",
  "customer_first_name",
  "customer_phone",
  "checkin_status",
  "checkin_status_synced_at",
  "room_type_raw",
  "building",
  "project_amount",
  "room_revenue",
  "venue_consumption",
  "resale_product",
  "extra_item",
  "other_amount",
  "addon_amount",
  "discount_amount",
  "total_amount",
  "amount_received",
  "amount_unpaid",
  "refund_amount",
  "self_cancel_fee",
  "owlting_fee",
  "booking_source",
  "source",
  "ota_order_no",
  "customer_source",
  "payment_method",
  "payment_status",
  "line_user_id",
  "door_code",
  "has_bbq",
  "has_breakfast",
  "breakfast_count",
  "manual_note",
  "imported_at",
  "created_at"
] as const;

const IMPORT_PRESERVED_COLUMNS = new Set<string>([
  "line_user_id",
  "door_code",
  "has_bbq",
  "has_breakfast",
  "breakfast_count",
  "customer_phone",
  "checkin_status",
  "checkin_status_synced_at",
]);

export function parseBookingsXlsx(input: ArrayBuffer): Booking[] {
  const workbook = XLSX.read(input, { cellDates: true, type: "array" });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error("xlsx has no worksheets");
  }

  const worksheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json<RawRow>(worksheet, {
    defval: null,
    raw: false
  });

  return rows.map(normalizeRow).filter((row): row is Booking => row !== null);
}

export function parseBuilding(roomTypeRaw: string | null): string | null {
  if (!roomTypeRaw) {
    return null;
  }

  const dashIndex = roomTypeRaw.indexOf("-");
  if (dashIndex <= 0) {
    return null;
  }

  const building = roomTypeRaw.slice(0, dashIndex).trim();
  return building.length > 0 ? building : null;
}

export async function importBookingsToStore(
  store: BookingStore,
  bookings: Booking[],
  nowIso = new Date().toISOString()
): Promise<ImportSummary> {
  let imported = 0;
  let updated = 0;

  for (const booking of bookings) {
    const existingCreatedAt = await store.findCreatedAt(booking.order_no);
    const createdAt = existingCreatedAt ?? nowIso;

    await store.upsert(booking, {
      importedAt: nowIso,
      createdAt
    });

    if (existingCreatedAt) {
      updated += 1;
    } else {
      imported += 1;
    }
  }

  return {
    ok: true,
    imported,
    updated,
    total: bookings.length
  };
}

export class D1BookingStore implements BookingStore {
  constructor(private readonly db: D1Database) {}

  async findCreatedAt(orderNo: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT created_at FROM bookings WHERE order_no = ?")
      .bind(orderNo)
      .first<{ created_at: string }>();
    return row?.created_at ?? null;
  }

  async upsert(booking: Booking, timestamps: { importedAt: string; createdAt: string }): Promise<void> {
    const stored: StoredBooking = {
      ...booking,
      imported_at: timestamps.importedAt,
      created_at: timestamps.createdAt
    };
    const placeholders = BOOKING_COLUMNS.map(() => "?").join(", ");
    const updates = BOOKING_COLUMNS.filter((column) => column !== "order_no" && column !== "created_at")
      .map((column) =>
        IMPORT_PRESERVED_COLUMNS.has(column)
          ? `${column}=COALESCE(bookings.${column}, excluded.${column})`
          : `${column}=excluded.${column}`
      )
      .join(", ");
    const values = BOOKING_COLUMNS.map((column) => stored[column] ?? null);

    await this.db
      .prepare(
        `INSERT INTO bookings (${BOOKING_COLUMNS.join(", ")}) VALUES (${placeholders})
         ON CONFLICT(order_no) DO UPDATE SET ${updates}`
      )
      .bind(...values)
      .run();
  }
}

export async function listBookings(
  db: D1Database,
  filters: BookingListFilters
): Promise<StoredBooking[]> {
  const clauses: string[] = [];
  const values: Array<string | number> = [];

  if (filters.stayFrom && filters.stayTo) {
    // A calendar needs every stay touching the visible range, including a stay
    // that started in the previous month. checkout_date is treated as the
    // departure date here; the UI renders it as an exclusive end day.
    clauses.push("(checkin_date <= ? AND COALESCE(NULLIF(checkout_date, ''), checkin_date) >= ?)");
    values.push(filters.stayTo, filters.stayFrom);
  } else if (filters.checkinFrom) {
    clauses.push("checkin_date >= ?");
    values.push(filters.checkinFrom);
  }

  if (!(filters.stayFrom && filters.stayTo) && filters.checkinTo) {
    clauses.push("checkin_date <= ?");
    values.push(filters.checkinTo);
  }

  if (filters.source) {
    clauses.push("COALESCE(booking_source, source, customer_source, '') = ?");
    values.push(filters.source);
  }

  if (filters.q) {
    const pattern = `%${filters.q.toLowerCase()}%`;
    const phonePattern = `%${filters.q.replace(/\D/g, "")}%`;
    clauses.push(
      `(LOWER(order_no) LIKE ?
        OR LOWER(COALESCE(customer_last_name, '') || COALESCE(customer_first_name, '')) LIKE ?
        OR LOWER(COALESCE(customer_phone, '')) LIKE ?
        OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(customer_phone, ''), ' ', ''), '-', ''), '(', ''), ')', ''), '+', '') LIKE ?)`
    );
    values.push(pattern, pattern, pattern, phonePattern);
  }

  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const limit = clampLimit(filters.limit);
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
  const result = await db
    .prepare(`SELECT * FROM bookings${where} ORDER BY checkin_date DESC, order_no ASC LIMIT ? OFFSET ?`)
    .bind(...values, limit, offset)
    .all<StoredBooking>();
  return result.results ?? [];
}

export async function createManualBooking(
  db: D1Database,
  input: ManualBookingInput,
  now = new Date()
): Promise<StoredBooking> {
  const nowIso = now.toISOString();
  const day = nowIso.slice(0, 10).replaceAll("-", "");
  let orderNo = "";
  for (let attempt = 0; attempt < 8; attempt += 1) {
    orderNo = `M-${day}-${crypto.randomUUID().replaceAll("-", "").slice(0, 4)}`;
    const exists = await db.prepare("SELECT order_no FROM bookings WHERE order_no = ?").bind(orderNo).first();
    if (!exists) break;
    orderNo = "";
  }
  if (!orderNo) throw new Error("manual_order_no_generation_failed");

  const received = input.amount_received ?? 0;
  const unpaid = input.amount_unpaid ?? Math.max(0, (input.total_amount ?? 0) - received);
  const row: StoredBooking = {
    order_no: orderNo, ordered_at: nowIso, checkin_date: input.checkin_date,
    checkout_date: input.checkout_date ?? null, customer_last_name: input.customer_name.trim(),
    customer_first_name: null, customer_phone: input.customer_phone?.trim() || null,
    checkin_status: null, checkin_status_synced_at: null,
    room_type_raw: input.room_type_raw?.trim() || null,
    building: input.building?.trim() || null, project_amount: null, room_revenue: null,
    venue_consumption: null, resale_product: null, extra_item: null,
    other_amount: null, addon_amount: null, discount_amount: null,
    total_amount: input.total_amount ?? null, amount_received: received, amount_unpaid: unpaid,
    refund_amount: null, self_cancel_fee: null, owlting_fee: null,
    booking_source: "手動訂單", source: "手動訂單", ota_order_no: null,
    customer_source: input.customer_source?.trim() || null, payment_method: null,
    payment_status: unpaid > 0 ? "未結清" : "已結清", line_user_id: null, door_code: null,
    has_bbq: null, has_breakfast: null, breakfast_count: null, manual_note: input.note?.trim() || null,
    imported_at: nowIso, created_at: nowIso
  };
  // 手動單只存本系統、不回寫奧丁丁；M- 前綴與 OBE 訂單號分流，因此定時匯入依 order_no upsert 不會覆蓋手動單。
  const columns = BOOKING_COLUMNS.join(", ");
  await db.prepare(`INSERT INTO bookings (${columns}) VALUES (${BOOKING_COLUMNS.map(() => "?").join(", ")})`)
    .bind(...BOOKING_COLUMNS.map((column) => row[column])).run();
  return row;
}

export async function listBookingEnrichmentNeeded(
  db: D1Database,
  limit = 25
): Promise<Array<Pick<StoredBooking, "order_no" | "checkin_date" | "checkout_date">>> {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
  const result = await db.prepare(
    `SELECT order_no, checkin_date, checkout_date
       FROM bookings
      WHERE order_no LIKE 'OBE%'
        AND (
          customer_phone IS NULL OR TRIM(customer_phone) = ''
          OR (
            checkin_date <= date('now', '+8 hours')
            AND COALESCE(NULLIF(checkout_date, ''), checkin_date) >= date('now', '+8 hours')
            AND (
              checkin_status_synced_at IS NULL
              OR checkin_status_synced_at < datetime('now', '-5 minutes')
            )
          )
        )
      ORDER BY
        CASE WHEN checkin_date <= date('now', '+8 hours')
               AND COALESCE(NULLIF(checkout_date, ''), checkin_date) >= date('now', '+8 hours')
             THEN 0 ELSE 1 END,
        CASE WHEN customer_phone IS NULL OR TRIM(customer_phone) = '' THEN 0 ELSE 1 END,
        checkin_date DESC,
        order_no ASC
      LIMIT ?`
  ).bind(safeLimit).all<Pick<StoredBooking, "order_no" | "checkin_date" | "checkout_date">>();
  return result.results ?? [];
}

export async function applyBookingEnrichments(
  db: D1Database,
  records: BookingEnrichment[],
  nowIso = new Date().toISOString()
): Promise<{ updated: number; ignored: number }> {
  let updated = 0;
  let ignored = 0;
  for (const record of records.slice(0, 100)) {
    const orderNo = record.order_no?.trim();
    if (!orderNo || !orderNo.startsWith("OBE")) {
      ignored += 1;
      continue;
    }
    const phone = normalizePhone(record.customer_phone);
    const status = normalizeCheckinStatus(record.checkin_status);
    if (!phone && !status) {
      ignored += 1;
      continue;
    }
    const result = await db.prepare(
      `UPDATE bookings
          SET customer_phone = COALESCE(NULLIF(?, ''), customer_phone),
              checkin_status = COALESCE(NULLIF(?, ''), checkin_status),
              checkin_status_synced_at = CASE WHEN NULLIF(?, '') IS NOT NULL THEN ? ELSE checkin_status_synced_at END
        WHERE order_no = ?`
    ).bind(phone, status, status, nowIso, orderNo).run();
    if ((result.meta?.changes ?? 0) > 0) updated += 1;
    else ignored += 1;
  }
  return { updated, ignored };
}

function clampLimit(limit: number | null | undefined): number {
  if (limit === null || limit === undefined || !Number.isFinite(limit)) {
    return 500;
  }

  return Math.min(1000, Math.max(1, Math.trunc(limit)));
}

export async function updateBookingMeals(
  db: D1Database,
  orderNo: string,
  patch: BookingMealPatch
): Promise<StoredBooking | null> {
  const existing = await db.prepare("SELECT * FROM bookings WHERE order_no = ?").bind(orderNo).first<StoredBooking>();
  if (!existing) {
    return null;
  }

  const assignments: string[] = [];
  const values: Array<number | null> = [];

  if (Object.prototype.hasOwnProperty.call(patch, "has_bbq")) {
    assignments.push("has_bbq = ?");
    values.push(patch.has_bbq ?? null);
  }

  if (Object.prototype.hasOwnProperty.call(patch, "has_breakfast")) {
    assignments.push("has_breakfast = ?");
    values.push(patch.has_breakfast ?? null);
  }

  if (Object.prototype.hasOwnProperty.call(patch, "breakfast_count")) {
    assignments.push("breakfast_count = ?");
    values.push(patch.breakfast_count ?? null);
  }

  if (assignments.length === 0) {
    return existing;
  }

  await db
    .prepare(`UPDATE bookings SET ${assignments.join(", ")} WHERE order_no = ?`)
    .bind(...values, orderNo)
    .run();

  const updated = await db.prepare("SELECT * FROM bookings WHERE order_no = ?").bind(orderNo).first<StoredBooking>();
  return updated ?? null;
}

function normalizeRow(row: RawRow): Booking | null {
  ensureHeaders(row);

  const orderNo = text(row["訂單編號"]);
  if (!orderNo) {
    return null;
  }

  const roomTypeRaw = text(row["客房類別"]);
  const bookingSource = sourceText(row["訂單來源"]);

  return {
    order_no: orderNo,
    ordered_at: text(row["訂購時間"]),
    checkin_date: text(row["入住日期"]),
    checkout_date: text(row["退房日期"]),
    customer_last_name: text(row["姓"]),
    customer_first_name: text(row["名"]),
    customer_phone: optionalText(row, ["聯絡電話", "手機電話", "手機", "電話", "訂購人電話", "顧客電話", "客戶電話"]),
    checkin_status: null,
    checkin_status_synced_at: null,
    room_type_raw: roomTypeRaw,
    building: parseBuilding(roomTypeRaw),
    project_amount: money(row[MONEY_FIELDS.project_amount]),
    room_revenue: money(row[MONEY_FIELDS.room_revenue]),
    venue_consumption: money(row[MONEY_FIELDS.venue_consumption]),
    resale_product: money(row[MONEY_FIELDS.resale_product]),
    extra_item: money(row[MONEY_FIELDS.extra_item]),
    other_amount: money(row[MONEY_FIELDS.other_amount]),
    addon_amount: money(row[MONEY_FIELDS.addon_amount]),
    discount_amount: money(row[MONEY_FIELDS.discount_amount]),
    total_amount: money(row[MONEY_FIELDS.total_amount]),
    amount_received: money(row[MONEY_FIELDS.amount_received]),
    amount_unpaid: money(row[MONEY_FIELDS.amount_unpaid]),
    refund_amount: money(row[MONEY_FIELDS.refund_amount]),
    self_cancel_fee: money(row[MONEY_FIELDS.self_cancel_fee]),
    owlting_fee: money(row[MONEY_FIELDS.owlting_fee]),
    booking_source: bookingSource,
    source: bookingSource,
    ota_order_no: text(row["OTA 訂單編號"]),
    customer_source: sourceText(row["顧客來源"]),
    payment_method: text(row["官網金流"]),
    payment_status: text(row["付款狀態"]),
    line_user_id: null,
    door_code: null,
    has_bbq: null,
    has_breakfast: null,
    breakfast_count: null
  };
}

function optionalText(row: RawRow, headers: string[]): string | null {
  for (const header of headers) {
    if (header in row) {
      const value = text(row[header]);
      if (value) return value;
    }
  }
  return null;
}

function normalizePhone(value: unknown): string | null {
  const normalized = text(value);
  if (!normalized) return null;
  const safe = normalized.replace(/[^\d+()\-\s]/g, "").trim();
  return safe.length >= 7 && safe.length <= 40 ? safe : null;
}

function normalizeCheckinStatus(value: unknown): BookingEnrichment["checkin_status"] {
  const normalized = text(value);
  return normalized && ["checked_in", "not_checked_in", "checked_out", "unknown"].includes(normalized)
    ? normalized as BookingEnrichment["checkin_status"]
    : null;
}

function ensureHeaders(row: RawRow): void {
  const missing = REQUIRED_HEADERS.filter((header) => !(header in row));
  if (missing.length > 0) {
    throw new Error(`xlsx missing required headers: ${missing.join(", ")}`);
  }
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
}

function sourceText(value: unknown): string | null {
  const normalized = text(value);
  return normalized === "---" ? null : normalized;
}

function money(value: unknown): number | null {
  const normalized = text(value);
  if (!normalized) {
    return null;
  }

  const parsed = Number(normalized.replace(/,/g, ""));
  if (!Number.isFinite(parsed)) {
    return null;
  }

  return parsed;
}
