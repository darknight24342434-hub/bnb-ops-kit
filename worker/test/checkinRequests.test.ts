import { describe, expect, it } from "vitest";
import { buildCheckinRequestMessage, parseItems } from "../src/checkinRequests";

describe("check-in request checklist", () => {
  it("normalizes duplicated request items", () => {
    expect(parseItems('["兒童椅","澡盆","兒童椅"]')).toEqual(["兒童椅", "澡盆"]);
  });

  it("builds a housekeeping reminder with booking evidence", () => {
    const message = buildCheckinRequestMessage({
      id: "request-1", line_user_id: "U1", source_message_id: "m1",
      source_text: "可以準備兒童椅跟澡盆嗎", items_json: '["兒童椅","澡盆"]',
      extracted_by: "keyword_v1", order_no: "OBE123", status: "confirmed",
      confirmed_by: "console", confirmed_at: "2026-08-27T00:00:00Z", sent_at: null,
      created_at: "2026-08-27T00:00:00Z", updated_at: "2026-08-27T00:00:00Z",
      customer_last_name: "林", customer_first_name: "小姐", customer_phone: "0912",
      checkin_date: "2026-09-01", checkout_date: "2026-09-02", building: "範例三館",
      room_type_raw: "四人房"
    });
    expect(message).toContain("【入住需求提醒】");
    expect(message).toContain("需求：兒童椅、澡盆");
    expect(message).toContain("訂單：OBE123");
    expect(message).toContain("客人原話：可以準備兒童椅跟澡盆嗎");
  });
});
