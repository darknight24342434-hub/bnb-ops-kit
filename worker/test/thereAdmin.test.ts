import { describe, expect, it } from "vitest";
import { app } from "../src/index";

const adminToken = "unit-test-admin-token";
const viewerToken = "unit-test-viewer-token";

function makeSettingsDb(initial: Record<string, string> = {}) {
  const settings = new Map(Object.entries(initial));
  return {
    _settings: settings,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (/SELECT value FROM app_settings WHERE key = \?/.test(sql)) {
                const value = settings.get(String(args[0]));
                return value === undefined ? null : { value };
              }
              return null;
            },
            async run() {
              if (/INSERT INTO app_settings/.test(sql)) {
                settings.set(String(args[0]), String(args[1]));
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async all() {
              return { results: [] };
            }
          };
        }
      };
    }
  };
}

function env(db: unknown): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    VIEWER_API_TOKEN: viewerToken,
    DB: db
  };
}

async function adminRequest(db: unknown, path: string, init: RequestInit = {}) {
  return app.request(
    path,
    {
      ...init,
      headers: {
        "x-admin-token": adminToken,
        ...(init.headers ?? {})
      }
    },
    env(db)
  );
}

describe("there admin reply-state endpoints", () => {
  it("reports paused by default when the setting key is absent", async () => {
    const response = await adminRequest(makeSettingsDb(), "/admin/there/reply-state");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      key: "there_auto_reply_paused",
      value: "1",
      paused: true,
      allowlist: "",
      direct_reply_allowlist: ""
    });
  });

  it("pause and resume update the reply-state flag", async () => {
    const db = makeSettingsDb({ there_auto_reply_paused: "0" });

    const pause = await adminRequest(db, "/admin/there/pause", { method: "POST" });
    expect(pause.status).toBe(200);
    expect(await pause.json()).toMatchObject({ ok: true, value: "1", paused: true });

    const pausedState = await adminRequest(db, "/admin/there/reply-state");
    expect(await pausedState.json()).toMatchObject({ value: "1", paused: true });

    const resume = await adminRequest(db, "/admin/there/resume", { method: "POST" });
    expect(resume.status).toBe(200);
    expect(await resume.json()).toMatchObject({ ok: true, value: "0", paused: false });

    const resumedState = await adminRequest(db, "/admin/there/reply-state");
    expect(await resumedState.json()).toMatchObject({ value: "0", paused: false });
  });

  it("sets the priority list and includes it in reply-state", async () => {
    const db = makeSettingsDb({ there_auto_reply_paused: "1" });

    const response = await adminRequest(db, "/admin/there/allowlist", {
      method: "POST",
      body: JSON.stringify({ userIds: " Uone, Utwo , " })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      key: "there_reply_priority",
      value: "Uone,Utwo",
      priority: "Uone,Utwo",
      allowlist: "Uone,Utwo"
    });

    const state = await adminRequest(db, "/admin/there/reply-state");
    expect(await state.json()).toMatchObject({ paused: true, priority: "Uone,Utwo", allowlist: "Uone,Utwo" });
  });

  it("clears the priority list with an empty string", async () => {
    const db = makeSettingsDb({ there_reply_allowlist: "Uone" });

    const response = await adminRequest(db, "/admin/there/allowlist", {
      method: "POST",
      body: JSON.stringify({ userIds: "" })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ value: "", priority: "", allowlist: "" });
  });

  it("stores a direct-reply allowlist independently from queue priority", async () => {
    const db = makeSettingsDb({ there_reply_priority: "Upriority" });

    const response = await adminRequest(db, "/admin/there/direct-reply-allowlist", {
      method: "POST",
      body: JSON.stringify({ userIds: " Udirect, Uother, Udirect " })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      key: "there_direct_reply_allowlist",
      value: "Udirect,Uother"
    });
    const state = await adminRequest(db, "/admin/there/reply-state");
    expect(await state.json()).toMatchObject({
      priority: "Upriority",
      direct_reply_allowlist: "Udirect,Uother"
    });
  });

  it("rejects bad tokens and viewer tokens", async () => {
    const db = makeSettingsDb();

    const badToken = await app.request(
      "/admin/there/pause",
      { method: "POST", headers: { "x-admin-token": "bad-token" } },
      env(db)
    );
    expect(badToken.status).toBe(401);

    const viewer = await app.request(
      "/admin/there/pause",
      { method: "POST", headers: { "x-admin-token": viewerToken } },
      env(db)
    );
    expect(viewer.status).toBe(401);

    const viewerAllowlist = await app.request(
      "/admin/there/allowlist",
      { method: "POST", headers: { "x-admin-token": viewerToken }, body: JSON.stringify({ userIds: "Uone" }) },
      env(db)
    );
    expect(viewerAllowlist.status).toBe(401);

    const viewerDirectAllowlist = await app.request(
      "/admin/there/direct-reply-allowlist",
      { method: "POST", headers: { "x-admin-token": viewerToken }, body: JSON.stringify({ userIds: "Uone" }) },
      env(db)
    );
    expect(viewerDirectAllowlist.status).toBe(401);
  });
});

