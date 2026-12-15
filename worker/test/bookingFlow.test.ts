import { describe, expect, it } from "vitest";
import { advanceBooking, type BookingState } from "../src/workflow/bookingFlow";

const today = "2026-10-02";

function advance(state: BookingState | null, input: string) {
  return advanceBooking(state, input, today);
}

describe("booking inquiry flow", () => {
  it("starts from the guest menu label, bounds notes and revalidates a resumed date", () => {
    expect(advance(null, "訂房詢問")?.state.step).toBe("dates");
    expect(advance({ step: "needs" }, "字".repeat(501))?.state.step).toBe("needs");
    expect(advance({ step: "confirm", checkin: "2026-10-01", checkout: "2026-10-05" }, "確認送出"))
      .toMatchObject({ state: { step: "dates" }, completed: false });
    expect(advance({ step: "dates" }, "取消詢問")?.state.step).toBe("cancelled");
  });
  it("records a package inquiry through confirmation without claiming availability", () => {
    let state = advance(null, "booking:start")!.state;
    expect(state).toEqual({ step: "dates" });
    state = advance(state, "2026-10-10 2026-10-12")!.state;
    expect(state.step).toBe("people");
    state = advance(state, "成人 2，兒童 2；兒童年齡：0、17")!.state;
    expect(state).toMatchObject({ step: "needs", adults: 2, children: 2, childAges: [0, 17] });
    state = advance(state, "需要嬰兒床")!.state;
    expect(state.step).toBe("confirm");
    expect(advance(state, "確認") ).toMatchObject({
      state: { step: "done" },
      completed: true,
      reply: "已收到訂房詢問，房況與報價待確認，尚未成立訂單。"
    });
    expect(advance({ step: "done" }, "確認")).toBeNull();
  });

  it("rejects invalid, past, reversed, and non-leap dates while accepting leap day", () => {
    const dates: BookingState = { step: "dates" };
    for (const input of [
      "2026-02-29 2026-03-01",
      "2026-10-01 2026-10-03",
      "2026-10-12 2026-10-10",
      "明天入住，後天退房"
    ]) {
      expect(advance(dates, input)?.state).toEqual(dates);
    }
    expect(advance(dates, "2028-02-29 2028-03-01")?.state.step).toBe("people");
  });

  it("validates adult count, abuse caps, and exact child ages", () => {
    const people: BookingState = { step: "people", checkin: "2026-10-10", checkout: "2026-10-12" };
    for (const input of [
      "成人 0，兒童 0；兒童年齡：無",
      "成人 100，兒童 0；兒童年齡：無",
      "成人 2，兒童 2；兒童年齡：5",
      "成人 2，兒童 1；兒童年齡：18",
      "成人 2，兒童 0；兒童年齡：5"
    ]) {
      expect(advance(people, input)?.state).toEqual(people);
    }
    expect(advance(people, "成人 2，兒童 0；兒童年齡：無")?.state).toMatchObject({ step: "needs", childAges: [] });
  });

  it("restarts cleanly and clears downstream fields when modifying dates or people", () => {
    const old: BookingState = { step: "confirm", checkin: "2026-10-10", checkout: "2026-10-12", adults: 2, children: 1, childAges: [5], needs: "接送" };
    expect(advance(old, "booking:start")?.state).toEqual({ step: "dates" });
    expect(advance(old, "修改日期")?.state).toEqual({ step: "dates" });
    expect(advance(old, "修改人數")?.state).toMatchObject({ step: "people", adults: undefined, children: undefined, childAges: undefined, needs: undefined });
    expect(advance(old, "修改需求")?.state).toMatchObject({ step: "needs", needs: undefined });
  });

  it("does not advance on out-of-order text and only confirms once", () => {
    const people: BookingState = { step: "people" };
    expect(advance(people, "確認")?.state).toEqual(people);
    const confirm: BookingState = { step: "confirm", checkin: "2026-10-10", checkout: "2026-10-12", adults: 2, children: 0, childAges: [], needs: "" };
    expect(advance(confirm, "嗯")?.completed).toBe(false);
    expect(advance(confirm, "送出")?.completed).toBe(true);
  });
});
