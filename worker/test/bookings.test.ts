import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import {
  type Booking,
  type BookingStore,
  type StoredBooking,
  importBookingsToStore,
  parseBookingsXlsx
} from "../src/bookings";
import { app } from "../src/index";

class InMemoryBookingStore implements BookingStore {
  readonly rows = new Map<string, StoredBooking>();

  async findCreatedAt(orderNo: string): Promise<string | null> {
    return this.rows.get(orderNo)?.created_at ?? null;
  }

  async upsert(booking: Booking, timestamps: { importedAt: string; createdAt: string }): Promise<void> {
    this.rows.set(booking.order_no, {
      ...booking,
      imported_at: timestamps.importedAt,
      created_at: timestamps.createdAt
    });
  }
}

function loadFixture(): ArrayBuffer {
  const rows: Record<string, unknown>[] = [
    bookingXlsxRow({
      "訂單編號": "OBE53650100026061602",
      "訂購時間": "2026-06-16 14:28:47",
      "入住日期": "2026-07-01",
      "退房日期": "2026-07-03",
      "姓": "王",
      "名": "小明",
      "客房類別": "範例三館-範例風格三 大棟 * 2",
      "專案金額": "28000",
      "客房收入": "-2000",
      "館內消費": "8400",
      "總金額": "34400",
      "已收": "5600",
      "未收": "28800",
      "訂單來源": "手動訂單",
      "顧客來源": "app",
      "官網金流": "---",
      "付款狀態": "待結清"
    })
  ];
  for (let i = 2; i <= 21; i += 1) {
    const seq = String(i).padStart(2, "0");
    rows.push(
      bookingXlsxRow({
        "訂單編號": `OBE5365010002607${seq}01`,
        "訂購時間": `2026-06-17 10:${seq}:00`,
        "入住日期": "2026-07-10",
        "退房日期": "2026-07-11",
        "姓": "測",
        "名": `試${seq}`,
        "客房類別": "範例一館-範例風格一 包棟 * 1",
        "訂單來源": "官網訂單",
        "顧客來源": "---"
      })
    );
  }
  return workbookBuffer(rows);
}

function workbookBuffer(rows: Record<string, unknown>[]): ArrayBuffer {
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(workbook, worksheet, "orders");
  const buffer = XLSX.write(workbook, { bookType: "xlsx", type: "buffer" }) as Buffer;
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function bookingXlsxRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "訂單編號": "OBE_SOURCE",
    "訂購時間": "2026-07-13 10:00:00",
    "入住日期": "2026-07-13",
    "退房日期": "2026-07-14",
    "姓": "測",
    "名": "試",
    "客房類別": "一館-測試房 * 1",
    "專案金額": "1000",
    "客房收入": "1000",
    "館內消費": "0",
    "代售商品": "0",
    "額外項目": "0",
    "其他": "0",
    "加購項目": "0",
    "折扣金額": "0",
    "總金額": "1000",
    "已收": "1000",
    "未收": "0",
    "退款": "0",
    "自主取消手續費": "0",
    "奧丁丁體驗費用": "0",
    "OTA 訂單編號": "---",
    "官網金流": "---",
    "付款狀態": "已結清",
    ...overrides
  };
}

describe("OwlTing booking import", () => {
  it("parses the synthetic xlsx export and normalizes the first row", () => {
    const bookings = parseBookingsXlsx(loadFixture());

    expect(bookings).toHaveLength(21);
    expect(bookings[0]).toMatchObject({
      order_no: "OBE53650100026061602",
      ordered_at: "2026-06-16 14:28:47",
      checkin_date: "2026-07-01",
      checkout_date: "2026-07-03",
      customer_last_name: "王",
      customer_first_name: "小明",
      room_type_raw: "範例三館-範例風格三 大棟 * 2",
      building: "範例三館",
      project_amount: 28000,
      room_revenue: -2000,
      venue_consumption: 8400,
      total_amount: 34400,
      amount_received: 5600,
      amount_unpaid: 28800,
      booking_source: "手動訂單",
      source: "手動訂單",
      customer_source: "app",
      payment_method: "---",
      payment_status: "待結清"
    });
  });

  it("maps optional source columns and tolerates older xlsx exports without them", () => {
    const withSourceColumns = parseBookingsXlsx(
      workbookBuffer([
        bookingXlsxRow({
          "訂單編號": "OBE_SOURCE_1",
          "訂單來源": "官網訂單",
          "顧客來源": "---"
        })
      ])
    );
    const withoutSourceColumns = parseBookingsXlsx(
      workbookBuffer([
        bookingXlsxRow({
          "訂單編號": "OBE_SOURCE_2"
        })
      ])
    );

    expect(withSourceColumns[0]).toMatchObject({
      order_no: "OBE_SOURCE_1",
      booking_source: "官網訂單",
      source: "官網訂單",
      customer_source: null
    });
    expect(withoutSourceColumns[0]).toMatchObject({
      order_no: "OBE_SOURCE_2",
      booking_source: null,
      source: null,
      customer_source: null
    });
  });

  it("upserts by order number while preserving created_at and updating imported_at", async () => {
    const bookings = parseBookingsXlsx(loadFixture());
    const store = new InMemoryBookingStore();

    const firstResult = await importBookingsToStore(store, bookings, "2026-07-06T01:00:00.000Z");
    const secondResult = await importBookingsToStore(store, bookings, "2026-07-06T02:00:00.000Z");
    const firstOrder = store.rows.get("OBE53650100026061602");

    expect(firstResult).toEqual({ ok: true, imported: 21, updated: 0, total: 21 });
    expect(secondResult).toEqual({ ok: true, imported: 0, updated: 21, total: 21 });
    expect(store.rows.size).toBe(21);
    expect(firstOrder?.created_at).toBe("2026-07-06T01:00:00.000Z");
    expect(firstOrder?.imported_at).toBe("2026-07-06T02:00:00.000Z");
  });

  it("rejects admin endpoints without a valid X-Admin-Token", async () => {
    const missingTokenResponse = await app.request(
      "/admin/bookings",
      {
        method: "GET"
      },
      {
        ADMIN_API_TOKEN: "unit-test-token"
      }
    );
    const wrongTokenResponse = await app.request(
      "/admin/import-bookings",
      {
        method: "POST",
        headers: {
          "x-admin-token": "wrong-token",
          "content-type": "application/octet-stream"
        },
        body: loadFixture()
      },
      {
        ADMIN_API_TOKEN: "unit-test-token"
      }
    );

    expect(missingTokenResponse.status).toBe(401);
    expect(wrongTokenResponse.status).toBe(401);
  });

  it("accepts the dedicated Odin token only on the import endpoint", async () => {
    const importResponse = await app.request(
      "/admin/import-bookings",
      {
        method: "POST",
        headers: {
          "x-admin-token": "odin-service-token",
          "content-type": "application/octet-stream"
        },
        body: loadFixture()
      },
      {
        ADMIN_API_TOKEN: "admin-token",
        ODIN_IMPORT_TOKEN: "odin-service-token"
      }
    );
    const unrelatedAdminResponse = await app.request(
      "/admin/bookings",
      {
        method: "GET",
        headers: {
          "x-admin-token": "odin-service-token"
        }
      },
      {
        ADMIN_API_TOKEN: "admin-token",
        ODIN_IMPORT_TOKEN: "odin-service-token"
      }
    );

    expect(importResponse.status).toBe(500);
    await expect(importResponse.json()).resolves.toEqual({ ok: false, error: "database_not_configured" });
    expect(unrelatedAdminResponse.status).toBe(401);
  });

  it("keeps the existing admin token valid on import and unrelated admin endpoints", async () => {
    const importResponse = await app.request(
      "/admin/import-bookings",
      {
        method: "POST",
        headers: {
          "x-admin-token": "admin-token",
          "content-type": "application/octet-stream"
        },
        body: loadFixture()
      },
      {
        ADMIN_API_TOKEN: "admin-token",
        ODIN_IMPORT_TOKEN: "odin-service-token"
      }
    );
    const unrelatedAdminResponse = await app.request(
      "/admin/bookings",
      {
        method: "GET",
        headers: {
          "x-admin-token": "admin-token"
        }
      },
      {
        ADMIN_API_TOKEN: "admin-token",
        ODIN_IMPORT_TOKEN: "odin-service-token"
      }
    );

    expect(importResponse.status).toBe(500);
    expect(unrelatedAdminResponse.status).toBe(500);
  });
});
