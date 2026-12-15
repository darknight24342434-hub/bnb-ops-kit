import { describe, expect, it } from "vitest";
import { createLineSignature, verifyLineSignature } from "../src/line/verify";

describe("LINE signature verification", () => {
  it("accepts a valid HMAC-SHA256 signature", async () => {
    const body = JSON.stringify({ events: [] });
    const secret = "unit-test-channel-secret";
    const signature = await createLineSignature(body, secret);

    await expect(verifyLineSignature(body, secret, signature)).resolves.toBe(true);
  });

  it("rejects a tampered body", async () => {
    const body = JSON.stringify({ events: [] });
    const secret = "unit-test-channel-secret";
    const signature = await createLineSignature(body, secret);

    await expect(verifyLineSignature(JSON.stringify({ events: [{ type: "message" }] }), secret, signature)).resolves.toBe(false);
  });

  it("rejects a missing signature", async () => {
    await expect(verifyLineSignature("{}", "unit-test-channel-secret", null)).resolves.toBe(false);
  });
});
