import { describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { routeLineWebhook, type LineHandlerSet, type LineWebhookBody } from "../src/line/router";
import { createLineSignature } from "../src/line/verify";

const textEventBody: LineWebhookBody = {
  destination: "Udeadbeefdeadbeefdeadbeefdeadbeef",
  events: [
    {
      type: "message",
      replyToken: "reply-token",
      source: {
        type: "user",
        userId: "U0123456789"
      },
      timestamp: 1700000000000,
      message: {
        id: "444573844083572737",
        type: "text",
        text: "查詢訂房"
      }
    }
  ]
};

const imageEventBody: LineWebhookBody = {
  destination: "Udeadbeefdeadbeefdeadbeefdeadbeef",
  events: [
    {
      type: "message",
      replyToken: "reply-token",
      source: {
        type: "group",
        groupId: "C0123456789"
      },
      timestamp: 1700000000000,
      message: {
        id: "444573844083572738",
        type: "image",
        contentProvider: {
          type: "line"
        }
      }
    }
  ]
};

const stickerEventBody: LineWebhookBody = {
  destination: "Udeadbeefdeadbeefdeadbeefdeadbeef",
  events: [
    {
      type: "message",
      replyToken: "reply-token",
      source: { type: "user", userId: "U0123456789" },
      timestamp: 1700000000001,
      message: {
        id: "444573844083572739",
        type: "sticker",
        packageId: "446",
        stickerId: "1988",
        stickerResourceType: "STATIC",
        keywords: ["OK"],
        text: "OK"
      }
    }
  ]
};

describe("LINE webhook router", () => {
  it("routes text, image, and sticker message events to the matching handlers", async () => {
    const handlers: LineHandlerSet = {
      onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
      onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
      onSticker: vi.fn(async () => ({ handled: true as const, kind: "sticker" })),
      onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
    };

    const result = await routeLineWebhook(
      {
        events: [
          textEventBody.events![0],
          imageEventBody.events![0],
          stickerEventBody.events![0]
        ]
      },
      {},
      handlers
    );

    expect(handlers.onText).toHaveBeenCalledTimes(1);
    expect(handlers.onImage).toHaveBeenCalledTimes(1);
    expect(handlers.onSticker).toHaveBeenCalledTimes(1);
    expect(handlers.onPostback).not.toHaveBeenCalled();
    expect(result).toEqual({
      received: 3,
      handled: ["text", "image", "sticker"],
      ignored: []
    });
  });

  it("returns 401 for an invalid webhook signature", async () => {
    const response = await app.request(
      "/line/webhook",
      {
        method: "POST",
        headers: {
          "x-line-signature": "invalid",
          "content-type": "application/json"
        },
        body: JSON.stringify(textEventBody)
      },
      {
        LINE_CHANNEL_SECRET: "unit-test-channel-secret"
      }
    );

    expect(response.status).toBe(401);
  });

  it("returns 200 for a valid signed mock webhook event", async () => {
    const body = JSON.stringify(textEventBody);
    const secret = "unit-test-channel-secret";
    const signature = await createLineSignature(body, secret);
    const response = await app.request(
      "/line/webhook",
      {
        method: "POST",
        headers: {
          "x-line-signature": signature,
          "content-type": "application/json"
        },
        body
      },
      {
        LINE_CHANNEL_SECRET: secret
      }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: {
        received: 1,
        handled: ["text"]
      }
    });
  });
});
