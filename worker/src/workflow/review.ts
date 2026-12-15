import type { Env } from '../config';
import { pilotUsers } from './pipeline';

export async function resolveWorkflowReview(env: Env, eventId: string, revision: number, reason: string): Promise<boolean> {
  if(!Number.isSafeInteger(revision)||revision<1||typeof reason!=='string'||!reason.trim()||reason.length>500)return false;
  if (env.LINE_WORKFLOW_ENABLED!=='1'||env.LOCAL_PRIMARY_MODE==='1'||!env.DB)throw new Error('workflow_unavailable');
  const db=env.DB;
  const event=await db.prepare("SELECT conversation_id,status FROM workflow_inbound WHERE event_id=?").bind(eventId).first<{conversation_id:string;status:string}>();
  if(!event||event.status!=='needs_review'||!pilotUsers(env).has(event.conversation_id))return false;
  const token=crypto.randomUUID(), now=new Date().toISOString();
  try {
    const result=await db.batch([
      db.prepare(`INSERT INTO workflow_commits(event_id,valid) VALUES (?,CASE WHEN EXISTS(
        SELECT 1 FROM workflow_inbound i JOIN workflow_sessions s ON s.conversation_id=i.conversation_id
        WHERE i.event_id=? AND i.status='needs_review' AND s.revision=?)
        AND (SELECT lease_until FROM workflow_locks WHERE id='processor')<=? THEN 1 ELSE 0 END)`).bind(`review:${token}`,eventId,revision,Date.now()),
      db.prepare(`INSERT INTO workflow_review_audit(id,event_id,actor,reason,revision,created_at) VALUES (?,?,'admin',?,?,?)`).bind(token,eventId,reason,revision,now),
      db.prepare("UPDATE workflow_inbound SET status='processed',last_error='manually_resolved' WHERE event_id=?").bind(eventId),
      db.prepare("UPDATE workflow_sessions SET revision=revision+1,state_json=NULL WHERE conversation_id=?").bind(event.conversation_id),
      db.prepare("UPDATE workflow_outbox SET status='blocked',last_error='review_resolved' WHERE conversation_id=? AND status IN ('pending_review','ready','retry')").bind(event.conversation_id)
    ]);
    if(result.some(r=>!r.success))throw new Error('review_write_failed');
    return true;
  } catch(error) {
    const current=await db.prepare('SELECT revision FROM workflow_sessions WHERE conversation_id=?').bind(event.conversation_id).first<{revision:number}>();
    if(current?.revision!==revision)return false;
    throw error;
  }
}
