import { describe, expect, it } from "vitest";
import { guardThereReply, parseThereReplyPriority } from "../src/there";

describe("there shared guardrails", () => {
  it("guards replies correctly", () => {
    expect(guardThereReply("退房是隔日上午 11:00 以前。")).toEqual({ ok: true });
    expect(guardThereReply("密碼是 5678 喔")).toMatchObject({ ok: false, reason: "password_pattern" });
    expect(guardThereReply("大門密碼輸入 2468# 即可進入")).toMatchObject({ ok: false, reason: "door_code_pattern" });
    expect(guardThereReply("a".repeat(1501))).toMatchObject({ ok: false, reason: "too_long" });
  });

  it("normalizes the reply priority list", () => {
    expect(parseThereReplyPriority(" Uone, , Utwo ")).toEqual(["Uone", "Utwo"]);
    expect(parseThereReplyPriority("Uone,Uone,Utwo")).toEqual(["Uone", "Utwo"]);
    expect(parseThereReplyPriority(null)).toEqual([]);
  });
});
