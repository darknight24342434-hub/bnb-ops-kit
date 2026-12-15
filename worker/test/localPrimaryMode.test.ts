import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import type { Env } from "../src/config";

describe("local-node local-primary cloud guard", () => {
  const env: Env = { LOCAL_PRIMARY_MODE: "1" };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("blocks cloud state mutations before route-specific authorization", async () => {
    const response = await app.request(
      "/admin/reply-review/anything/approve",
      { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } },
      env
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "pc2_local_primary_read_only" });
  });

  it("keeps the stateless LINE relay path reachable", async () => {
    const response = await app.request(
      "/relay/line/send",
      { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } },
      env
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "relay_not_configured" });
  });

  it("keeps cloud reads available for rollback inspection", async () => {
    const response = await app.request("/health", {}, env);
    expect(response.status).toBe(200);
  });

  it("proxies the stable cloud URL to the protected local-node origin", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://random-name.trycloudflare.com/health?probe=1");
      expect(new Headers(init?.headers).get("x-local-origin-token")).toBe("origin-secret");
      return new Response(JSON.stringify({ ok: true, service: "local" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await app.request(
      "/health?probe=1",
      {},
      { LOCAL_PRIMARY_MODE: "1", LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com", LOCAL_ORIGIN_TOKEN: "origin-secret" }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-bnb-origin")).toBe("local");
  });

  it("replaces a quick-tunnel HTML 502 page with a small JSON outage response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<!doctype html><title>502 Bad gateway</title>", {
          status: 502,
          headers: { "Content-Type": "text/html; charset=UTF-8" }
        })
      )
    );

    const response = await app.request(
      "/admin/console-summary",
      { headers: { "x-admin-token": "owner-passcode" } },
      {
        LOCAL_PRIMARY_MODE: "1",
        LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com",
        LOCAL_ORIGIN_TOKEN: "origin-secret",
        ADMIN_API_TOKEN: "owner-passcode"
      }
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-bnb-origin")).toBe("local");
    await expect(response.json()).resolves.toEqual({ ok: false, error: "local_origin_unavailable" });
  });

  it("answers 503 when local-node does not send response headers before the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          })
      )
    );
    const started = Date.now();
    const response = await app.request(
      "/admin/console-summary",
      {},
      {
        LOCAL_PRIMARY_MODE: "1",
        LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com",
        LOCAL_ORIGIN_TOKEN: "origin-secret",
        LOCAL_ORIGIN_TIMEOUT_MS: "1000"
      }
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    await expect(response.json()).resolves.toEqual({ ok: false, error: "local_origin_unavailable" });
  });

  it("shows browsers a short maintenance page instead of JSON when local-node is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    const response = await app.request(
      "/console",
      { headers: { Accept: "text/html,application/xhtml+xml" } },
      { LOCAL_PRIMARY_MODE: "1", LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com", LOCAL_ORIGIN_TOKEN: "origin-secret" }
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    expect(body).toContain("系統暫時無法連線");
    expect(body).toContain("LINE 聯絡管家");
  });

  it("keeps JSON outage answers for writes even when the caller accepts HTML", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    const response = await app.request(
      "/admin/reply-review/x/approve",
      { method: "POST", body: "{}", headers: { Accept: "text/html", "Content-Type": "application/json" } },
      { LOCAL_PRIMARY_MODE: "1", LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com", LOCAL_ORIGIN_TOKEN: "origin-secret" }
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("passes an abort signal to the origin fetch", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await app.request("/health", {}, { LOCAL_PRIMARY_MODE: "1", LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com", LOCAL_ORIGIN_TOKEN: "origin-secret" });
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps the original cloud owner passcode valid after proxying to local-node", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-local-origin-token")).toBe("origin-secret");
      expect(headers.get("x-admin-token")).toBe("origin-secret");
      return new Response(JSON.stringify({ ok: true, role: "admin" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await app.request(
      "/admin/console-summary",
      { headers: { "x-admin-token": "original-owner-passcode" } },
      {
        LOCAL_PRIMARY_MODE: "1",
        LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com",
        LOCAL_ORIGIN_TOKEN: "origin-secret",
        ADMIN_API_TOKEN: "original-owner-passcode"
      }
    );
    expect(response.status).toBe(200);
  });

  it("preserves viewer-only access without upgrading it to owner access", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("x-admin-token")).toBe("origin-secret.viewer");
      return new Response(JSON.stringify({ ok: true, role: "viewer" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await app.request(
      "/admin/console-summary",
      { headers: { "x-admin-token": "original-viewer-passcode" } },
      {
        LOCAL_PRIMARY_MODE: "1",
        LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com",
        LOCAL_ORIGIN_TOKEN: "origin-secret",
        ADMIN_API_TOKEN: "original-owner-passcode",
        VIEWER_API_TOKEN: "original-viewer-passcode"
      }
    );
    expect(response.status).toBe(200);
  });

  it("does not translate an invalid passcode", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("x-admin-token")).toBe("wrong-passcode");
      return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await app.request(
      "/admin/console-summary",
      { headers: { "x-admin-token": "wrong-passcode" } },
      {
        LOCAL_PRIMARY_MODE: "1",
        LOCAL_ORIGIN_URL: "https://random-name.trycloudflare.com",
        LOCAL_ORIGIN_TOKEN: "origin-secret",
        ADMIN_API_TOKEN: "original-owner-passcode"
      }
    );
    expect(response.status).toBe(401);
  });

  it("rejects direct public access to a tunnel origin without its shared token", async () => {
    const response = await app.request(
      "https://random-name.trycloudflare.com/health",
      {},
      { LOCAL_ORIGIN_TOKEN: "origin-secret" }
    );
    expect(response.status).toBe(401);
  });
});
