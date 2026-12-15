import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { createLineSignature } from "../src/line/verify";
import type { Env } from "../src/config";
import { WorkflowD1 } from "./workflowD1";

const user = `U${"c".repeat(32)}`;
const stores: WorkflowD1[] = [];
function setup(): { store: WorkflowD1; env: Env } {
  const store = new WorkflowD1(); stores.push(store);
  return { store, env: { DB: store.db, LINE_CHANNEL_SECRET: "test-secret", ADMIN_API_TOKEN: "test-admin",
    LINE_WORKFLOW_ENABLED: "1", LINE_WORKFLOW_TEST_USERS: user } };
}
function body() {
  return JSON.stringify({ events: [{ webhookEventId: "evt-route-1", timestamp: Date.now(), type: "message",
    replyToken: "not-for-storage", source: { type: "user", userId: user }, message: { type: "text", id: "m1", text: "訂房詢問" } }] });
}
async function webhook(env: Env, raw = body(), signature?: string) {
  return app.request("/line/webhook", { method: "POST", body: raw,
    headers: { "x-line-signature": signature ?? await createLineSignature(raw, "test-secret") } }, env);
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe("workflow pilot routes", () => {
  it("ACKs only after persistence and never routes a pilot event into legacy AI", async () => {
    const { store, env } = setup();
    const response = await webhook(env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workflowCaptured: 1, result: { received: 0 } });
    const row = store.sqlite.prepare("SELECT * FROM workflow_inbound").get();
    expect(row?.status).toBe("pending");
    expect(JSON.stringify(row)).not.toContain("not-for-storage");
  });
  it("rejects tampered signatures before database mutation", async () => {
    const { store, env } = setup();
    expect((await webhook(env, body(), "bad")).status).toBe(401);
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM workflow_inbound").get()?.n).toBe(0);
  });
  it("returns 503 on storage failure instead of success", async () => {
    const { store, env } = setup(); store.sqlite.exec("DROP TABLE workflow_inbound");
    expect((await webhook(env)).status).toBe(503);
  });
  it("rejects malformed signed event bodies", async () => {
    const { env } = setup();
    expect((await webhook(env, '{"events":null}')).status).toBe(400);
  });
  it("keeps pilot cloud writes disabled even when the switch is accidentally set", async () => {
    const { store, env } = setup(); env.LOCAL_PRIMARY_MODE = "1";
    expect((await webhook(env)).status).toBe(503);
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM workflow_inbound").get()?.n).toBe(0);
  });
  it("requires admin credentials and drains without automatically sending", async () => {
    const { store, env } = setup(); await webhook(env);
    expect((await app.request("/admin/line-workflow/status", {}, env)).status).toBe(401);
    const response = await app.request("/admin/line-workflow/process", {
      method: "POST", headers: { "x-admin-token": "test-admin" }
    }, env);
    expect(response.status).toBe(200);
    expect(store.sqlite.prepare("SELECT status FROM workflow_outbox").get()?.status).toBe("pending_review");
    const status = await app.request("/admin/line-workflow/status", { headers: { "x-admin-token": "test-admin" } }, env);
    expect(status.status).toBe(200);
    expect(status.headers.get("cache-control")).toBe("no-store");
  });
  it('protects review resolution and requires revision plus reason',async()=>{
    const {env}=setup();
    expect((await app.request('/admin/line-workflow/inbox/test/resolve',{method:'POST'},env)).status).toBe(401);
    expect((await app.request('/admin/line-workflow/inbox/test/resolve',{method:'POST',headers:{'x-admin-token':'test-admin','content-type':'application/json'},body:'{}'},env)).status).toBe(400);
  });
});
