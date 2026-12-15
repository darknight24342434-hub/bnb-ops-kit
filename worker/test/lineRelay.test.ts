import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { handleLineRelay } from "../src/line/relay";

const relayUrl = "https://relay.example/relay/line/send";
const target = `U${"a".repeat(32)}`;

describe("stateless LINE relay", () => {
  it("preserves LINE accepted retry identifiers without forwarding unrelated headers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 409, headers: {
      "x-line-request-id": "request-2", "x-line-accepted-request-id": "request-1", "retry-after": "5", "x-private": "omit"
    } })));
    const response = await handleLineRelay(request("relay-secret"), env());
    expect(response.status).toBe(409);
    expect(response.headers.get("x-line-accepted-request-id")).toBe("request-1");
    expect(response.headers.get("x-line-request-id")).toBe("request-2");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.has("x-private")).toBe(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects a missing relay token without calling LINE", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await handleLineRelay(request("wrong"), env());
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards one validated push and keeps the retry key", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await handleLineRelay(request("relay-secret"), env());
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.line.me/v2/bot/message/push");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer line-access-token",
      "X-Line-Retry-Key": "11111111-1111-4111-8111-111111111111"
    });
  });

  it("returns authenticated bot identity without sending a message", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      userId: `U${"b".repeat(32)}`,
      displayName: "範例民宿"
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await handleLineRelay(request("relay-secret", { path: "/info" }), env());
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith("https://api.line.me/v2/bot/info", {
      headers: { Authorization: "Bearer line-access-token" }
    });
  });

  it("checks whether a LINE user is reachable without sending a message", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ userId: target }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await handleLineRelay(request("relay-secret", {
      path: "/profile",
      payload: { userId: target }
    }), env());
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(`https://api.line.me/v2/bot/profile/${target}`, {
      headers: { Authorization: "Bearer line-access-token" }
    });
  });

  it("rejects arbitrary destinations and unsupported message objects", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const bad = request("relay-secret", {
      path: "/push",
      payload: { to: "https://attacker.invalid", messages: [{ type: "image", originalContentUrl: "x" }] }
    });
    const response = await handleLineRelay(bad, env());
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function request(token: string, body: unknown = {
  path: "/push",
  payload: { to: target, messages: [{ type: "text", text: "test" }] },
  retryKey: "11111111-1111-4111-8111-111111111111"
}): Request {
  return new Request(relayUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Relay-Token": token },
    body: JSON.stringify(body)
  });
}

function env(): Env {
  return {
    LINE_RELAY_TOKEN: "relay-secret",
    LINE_CHANNEL_ACCESS_TOKEN: "line-access-token"
  };
}
