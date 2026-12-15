import type { StoredBooking } from "./bookings";
import {
  CleaningTemplateError,
  generateCleaningDispatchMessage,
  resolveCleaningBuilding,
  resolveCleaningBuildingFromBooking,
  type CleaningBuilding
} from "./cleaningTemplates";

export interface CleaningDispatchRow {
  id: string;
  order_no: string;
  building: string;
  dispatch_date: string;
  has_bbq: number;
  has_breakfast: number;
  message_text: string;
  status: "draft" | "sent";
  created_at: string;
  sent_at: string | null;
}

export interface GenerateCleaningDispatchDraftInput {
  orderNo: string;
  hasBbq: boolean;
  hasBreakfast: boolean;
  dispatchDate?: string | null;
  building?: string | null;
}

export interface GenerateCleaningDispatchDraftResult {
  dispatch: CleaningDispatchRow;
  created: boolean;
}

export class CleaningDispatchInputError extends Error {
  constructor(
    readonly code: "dispatch_date_required",
    message: string
  ) {
    super(message);
  }
}

export async function createOrUpdateCleaningDispatchDraft(
  db: D1Database,
  booking: StoredBooking,
  input: GenerateCleaningDispatchDraftInput,
  nowIso = new Date().toISOString()
): Promise<GenerateCleaningDispatchDraftResult> {
  const dispatchDate = input.dispatchDate?.trim() || booking.checkout_date;
  if (!dispatchDate) {
    throw new CleaningDispatchInputError("dispatch_date_required", "dispatch_date is required");
  }

  const building = resolveDispatchBuilding(input.building, booking);
  const messageText = generateCleaningDispatchMessage({
    building,
    dispatchDate,
    hasBbq: input.hasBbq,
    hasBreakfast: input.hasBreakfast
  });
  const hasBbq = input.hasBbq ? 1 : 0;
  const hasBreakfast = input.hasBreakfast ? 1 : 0;

  const existingDraft = await findDraftCleaningDispatch(db, input.orderNo, building);
  if (existingDraft) {
    await db
      .prepare(
        `UPDATE cleaning_dispatches
         SET dispatch_date = ?,
             has_bbq = ?,
             has_breakfast = ?,
             message_text = ?,
             created_at = ?,
             sent_at = NULL
         WHERE id = ?`
      )
      .bind(dispatchDate, hasBbq, hasBreakfast, messageText, nowIso, existingDraft.id)
      .run();

    const updated = await findCleaningDispatch(db, existingDraft.id);
    if (!updated) {
      throw new Error("cleaning dispatch update failed");
    }

    return { dispatch: updated, created: false };
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO cleaning_dispatches (
        id, order_no, building, dispatch_date, has_bbq, has_breakfast,
        message_text, status, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL)`
    )
    .bind(id, input.orderNo, building, dispatchDate, hasBbq, hasBreakfast, messageText, nowIso)
    .run();

  const created = await findCleaningDispatch(db, id);
  if (!created) {
    throw new Error("cleaning dispatch create failed");
  }

  return { dispatch: created, created: true };
}

export async function findCleaningDispatch(db: D1Database, id: string): Promise<CleaningDispatchRow | null> {
  const row = await db.prepare("SELECT * FROM cleaning_dispatches WHERE id = ?").bind(id).first<CleaningDispatchRow>();
  return row ?? null;
}

export async function listCleaningDispatches(db: D1Database, status: string | null): Promise<CleaningDispatchRow[]> {
  const statement = status
    ? db.prepare("SELECT * FROM cleaning_dispatches WHERE status = ? ORDER BY created_at DESC").bind(status)
    : db.prepare("SELECT * FROM cleaning_dispatches ORDER BY created_at DESC");
  const result = await statement.all<CleaningDispatchRow>();
  return result.results ?? [];
}

export async function findSentCleaningDispatchForOrder(
  db: D1Database,
  orderNo: string,
  building: string
): Promise<CleaningDispatchRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM cleaning_dispatches
       WHERE order_no = ? AND building = ? AND status = 'sent'
       ORDER BY COALESCE(sent_at, created_at) DESC
       LIMIT 1`
    )
    .bind(orderNo, building)
    .first<CleaningDispatchRow>();
  return row ?? null;
}

export async function markCleaningDispatchSent(db: D1Database, id: string, sentAt: string): Promise<void> {
  await db.prepare("UPDATE cleaning_dispatches SET status = 'sent', sent_at = ? WHERE id = ?").bind(sentAt, id).run();
}

export function resolveDispatchBuilding(
  building: string | null | undefined,
  booking: StoredBooking
): CleaningBuilding {
  if (building?.trim()) {
    return resolveCleaningBuilding(building);
  }

  try {
    return resolveCleaningBuildingFromBooking(booking.building, booking.room_type_raw);
  } catch (error) {
    if (error instanceof CleaningTemplateError) {
      throw error;
    }
    throw error;
  }
}

async function findDraftCleaningDispatch(
  db: D1Database,
  orderNo: string,
  building: string
): Promise<CleaningDispatchRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM cleaning_dispatches
       WHERE order_no = ? AND building = ? AND status = 'draft'
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .bind(orderNo, building)
    .first<CleaningDispatchRow>();
  return row ?? null;
}
