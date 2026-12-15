import { describe, expect, it } from "vitest";
import { isLineRichMenuTrigger } from "../src/replyConstants";

describe("LINE rich-menu trigger guard", () => {
  it("matches configured trigger text after harmless typography normalization", () => {
    expect(isLineRichMenuTrigger(" 各館房型 ")).toBe(true);
    expect(isLineRichMenuTrigger("房型．餐飲介紹")).toBe(true);
    expect(isLineRichMenuTrigger("最新消費＆住房需知")).toBe(true);
  });

  it("does not suppress a guest question that merely contains similar words", () => {
    expect(isLineRichMenuTrigger("請問各館房型今天還有空房嗎？")).toBe(false);
    expect(isLineRichMenuTrigger("交通怎麼走？")).toBe(false);
  });
});
