import { GuestError, validateBookingInquiry, type BookingInquiry } from './validation';

type Submission = { id: string; payload_json: string; payload_hash: string; created_at: string; status: string };
export function validSubmissionKey(key: string): boolean { return /^[a-zA-Z0-9_-]{16,128}$/.test(key); }
export function receipt(row: Submission) {
  return {id:row.id,status:row.status,createdAt:row.created_at,summary:JSON.parse(row.payload_json) as BookingInquiry,testMode:true};
}
export async function findSubmission(db: D1Database, actor: string, value: string, byKey = false) {
  return db.prepare(`SELECT s.*,d.status FROM guest_submissions s JOIN draft_inquiries d ON d.id=s.id
    WHERE s.actor_id=? AND s.${byKey ? 'idempotency_key' : 'id'}=?`).bind(actor,value).first<Submission>();
}
async function hash(text: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))), b=>b.toString(16).padStart(2,'0')).join('');
}
/** No network or model calls. Local pilot adapter supplies actor; never accept a form userId. */
export async function submitBookingInquiry(db: D1Database, actor: string, key: string, raw: unknown) {
  if (!actor || !validSubmissionKey(key)) throw new GuestError('invalid_submission_key',400);
  // Validate structure using a fixed lower date for replay lookup, then validate
  // against today's date only for genuinely new writes. Overnight retry stays safe.
  const normalized = validateBookingInquiry(raw,'1970-01-01');
  const payload = JSON.stringify(normalized), digest = await hash(payload);
  const replay = async () => {
    const old = await findSubmission(db,actor,key,true);
    if (!old) return null;
    if (old.payload_hash !== digest) throw new GuestError('idempotency_conflict',409);
    return receipt(old);
  };
  const old = await replay(); if (old) return old;
  validateBookingInquiry(raw);
  const session = await db.prepare('SELECT revision FROM workflow_sessions WHERE conversation_id=?').bind(actor).first<{revision:number}>();
  const revision = session?.revision ?? 0, id = crypto.randomUUID(), eventId = `guest:${id}`;
  const createdAt = new Date().toISOString(), now = Date.now();
  try {
    const result = await db.batch([
      db.prepare(`INSERT INTO workflow_commits(event_id,valid) VALUES (?,CASE WHEN
        COALESCE((SELECT revision FROM workflow_sessions WHERE conversation_id=?),0)=?
        AND (SELECT lease_until FROM workflow_locks WHERE id='processor')<=? THEN 1 ELSE 0 END)`).bind(eventId,actor,revision,now),
      db.prepare(`INSERT INTO draft_inquiries(id,line_user_id,text,matched_keyword,created_at,status) VALUES (?,?,?,?,?,'pending')`)
        .bind(id,actor,payload,'手機測試詢問',createdAt),
      db.prepare(`INSERT INTO guest_submissions(id,actor_id,idempotency_key,payload_hash,payload_json,created_at) VALUES (?,?,?,?,?,?)`)
        .bind(id,actor,key,digest,payload,createdAt),
      db.prepare(`INSERT INTO workflow_sessions(conversation_id,state_json,revision,last_event_at) VALUES (?,NULL,?,?)
        ON CONFLICT(conversation_id) DO UPDATE SET state_json=NULL,revision=excluded.revision,last_event_at=MAX(last_event_at,excluded.last_event_at)`)
        .bind(actor,revision+1,now),
      db.prepare(`UPDATE workflow_outbox SET status='blocked',last_error='superseded_by_guest_form' WHERE conversation_id=? AND status IN ('pending_review','ready','retry')`).bind(actor),
      db.prepare(`INSERT INTO workflow_inbound(event_id,conversation_id,event_at,payload,status,received_at) VALUES (?,?,?,?,'processed',?)`)
        .bind(eventId,actor,now,JSON.stringify({type:'guest_form',input:'手機測試詢問已保存'}),now),
      db.prepare(`INSERT INTO workflow_outbox(id,event_id,conversation_id,revision,text,retry_key,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(),eventId,actor,revision+1,'已收到訂房詢問，房況與報價待確認，尚未成立訂單。',crypto.randomUUID(),now,now+86400000)
    ]);
    if (result.some(r=>!r.success)) throw new Error('storage_failed');
  } catch (error) {
    // A competing identical request or a lost response returns the durable receipt.
    const committed = await replay(); if (committed) return committed;
    throw error;
  }
  const saved = await findSubmission(db,actor,id);
  if (!saved) throw new Error('receipt_missing');
  return receipt(saved);
}

export async function listGuestInquiries(db: D1Database) {
  const rows = await db.prepare(`SELECT s.*,d.status,
    (SELECT reason FROM guest_owner_audit a WHERE a.inquiry_id=s.id ORDER BY created_at DESC LIMIT 1) owner_note
    FROM guest_submissions s JOIN draft_inquiries d ON d.id=s.id ORDER BY s.created_at DESC LIMIT 100`).all<Submission & {owner_note:string|null}>();
  return rows.results.map(row=>({...receipt(row),ownerNote:row.owner_note}));
}
export async function handleGuestInquiry(db: D1Database, id: string, reason: string, actor: string) {
  if (!reason.trim() || reason.length > 500) throw new GuestError('reason_required',422);
  const auditId = crypto.randomUUID();
  const result = await db.batch([
    db.prepare(`INSERT INTO guest_owner_audit(id,inquiry_id,action,actor,reason,created_at)
      SELECT ?,d.id,'handled',?,?,? FROM draft_inquiries d JOIN guest_submissions s ON s.id=d.id WHERE d.id=? AND d.status='pending'`)
      .bind(auditId,actor,reason.trim(),new Date().toISOString(),id),
    db.prepare(`UPDATE draft_inquiries SET status='handled' WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM guest_owner_audit WHERE id=?)`).bind(id,auditId)
  ]);
  if (result.some(r=>!r.success)) throw new Error('owner_save_failed');
  return result[0].meta.changes === 1;
}
