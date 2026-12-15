import { describe, expect, it } from "vitest";
import {
  BookingConfirmationError,
  createBookingConfirmationRequest,
  findBookingConfirmationBySourceMessage,
  storeBookingEvidenceArtifact,
  verifyBookingConfirmation
} from "../src/bookingConfirmations";
import { app } from "../src/index";

const HMAC_KEY = "booking-evidence-test-key-32-bytes-minimum";
const NOW = new Date("2026-07-24T10:00:00.000Z");
const ORDER_NO = "OBE06180100026052102";
const SOURCE_IDS = ["624199058365874653", "624199927945756707"];
const INQUIRY_ID = "inquiry-december";

interface DraftRow {
  id: string;
  line_user_id: string;
  text: string;
  created_at: string;
  status: string;
}

interface InboxRow {
  id: string;
  target: string;
  source_type: string;
  message_type: string;
  payload: string | null;
  received_at: string;
}

interface BookingRow {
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

interface RequestRow {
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

interface ArtifactRow {
  artifact_id: string;
  inquiry_id: string;
  kind: "order_query" | "order_detail" | "inventory_stays";
  source_url: string;
  captured_at: string;
  payload_json: string;
  content_sha256: string;
  created_at: string;
}

interface ConfirmationRow {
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

class FakeD1 {
  drafts = new Map<string, DraftRow>();
  inbox = new Map<string, InboxRow>();
  bookings = new Map<string, BookingRow>();
  requests = new Map<string, RequestRow>();
  requestSources = new Map<string, string>();
  artifacts = new Map<string, ArtifactRow>();
  confirmations = new Map<string, ConfirmationRow>();
  sources = new Map<string, string>();
  forceRequestUpdateZero = false;
  forceArtifactStateChangeBeforeInsert = false;

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch(statements: FakeStatement[]): Promise<D1Result[]> {
    const snapshot = {
      drafts: new Map(this.drafts),
      requests: new Map(this.requests),
      requestSources: new Map(this.requestSources),
      confirmations: new Map(this.confirmations),
      sources: new Map(this.sources)
    };
    try {
      const results: D1Result[] = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    } catch (error) {
      this.drafts = snapshot.drafts;
      this.requests = snapshot.requests;
      this.requestSources = snapshot.requestSources;
      this.confirmations = snapshot.confirmations;
      this.sources = snapshot.sources;
      throw error;
    }
  }
}

class FakeStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const sql = normalize(this.sql);
    if (sql.startsWith("select id, line_user_id, text, created_at, status from draft_inquiries")) {
      return (this.db.drafts.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select id, target, source_type, message_type, payload, received_at from there_inbox")) {
      return (this.db.inbox.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select * from booking_confirmation_requests")) {
      return (this.db.requests.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select * from booking_evidence_artifacts")) {
      return (this.db.artifacts.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select order_no, checkin_date")) {
      return (this.db.bookings.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select * from booking_confirmations")) {
      return (this.db.confirmations.get(String(this.values[0])) as T | undefined) ?? null;
    }
    if (sql.startsWith("select inquiry_id from booking_confirmation_sources")) {
      const inquiryId = this.db.sources.get(String(this.values[0]));
      return inquiryId ? ({ inquiry_id: inquiryId } as T) : null;
    }
    if (sql.startsWith("select inquiry_id from booking_confirmation_request_sources")) {
      const inquiryId = this.db.requestSources.get(String(this.values[0]));
      return inquiryId ? ({ inquiry_id: inquiryId } as T) : null;
    }
    if (sql.startsWith("select confirmation.* from booking_confirmation_sources")) {
      const inquiryId = this.db.sources.get(String(this.values[0]));
      return inquiryId
        ? ((this.db.confirmations.get(inquiryId) as T | undefined) ?? null)
        : null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async run(): Promise<D1Result> {
    const sql = normalize(this.sql);
    if (sql.startsWith("insert into booking_confirmation_requests")) {
      const row: RequestRow = {
        inquiry_id: String(this.values[0]),
        source_message_ids: String(this.values[1]),
        checkin_date: String(this.values[2]),
        checkout_date: String(this.values[3]),
        building: String(this.values[4]),
        room_type_raw: String(this.values[5]),
        guests_total: Number(this.values[6]),
        total_amount: Number(this.values[7]),
        customer_name_fingerprint: String(this.values[8]),
        phone_fingerprint: String(this.values[9]),
        line_target_fingerprint: String(this.values[10]),
        status: String(this.values[11]) as RequestRow["status"],
        created_at: String(this.values[12]),
        updated_at: String(this.values[13])
      };
      this.db.requests.set(row.inquiry_id, row);
      return result(1);
    }
    if (sql.startsWith("insert into booking_confirmation_request_sources")) {
      const sourceMessageId = String(this.values[0]);
      const inquiryId = String(this.values[1]);
      const existingInquiryId = this.db.requestSources.get(sourceMessageId);
      if (existingInquiryId && existingInquiryId !== inquiryId) {
        throw new Error("UNIQUE constraint failed: booking_confirmation_request_sources.source_message_id");
      }
      this.db.requestSources.set(sourceMessageId, inquiryId);
      return result(1);
    }
    if (sql.startsWith("insert into booking_evidence_artifacts")) {
      const inquiryId = String(this.values[1]);
      if (this.db.forceArtifactStateChangeBeforeInsert) {
        this.db.requests.get(inquiryId)!.status = "confirmed";
      }
      if (this.db.requests.get(inquiryId)?.status !== "pending") {
        throw new Error("booking_evidence_request_not_pending");
      }
      const row: ArtifactRow = {
        artifact_id: String(this.values[0]),
        inquiry_id: String(this.values[1]),
        kind: String(this.values[2]) as ArtifactRow["kind"],
        source_url: String(this.values[3]),
        captured_at: String(this.values[4]),
        payload_json: String(this.values[5]),
        content_sha256: String(this.values[6]),
        created_at: String(this.values[7])
      };
      this.db.artifacts.set(row.artifact_id, row);
      return result(1);
    }
    if (sql.startsWith("insert into booking_confirmations")) {
      const request = this.db.requests.get(String(this.values[0]));
      const draft = this.db.drafts.get(String(this.values[0]));
      if (
        request?.status !== "pending" ||
        draft?.status !== "pending" ||
        this.db.forceRequestUpdateZero
      ) {
        throw new Error("booking_confirmation_state_not_pending");
      }
      const row: ConfirmationRow = {
        inquiry_id: String(this.values[0]),
        owlnest_order_no: String(this.values[1]),
        source_message_ids: String(this.values[2]),
        checkin_date: String(this.values[3]),
        checkout_date: String(this.values[4]),
        building: String(this.values[5]),
        room_type_raw: String(this.values[6]),
        guests_total: Number(this.values[7]),
        total_amount: Number(this.values[8]),
        payment_status: nullableString(this.values[9]),
        hold_expires_at: String(this.values[10]),
        order_query_artifact_id: String(this.values[11]),
        order_detail_artifact_id: String(this.values[12]),
        inventory_stays_artifact_id: String(this.values[13]),
        evidence_observed_at: String(this.values[14]),
        manual_reviewed_by: String(this.values[15]),
        manual_reviewed_at: String(this.values[16]),
        verified_at: String(this.values[17]),
        created_at: String(this.values[18]),
        updated_at: String(this.values[19])
      };
      this.db.confirmations.set(row.inquiry_id, row);
      request.status = "confirmed";
      request.updated_at = row.updated_at;
      draft.status = "handled";
      return result(1);
    }
    if (sql.startsWith("insert into booking_confirmation_sources")) {
      this.db.sources.set(String(this.values[0]), String(this.values[1]));
      return result(1);
    }
    if (sql.startsWith("update booking_confirmation_requests")) {
      const inquiryId = String(this.values[1]);
      const row = this.db.requests.get(inquiryId);
      if (!row || row.status !== "pending" || this.db.forceRequestUpdateZero) return result(0);
      row.status = "confirmed";
      row.updated_at = String(this.values[0]);
      return result(1);
    }
    if (sql.startsWith("update draft_inquiries")) {
      const inquiryId = String(this.values[0]);
      const row = this.db.drafts.get(inquiryId);
      if (!row || row.status !== "pending") return result(0);
      row.status = "handled";
      return result(1);
    }
    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }
}

describe("booking confirmation handshake V3", () => {
  it("requires exactly two real source messages tied to the pending inquiry and same customer", async () => {
    const db = seededDb();
    await expect(
      createBookingConfirmationRequest(
        db as unknown as D1Database,
        HMAC_KEY,
        { ...requestInput(), sourceMessageIds: [SOURCE_IDS[0]] },
        NOW
      )
    ).rejects.toMatchObject({ code: "invalid_confirmation_input" });

    db.inbox.delete(SOURCE_IDS[1]);
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.set(SOURCE_IDS[1], confirmationInbox({ target: "another-customer" }));
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.set(SOURCE_IDS[1], confirmationInbox({ payload: "你好" }));
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.set(
      SOURCE_IDS[1],
      confirmationInbox({ payload: "請問我要訂需要什麼資料？" })
    );
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    for (const payload of [
      "我要訂的話要先付訂金嗎",
      "我要訂這間可以嗎",
      "我要訂嗎",
      "我要訂需要什麼資料",
      "幫我確認一下",
      "好，幫我確認一下"
    ]) {
      db.inbox.set(SOURCE_IDS[1], confirmationInbox({ payload }));
      await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });
    }

    db.inbox.set(
      SOURCE_IDS[1],
      confirmationInbox({ payload: db.drafts.get(INQUIRY_ID)!.text })
    );
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.set(
      SOURCE_IDS[1],
      confirmationInbox({ received_at: "2026-07-24T09:00:00.000Z" })
    );
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.set(SOURCE_IDS[1], confirmationInbox({ received_at: "not-a-time" }));
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });

    db.inbox.get(SOURCE_IDS[0])!.received_at = "2026-07-24T08:50:00.000Z";
    db.inbox.set(SOURCE_IDS[1], confirmationInbox());
    await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });
  });

  it.each(["我要 訂", "我要訂。"])(
    "rejects a confirmation that only reformats the original inquiry: %s",
    async (confirmationText) => {
      const db = seededDb();
      db.drafts.get(INQUIRY_ID)!.text = "我要訂";
      db.inbox.get(SOURCE_IDS[0])!.payload = "我要訂";
      db.inbox.set(SOURCE_IDS[1], confirmationInbox({ payload: confirmationText }));
      await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });
      expect(db.requests.size).toBe(0);
    }
  );

  it.each([
    ["我要訂這間", "我要預訂這間"],
    ["我要預定這間", "我要預訂這間"],
    ["我要訂這一間", "我要訂這間"],
    ["我想要訂這間", "我要訂這間"],
    ["我要下訂這間", "我要訂這間"],
    ["我要訂這一個房型", "我要訂這個房型"],
    ["我要訂這一個方案", "我要訂這個方案"],
    ["想要訂這間", "我要訂這間"]
  ])(
    "rejects an explicit booking inquiry followed only by a synonymous rewrite: %s -> %s",
    async (inquiryText, confirmationText) => {
      const db = seededDb();
      db.drafts.get(INQUIRY_ID)!.text = inquiryText;
      db.inbox.get(SOURCE_IDS[0])!.payload = inquiryText;
      db.inbox.set(SOURCE_IDS[1], confirmationInbox({ payload: confirmationText }));
      await expect(createRequest(db)).rejects.toMatchObject({ code: "source_message_invalid" });
      expect(db.requests.size).toBe(0);
    }
  );

  it("rejects a closed draft even when both source messages exist", async () => {
    const db = seededDb();
    db.drafts.get(INQUIRY_ID)!.status = "handled";
    await expect(createRequest(db)).rejects.toMatchObject({ code: "draft_inquiry_not_pending" });
  });

  it("creates a request through the bridge only after D1 source validation", async () => {
    const db = seededDb();
    const unauthorized = await app.request(
      "/there/booking-confirmations/requests",
      { method: "POST", body: JSON.stringify(requestBody()) },
      env(db)
    );
    const accepted = await app.request(
      "/there/booking-confirmations/requests",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": "bridge-token" },
        body: JSON.stringify(requestBody())
      },
      env(db)
    );
    expect(unauthorized.status).toBe(401);
    expect(accepted.status).toBe(200);
    expect(db.requests.get(INQUIRY_ID)?.source_message_ids).toBe(JSON.stringify(SOURCE_IDS));
  });

  it("atomically reserves both source messages when the request is created", async () => {
    const db = seededDb();
    await createRequest(db);
    const otherInquiryId = "inquiry-december-copy";
    db.drafts.set(otherInquiryId, {
      ...db.drafts.get(INQUIRY_ID)!,
      id: otherInquiryId
    });
    await expect(
      createBookingConfirmationRequest(
        db as unknown as D1Database,
        HMAC_KEY,
        { ...requestInput(), inquiryId: otherInquiryId },
        NOW
      )
    ).rejects.toMatchObject({ code: "source_message_conflict" });
    const conflictResponse = await app.request(
      "/there/booking-confirmations/requests",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": "bridge-token" },
        body: JSON.stringify({ ...requestBody(), inquiry_id: otherInquiryId })
      },
      env(db)
    );
    expect(conflictResponse.status).toBe(409);
    expect(db.requests.size).toBe(1);
    expect(db.requestSources.get(SOURCE_IDS[0])).toBe(INQUIRY_ID);
    expect(db.requestSources.get(SOURCE_IDS[1])).toBe(INQUIRY_ID);
  });

  it("accepts only real OwlNest API routes and computes artifact hashes server-side", async () => {
    const db = seededDb();
    await createRequest(db);
    await expect(
      storeBookingEvidenceArtifact(
        db as unknown as D1Database,
        HMAC_KEY,
        {
          inquiryId: INQUIRY_ID,
          kind: "inventory_stays",
          sourceUrl: `https://www.owlting.com/booking/admin/?p=order&oid=${ORDER_NO}`,
          capturedAt: NOW.toISOString(),
          payload: staysPayload()
        },
        NOW
      )
    ).rejects.toMatchObject({ code: "invalid_evidence_artifact" });

    const artifact = await storeArtifact(db, "order_query", queryPayload(), NOW);
    expect(artifact.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(artifact.content_sha256).not.toBe("a".repeat(64));
    expect(db.artifacts.get(artifact.artifact_id)?.payload_json).not.toContain("cookie");
  });

  it("rejects an evidence insert if the request stops being pending during the write", async () => {
    const db = seededDb();
    await createRequest(db);
    db.forceArtifactStateChangeBeforeInsert = true;
    await expect(
      storeArtifact(db, "order_query", queryPayload(), NOW)
    ).rejects.toMatchObject({ code: "booking_confirmation_state_changed" });
    expect(db.artifacts.size).toBe(0);
  });

  it("separates browser evidence upload from the importer token", async () => {
    const db = seededDb();
    await createRequest(db);
    const body = {
      inquiry_id: INQUIRY_ID,
      kind: "order_query",
      source_url: evidenceUrl("order_query"),
      captured_at: new Date().toISOString(),
      payload: queryPayload()
    };
    const importer = await app.request(
      "/admin/booking-evidence/artifacts",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-booking-evidence-token": "odin-token" },
        body: JSON.stringify(body)
      },
      env(db)
    );
    const collector = await app.request(
      "/admin/booking-evidence/artifacts",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-booking-evidence-token": "evidence-token"
        },
        body: JSON.stringify(body)
      },
      env(db)
    );
    expect(importer.status).toBe(401);
    expect(collector.status).toBe(200);
  });

  it("fails closed for every pairwise collision across all five booking-role secrets", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db, new Date());
    const artifactBody = {
      inquiry_id: INQUIRY_ID,
      kind: "order_query",
      source_url: evidenceUrl("order_query"),
      captured_at: new Date().toISOString(),
      payload: queryPayload()
    };
    const tokenNames = [
      "ADMIN_API_TOKEN",
      "ODIN_IMPORT_TOKEN",
      "BOOKING_EVIDENCE_TOKEN",
      "THERE_BRIDGE_TOKEN",
      "VIEWER_API_TOKEN"
    ] as const;

    for (let leftIndex = 0; leftIndex < tokenNames.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < tokenNames.length; rightIndex += 1) {
        const collisionEnv = {
          ...env(db),
          [tokenNames[leftIndex]]: "same-secret",
          [tokenNames[rightIndex]]: "same-secret"
        };
        const requestResponse = await app.request(
          "/there/booking-confirmations/requests",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bridge-token": collisionEnv.THERE_BRIDGE_TOKEN
            },
            body: JSON.stringify(requestBody())
          },
          collisionEnv
        );
        const artifactResponse = await app.request(
          "/admin/booking-evidence/artifacts",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-booking-evidence-token": collisionEnv.BOOKING_EVIDENCE_TOKEN
            },
            body: JSON.stringify(artifactBody)
          },
          collisionEnv
        );
        const verifyResponse = await app.request(
          `/admin/booking-confirmations/${INQUIRY_ID}/verify`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-admin-token": collisionEnv.ADMIN_API_TOKEN
            },
            body: JSON.stringify(verifyBody(ids))
          },
          collisionEnv
        );
        expect(requestResponse.status, `${tokenNames[leftIndex]}=${tokenNames[rightIndex]}`).toBe(
          500
        );
        expect(artifactResponse.status, `${tokenNames[leftIndex]}=${tokenNames[rightIndex]}`).toBe(
          500
        );
        expect(verifyResponse.status, `${tokenNames[leftIndex]}=${tokenNames[rightIndex]}`).toBe(
          500
        );
      }
    }
    expect(db.confirmations.size).toBe(0);
  });

  it("recomputes stored artifact integrity and rejects tampering", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db);
    db.artifacts.get(ids.orderQueryArtifactId)!.payload_json = JSON.stringify({
      orderNo: "OBE00000000000000000"
    });
    await expect(verify(db, ids)).rejects.toMatchObject({ code: "invalid_evidence_artifact" });
  });

  it("requires fresh, distinct query, detail, and inventory artifacts", async () => {
    const db = seededDb();
    await createRequest(db);
    const stale = new Date(NOW.getTime() - 16 * 60 * 1000);
    await expect(storeArtifact(db, "order_query", queryPayload(), stale, NOW)).rejects.toMatchObject({
      code: "invalid_evidence_artifact"
    });

    const ids = await seedArtifacts(db);
    await expect(
      verify(db, { ...ids, orderDetailArtifactId: ids.orderQueryArtifactId })
    ).rejects.toMatchObject({ code: "invalid_evidence_artifact" });
  });

  it("rejects malformed OBE numbers and non-manual imported sources", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db);
    db.bookings.get(ORDER_NO)!.booking_source = "Booking.com";
    await expect(verify(db, ids)).rejects.toMatchObject({ code: "booking_not_owlnest_order" });
  });

  it.each([
    ["total amount", (payloads: EvidencePayloads) => (payloads.query.data.total = "21000.00")],
    ["pending state", (payloads: EvidencePayloads) => (payloads.query.data.is_pending = false)],
    [
      "guest count",
      (payloads: EvidencePayloads) => (payloads.detail.data.info.order_guests_adult = 14)
    ],
    [
      "phone",
      (payloads: EvidencePayloads) => {
        payloads.detail.data.info.orderer_phone = "0900-000-002";
        payloads.detail.data.info.customer_phone = "0900-000-002";
      }
    ],
    [
      "building",
      (payloads: EvidencePayloads) => {
        payloads.detail.data.rooms[0].room_config_name = "2館";
        payloads.detail.data.rooms[0].room_name = "2館";
        payloads.stays.data[0].room_config_name = "2館";
        payloads.stays.data[0].room_name = "2館";
      }
    ],
    [
      "building prefix collision",
      (payloads: EvidencePayloads) => {
        payloads.detail.data.rooms[0].room_config_name = "13館";
        payloads.stays.data[0].room_config_name = "13館";
      }
    ],
    [
      "inventory stock",
      (payloads: EvidencePayloads) => (payloads.stays.data[0].daily_stocks[0].status = "off")
    ],
    [
      "inventory order item",
      (payloads: EvidencePayloads) =>
        (payloads.stays.data[0].daily_stocks[0].order_item_id = 999)
    ]
  ])("rejects mismatched or unlocked %s evidence", async (_label, mutate) => {
    const db = seededDb();
    await createRequest(db);
    const payloads = evidencePayloads();
    mutate(payloads);
    await expect(seedAndVerifyArtifacts(db, payloads)).rejects.toBeInstanceOf(
      BookingConfirmationError
    );
  });

  it("rejects two-room two-night cross coverage where no order item is locked for every night", async () => {
    const db = seededDb();
    db.bookings.get(ORDER_NO)!.checkout_date = "2026-12-03";
    await createBookingConfirmationRequest(
      db as unknown as D1Database,
      HMAC_KEY,
      { ...requestInput(), checkoutDate: "2026-12-03" },
      NOW
    );
    const payloads = evidencePayloads();
    payloads.query.data.edate = "2026-12-03";
    payloads.detail.data.info.order_end_date = "2026-12-03";
    payloads.detail.data.rooms = [
      { id: 101, room_config_name: "3館", room_name: "3館 12-16人四房包棟" },
      { id: 102, room_config_name: "3館", room_name: "3館 12-16人四房包棟" }
    ];
    payloads.stays.data = [
      {
        stay_from: "2026-12-01T15:00:00+08:00",
        stay_to: "2026-12-03T12:00:00+08:00",
        room_config_name: "3館",
        room_name: "3館 12-16人四房包棟",
        daily_stocks: [
          { order_item_id: 101, date: "2026-12-01", status: "on" },
          { order_item_id: 101, date: "2026-12-02", status: "off" }
        ]
      },
      {
        stay_from: "2026-12-01T15:00:00+08:00",
        stay_to: "2026-12-03T12:00:00+08:00",
        room_config_name: "3館",
        room_name: "3館 12-16人四房包棟",
        daily_stocks: [
          { order_item_id: 102, date: "2026-12-01", status: "off" },
          { order_item_id: 102, date: "2026-12-02", status: "on" }
        ]
      }
    ];
    await expect(seedAndVerifyArtifacts(db, payloads)).rejects.toMatchObject({
      code: "invalid_evidence_artifact"
    });
  });

  it("rejects a mixed-building order even when every item is fully locked", async () => {
    const db = seededDb();
    await createRequest(db);
    const payloads = evidencePayloads();
    payloads.detail.data.rooms = [
      { id: 101, room_config_name: "3館", room_name: "3館 12-16人四房包棟" },
      { id: 102, room_config_name: "2館", room_name: "2館" }
    ];
    payloads.stays.data = [
      {
        stay_from: "2026-12-01T15:00:00+08:00",
        stay_to: "2026-12-02T12:00:00+08:00",
        room_config_name: "3館",
        room_name: "3館 12-16人四房包棟",
        daily_stocks: [{ order_item_id: 101, date: "2026-12-01", status: "on" }]
      },
      {
        stay_from: "2026-12-01T15:00:00+08:00",
        stay_to: "2026-12-02T12:00:00+08:00",
        room_config_name: "2館",
        room_name: "2館",
        daily_stocks: [{ order_item_id: 102, date: "2026-12-01", status: "on" }]
      }
    ];
    await expect(seedAndVerifyArtifacts(db, payloads)).rejects.toMatchObject({
      code: "booking_confirmation_mismatch"
    });
  });

  it("requires manual admin approval and never lets ODIN_IMPORT_TOKEN finalize", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db, new Date());
    const body = verifyBody(ids);
    const importer = await app.request(
      `/admin/booking-confirmations/${INQUIRY_ID}/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "odin-token" },
        body: JSON.stringify(body)
      },
      env(db)
    );
    const missingApproval = await app.request(
      `/admin/booking-confirmations/${INQUIRY_ID}/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-token" },
        body: JSON.stringify({ ...body, manual_approval: false })
      },
      env(db)
    );
    expect(importer.status).toBe(401);
    expect(missingApproval.status).toBe(400);
  });

  it("produces a ready receipt only after request, import, three artifacts, and admin approval", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db);
    const confirmation = await verify(db, ids);
    expect(confirmation).toMatchObject({
      owlnest_order_no: ORDER_NO,
      status: "confirmed",
      ready_for_customer_reply: true,
      verification_scope: {
        three_way: expect.arrayContaining(["dates", "building", "total_amount", "customer_name"]),
        two_way_manual: expect.arrayContaining(["guests_total", "usable_phone", "room_type_raw"])
      }
    });
    expect(db.requests.get(INQUIRY_ID)?.status).toBe("confirmed");
    expect(db.drafts.get(INQUIRY_ID)?.status).toBe("handled");
    expect(db.sources.get(SOURCE_IDS[0])).toBe(INQUIRY_ID);
    expect(db.sources.get(SOURCE_IDS[1])).toBe(INQUIRY_ID);
  });

  it("returns pending before confirmation and stops ready replies after the three-day hold expires", async () => {
    const db = seededDb();
    await createRequest(db);
    const pending = await findBookingConfirmationBySourceMessage(
      db as unknown as D1Database,
      SOURCE_IDS[1],
      NOW
    );
    expect(pending).toBeNull();

    const ids = await seedArtifacts(db);
    await verify(db, ids);
    const expired = await findBookingConfirmationBySourceMessage(
      db as unknown as D1Database,
      SOURCE_IDS[1],
      new Date("2026-07-28T10:00:00.000Z")
    );
    expect(expired).toMatchObject({
      status: "hold_expired",
      ready_for_customer_reply: false
    });
  });

  it("detects a zero-row state transition instead of returning ready", async () => {
    const db = seededDb();
    await createRequest(db);
    const ids = await seedArtifacts(db);
    db.forceRequestUpdateZero = true;
    await expect(verify(db, ids)).rejects.toThrow("booking_confirmation_state_not_pending");
    expect(db.confirmations.size).toBe(0);
    expect(db.sources.size).toBe(0);
    expect(db.requests.get(INQUIRY_ID)?.status).toBe("pending");
    expect(db.drafts.get(INQUIRY_ID)?.status).toBe("pending");
    await expect(
      findBookingConfirmationBySourceMessage(
        db as unknown as D1Database,
        SOURCE_IDS[1],
        NOW
      )
    ).resolves.toBeNull();
  });
});

function seededDb(): FakeD1 {
  const db = new FakeD1();
  db.drafts.set(INQUIRY_ID, {
    id: INQUIRY_ID,
    line_user_id: "Ucustomer",
    text: "我想訂12/1到12/2，15人",
    created_at: "2026-07-24T09:00:00.000Z",
    status: "pending"
  });
  db.inbox.set(SOURCE_IDS[0], {
    id: SOURCE_IDS[0],
    target: "Ucustomer",
    source_type: "user",
    message_type: "text",
    payload: "我想訂12/1到12/2，15人",
    received_at: "2026-07-24T09:00:00.000Z"
  });
  db.inbox.set(SOURCE_IDS[1], confirmationInbox());
  db.bookings.set(ORDER_NO, {
    order_no: ORDER_NO,
    checkin_date: "2026-12-01",
    checkout_date: "2026-12-02",
    customer_last_name: "王",
    customer_first_name: "小明",
    building: "3館",
    room_type_raw: "3館 12-16人四房包棟 * 1",
    total_amount: 20000,
    payment_status: "待付款",
    booking_source: "手動訂單",
    source: "手動訂單"
  });
  return db;
}

function confirmationInbox(overrides: Partial<InboxRow> = {}): InboxRow {
  return {
    id: SOURCE_IDS[1],
    target: "Ucustomer",
    source_type: "user",
    message_type: "text",
    payload: "好 我要訂 幫我確認一下",
    received_at: "2026-07-24T09:05:00.000Z",
    ...overrides
  };
}

function requestInput() {
  return {
    inquiryId: INQUIRY_ID,
    sourceMessageIds: SOURCE_IDS,
    checkinDate: "2026-12-01",
    checkoutDate: "2026-12-02",
    building: "3館",
    roomType: "3館 12-16人四房包棟",
    guestsTotal: 15,
    totalAmount: 20000,
    customerName: "王小明",
    usablePhone: "0912-345-678"
  };
}

function requestBody() {
  const input = requestInput();
  return {
    inquiry_id: input.inquiryId,
    source_message_ids: input.sourceMessageIds,
    checkin_date: input.checkinDate,
    checkout_date: input.checkoutDate,
    building: input.building,
    room_type_raw: input.roomType,
    guests_total: input.guestsTotal,
    total_amount: input.totalAmount,
    customer_name: input.customerName,
    usable_phone: input.usablePhone
  };
}

async function createRequest(db: FakeD1) {
  return createBookingConfirmationRequest(
    db as unknown as D1Database,
    HMAC_KEY,
    requestInput(),
    NOW
  );
}

function queryPayload() {
  return {
    status: 200,
    data: {
      order_serial: ORDER_NO,
      total: "20000.00",
      sdate: "2026-12-01",
      edate: "2026-12-02",
      is_pending: true
    }
  };
}

function detailPayload() {
  return {
    status: 200,
    data: {
      info: {
        order_serial: ORDER_NO,
        order_start_date: "2026-12-01",
        order_end_date: "2026-12-02",
        order_guests_adult: 15,
        order_guests_children: 0,
        order_guests_infant: 0,
        orderer_fullname: "王小明",
        orderer_lastname: "王",
        orderer_firstname: "小明",
        orderer_phone_code: "+886",
        orderer_phone: "0912345678",
        customer_fullname: "王小明",
        customer_phone_code: "+886",
        customer_phone: "0912345678",
        is_cancelled: false,
        order_status: "reserved",
        order_payment_expired_at: "2026-07-27T10:00:00.000Z"
      },
      rooms: [
        {
          id: 101,
          room_config_name: "3館",
          room_name: "3館 12-16人四房包棟"
        }
      ]
    }
  };
}

function staysPayload() {
  return {
    status: 200,
    data: [
      {
        stay_from: "2026-12-01T15:00:00+08:00",
        stay_to: "2026-12-02T12:00:00+08:00",
        room_config_name: "3館",
        room_name: "3館 12-16人四房包棟",
        daily_stocks: [{ order_item_id: 101, date: "2026-12-01", status: "on" }]
      }
    ]
  };
}

type EvidencePayloads = {
  query: ReturnType<typeof queryPayload>;
  detail: ReturnType<typeof detailPayload>;
  stays: ReturnType<typeof staysPayload>;
};

function evidencePayloads(): EvidencePayloads {
  return {
    query: queryPayload(),
    detail: detailPayload(),
    stays: staysPayload()
  };
}

function evidenceUrl(kind: "order_query" | "order_detail" | "inventory_stays"): string {
  const suffix =
    kind === "order_query" ? "query" : kind === "order_detail" ? "detail" : "stays";
  return `https://www.owlting.com/booking/v2/admin/hotels/1000/orders/${ORDER_NO}/${suffix}`;
}

async function storeArtifact(
  db: FakeD1,
  kind: "order_query" | "order_detail" | "inventory_stays",
  payload: unknown,
  capturedAt = NOW,
  now = NOW
) {
  return storeBookingEvidenceArtifact(
    db as unknown as D1Database,
    HMAC_KEY,
    {
      inquiryId: INQUIRY_ID,
      kind,
      sourceUrl: evidenceUrl(kind),
      capturedAt: capturedAt.toISOString(),
      payload
    },
    now
  );
}

async function seedArtifacts(
  db: FakeD1,
  now = NOW,
  payloads: EvidencePayloads = evidencePayloads()
) {
  const [query, detail, stays] = await Promise.all([
    storeArtifact(db, "order_query", payloads.query, now, now),
    storeArtifact(db, "order_detail", payloads.detail, now, now),
    storeArtifact(db, "inventory_stays", payloads.stays, now, now)
  ]);
  return {
    orderQueryArtifactId: query.artifact_id,
    orderDetailArtifactId: detail.artifact_id,
    inventoryStaysArtifactId: stays.artifact_id
  };
}

async function seedAndVerifyArtifacts(db: FakeD1, payloads: EvidencePayloads) {
  const ids = await seedArtifacts(db, NOW, payloads);
  return verify(db, ids);
}

function verifyBody(ids: Awaited<ReturnType<typeof seedArtifacts>>) {
  return {
    order_query_artifact_id: ids.orderQueryArtifactId,
    order_detail_artifact_id: ids.orderDetailArtifactId,
    inventory_stays_artifact_id: ids.inventoryStaysArtifactId,
    manual_approval: true
  };
}

function verify(
  db: FakeD1,
  ids: Awaited<ReturnType<typeof seedArtifacts>>,
  now = NOW
) {
  return verifyBookingConfirmation(
    db as unknown as D1Database,
    HMAC_KEY,
    {
      inquiryId: INQUIRY_ID,
      ...ids,
      manualApproval: true
    },
    now
  );
}

function env(db: FakeD1) {
  return {
    DB: db as unknown as D1Database,
    ADMIN_API_TOKEN: "admin-token",
    ODIN_IMPORT_TOKEN: "odin-token",
    THERE_BRIDGE_TOKEN: "bridge-token",
    BOOKING_EVIDENCE_TOKEN: "evidence-token",
    BOOKING_EVIDENCE_HMAC_KEY: HMAC_KEY
  };
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function result(changes: number): D1Result {
  return {
    success: true,
    meta: { changes } as D1Meta & Record<string, unknown>,
    results: []
  };
}

