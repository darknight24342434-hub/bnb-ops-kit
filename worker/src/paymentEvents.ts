import type { StoredBooking } from "./bookings";

export type PaymentEventStatus = "pending" | "confirmed" | "rejected";

export interface PaymentEvent {
  id: string;
  line_user_id: string;
  display_name?: string | null;
  image_message_id: string;
  status: PaymentEventStatus;
  matched_order_no: string | null;
  note: string | null;
  received_at: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
}

export interface CreatePaymentEventInput {
  id: string;
  lineUserId: string;
  imageMessageId: string;
  receivedAt: string;
}

export interface ConfirmPaymentEventInput {
  id: string;
  orderNo: string;
  paymentStatus?: string | null;
  note?: string | null;
  confirmedBy?: string | null;
  confirmedAt: string;
}

export interface RejectPaymentEventInput {
  id: string;
  note?: string | null;
}

export class PaymentEventError extends Error {
  constructor(
    readonly code: "event_not_pending" | "booking_not_found",
    message: string
  ) {
    super(message);
  }
}

export async function createPaymentEvent(db: D1Database, input: CreatePaymentEventInput): Promise<PaymentEvent> {
  await db
    .prepare(
      `INSERT INTO payment_events (
        id, line_user_id, image_message_id, status, received_at
      )
      SELECT ?, ?, ?, 'pending', ?
      WHERE NOT EXISTS (
        SELECT 1 FROM payment_events WHERE image_message_id = ?
      )`
    )
    .bind(input.id, input.lineUserId, input.imageMessageId, input.receivedAt, input.imageMessageId)
    .run();

  const event =
    (await findPaymentEvent(db, input.id)) ??
    (await findPaymentEventByImageMessageId(db, input.imageMessageId));
  if (!event) {
    throw new Error("payment event was not created");
  }
  return event;
}

export async function listPaymentEvents(db: D1Database, status?: string | null): Promise<PaymentEvent[]> {
  const statement = status
    ? db.prepare("SELECT * FROM payment_events WHERE status = ? ORDER BY received_at DESC").bind(status)
    : db.prepare("SELECT * FROM payment_events ORDER BY received_at DESC");
  const result = await statement.all<PaymentEvent>();
  return result.results ?? [];
}

export async function confirmPaymentEvent(
  db: D1Database,
  input: ConfirmPaymentEventInput
): Promise<{ payment_event: PaymentEvent; booking: StoredBooking }> {
  const event = await findPaymentEvent(db, input.id);
  if (!event || event.status !== "pending") {
    throw new PaymentEventError("event_not_pending", "payment event does not exist or is not pending");
  }

  const booking = await findBooking(db, input.orderNo);
  if (!booking) {
    throw new PaymentEventError("booking_not_found", "booking does not exist");
  }

  const paymentStatus = input.paymentStatus?.trim() || "已結清";
  const confirmedBy = input.confirmedBy?.trim() || "admin";
  const note = normalizeOptionalText(input.note);

  await db.batch([
    db
      .prepare(
        `UPDATE payment_events
         SET status = 'confirmed',
             matched_order_no = ?,
             note = ?,
             confirmed_at = ?,
             confirmed_by = ?
         WHERE id = ? OR (image_message_id = ? AND status = 'pending')`
      )
      .bind(input.orderNo, note, input.confirmedAt, confirmedBy, input.id, event.image_message_id),
    db.prepare("UPDATE bookings SET payment_status = ? WHERE order_no = ?").bind(paymentStatus, input.orderNo)
  ]);

  const updatedEvent = await findPaymentEvent(db, input.id);
  const updatedBooking = await findBooking(db, input.orderNo);
  if (!updatedEvent || !updatedBooking) {
    throw new Error("payment confirmation update failed");
  }

  return {
    payment_event: updatedEvent,
    booking: updatedBooking
  };
}

export async function rejectPaymentEvent(db: D1Database, input: RejectPaymentEventInput): Promise<PaymentEvent> {
  const event = await findPaymentEvent(db, input.id);
  if (!event || event.status !== "pending") {
    throw new PaymentEventError("event_not_pending", "payment event does not exist or is not pending");
  }

  await db
    .prepare(
      "UPDATE payment_events SET status = 'rejected', note = ? WHERE id = ? OR (image_message_id = ? AND status = 'pending')"
    )
    .bind(normalizeOptionalText(input.note), input.id, event.image_message_id)
    .run();

  const updatedEvent = await findPaymentEvent(db, input.id);
  if (!updatedEvent) {
    throw new Error("payment rejection update failed");
  }
  return updatedEvent;
}

async function findPaymentEvent(db: D1Database, id: string): Promise<PaymentEvent | null> {
  const row = await db.prepare("SELECT * FROM payment_events WHERE id = ?").bind(id).first<PaymentEvent>();
  return row ?? null;
}

async function findPaymentEventByImageMessageId(db: D1Database, imageMessageId: string): Promise<PaymentEvent | null> {
  const row = await db
    .prepare("SELECT * FROM payment_events WHERE image_message_id = ? ORDER BY received_at ASC LIMIT 1")
    .bind(imageMessageId)
    .first<PaymentEvent>();
  return row ?? null;
}

async function findBooking(db: D1Database, orderNo: string): Promise<StoredBooking | null> {
  const row = await db.prepare("SELECT * FROM bookings WHERE order_no = ?").bind(orderNo).first<StoredBooking>();
  return row ?? null;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}
