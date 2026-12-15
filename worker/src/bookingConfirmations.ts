export interface BookingConfirmationRequest {
  inquiry_id: string;
  source_message_ids: string[];
  checkin_date: string;
  checkout_date: string;
  building: string;
  room_type_raw: string;
  guests_total: number;
  total_amount: number;
  status: "pending" | "confirmed" | "failed";
  created_at: string;
  updated_at: string;
}

export interface CreateBookingConfirmationRequestInput {
  inquiryId: string;
  sourceMessageIds: string[];
  checkinDate: string;
  checkoutDate: string;
  building: string;
  roomType: string;
  guestsTotal: number;
  totalAmount: number;
  customerName: string;
  usablePhone: string;
}

export type BookingEvidenceKind = "order_query" | "order_detail" | "inventory_stays";

export interface StoreBookingEvidenceInput {
  inquiryId: string;
  kind: BookingEvidenceKind;
  sourceUrl: string;
  capturedAt: string;
  payload: unknown;
}

export interface BookingEvidenceArtifact {
  artifact_id: string;
  inquiry_id: string;
  kind: BookingEvidenceKind;
  source_url: string;
  captured_at: string;
  content_sha256: string;
  created_at: string;
}

export interface VerifyBookingConfirmationInput {
  inquiryId: string;
  orderQueryArtifactId: string;
  orderDetailArtifactId: string;
  inventoryStaysArtifactId: string;
  manualApproval: boolean;
}

export interface BookingConfirmation {
  inquiry_id: string;
  owlnest_order_no: string;
  source_message_ids: string[];
  checkin_date: string;
  checkout_date: string;
  building: string;
  room_type_raw: string;
  guests_total: number;
  total_amount: number;
  payment_status: string | null;
  hold_expires_at: string;
  evidence_observed_at: string;
  manual_reviewed_by: string;
  manual_reviewed_at: string;
  verified_at: string;
  created_at: string;
  updated_at: string;
  status: "confirmed" | "hold_expired";
  ready_for_customer_reply: boolean;
  verification_scope: {
    three_way: string[];
    two_way_manual: string[];
  };
  evidence: {
    order_query_artifact_id: string;
    order_detail_artifact_id: string;
    inventory_stays_artifact_id: string;
  };
}

type BookingConfirmationErrorCode =
  | "booking_evidence_not_configured"
  | "invalid_confirmation_input"
  | "draft_inquiry_not_found"
  | "draft_inquiry_not_pending"
  | "source_message_invalid"
  | "confirmation_request_not_found"
  | "confirmation_request_conflict"
  | "booking_not_imported"
  | "booking_not_owlnest_order"
  | "booking_confirmation_mismatch"
  | "booking_confirmation_conflict"
  | "source_message_conflict"
  | "invalid_evidence_artifact"
  | "evidence_artifact_not_found"
  | "manual_approval_required"
  | "booking_confirmation_state_changed";

export class BookingConfirmationError extends Error {
  constructor(
    readonly code: BookingConfirmationErrorCode,
    message: string
  ) {
    super(message);
  }
}

interface DraftInquiryLookup {
  id: string;
  line_user_id: string;
  text: string;
  created_at: string;
  status: string;
}

interface InboxMessageLookup {
  id: string;
  target: string;
  source_type: string;
  message_type: string;
  payload: string | null;
  received_at: string;
}

interface BookingLookup {
  order_no: string;
  checkin_date: string | null;
  checkout_date: string | null;
  customer_last_name: string | null;
  customer_first_name: string | null;
  building: string | null;
  room_type_raw: string | null;
  total_amount: number | null;
  payment_status: string | null;
  booking_source: string | null;
  source: string | null;
}

interface BookingConfirmationRequestRow {
  inquiry_id: string;
  source_message_ids: string;
  checkin_date: string;
  checkout_date: string;
  building: string;
  room_type_raw: string;
  guests_total: number;
  total_amount: number;
  customer_name_fingerprint: string;
  phone_fingerprint: string;
  line_target_fingerprint: string;
  status: "pending" | "confirmed" | "failed";
  created_at: string;
  updated_at: string;
}

interface BookingEvidenceArtifactRow {
  artifact_id: string;
  inquiry_id: string;
  kind: BookingEvidenceKind;
  source_url: string;
  captured_at: string;
  payload_json: string;
  content_sha256: string;
  created_at: string;
}

interface BookingConfirmationRow {
  inquiry_id: string;
  owlnest_order_no: string;
  source_message_ids: string;
  checkin_date: string;
  checkout_date: string;
  building: string;
  room_type_raw: string;
  guests_total: number;
  total_amount: number;
  payment_status: string | null;
  hold_expires_at: string;
  order_query_artifact_id: string;
  order_detail_artifact_id: string;
  inventory_stays_artifact_id: string;
  evidence_observed_at: string;
  manual_reviewed_by: string;
  manual_reviewed_at: string;
  verified_at: string;
  created_at: string;
  updated_at: string;
}

interface QueryEvidence {
  orderNo: string;
  checkinDate: string;
  checkoutDate: string;
  totalAmount: number;
  isPending: boolean;
}

interface DetailEvidence {
  orderNo: string;
  checkinDate: string;
  checkoutDate: string;
  guestsTotal: number;
  customerNameFingerprints: string[];
  phoneFingerprints: string[];
  itemBuildings: Record<string, string>;
  orderItemIds: number[];
  isCancelled: boolean;
  orderStatus: string;
  holdExpiresAt: string;
}

interface StaysEvidence {
  orderNo: string;
  checkinDate: string;
  checkoutDate: string;
  itemBuildings: Record<string, string>;
  orderItemIds: number[];
  orderItemDateCoverage: Record<string, string[]>;
  lockedDates: string[];
}

const EVIDENCE_MAX_AGE_MS = 15 * 60 * 1000;
const EVIDENCE_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_HOLD_DURATION_MS = 4 * 24 * 60 * 60 * 1000;
const MAX_ARTIFACT_BYTES = 200_000;

export async function createBookingConfirmationRequest(
  db: D1Database,
  hmacKey: string | undefined,
  input: CreateBookingConfirmationRequestInput,
  now = new Date()
): Promise<BookingConfirmationRequest> {
  requireHmacKey(hmacKey);
  const normalized = normalizeRequestInput(input);
  const draft = await db
    .prepare(
      `SELECT id, line_user_id, text, created_at, status
       FROM draft_inquiries
       WHERE id = ?`
    )
    .bind(normalized.inquiryId)
    .first<DraftInquiryLookup>();
  if (!draft) {
    throw new BookingConfirmationError("draft_inquiry_not_found", "draft inquiry does not exist");
  }
  if (draft.status !== "pending") {
    throw new BookingConfirmationError(
      "draft_inquiry_not_pending",
      "only a pending draft inquiry can become a booking request"
    );
  }

  const sourceMessages = await Promise.all(
    normalized.sourceMessageIds.map((id) =>
      db
        .prepare(
          `SELECT id, target, source_type, message_type, payload, received_at
           FROM there_inbox
           WHERE id = ?`
        )
        .bind(id)
        .first<InboxMessageLookup>()
    )
  );
  validateSourceMessages(draft, sourceMessages);

  const [customerNameFingerprint, phoneFingerprint, lineTargetFingerprint] =
    await Promise.all([
      fingerprint(hmacKey, normalizePersonName(normalized.customerName)),
      fingerprint(hmacKey, normalizePhone(normalized.usablePhone)),
      fingerprint(hmacKey, draft.line_user_id)
    ]);
  const existing = await findBookingConfirmationRequestRow(db, normalized.inquiryId);
  if (existing) {
    if (
      !requestMatches(
        existing,
        normalized,
        customerNameFingerprint,
        phoneFingerprint,
        lineTargetFingerprint
      )
    ) {
      throw new BookingConfirmationError(
        "confirmation_request_conflict",
        "confirmed booking fields differ from the existing request"
      );
    }
    await assertRequestSourceMappings(db, normalized.inquiryId, normalized.sourceMessageIds);
    return toRequest(existing);
  }

  const nowIso = now.toISOString();
  const row: BookingConfirmationRequestRow = {
    inquiry_id: normalized.inquiryId,
    source_message_ids: JSON.stringify(normalized.sourceMessageIds),
    checkin_date: normalized.checkinDate,
    checkout_date: normalized.checkoutDate,
    building: normalized.building,
    room_type_raw: normalized.roomType,
    guests_total: normalized.guestsTotal,
    total_amount: normalized.totalAmount,
    customer_name_fingerprint: customerNameFingerprint,
    phone_fingerprint: phoneFingerprint,
    line_target_fingerprint: lineTargetFingerprint,
    status: "pending",
    created_at: nowIso,
    updated_at: nowIso
  };
  await assertRequestSourceMessagesAvailable(db, normalized.inquiryId, normalized.sourceMessageIds);
  const statements = [
    db
      .prepare(
        `INSERT INTO booking_confirmation_requests (
           inquiry_id, source_message_ids, checkin_date, checkout_date, building,
           room_type_raw, guests_total, total_amount, customer_name_fingerprint,
           phone_fingerprint, line_target_fingerprint, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        row.inquiry_id,
        row.source_message_ids,
        row.checkin_date,
        row.checkout_date,
        row.building,
        row.room_type_raw,
        row.guests_total,
        row.total_amount,
        row.customer_name_fingerprint,
        row.phone_fingerprint,
        row.line_target_fingerprint,
        row.status,
        row.created_at,
        row.updated_at
      ),
    ...normalized.sourceMessageIds.map((sourceMessageId) =>
      db
        .prepare(
          `INSERT INTO booking_confirmation_request_sources
             (source_message_id, inquiry_id, created_at)
           VALUES (?, ?, ?)`
        )
        .bind(sourceMessageId, normalized.inquiryId, nowIso)
    )
  ];
  try {
    const results = await db.batch(statements);
    if (results.length !== statements.length || results.some((result) => !result.success)) {
      throw new BookingConfirmationError(
        "booking_confirmation_state_changed",
        "booking request and source mappings were not written atomically"
      );
    }
  } catch (error) {
    const raced = await findBookingConfirmationRequestRow(db, normalized.inquiryId);
    if (
      raced &&
      requestMatches(
        raced,
        normalized,
        customerNameFingerprint,
        phoneFingerprint,
        lineTargetFingerprint
      )
    ) {
      await assertRequestSourceMappings(db, normalized.inquiryId, normalized.sourceMessageIds);
      return toRequest(raced);
    }
    await assertRequestSourceMessagesAvailable(
      db,
      normalized.inquiryId,
      normalized.sourceMessageIds
    );
    throw error;
  }
  const persisted = await findBookingConfirmationRequestRow(db, normalized.inquiryId);
  if (!persisted || !requestMatches(
    persisted,
    normalized,
    customerNameFingerprint,
    phoneFingerprint,
    lineTargetFingerprint
  )) {
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "booking request could not be read back after the transaction"
    );
  }
  await assertRequestSourceMappings(db, normalized.inquiryId, normalized.sourceMessageIds);
  return toRequest(persisted);
}

export async function storeBookingEvidenceArtifact(
  db: D1Database,
  hmacKey: string | undefined,
  input: StoreBookingEvidenceInput,
  now = new Date()
): Promise<BookingEvidenceArtifact> {
  requireHmacKey(hmacKey);
  const inquiryId = input.inquiryId?.trim();
  const capturedAt = normalizeFreshTimestamp(input.capturedAt, now);
  if (!inquiryId || !isEvidenceKind(input.kind)) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "evidence inquiry and kind are required"
    );
  }
  const request = await findBookingConfirmationRequestRow(db, inquiryId);
  if (!request) {
    throw new BookingConfirmationError(
      "confirmation_request_not_found",
      "booking request does not exist"
    );
  }
  if (request.status !== "pending") {
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "booking request is no longer pending"
    );
  }

  const sourceUrl = sanitizeEvidenceUrl(input.sourceUrl, input.kind);
  const sanitizedPayload = await sanitizeEvidencePayload(
    input.kind,
    input.payload,
    hmacKey,
    sourceUrl
  );
  const payloadJson = JSON.stringify(sanitizedPayload);
  if (new TextEncoder().encode(payloadJson).byteLength > MAX_ARTIFACT_BYTES) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "evidence artifact is too large"
    );
  }
  const contentSha256 = await sha256(payloadJson);
  const nowIso = now.toISOString();
  const artifactId = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO booking_evidence_artifacts (
           artifact_id, inquiry_id, kind, source_url, captured_at,
           payload_json, content_sha256, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        artifactId,
        inquiryId,
        input.kind,
        sourceUrl,
        capturedAt,
        payloadJson,
        contentSha256,
        nowIso
      )
      .run();
  } catch (error) {
    const currentRequest = await findBookingConfirmationRequestRow(db, inquiryId);
    if (
      currentRequest?.status !== "pending" ||
      String(error).includes("booking_evidence_request_not_pending")
    ) {
      throw new BookingConfirmationError(
        "booking_confirmation_state_changed",
        "booking request stopped being pending before evidence was stored"
      );
    }
    throw error;
  }
  const persisted = await db
    .prepare("SELECT * FROM booking_evidence_artifacts WHERE artifact_id = ?")
    .bind(artifactId)
    .first<BookingEvidenceArtifactRow>();
  if (
    !persisted ||
    persisted.inquiry_id !== inquiryId ||
    persisted.kind !== input.kind ||
    persisted.content_sha256 !== contentSha256
  ) {
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "evidence artifact could not be read back after it was stored"
    );
  }
  return {
    artifact_id: persisted.artifact_id,
    inquiry_id: persisted.inquiry_id,
    kind: persisted.kind,
    source_url: persisted.source_url,
    captured_at: persisted.captured_at,
    content_sha256: persisted.content_sha256,
    created_at: persisted.created_at
  };
}

export async function verifyBookingConfirmation(
  db: D1Database,
  hmacKey: string | undefined,
  input: VerifyBookingConfirmationInput,
  now = new Date()
): Promise<BookingConfirmation> {
  requireHmacKey(hmacKey);
  const inquiryId = input.inquiryId?.trim();
  if (
    !inquiryId ||
    input.manualApproval !== true
  ) {
    throw new BookingConfirmationError(
      "manual_approval_required",
      "an admin credential holder must manually approve guest count, phone, and room mapping"
    );
  }
  const artifactIds = [
    input.orderQueryArtifactId?.trim(),
    input.orderDetailArtifactId?.trim(),
    input.inventoryStaysArtifactId?.trim()
  ];
  if (artifactIds.some((id) => !id) || new Set(artifactIds).size !== 3) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "three distinct evidence artifacts are required"
    );
  }

  const request = await findBookingConfirmationRequestRow(db, inquiryId);
  if (!request) {
    throw new BookingConfirmationError(
      "confirmation_request_not_found",
      "customer-confirmed booking request does not exist"
    );
  }
  if (request.status !== "pending") {
    const existing = await findBookingConfirmation(db, inquiryId, now);
    if (existing) return existing;
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "booking request is no longer pending"
    );
  }
  const sourceMessageIds = parseSourceMessageIds(request.source_message_ids);
  await assertRequestSourceMappings(db, inquiryId, sourceMessageIds);

  const [queryArtifact, detailArtifact, staysArtifact] = await Promise.all([
    loadAndVerifyArtifact(db, inquiryId, artifactIds[0], "order_query", now),
    loadAndVerifyArtifact(db, inquiryId, artifactIds[1], "order_detail", now),
    loadAndVerifyArtifact(db, inquiryId, artifactIds[2], "inventory_stays", now)
  ]);
  if (
    queryArtifact.content_sha256 === detailArtifact.content_sha256 ||
    queryArtifact.content_sha256 === staysArtifact.content_sha256 ||
    detailArtifact.content_sha256 === staysArtifact.content_sha256
  ) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "evidence artifacts must contain different OwlNest responses"
    );
  }

  const queryEvidence = parseStoredQueryEvidence(queryArtifact.payload_json);
  const detailEvidence = parseStoredDetailEvidence(detailArtifact.payload_json);
  const staysEvidence = parseStoredStaysEvidence(staysArtifact.payload_json);
  if (
    queryEvidence.orderNo !== detailEvidence.orderNo ||
    queryEvidence.orderNo !== staysEvidence.orderNo
  ) {
    throw new BookingConfirmationError(
      "booking_confirmation_mismatch",
      "OwlNest evidence belongs to different orders"
    );
  }

  const booking = await db
    .prepare(
      `SELECT order_no, checkin_date, checkout_date, customer_last_name, customer_first_name,
              building, room_type_raw, total_amount, payment_status, booking_source, source
       FROM bookings
       WHERE order_no = ?`
    )
    .bind(queryEvidence.orderNo)
    .first<BookingLookup>();
  if (!booking) {
    throw new BookingConfirmationError(
      "booking_not_imported",
      "OwlNest order has not been imported and cannot be confirmed"
    );
  }
  if (
    !/^OBE\d{17}$/.test(booking.order_no) ||
    normalizeText(booking.booking_source ?? booking.source) !== normalizeText("手動訂單")
  ) {
    throw new BookingConfirmationError(
      "booking_not_owlnest_order",
      "only an imported OwlNest manual order can produce a confirmation receipt"
    );
  }

  const importedNameFingerprint = await fingerprint(
    hmacKey,
    normalizePersonName(`${booking.customer_last_name ?? ""}${booking.customer_first_name ?? ""}`)
  );
  assertAllFieldsMatch(
    request,
    booking,
    queryEvidence,
    detailEvidence,
    staysEvidence,
    { importedNameFingerprint },
    now
  );

  const existing = await findBookingConfirmation(db, inquiryId, now);
  if (existing) {
    if (existing.owlnest_order_no !== booking.order_no) {
      throw new BookingConfirmationError(
        "booking_confirmation_conflict",
        "booking request is already linked to a different confirmation receipt"
      );
    }
    return existing;
  }

  for (const sourceMessageId of sourceMessageIds) {
    const mapping = await db
      .prepare("SELECT inquiry_id FROM booking_confirmation_sources WHERE source_message_id = ?")
      .bind(sourceMessageId)
      .first<{ inquiry_id: string }>();
    if (mapping && mapping.inquiry_id !== inquiryId) {
      throw new BookingConfirmationError(
        "source_message_conflict",
        "source message is already linked to a different booking confirmation"
      );
    }
  }

  const observedAt = latestIso([
    queryArtifact.captured_at,
    detailArtifact.captured_at,
    staysArtifact.captured_at
  ]);
  const nowIso = now.toISOString();
  const row: BookingConfirmationRow = {
    inquiry_id: inquiryId,
    owlnest_order_no: booking.order_no,
    source_message_ids: request.source_message_ids,
    checkin_date: request.checkin_date,
    checkout_date: request.checkout_date,
    building: request.building,
    room_type_raw: request.room_type_raw,
    guests_total: request.guests_total,
    total_amount: request.total_amount,
    payment_status: booking.payment_status,
    hold_expires_at: detailEvidence.holdExpiresAt,
    order_query_artifact_id: queryArtifact.artifact_id,
    order_detail_artifact_id: detailArtifact.artifact_id,
    inventory_stays_artifact_id: staysArtifact.artifact_id,
    evidence_observed_at: observedAt,
    manual_reviewed_by: "admin_token_holder",
    manual_reviewed_at: nowIso,
    verified_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso
  };

  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO booking_confirmations (
           inquiry_id, owlnest_order_no, source_message_ids, checkin_date, checkout_date,
           building, room_type_raw, guests_total, total_amount, payment_status,
           hold_expires_at, order_query_artifact_id, order_detail_artifact_id,
           inventory_stays_artifact_id, evidence_observed_at, manual_reviewed_by,
           manual_reviewed_at, verified_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        row.inquiry_id,
        row.owlnest_order_no,
        row.source_message_ids,
        row.checkin_date,
        row.checkout_date,
        row.building,
        row.room_type_raw,
        row.guests_total,
        row.total_amount,
        row.payment_status,
        row.hold_expires_at,
        row.order_query_artifact_id,
        row.order_detail_artifact_id,
        row.inventory_stays_artifact_id,
        row.evidence_observed_at,
        row.manual_reviewed_by,
        row.manual_reviewed_at,
        row.verified_at,
        row.created_at,
        row.updated_at
      ),
    ...sourceMessageIds.map((sourceMessageId) =>
      db
        .prepare(
          `INSERT INTO booking_confirmation_sources (source_message_id, inquiry_id, created_at)
           VALUES (?, ?, ?)`
        )
        .bind(sourceMessageId, inquiryId, nowIso)
    )
  ]);
  const expectedResults = 1 + sourceMessageIds.length;
  const batchSucceeded =
    results.length === expectedResults &&
    results.every((result) => result.success);
  if (!batchSucceeded) {
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "confirmation state changed while the receipt was being written"
    );
  }
  const persisted = await findBookingConfirmation(db, inquiryId, now);
  if (!persisted || persisted.owlnest_order_no !== booking.order_no) {
    throw new BookingConfirmationError(
      "booking_confirmation_state_changed",
      "confirmation receipt could not be read back after the transaction"
    );
  }
  for (const sourceMessageId of sourceMessageIds) {
    const mapping = await db
      .prepare("SELECT inquiry_id FROM booking_confirmation_sources WHERE source_message_id = ?")
      .bind(sourceMessageId)
      .first<{ inquiry_id: string }>();
    if (mapping?.inquiry_id !== inquiryId) {
      throw new BookingConfirmationError(
        "booking_confirmation_state_changed",
        "confirmation source mapping could not be read back after the transaction"
      );
    }
  }
  return persisted;
}

export async function findBookingConfirmation(
  db: D1Database,
  inquiryId: string,
  now = new Date()
): Promise<BookingConfirmation | null> {
  const row = await db
    .prepare("SELECT * FROM booking_confirmations WHERE inquiry_id = ?")
    .bind(inquiryId.trim())
    .first<BookingConfirmationRow>();
  return row ? toConfirmation(row, now) : null;
}

export async function findBookingConfirmationBySourceMessage(
  db: D1Database,
  sourceMessageId: string,
  now = new Date()
): Promise<BookingConfirmation | null> {
  const row = await db
    .prepare(
      `SELECT confirmation.*
       FROM booking_confirmation_sources AS source
       JOIN booking_confirmations AS confirmation
         ON confirmation.inquiry_id = source.inquiry_id
       WHERE source.source_message_id = ?`
    )
    .bind(sourceMessageId.trim())
    .first<BookingConfirmationRow>();
  return row ? toConfirmation(row, now) : null;
}

async function findBookingConfirmationRequestRow(
  db: D1Database,
  inquiryId: string
): Promise<BookingConfirmationRequestRow | null> {
  return (
    (await db
      .prepare("SELECT * FROM booking_confirmation_requests WHERE inquiry_id = ?")
      .bind(inquiryId.trim())
      .first<BookingConfirmationRequestRow>()) ?? null
  );
}

async function findRequestSourceMapping(
  db: D1Database,
  sourceMessageId: string
): Promise<{ inquiry_id: string } | null> {
  return (
    (await db
      .prepare(
        "SELECT inquiry_id FROM booking_confirmation_request_sources WHERE source_message_id = ?"
      )
      .bind(sourceMessageId)
      .first<{ inquiry_id: string }>()) ?? null
  );
}

async function assertRequestSourceMessagesAvailable(
  db: D1Database,
  inquiryId: string,
  sourceMessageIds: string[]
): Promise<void> {
  for (const sourceMessageId of sourceMessageIds) {
    const mapping = await findRequestSourceMapping(db, sourceMessageId);
    if (mapping && mapping.inquiry_id !== inquiryId) {
      throw new BookingConfirmationError(
        "source_message_conflict",
        "source message is already reserved by another booking request"
      );
    }
  }
}

async function assertRequestSourceMappings(
  db: D1Database,
  inquiryId: string,
  sourceMessageIds: string[]
): Promise<void> {
  for (const sourceMessageId of sourceMessageIds) {
    const mapping = await findRequestSourceMapping(db, sourceMessageId);
    if (mapping?.inquiry_id !== inquiryId) {
      throw new BookingConfirmationError(
        "booking_confirmation_state_changed",
        "booking request source mapping is missing or belongs to another request"
      );
    }
  }
}

async function loadAndVerifyArtifact(
  db: D1Database,
  inquiryId: string,
  artifactId: string,
  expectedKind: BookingEvidenceKind,
  now: Date
): Promise<BookingEvidenceArtifactRow> {
  const artifact = await db
    .prepare("SELECT * FROM booking_evidence_artifacts WHERE artifact_id = ?")
    .bind(artifactId)
    .first<BookingEvidenceArtifactRow>();
  if (!artifact) {
    throw new BookingConfirmationError(
      "evidence_artifact_not_found",
      "evidence artifact does not exist"
    );
  }
  if (
    artifact.inquiry_id !== inquiryId ||
    artifact.kind !== expectedKind ||
    !isFreshTimestamp(artifact.captured_at, now) ||
    !isFreshTimestamp(artifact.created_at, now) ||
    (await sha256(artifact.payload_json)) !== artifact.content_sha256
  ) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "evidence artifact failed identity, freshness, or integrity verification"
    );
  }
  return artifact;
}

function validateSourceMessages(
  draft: DraftInquiryLookup,
  messages: Array<InboxMessageLookup | null>
): void {
  if (
    messages.length !== 2 ||
    messages.some(
      (message) =>
        !message ||
        message.source_type !== "user" ||
        message.message_type !== "text" ||
        message.target !== draft.line_user_id
    )
  ) {
    throw new BookingConfirmationError(
      "source_message_invalid",
      "both source messages must exist and belong to the same LINE customer"
    );
  }
  const present = messages as InboxMessageLookup[];
  const inquiryMessage = present.find((message) => message.payload === draft.text);
  const confirmationMessage = present.find((message) => message.id !== inquiryMessage?.id);
  const draftCreatedAt = Date.parse(draft.created_at);
  const inquiryReceivedAt = Date.parse(inquiryMessage?.received_at ?? "");
  const confirmationReceivedAt = Date.parse(confirmationMessage?.received_at ?? "");
  if (
    !inquiryMessage ||
    !confirmationMessage ||
    isBookingConfirmationText(draft.text) ||
    canonicalConversationText(confirmationMessage.payload ?? "") ===
      canonicalConversationText(draft.text) ||
    semanticBookingText(confirmationMessage.payload ?? "") ===
      semanticBookingText(draft.text) ||
    !Number.isFinite(draftCreatedAt) ||
    !Number.isFinite(inquiryReceivedAt) ||
    !Number.isFinite(confirmationReceivedAt) ||
    Math.abs(inquiryReceivedAt - draftCreatedAt) > 2 * 60 * 1000 ||
    !isBookingConfirmationText(confirmationMessage.payload ?? "") ||
    confirmationReceivedAt <= inquiryReceivedAt ||
    confirmationReceivedAt > inquiryReceivedAt + 30 * 24 * 60 * 60 * 1000
  ) {
    throw new BookingConfirmationError(
      "source_message_invalid",
      "source messages are not the inquiry followed by its customer confirmation"
    );
  }
}

function isBookingConfirmationText(value: string): boolean {
  const text = canonicalConversationText(value);
  if (
    /[?？]/.test(text) ||
    /^(?:請問|想問|請教)/.test(text) ||
    /(?:嗎|呢|是否|需要|怎麼|如何|什麼|哪些|資料|費用|價格|有房|可不可以|可以嗎|要怎麼|的話|如果|假如)/.test(text)
  ) return false;
  return /^(?:(?:(?:好|可以|確定|沒問題)[，,。!]*)?(?:我要訂|我要預訂)(?:這間|這個房型|這館|這個方案)?(?:了)?幫我確認(?:一下)?|(?:(?:好|可以)[，,。!]*)?幫我確認(?:訂房|預訂)(?:一下)?|確認訂房|確定要訂|麻煩(?:你)?幫我(?:訂|保留)(?:一下)?)[。！!]*$/.test(
    text
  );
}

function canonicalConversationText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[，,。.!！]+$/g, "");
}

function semanticBookingText(value: string): string {
  return canonicalConversationText(value)
    .replace(/預定/g, "預訂")
    .replace(/預約/g, "預訂")
    .replace(/這一間/g, "這間")
    .replace(/^(?:好|可以|確定|沒問題)[，,。!]*/, "")
    .replace(/^我想要?(?:預訂|訂房|訂)/, "我要訂")
    .replace(/^我要(?:預訂|訂房|訂)/, "我要訂");
}

function normalizeRequestInput(input: CreateBookingConfirmationRequestInput) {
  const inquiryId = input.inquiryId?.trim();
  const sourceMessageIds = normalizeSourceMessageIds(input.sourceMessageIds);
  const checkinDate = input.checkinDate?.trim();
  const checkoutDate = input.checkoutDate?.trim();
  const building = input.building?.trim();
  const roomType = input.roomType?.trim();
  const customerName = input.customerName?.trim();
  const usablePhone = input.usablePhone?.trim();
  if (
    !inquiryId ||
    sourceMessageIds.length !== 2 ||
    !isRealIsoDate(checkinDate) ||
    !isRealIsoDate(checkoutDate) ||
    checkinDate >= checkoutDate ||
    !building ||
    !roomType ||
    !Number.isInteger(input.guestsTotal) ||
    input.guestsTotal < 1 ||
    input.guestsTotal > 100 ||
    !Number.isFinite(input.totalAmount) ||
    input.totalAmount <= 0 ||
    !customerName ||
    normalizePhone(usablePhone).length < 8
  ) {
    throw new BookingConfirmationError(
      "invalid_confirmation_input",
      "all customer-confirmed booking fields and exactly two source messages are required"
    );
  }
  return {
    inquiryId,
    sourceMessageIds,
    checkinDate,
    checkoutDate,
    building,
    roomType,
    guestsTotal: input.guestsTotal,
    totalAmount: input.totalAmount,
    customerName,
    usablePhone
  };
}

async function sanitizeEvidencePayload(
  kind: BookingEvidenceKind,
  payload: unknown,
  hmacKey: string,
  sourceUrl: string
): Promise<QueryEvidence | DetailEvidence | StaysEvidence> {
  const body = asRecord(payload);
  if (body.status !== 200 && body.status !== 1) invalidArtifact();
  const orderNo = extractOrderNoFromEvidenceUrl(sourceUrl);
  if (kind === "order_query") {
    const data = asRecord(body.data);
    if (String(data.order_serial ?? "") !== orderNo) invalidArtifact();
    const evidence: QueryEvidence = {
      orderNo,
      checkinDate: String(data.sdate ?? ""),
      checkoutDate: String(data.edate ?? ""),
      totalAmount: toFiniteNumber(data.total),
      isPending: data.is_pending === true
    };
    if (
      !isRealIsoDate(evidence.checkinDate) ||
      !isRealIsoDate(evidence.checkoutDate) ||
      evidence.checkinDate >= evidence.checkoutDate ||
      evidence.totalAmount <= 0
    ) {
      invalidArtifact();
    }
    return evidence;
  }
  if (kind === "order_detail") {
    const data = asRecord(body.data);
    const info = asRecord(data.info);
    if (String(info.order_serial ?? "") !== orderNo) invalidArtifact();
    const adults = toNonNegativeInteger(info.order_guests_adult);
    const children = toNonNegativeInteger(info.order_guests_children);
    const infants = toNonNegativeInteger(info.order_guests_infant);
    const customerNames = uniqueStrings([
      info.orderer_fullname,
      `${String(info.orderer_lastname ?? "")}${String(info.orderer_firstname ?? "")}`,
      info.customer_fullname
    ]);
    const phones = uniqueStrings([
      info.orderer_phone,
      `${String(info.orderer_phone_code ?? "")}${String(info.orderer_phone ?? "")}`,
      info.customer_phone,
      `${String(info.customer_phone_code ?? "")}${String(info.customer_phone ?? "")}`
    ]).map(normalizePhone).filter((phone) => phone.length >= 8);
    const rooms = Array.isArray(data.rooms) ? data.rooms.map(asRecord) : [];
    const itemBuildings: Record<string, string> = {};
    for (const room of rooms) {
      const orderItemId = toPositiveInteger(room.id);
      const building = String(room.room_config_name ?? "").trim();
      if (!building || itemBuildings[String(orderItemId)] !== undefined) invalidArtifact();
      itemBuildings[String(orderItemId)] = building;
    }
    const evidence: DetailEvidence = {
      orderNo,
      checkinDate: String(info.order_start_date ?? ""),
      checkoutDate: String(info.order_end_date ?? ""),
      guestsTotal: adults + children + infants,
      customerNameFingerprints: await Promise.all(
        customerNames.map((name) => fingerprint(hmacKey, normalizePersonName(name)))
      ),
      phoneFingerprints: await Promise.all(
        phones.map((phone) => fingerprint(hmacKey, phone))
      ),
      itemBuildings,
      orderItemIds: Object.keys(itemBuildings).map(Number).sort((left, right) => left - right),
      isCancelled: info.is_cancelled === true,
      orderStatus: String(info.order_status ?? ""),
      holdExpiresAt: String(info.order_payment_expired_at ?? "")
    };
    if (
      !isRealIsoDate(evidence.checkinDate) ||
      !isRealIsoDate(evidence.checkoutDate) ||
      evidence.checkinDate >= evidence.checkoutDate ||
      evidence.guestsTotal < 1 ||
      evidence.customerNameFingerprints.length === 0 ||
      evidence.phoneFingerprints.length === 0 ||
      evidence.orderItemIds.length === 0 ||
      !evidence.orderStatus.trim() ||
      !isIsoTimestamp(evidence.holdExpiresAt)
    ) {
      invalidArtifact();
    }
    return evidence;
  }

  const stays = Array.isArray(body.data) ? body.data.map(asRecord) : [];
  const itemBuildings: Record<string, string> = {};
  const orderItemIds: number[] = [];
  const lockedDates: string[] = [];
  const orderItemDateCoverage = new Map<number, Set<string>>();
  const observedStockKeys = new Set<string>();
  let checkinDate = "";
  let checkoutDate = "";
  for (const stay of stays) {
    const stayFrom = isoDatePart(stay.stay_from);
    const stayTo = isoDatePart(stay.stay_to);
    const stayBuilding = String(stay.room_config_name ?? "").trim();
    if (!stayBuilding) invalidArtifact();
    if (!checkinDate || stayFrom < checkinDate) checkinDate = stayFrom;
    if (!checkoutDate || stayTo > checkoutDate) checkoutDate = stayTo;
    const stocks = Array.isArray(stay.daily_stocks) ? stay.daily_stocks.map(asRecord) : [];
    for (const stock of stocks) {
      const date = String(stock.date ?? "");
      const orderItemId = toPositiveInteger(stock.order_item_id);
      const stockKey = `${orderItemId}:${date}`;
      if (
        stock.status !== "on" ||
        !isRealIsoDate(date) ||
        observedStockKeys.has(stockKey)
      ) invalidArtifact();
      const existingBuilding = itemBuildings[String(orderItemId)];
      if (
        existingBuilding !== undefined &&
        normalizeText(existingBuilding) !== normalizeText(stayBuilding)
      ) invalidArtifact();
      itemBuildings[String(orderItemId)] = stayBuilding;
      observedStockKeys.add(stockKey);
      lockedDates.push(date);
      orderItemIds.push(orderItemId);
      const coveredDates = orderItemDateCoverage.get(orderItemId) ?? new Set<string>();
      coveredDates.add(date);
      orderItemDateCoverage.set(orderItemId, coveredDates);
    }
  }
  const evidence: StaysEvidence = {
    orderNo,
    checkinDate,
    checkoutDate,
    itemBuildings,
    orderItemIds: Array.from(new Set(orderItemIds)).sort((left, right) => left - right),
    orderItemDateCoverage: Object.fromEntries(
      Array.from(orderItemDateCoverage.entries())
        .sort(([left], [right]) => left - right)
        .map(([orderItemId, dates]) => [String(orderItemId), Array.from(dates).sort()])
    ),
    lockedDates: uniqueStrings(lockedDates).sort()
  };
  const expectedLockedDates = datesBetween(evidence.checkinDate, evidence.checkoutDate);
  if (
    stays.length === 0 ||
    !isRealIsoDate(evidence.checkinDate) ||
    !isRealIsoDate(evidence.checkoutDate) ||
    evidence.checkinDate >= evidence.checkoutDate ||
    evidence.orderItemIds.length === 0 ||
    !sameStringSet(evidence.lockedDates, expectedLockedDates) ||
    evidence.orderItemIds.some(
      (orderItemId) =>
        !sameStringSet(
          evidence.orderItemDateCoverage[String(orderItemId)] ?? [],
          expectedLockedDates
        )
    )
  ) {
    invalidArtifact();
  }
  return evidence;
}

function assertAllFieldsMatch(
  request: BookingConfirmationRequestRow,
  booking: BookingLookup,
  query: QueryEvidence,
  detail: DetailEvidence,
  stays: StaysEvidence,
  fingerprints: { importedNameFingerprint: string },
  now: Date
): void {
  const mismatches: string[] = [];
  if (
    request.checkin_date !== booking.checkin_date ||
    request.checkin_date !== query.checkinDate ||
    request.checkin_date !== detail.checkinDate ||
    request.checkin_date !== stays.checkinDate
  ) mismatches.push("checkin_date");
  if (
    request.checkout_date !== booking.checkout_date ||
    request.checkout_date !== query.checkoutDate ||
    request.checkout_date !== detail.checkoutDate ||
    request.checkout_date !== stays.checkoutDate
  ) mismatches.push("checkout_date");
  const expectedBuilding = normalizeText(request.building);
  const itemBuildingMismatch = detail.orderItemIds.some((orderItemId) => {
    const detailBuilding = normalizeText(detail.itemBuildings[String(orderItemId)] ?? null);
    const staysBuilding = normalizeText(stays.itemBuildings[String(orderItemId)] ?? null);
    return (
      detailBuilding !== expectedBuilding ||
      staysBuilding !== expectedBuilding ||
      detailBuilding !== staysBuilding
    );
  });
  if (
    normalizeText(request.building) !== normalizeText(booking.building) ||
    itemBuildingMismatch
  ) mismatches.push("building");
  if (canonicalRoomType(request.room_type_raw) !== canonicalRoomType(booking.room_type_raw)) {
    mismatches.push("room_type_raw");
  }
  if (request.guests_total !== detail.guestsTotal) mismatches.push("guests_total");
  if (
    request.total_amount !== booking.total_amount ||
    request.total_amount !== query.totalAmount
  ) mismatches.push("total_amount");
  if (!query.isPending) mismatches.push("order_pending");
  if (
    request.customer_name_fingerprint !== fingerprints.importedNameFingerprint ||
    !detail.customerNameFingerprints.includes(request.customer_name_fingerprint)
  ) mismatches.push("customer_name");
  if (!detail.phoneFingerprints.includes(request.phone_fingerprint)) {
    mismatches.push("usable_phone");
  }
  if (
    detail.isCancelled ||
    /(?:cancel|cancelled|canceled|取消)/i.test(detail.orderStatus)
  ) mismatches.push("cancelled");
  if (!sameNumberSet(detail.orderItemIds, stays.orderItemIds)) {
    mismatches.push("order_item_ids");
  }
  const holdExpiresAt = Date.parse(detail.holdExpiresAt);
  if (
    holdExpiresAt <= now.getTime() ||
    holdExpiresAt > now.getTime() + MAX_HOLD_DURATION_MS
  ) mismatches.push("hold_expires_at");
  if (mismatches.length > 0) {
    throw new BookingConfirmationError(
      "booking_confirmation_mismatch",
      `customer request, imported order, and OwlNest artifacts differ: ${mismatches.join(", ")}`
    );
  }
}

function requestMatches(
  row: BookingConfirmationRequestRow,
  input: ReturnType<typeof normalizeRequestInput>,
  customerNameFingerprint: string,
  phoneFingerprint: string,
  lineTargetFingerprint: string
): boolean {
  return (
    sameStringSet(parseSourceMessageIds(row.source_message_ids), input.sourceMessageIds) &&
    row.checkin_date === input.checkinDate &&
    row.checkout_date === input.checkoutDate &&
    normalizeText(row.building) === normalizeText(input.building) &&
    canonicalRoomType(row.room_type_raw) === canonicalRoomType(input.roomType) &&
    row.guests_total === input.guestsTotal &&
    row.total_amount === input.totalAmount &&
    row.customer_name_fingerprint === customerNameFingerprint &&
    row.phone_fingerprint === phoneFingerprint &&
    row.line_target_fingerprint === lineTargetFingerprint
  );
}

function toRequest(row: BookingConfirmationRequestRow): BookingConfirmationRequest {
  return {
    inquiry_id: row.inquiry_id,
    source_message_ids: parseSourceMessageIds(row.source_message_ids),
    checkin_date: row.checkin_date,
    checkout_date: row.checkout_date,
    building: row.building,
    room_type_raw: row.room_type_raw,
    guests_total: row.guests_total,
    total_amount: row.total_amount,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function toConfirmation(row: BookingConfirmationRow, now: Date): BookingConfirmation {
  const ready = Date.parse(row.hold_expires_at) > now.getTime();
  return {
    inquiry_id: row.inquiry_id,
    owlnest_order_no: row.owlnest_order_no,
    source_message_ids: parseSourceMessageIds(row.source_message_ids),
    checkin_date: row.checkin_date,
    checkout_date: row.checkout_date,
    building: row.building,
    room_type_raw: row.room_type_raw,
    guests_total: row.guests_total,
    total_amount: row.total_amount,
    payment_status: row.payment_status,
    hold_expires_at: row.hold_expires_at,
    evidence_observed_at: row.evidence_observed_at,
    manual_reviewed_by: row.manual_reviewed_by,
    manual_reviewed_at: row.manual_reviewed_at,
    verified_at: row.verified_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    status: ready ? "confirmed" : "hold_expired",
    ready_for_customer_reply: ready,
    verification_scope: {
      three_way: ["dates", "building", "total_amount", "customer_name"],
      two_way_manual: ["guests_total", "usable_phone", "room_type_raw"]
    },
    evidence: {
      order_query_artifact_id: row.order_query_artifact_id,
      order_detail_artifact_id: row.order_detail_artifact_id,
      inventory_stays_artifact_id: row.inventory_stays_artifact_id
    }
  };
}

function requireHmacKey(key: string | undefined): asserts key is string {
  if (!key || key.length < 32) {
    throw new BookingConfirmationError(
      "booking_evidence_not_configured",
      "booking evidence fingerprint key is not configured"
    );
  }
}

async function fingerprint(key: string, value: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(signature));
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sanitizeEvidenceUrl(raw: string, kind: BookingEvidenceKind): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    invalidArtifact();
  }
  const suffix =
    kind === "order_query" ? "query" : kind === "order_detail" ? "detail" : "stays";
  if (
    parsed.origin !== "https://www.owlting.com" ||
    parsed.search !== "" ||
    !new RegExp(
      `^/booking/v2/admin/hotels/\\d+/orders/OBE\\d{17}/${suffix}$`
    ).test(parsed.pathname)
  ) {
    invalidArtifact();
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function extractOrderNoFromEvidenceUrl(url: string): string {
  const match = url.match(/\/orders\/(OBE\d{17})\/(?:query|detail|stays)$/);
  if (!match) invalidArtifact();
  return match[1];
}

function normalizeFreshTimestamp(value: string, now: Date): string {
  if (!isFreshTimestamp(value, now)) {
    throw new BookingConfirmationError(
      "invalid_evidence_artifact",
      "evidence capture time is missing or stale"
    );
  }
  return new Date(Date.parse(value)).toISOString();
}

function isFreshTimestamp(value: string, now: Date): boolean {
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) &&
    timestamp >= now.getTime() - EVIDENCE_MAX_AGE_MS &&
    timestamp <= now.getTime() + EVIDENCE_FUTURE_SKEW_MS
  );
}

function normalizeSourceMessageIds(values: string[]): string[] {
  const normalized = Array.from(new Set((values ?? []).map((value) => value.trim()).filter(Boolean)));
  if (
    normalized.length !== 2 ||
    normalized.some((value) => !/^[A-Za-z0-9_-]{1,128}$/.test(value))
  ) return [];
  return normalized;
}

function parseSourceMessageIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseStoredQueryEvidence(value: string): QueryEvidence {
  return JSON.parse(value) as QueryEvidence;
}

function parseStoredDetailEvidence(value: string): DetailEvidence {
  return JSON.parse(value) as DetailEvidence;
}

function parseStoredStaysEvidence(value: string): StaysEvidence {
  return JSON.parse(value) as StaysEvidence;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidArtifact();
  return value as Record<string, unknown>;
}

function invalidArtifact(): never {
  throw new BookingConfirmationError(
    "invalid_evidence_artifact",
    "artifact is not a valid OwlNest API response"
  );
}

function toFiniteNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(String(value ?? ""));
  if (!Number.isFinite(parsed)) invalidArtifact();
  return parsed;
}

function toNonNegativeInteger(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(String(value ?? ""));
  if (!Number.isInteger(parsed) || parsed < 0) invalidArtifact();
  return parsed;
}

function toPositiveInteger(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(String(value ?? ""));
  if (!Number.isInteger(parsed) || parsed < 1) invalidArtifact();
  return parsed;
}

function uniqueStrings(values: unknown[]): string[] {
  return Array.from(
    new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean)
    )
  );
}

function normalizePersonName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function normalizePhone(value: string): string {
  return value.replace(/\D/g, "");
}

function normalizeText(value: string | null): string {
  return (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function canonicalRoomType(value: string | null): string {
  return normalizeText(value).replace(/\s*\*\s*\d+\s*$/, "");
}

function isRealIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isIsoTimestamp(value: string): boolean {
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value));
}

function isoDatePart(value: unknown): string {
  const text = String(value ?? "");
  return text.slice(0, 10);
}

function datesBetween(checkinDate: string, checkoutDate: string): string[] {
  const dates: string[] = [];
  for (
    let cursor = Date.parse(`${checkinDate}T00:00:00.000Z`);
    cursor < Date.parse(`${checkoutDate}T00:00:00.000Z`);
    cursor += 24 * 60 * 60 * 1000
  ) {
    dates.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return dates;
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const rightValues = new Set(right);
  return left.every((value) => rightValues.has(value));
}

function sameNumberSet(left: number[], right: number[]): boolean {
  if (left.length !== right.length) return false;
  const rightValues = new Set(right);
  return left.every((value) => rightValues.has(value));
}

function latestIso(values: string[]): string {
  return new Date(Math.max(...values.map((value) => Date.parse(value)))).toISOString();
}

function isEvidenceKind(value: unknown): value is BookingEvidenceKind {
  return value === "order_query" || value === "order_detail" || value === "inventory_stays";
}

