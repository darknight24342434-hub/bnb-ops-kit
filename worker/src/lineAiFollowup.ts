import { unverifiedLineAiReplySql } from "./lineReplyResolution.mjs";

export interface LineAiReplyEvidence { id: string; text: string; at: string }

export async function listLineAiRepliesAfter(db: D1Database, sourceId: string): Promise<LineAiReplyEvidence[]> {
  const result = await db.prepare(
    `SELECT newer.id, COALESCE(newer.text, '') AS text, newer.msg_time AS at
       FROM console_shadow_messages AS original
       JOIN console_shadow_messages AS newer
         ON newer.chat_id=original.chat_id AND newer.msg_time>original.msg_time
      WHERE original.id=? AND ${unverifiedLineAiReplySql("newer")}
        AND NOT EXISTS (
          SELECT 1 FROM console_shadow_messages AS guest
           WHERE guest.chat_id=original.chat_id AND guest.direction='guest'
             AND guest.msg_time>original.msg_time AND guest.msg_time<newer.msg_time
        )
      ORDER BY newer.msg_time ASC, newer.id ASC LIMIT 20`
  ).bind(sourceId).all<LineAiReplyEvidence>();
  return result.results ?? [];
}
