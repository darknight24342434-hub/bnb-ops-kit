import { createRequire } from "node:module";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { Env } from "../src/config";
import { listBridgePendingItems, handleBridgeReply } from "../src/thereBridge";
import { reconcilePendingInboxFromShadow } from "../src/thereInbox";
import { approveReplyReviewItem, sendApprovedReplyReviewItem, insertReviewItem,
  reconcileReviewWorkItemHygiene, listReplyReviewItems, queueDirectReplyForLineOaBrowserFallback,
  claimLineOaBrowserFallbackReviewItem, failLineOaBrowserFallbackReviewItem } from "../src/replyAuthority";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

class Storage {
  sql = new DatabaseSync(":memory:");
  constructor() { for (const f of readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort()) this.sql.exec(readFileSync(`migrations/${f}`,"utf8")); }
  async batch(statements: {run:()=>Promise<unknown>}[]) { return Promise.all(statements.map(s=>s.run())); }
  prepare(query: string) {
    const stmt=this.sql.prepare(query); let params: SQLInputValue[]=[];
    return {bind(...p: SQLInputValue[]){params=p;return this;},
      async first(){return stmt.get(...params)??null;}, async all(){return {results:stmt.all(...params),success:true};},
      async run(){return {success:true,meta:{changes:Number(stmt.run(...params).changes)}};}};
  }
}

describe("native LINE AI follow-up across real SQLite lifecycle",()=>{
  let storage: Storage, db:D1Database, env:Env, originalTime:string;
  const addNative=()=>storage.sql.prepare(`INSERT INTO console_shadow_messages
    (id,chat_id,msg_time,direction,sender_class,biz_id,text,scanned_at)
    VALUES ('native','Ufixture',?,'oa','platform_auto','__LLM_RESPONSE','官網日期反灰不能判斷滿房',?)`)
    .run(new Date(Date.parse(originalTime)+1000).toISOString(),new Date().toISOString());
  beforeEach(()=>{
    storage=new Storage();db=storage as unknown as D1Database;env={DB:db,LINE_CHANNEL_ACCESS_TOKEN:'fixture'} as Env;
    const now=new Date().toISOString();originalTime=new Date(Date.now()-5000).toISOString();
    storage.sql.prepare("INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES ('there_auto_reply_paused','0',?)").run(now);
    storage.sql.prepare("INSERT INTO console_shadow_scans(run_at,ok) VALUES (?,1)").run(now);
    storage.sql.prepare(`INSERT INTO console_shadow_messages(id,chat_id,msg_time,direction,sender_class,text,scanned_at)
      VALUES ('source','Ufixture',?,'guest','guest','假日優惠券可以用嗎',?)`).run(originalTime,now);
    storage.sql.prepare(`INSERT INTO there_inbox(id,target,source_type,message_type,payload,status,attempts,received_at,updated_at)
      VALUES ('source','Ufixture','user','text','假日優惠券可以用嗎','pending',1,?,?)`).run(originalTime,now);
    vi.stubGlobal('fetch',vi.fn(async()=>new Response('{}',{status:200})));
  });
  afterEach(()=>{storage.sql.close();vi.unstubAllGlobals();});

  it('keeps the question through pull, bundle, draft submission, hygiene and owner send',async()=>{
    addNative();
    expect(await reconcilePendingInboxFromShadow(db)).toBe(0);
    const pending=await listBridgePendingItems(db);
    expect(pending).toHaveLength(1);
    expect(pending[0].unanswered_messages.map(x=>x.id)).toEqual(['source']);
    expect(pending[0].line_ai_replies).toMatchObject([{id:'native',text:'官網日期反灰不能判斷滿房'}]);
    const result=await handleBridgeReply(env,db,'source','假日優惠券的適用條件會請管家確認。\n\n— there');
    expect(result).toMatchObject({ok:true,sent:false,blocked:true});
    await reconcileReviewWorkItemHygiene(db);
    const reviews=await listReplyReviewItems(db);
    expect(reviews).toHaveLength(1);expect(reviews[0].draft_kind).toBe('there_bridge_reply');
    expect(reviews[0].line_ai_reply_text).toBe('官網日期反灰不能判斷滿房');
    expect(reviews[0].draft_text).not.toContain('— there');expect(fetch).not.toHaveBeenCalled();
    expect(await handleBridgeReply(env,db,'source','重複草稿')).toEqual({ok:false,error:'already_replied'});
    await approveReplyReviewItem(db,{id:reviews[0].id,actor:'owner'});
    await sendApprovedReplyReviewItem(env,db,reviews[0].id);
    expect(fetch).toHaveBeenCalledOnce();
    const body=JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.messages[0].text).toBe('假日優惠券的適用條件會請管家確認。');
  });

  it('requires owner review even for a direct-reply allowlisted chat',async()=>{
    addNative();storage.sql.prepare("INSERT INTO app_settings(key,value,updated_at) VALUES ('there_direct_reply_allowlist','Ufixture',?)").run(originalTime);
    const result=await handleBridgeReply(env,db,'source','會請管家確認優惠券條件。');
    expect(result).toMatchObject({ok:true,sent:false,blocked:true});
    expect(storage.sql.prepare('SELECT status,draft_kind,decision FROM reply_review_items').get()).toMatchObject({status:'pending',draft_kind:'there_bridge_reply',decision:null});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves an auto-queued draft and returns it to owner review if native AI arrives later',async()=>{
    const queued=await queueDirectReplyForLineOaBrowserFallback(db,{conversationId:'Ufixture',sourceMessageId:'source',draftText:'保留草稿',draftKind:'internal_direct_reply'});
    addNative();expect(await claimLineOaBrowserFallbackReviewItem(db)).toBeNull();
    expect(storage.sql.prepare('SELECT status,draft_kind,draft_text,decision FROM reply_review_items WHERE id=?').get(queued.reviewItem!.id))
      .toMatchObject({status:'pending',draft_kind:'there_bridge_reply',draft_text:'保留草稿',decision:null});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an owner-approved follow-up can use browser fallback despite native AI evidence',async()=>{
    addNative();const item=await insertReviewItem(db,{conversationId:'Ufixture',sourceMessageId:'source',draftText:'補充回答\n— there',draftKind:'there_bridge_reply',status:'pending'});
    await approveReplyReviewItem(db,{id:item.id,actor:'owner'});
    storage.sql.prepare("UPDATE reply_review_items SET blocked_reason='line_oa_browser_fallback_pending:profile_404' WHERE id=?").run(item.id);
    const claim=await claimLineOaBrowserFallbackReviewItem(db);
    expect(claim?.draft_text).toBe('補充回答');expect(claim?.status).toBe('sending');expect(fetch).not.toHaveBeenCalled();
  });

  it('a native AI race detected by the live browser returns an automatic draft to review without rejecting it',async()=>{
    const queued=await queueDirectReplyForLineOaBrowserFallback(db,{conversationId:'Ufixture',sourceMessageId:'source',draftText:'保留草稿',draftKind:'internal_direct_reply'});
    expect((await claimLineOaBrowserFallbackReviewItem(db))?.id).toBe(queued.reviewItem!.id);
    const result=await failLineOaBrowserFallbackReviewItem(db,queued.reviewItem!.id,'preflight_ai_reply_requires_review');
    expect(result).toMatchObject({status:'pending',draft_kind:'there_bridge_reply',draft_text:'保留草稿',decision:null});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not turn an identical native AI message into a successful send receipt',async()=>{
    const item=await insertReviewItem(db,{conversationId:'Ufixture',sourceMessageId:'source',draftText:'官網日期反灰不能判斷滿房',draftKind:'there_bridge_reply',status:'pending'});
    storage.sql.prepare("UPDATE reply_review_items SET status='sending',blocked_reason='line_oa_browser_fallback_claimed' WHERE id=?").run(item.id);
    addNative();
    expect(await claimLineOaBrowserFallbackReviewItem(db)).toBeNull();
    expect(storage.sql.prepare('SELECT status,sent_at FROM reply_review_items WHERE id=?').get(item.id)).toMatchObject({status:'sending',sent_at:null});
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['owner','guest'])('still blocks an old draft after a new %s event',async(kind)=>{
    addNative();const item=await insertReviewItem(db,{conversationId:'Ufixture',sourceMessageId:'source',draftText:'待審補答',draftKind:'there_bridge_reply',status:'pending'});
    storage.sql.prepare(`INSERT INTO console_shadow_messages(id,chat_id,msg_time,direction,sender_class,text,scanned_at)
      VALUES ('newer','Ufixture',?,?,?,'新內容',?)`).run(new Date(Date.now()-1000).toISOString(),kind==='owner'?'oa':'guest',kind==='owner'?'owner_manual':'guest',new Date().toISOString());
    await approveReplyReviewItem(db,{id:item.id,actor:'owner'});
    await expect(sendApprovedReplyReviewItem(env,db,item.id)).rejects.toThrow('review_already_answered');
    expect(fetch).not.toHaveBeenCalled();
  });
});
