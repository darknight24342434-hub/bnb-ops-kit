import type { StoredBooking } from "./bookings";
import type { CleaningDispatchRow } from "./cleaningDispatches";
import { listActiveCheckinRequests, type CheckinRequestView } from "./checkinRequests";
import type { DraftInquiryRow } from "./draftInquiries";
import { guestOnlyExclusionSql } from "./internalIdentities";
import type { PaymentEvent } from "./paymentEvents";

export interface ConsoleSummary {
  today: string;
  odin: {
    last_imported_at: string | null;
    imported_today: boolean;
    today_imported_count: number;
  };
  checkins_today: StoredBooking[];
  checkouts_today: StoredBooking[];
  pending_payments: PaymentEvent[];
  pending_inquiries: DraftInquiryRow[];
  today_dispatches: CleaningDispatchRow[];
  checkin_requests: CheckinRequestView[];
  missing_door_codes: StoredBooking[];
  // 被白名單擋下、目前無人處理的客人訊息。這些訊息不會被任何佇列重取，
  // 也不會發出任何通知 —— 若不在後台顯示，等於完全沒有補救路徑。
  skipped_backlog: {
    total: number;
    distinct_senders: number;
    last_24h: number;
    latest_at: string | null;
  };
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function buildConsoleSummary(db: D1Database, now = new Date()): Promise<ConsoleSummary> {
  const today = taipeiDateString(now);
  const range = taipeiDayUtcRange(today);

  const [
    lastImportRow,
    todayImportRow,
    checkinsToday,
    checkoutsToday,
    pendingPayments,
    pendingInquiries,
    todayDispatches,
    checkinRequests,
    missingDoorCodes,
    skippedBacklog
  ] = await Promise.all([
    db.prepare("SELECT MAX(imported_at) AS last_imported_at FROM bookings").first<{ last_imported_at: string | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS today_imported_count FROM bookings
         WHERE imported_at >= ? AND imported_at < ?`
      )
      .bind(range.startIso, range.endIso)
      .first<{ today_imported_count: number }>(),
    listBookingsByDate(db, "checkin_date", today),
    listBookingsByDate(db, "checkout_date", today),
    listPendingPaymentEvents(db),
    listPendingDraftInquiries(db),
    listCleaningDispatchesForDate(db, today),
    listActiveCheckinRequests(db, today),
    listMissingDoorCodeBookings(db, today),
    loadSkippedBacklog(db, new Date(now.getTime() - DAY_MS).toISOString())
  ]);

  const todayImportedCount = Number(todayImportRow?.today_imported_count ?? 0);

  return {
    today,
    odin: {
      last_imported_at: lastImportRow?.last_imported_at ?? null,
      imported_today: todayImportedCount > 0,
      today_imported_count: todayImportedCount
    },
    checkins_today: checkinsToday,
    checkouts_today: checkoutsToday,
    pending_payments: pendingPayments,
    pending_inquiries: pendingInquiries,
    today_dispatches: todayDispatches,
    checkin_requests: checkinRequests,
    missing_door_codes: missingDoorCodes,
    skipped_backlog: skippedBacklog
  };
}

function taipeiDateString(now: Date): string {
  return new Date(now.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function taipeiDayUtcRange(date: string): { startIso: string; endIso: string } {
  const [year, month, day] = date.split("-").map(Number);
  const startMs = Date.UTC(year, month - 1, day) - TAIPEI_OFFSET_MS;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(startMs + DAY_MS).toISOString()
  };
}

function listBookingsByDate(db: D1Database, column: "checkin_date" | "checkout_date", date: string): Promise<StoredBooking[]> {
  return db
    .prepare(`SELECT * FROM bookings WHERE ${column} = ? ORDER BY order_no ASC`)
    .bind(date)
    .all<StoredBooking>()
    .then((result) => result.results ?? []);
}

async function loadSkippedBacklog(db: D1Database, since: string): Promise<{
  total: number;
  distinct_senders: number;
  last_24h: number;
  latest_at: string | null;
}> {
  const exclusion = await guestOnlyExclusionSql(db, "target");
  return db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT target) AS distinct_senders,
              SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END) AS last_24h,
              MAX(received_at) AS latest_at
         FROM there_inbox
        WHERE status = 'paused_skip' AND source_type = 'user'
        ${exclusion.sql}`
    )
    .bind(since, ...exclusion.values)
    .first<{ total: number; distinct_senders: number; last_24h: number | null; latest_at: string | null }>()
    .then((row) => ({
      total: row?.total ?? 0,
      distinct_senders: row?.distinct_senders ?? 0,
      last_24h: row?.last_24h ?? 0,
      latest_at: row?.latest_at ?? null
    }));
}

function listPendingPaymentEvents(db: D1Database): Promise<PaymentEvent[]> {
  return db
    .prepare("SELECT * FROM payment_events WHERE status = 'pending' ORDER BY received_at DESC")
    .all<PaymentEvent>()
    .then((result) => result.results ?? []);
}

async function listPendingDraftInquiries(db: D1Database): Promise<DraftInquiryRow[]> {
  const exclusion = await guestOnlyExclusionSql(db, "line_user_id");
  return db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE status = 'pending'
       ${exclusion.sql}
       ORDER BY created_at DESC`
    )
    .bind(...exclusion.values)
    .all<DraftInquiryRow>()
    .then((result) => result.results ?? []);
}

function listCleaningDispatchesForDate(db: D1Database, date: string): Promise<CleaningDispatchRow[]> {
  return db
    .prepare(
      `SELECT * FROM cleaning_dispatches
       WHERE dispatch_date = ?
       ORDER BY building ASC, created_at ASC`
    )
    .bind(date)
    .all<CleaningDispatchRow>()
    .then((result) => result.results ?? []);
}

function listMissingDoorCodeBookings(db: D1Database, date: string): Promise<StoredBooking[]> {
  return db
    .prepare(
      `SELECT * FROM bookings
       WHERE checkin_date = ? AND (door_code IS NULL OR TRIM(door_code) = '')
       ORDER BY order_no ASC`
    )
    .bind(date)
    .all<StoredBooking>()
    .then((result) => result.results ?? []);
}

