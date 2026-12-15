import type { StoredBooking } from "./bookings";

export type CheckinRequestStatus = "needs_review" | "confirmed" | "dismissed" | "sent";

export interface CheckinRequestRow {
  id: string;
  line_user_id: string;
  source_message_id: string;
  source_text: string;
  items_json: string;
  extracted_by: string;
  order_no: string | null;
  status: CheckinRequestStatus;
  confirmed_by: string | null;
  confirmed_at: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CheckinRequestView extends CheckinRequestRow {
  customer_last_name: string | null;
  customer_first_name: string | null;
  customer_phone: string | null;
  checkin_date: string | null;
  checkout_date: string | null;
  building: string | null;
  room_type_raw: string | null;
}

export class CheckinRequestError extends Error {
  constructor(
    readonly code: "not_found" | "invalid_status" | "order_required" | "items_required" | "booking_not_found",
    message: string
  ) {
    super(message);
  }
}

export async function listActiveCheckinRequests(db: D1Database, today: string): Promise<CheckinRequestView[]> {
  const result = await db.prepare(
    `SELECT r.*,
            b.customer_last_name, b.customer_first_name, b.customer_phone,
            b.checkin_date, b.checkout_date, b.building, b.room_type_raw
       FROM checkin_requests r
       LEFT JOIN bookings b ON b.order_no = r.order_no
      WHERE r.status IN ('needs_review', 'confirmed')
         OR (r.status = 'sent' AND COALESCE(b.checkin_date, '') >= ?)
      ORDER BY CASE r.status WHEN 'needs_review' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END,
               COALESCE(b.checkin_date, '9999-12-31') ASC,
               r.created_at DESC`
  ).bind(today).all<CheckinRequestView>();
  return result.results ?? [];
}

export async function findCheckinRequest(db: D1Database, id: string): Promise<CheckinRequestView | null> {
  const row = await db.prepare(
    `SELECT r.*,
            b.customer_last_name, b.customer_first_name, b.customer_phone,
            b.checkin_date, b.checkout_date, b.building, b.room_type_raw
       FROM checkin_requests r
       LEFT JOIN bookings b ON b.order_no = r.order_no
      WHERE r.id = ?`
  ).bind(id).first<CheckinRequestView>();
  return row ?? null;
}

export async function confirmCheckinRequest(
  db: D1Database,
  id: string,
  input: { orderNo: string; items: string[]; actor: string },
  nowIso = new Date().toISOString()
): Promise<CheckinRequestView> {
  const current = await findCheckinRequest(db, id);
  if (!current) throw new CheckinRequestError("not_found", "入住需求不存在");
  if (current.status !== "needs_review" && current.status !== "confirmed") {
    throw new CheckinRequestError("invalid_status", "此入住需求目前不可確認");
  }
  const orderNo = input.orderNo.trim();
  if (!orderNo) throw new CheckinRequestError("order_required", "請先綁定奧丁丁訂單編號");
  const booking = await db.prepare("SELECT * FROM bookings WHERE order_no = ?").bind(orderNo).first<StoredBooking>();
  if (!booking) throw new CheckinRequestError("booking_not_found", "找不到指定的奧丁丁訂單");
  const items = normalizeItems(input.items);
  if (!items.length) throw new CheckinRequestError("items_required", "請至少保留一項入住需求");
  await db.batch([
    db.prepare(
      `UPDATE checkin_requests
          SET order_no = ?, items_json = ?, status = 'confirmed',
              confirmed_by = ?, confirmed_at = ?, sent_at = NULL, updated_at = ?
        WHERE id = ?`
    ).bind(orderNo, JSON.stringify(items), input.actor.trim() || "console", nowIso, nowIso, id),
    // Once the owner confirms the order match, retain that verified LINE ↔
    // OwlTing relationship so later requests from the same guest bind without
    // nickname heuristics. Never replace an existing different association.
    db.prepare(
      `UPDATE bookings SET line_user_id = ?
        WHERE order_no = ? AND COALESCE(line_user_id, '') = ''`
    ).bind(current.line_user_id, orderNo)
  ]);
  const updated = await findCheckinRequest(db, id);
  if (!updated) throw new CheckinRequestError("not_found", "入住需求更新失敗");
  return updated;
}

export async function dismissCheckinRequest(
  db: D1Database,
  id: string,
  nowIso = new Date().toISOString()
): Promise<void> {
  const current = await findCheckinRequest(db, id);
  if (!current) throw new CheckinRequestError("not_found", "入住需求不存在");
  if (current.status === "sent") throw new CheckinRequestError("invalid_status", "已提醒房務群的需求不可忽略");
  await db.prepare("UPDATE checkin_requests SET status = 'dismissed', updated_at = ? WHERE id = ?")
    .bind(nowIso, id).run();
}

export async function markCheckinRequestSent(db: D1Database, id: string, sentAt: string): Promise<void> {
  await db.prepare("UPDATE checkin_requests SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?")
    .bind(sentAt, sentAt, id).run();
}

export function buildCheckinRequestMessage(row: CheckinRequestView): string {
  const items = parseItems(row.items_json);
  const guest = `${row.customer_last_name ?? ""}${row.customer_first_name ?? ""}`.trim() || "未填姓名";
  return [
    "【入住需求提醒】",
    `入住日期：${row.checkin_date ?? "尚未設定"}`,
    `館別：${row.building ?? "尚未設定"}`,
    `客人：${guest}`,
    `訂單：${row.order_no ?? "尚未綁定"}`,
    `需求：${items.join("、") || "尚未填寫"}`,
    `客人原話：${row.source_text}`,
    "請房務在入住前逐項確認。"
  ].join("\n");
}

export function parseItems(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? normalizeItems(value.map(String)) : [];
  } catch {
    return [];
  }
}

function normalizeItems(items: string[]): string[] {
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))].slice(0, 20);
}
