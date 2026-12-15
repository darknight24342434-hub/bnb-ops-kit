import type { Env } from "../config";
import type { LineEvent, LineWebhookBody } from "../line/router";
import { push, textMessage } from "../line/client";
import { advanceBooking, type BookingState } from "./bookingFlow";

type Inbound = { event_id: string; conversation_id: string; event_at: number; payload: string; attempts: number };
type Session = { state_json: string | null; revision: number; last_event_at: number };
type Outbox = {
  id: string; event_id: string; conversation_id: string; revision: number; text: string;
  retry_key: string; status: string; attempts: number; first_attempt_at: number | null;
  expires_at: number; created_at: number;
};
export class WorkflowInputError extends Error {}

export function pilotUsers(env: Env): Set<string> {
  const ids = (env.LINE_WORKFLOW_TEST_USERS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (!ids.length || ids.some(id => !/^U[0-9a-f]{32}$/i.test(id))) {
    throw new Error("workflow_test_users_required");
  }
  return new Set(ids);
}

function database(env: Env): D1Database {
  if (env.LINE_WORKFLOW_ENABLED !== "1" || env.LOCAL_PRIMARY_MODE === "1" || !env.DB) {
    throw new Error("workflow_not_available_on_this_runtime");
  }
  pilotUsers(env);
  return env.DB;
}

/** Signed webhook only. Store minimal events, never reply tokens or credentials. */
export async function captureWorkflow(env: Env, body: LineWebhookBody): Promise<{ captured: number; legacy: LineWebhookBody }> {
  const db = database(env), users = pilotUsers(env);
  if (!body || !Array.isArray(body.events) || body.events.length > 100) throw new WorkflowInputError("invalid_events");
  const statements: D1PreparedStatement[] = [], legacy: LineEvent[] = [];
  for (const event of body.events) {
    if (!event || typeof event !== "object") throw new WorkflowInputError("invalid_event");
    if (event.source?.type !== "user" || !users.has(event.source.userId ?? "")) {
      legacy.push(event); continue;
    }
    if (!event.webhookEventId || !/^[a-zA-Z0-9_-]{1,128}$/.test(event.webhookEventId) ||
        !Number.isSafeInteger(event.timestamp) || event.timestamp! < 0 || event.timestamp! > Date.now() + 300000) {
      throw new WorkflowInputError("invalid_event_identity");
    }
    let input: string | null = null;
    if (event.type === "message" && event.message?.type === "text" && "text" in event.message) input = event.message.text;
    if (event.type === "postback") input = event.postback?.data ?? null;
    if (input !== null && (typeof input !== "string" || input.length > 5000)) throw new WorkflowInputError("invalid_input");
    const payload = JSON.stringify({ type: event.type, input });
    statements.push(db.prepare(`INSERT INTO workflow_inbound
      (event_id,conversation_id,event_at,payload,received_at) VALUES (?,?,?,?,?)
      ON CONFLICT(event_id) DO NOTHING`).bind(event.webhookEventId, event.source.userId!, event.timestamp!, payload, Date.now()));
  }
  // D1 batch is transactional: no partial ACK when one write fails.
  const results = statements.length ? await db.batch(statements) : [];
  if (results.some(r => !r.success)) throw new Error("workflow_capture_failed");
  return { captured: results.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0), legacy: { ...body, events: legacy } };
}

function taipeiToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  return ["year", "month", "day"].map(k => parts.find(p => p.type === k)!.value).join("-");
}

/** One bounded local drain. No network calls and no AI in this transaction path. */
export async function processWorkflow(env: Env): Promise<{ processed: number; review: number; busy: boolean }> {
  const db = database(env), users = pilotUsers(env), token = crypto.randomUUID();
  const claim = await db.prepare("UPDATE workflow_locks SET token=?,lease_until=? WHERE id='processor' AND lease_until<=?")
    .bind(token, Date.now() + 60000, Date.now()).run();
  if (claim.meta.changes !== 1) return { processed: 0, review: 0, busy: true };
  let processed = 0, review = 0;
  try {
    const rows = await db.prepare("SELECT * FROM workflow_inbound WHERE status='pending' ORDER BY event_at,received_at,rowid LIMIT 20").all<Inbound>();
    for (const row of rows.results) {
      try {
        const session = await db.prepare("SELECT * FROM workflow_sessions WHERE conversation_id=?").bind(row.conversation_id).first<Session>();
        const authority = await db.prepare("SELECT status FROM conversation_reply_states WHERE conversation_id=?").bind(row.conversation_id).first<{status:string}>();
        const data = JSON.parse(row.payload) as { type: string; input: string | null };
        const stale = !!session && row.event_at < session.last_event_at;
        const held = !!authority && authority.status !== "auto";
        const allowed = users.has(row.conversation_id);
        const next = allowed && !stale && !held && data.input !== null && data.input !== "找管家"
          ? advanceBooking(session?.state_json ? JSON.parse(session.state_json) as BookingState : null, data.input, taipeiToday()) : null;
        const revision = (session?.revision ?? 0) + 1;
        const reason = !allowed ? "test_user_removed" : stale ? "out_of_order" : held ? "owner_control" : "manual_attention_required";
        const statements = [db.prepare(`INSERT INTO workflow_commits(event_id,valid) VALUES (?,COALESCE(
          (SELECT 1 FROM workflow_locks WHERE id='processor' AND token=?),0))`).bind(row.event_id, token)];
        // Every event invalidates old drafts. Unknown input also ends the active
        // form, so a later message cannot accidentally confirm stale answers.
        statements.push(db.prepare(`INSERT INTO workflow_sessions(conversation_id,state_json,revision,last_event_at) VALUES (?,?,?,?)
          ON CONFLICT(conversation_id) DO UPDATE SET state_json=excluded.state_json,revision=excluded.revision,last_event_at=excluded.last_event_at`)
          .bind(row.conversation_id, next ? JSON.stringify(next.state) : null, revision, Math.max(row.event_at, session?.last_event_at ?? 0)));
        statements.push(db.prepare(`UPDATE workflow_outbox SET status='blocked',last_error='superseded'
          WHERE conversation_id=? AND status IN ('pending_review','ready','retry')`).bind(row.conversation_id));
        if (next) {
          const now = Date.now();
          statements.push(db.prepare(`INSERT INTO workflow_outbox
            (id,event_id,conversation_id,revision,text,retry_key,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
            .bind(crypto.randomUUID(), row.event_id, row.conversation_id, revision, next.reply, crypto.randomUUID(), now, now + 86400000));
          if (next.completed) {
            // Existing owner inquiry list remains the business record of truth.
            statements.push(db.prepare(`INSERT INTO draft_inquiries(id,line_user_id,text,matched_keyword,created_at,status)
              VALUES (?,?,?,?,?,'pending')`).bind(`workflow:${row.event_id}`, row.conversation_id,
                JSON.stringify(next.state), "固定訂房詢問", new Date(now).toISOString()));
          }
        }
        statements.push(db.prepare("UPDATE workflow_inbound SET status=?,last_error=? WHERE event_id=? AND status='pending'")
          .bind(next ? "processed" : "needs_review", next ? null : reason, row.event_id));
        const committed = await db.batch(statements);
        if (committed.some(r => !r.success)) throw new Error("workflow_commit_failed");
        if (next) processed++; else review++;
      } catch {
        // Keep failures visible; do not log guests' text or silently ACK work.
        await db.prepare(`UPDATE workflow_inbound SET attempts=attempts+1,last_error='processing_failed',
          status=CASE WHEN attempts>=4 THEN 'needs_review' ELSE 'pending' END
          WHERE event_id=? AND status='pending' AND EXISTS(SELECT 1 FROM workflow_locks WHERE token=?)`)
          .bind(row.event_id, token).run();
        // Do not advance later messages past a failed event.
        break;
      }
    }
    return { processed, review, busy: false };
  } finally {
    await db.prepare("UPDATE workflow_locks SET token=NULL,lease_until=0 WHERE id='processor' AND token=?").bind(token).run();
  }
}

const sendGuard = `EXISTS(SELECT 1 FROM workflow_sessions s WHERE s.conversation_id=workflow_outbox.conversation_id AND s.revision=workflow_outbox.revision)
  AND NOT EXISTS(SELECT 1 FROM workflow_inbound i WHERE i.conversation_id=workflow_outbox.conversation_id AND i.status IN ('pending','needs_review'))
  AND NOT EXISTS(SELECT 1 FROM conversation_reply_states c WHERE c.conversation_id=workflow_outbox.conversation_id AND c.status!='auto')
  AND EXISTS(SELECT 1 FROM app_settings WHERE key='there_auto_reply_paused' AND value='0')`;

export async function approveWorkflowReply(env: Env, id: string): Promise<boolean> {
  const db = database(env);
  const item = await db.prepare("SELECT conversation_id FROM workflow_outbox WHERE id=?").bind(id).first<{conversation_id:string}>();
  if (!item || !pilotUsers(env).has(item.conversation_id)) return false;
  const r = await db.prepare(`UPDATE workflow_outbox SET status='ready',approved_at=? WHERE id=?
    AND status='pending_review' AND expires_at>? AND ${sendGuard}`).bind(Date.now(), id, Date.now()).run();
  return r.meta.changes === 1;
}

/** Durable Push retries only; accepted means API accepted, never guest read. */
export async function sendWorkflowReplies(env: Env): Promise<{ accepted: number; blocked: number; attempted: number }> {
  const db = database(env), users = pilotUsers(env);
  const rows = await db.prepare(`SELECT * FROM workflow_outbox WHERE
    (status IN ('ready','retry') AND next_attempt_at<=?) OR (status='sending' AND lease_until<=?)
    ORDER BY created_at LIMIT 10`).bind(Date.now(), Date.now()).all<Outbox>();
  let accepted = 0, blocked = 0, attempted = 0;
  for (const item of rows.results) {
    const now = Date.now();
    // LINE retains retry keys for 24 h. Stop sooner instead of risking a new send.
    if (!users.has(item.conversation_id) || item.expires_at <= now ||
      (item.first_attempt_at !== null && now - item.first_attempt_at >= 23 * 3600000) || item.attempts >= 6) {
      await db.prepare(`UPDATE workflow_outbox SET status=?,last_error='retry_window_or_policy_limit'
        WHERE id=? AND (status IN ('ready','retry') OR (status='sending' AND lease_until<=?))`)
        .bind(item.attempts ? "uncertain" : "blocked", item.id, now).run(); blocked++; continue;
    }
    const token = crypto.randomUUID();
    const claim = await db.prepare(`UPDATE workflow_outbox SET status='sending',claim_token=?,lease_until=?,
      attempts=attempts+1,first_attempt_at=COALESCE(first_attempt_at,?) WHERE id=? AND approved_at IS NOT NULL
      AND ((status IN ('ready','retry') AND next_attempt_at<=?) OR (status='sending' AND lease_until<=?)) AND ${sendGuard}`)
      .bind(token, now + 60000, now, item.id, now, now).run();
    if (claim.meta.changes !== 1) {
      // Do not leave an old approval ready to fire when the owner later
      // releases control. Never overwrite another sender's active lease.
      await db.prepare(`UPDATE workflow_outbox SET status=CASE WHEN attempts>0 THEN 'uncertain' ELSE 'blocked' END,
        last_error='send_gate_changed' WHERE id=? AND
        (status IN ('ready','retry') OR (status='sending' AND lease_until<=?)) AND NOT (${sendGuard})`)
        .bind(item.id, now).run();
      blocked++; continue;
    }
    // Recheck immediately before the network boundary. In-flight HTTP requests
    // cannot be recalled; takeover blocks all subsequent requests.
    const fresh = await db.prepare(`SELECT id FROM workflow_outbox WHERE id=? AND claim_token=? AND ${sendGuard}`)
      .bind(item.id, token).first();
    if (!fresh) {
      await db.prepare("UPDATE workflow_outbox SET status='blocked',last_error='preflight_changed' WHERE id=? AND claim_token=?")
        .bind(item.id, token).run(); blocked++; continue;
    }
    attempted++;
    let status = "retry", error: string | null = "network_error", requestId: string | null = null;
    let delay = Math.min(300000, 1000 * 2 ** item.attempts);
    try {
      const response = await push(env, item.conversation_id, [textMessage(item.text)], {
        retryKey: item.retry_key, signal: AbortSignal.timeout(15000)
      });
      requestId = response.headers.get("x-line-accepted-request-id") || response.headers.get("x-line-request-id");
      if (response.ok || (response.status === 409 && response.headers.has("x-line-accepted-request-id"))) {
        status = "accepted"; error = null;
      } else if (response.status === 423) {
        status = "blocked"; error = "global_pause";
      } else {
        status = response.status === 429 || response.status >= 500 ? "retry" : "failed";
        error = `line_http_${response.status}`;
        const retryAfter = Number(response.headers.get("retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter > 0) delay = Math.max(delay, Math.min(retryAfter * 1000, 3600000));
      }
      await response.body?.cancel();
    } catch { /* Persist uncertain network outcome with the same retry key. */ }
    // Intentionally outside network catch: a DB failure must leave the sending
    // lease intact, so recovery reuses the exact key and payload.
    await db.prepare(`UPDATE workflow_outbox SET status=?,last_error=?,request_id=?,next_attempt_at=?,lease_until=0
      WHERE id=? AND claim_token=? AND status='sending'`).bind(status, error, requestId, Date.now() + delay, item.id, token).run();
    if (status === "accepted") accepted++;
  }
  return { accepted, blocked, attempted };
}

export async function workflowStatus(env: Env): Promise<unknown> {
  const db = database(env);
  const [inbox, outbox] = await Promise.all([
    db.prepare("SELECT i.event_id,i.conversation_id,i.payload,i.status,i.attempts,i.last_error,i.received_at,s.revision FROM workflow_inbound i LEFT JOIN workflow_sessions s ON s.conversation_id=i.conversation_id ORDER BY i.received_at DESC LIMIT 100").all(),
    db.prepare("SELECT id,event_id,conversation_id,text,status,attempts,last_error,request_id FROM workflow_outbox ORDER BY created_at DESC LIMIT 100").all()
  ]);
  return { inbox: inbox.results, outbox: outbox.results };
}
