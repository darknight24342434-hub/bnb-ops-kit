import { Hono } from 'hono';
import { guestFormHtml } from './page';
import { GuestError, pilotCatalog } from './validation';
import { findSubmission, receipt, submitBookingInquiry, listGuestInquiries, handleGuestInquiry } from './service';

export const guestOwnerHtml = String.raw`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>測試詢問待辦</title>
<style>body{font:16px/1.6 system-ui;margin:0;background:#f7f3e9;color:#183b31}main{max-width:760px;margin:auto;padding:24px 16px}article{padding:20px;background:#fff;border:1px solid #d8d2c3;border-radius:12px;margin:16px 0;overflow-wrap:anywhere}button,textarea{font:inherit;padding:12px;border-radius:8px;border:1px solid #b6b9af}button{background:#183b31;color:white;cursor:pointer}button:disabled{opacity:.5}textarea{box-sizing:border-box;width:100%;margin:10px 0}pre{white-space:pre-wrap;font:inherit}#error{color:#923d28}a{color:#183b31}</style>
<main><h1>業主測試待辦</h1><p>僅供本機測試，請用虛構資料。標記已處理不會成立訂房，也不會發送 LINE。測試回覆草稿保留待審狀態。</p><p><a href="/guest">開啟客人表單</a></p><button id="reload">重新整理</button><p id="error" role="alert"></p><div id="rows"></div></main>
<script>(()=>{'use strict';const $=id=>document.getElementById(id);let busy=false;const names={extra_bed:'加床需求',baby_supplies:'嬰幼兒用品',pet:'寵物同行',other:'其他需求'};
function el(tag,text){const n=document.createElement(tag);n.textContent=text;return n}
async function load(){if(busy)return;busy=true;$('reload').disabled=true;$('error').textContent='';try{const r=await fetch('/test/owner/inquiries');const j=await r.json();if(!r.ok||!j.ok)throw Error();$('rows').replaceChildren();if(!j.requests.length)$('rows').append(el('p','目前沒有測試詢問。'));for(const row of j.requests){const a=el('article',''),s=row.summary;a.append(el('h2',row.status==='pending'?'待處理詢問':'已處理詢問'),el('p','詢問編號：'+row.id),el('pre','測試包棟方案\n入住：'+s.checkIn+' → 退房：'+s.checkOut+'\n成人：'+s.adults+' 位\n兒童年齡：'+(s.childrenAges.join('、')||'無')+'\n需求：'+(s.extras.map(x=>names[x]).join('、')||'無')+'\n備註：'+(s.note||'無')));if(row.status==='pending'){const reason=document.createElement('textarea');reason.maxLength=500;reason.placeholder='處理紀錄（必填，例如：已完成測試查核）';reason.setAttribute('aria-label','處理紀錄');const b=el('button','標記已處理');b.onclick=async()=>{if(!reason.value.trim()){$('error').textContent='請填處理紀錄。';reason.focus();return}b.disabled=true;try{const response=await fetch('/test/owner/inquiries/'+encodeURIComponent(row.id)+'/handle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason:reason.value})});if(!response.ok)throw Error();await load()}catch{$('error').textContent='處理結果未確認，請重新整理查詢。';b.disabled=false}};a.append(reason,b)}if(row.ownerNote)a.append(el('p','處理紀錄：'+row.ownerNote));$('rows').append(a)}}catch{$('error').textContent='無法讀取測試待辦，請稍後重試。'}finally{busy=false;$('reload').disabled=false}}$('reload').onclick=load;load()})();</script></html>`;

/** Not mounted in index.ts. Only the loopback test runner can instantiate it.
 * The simulated actor adapter must never be exposed by a public deployment. */
export function createIsolatedGuestPilot(db: D1Database, resolveActor: (request: Request) => Promise<string | null>) {
  const app = new Hono();
  app.use('*',async(c,next)=>{
    c.header('Cache-Control','no-store');c.header('Referrer-Policy','no-referrer');c.header('X-Content-Type-Options','nosniff');
    c.header('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const url = new URL(c.req.url);
    if (!['127.0.0.1','localhost'].includes(url.hostname)) return c.json({ok:false,error:'local_test_only'},403);
    if(c.req.method!=='GET') {
      if(c.req.header('origin')!==url.origin || !c.req.header('content-type')?.startsWith('application/json')) return c.json({ok:false,error:'same_origin_required'},403);
      if((await c.req.text()).length>16000) return c.json({ok:false,error:'body_too_large'},400);
    }
    await next();
  });
  app.onError((error,c)=>error instanceof GuestError
    ? c.json({ok:false,error:error.code,fields:error.fields},error.status)
    : c.json({ok:false,error:'storage_unavailable'},503));
  const body = async(request: {json(): Promise<unknown>}) => {try{return await request.json()}catch{throw new GuestError('invalid_json',400)}};
  const actor = async(request: Request) => { const id = await resolveActor(request);if(!id)throw new GuestError('session_required',401);return id; };
  app.get('/test/health',c=>c.json({ok:true,service:'bnb-guest-pilot',testMode:true,sendsLine:false}));
  app.get('/guest',c=>c.html(guestFormHtml));
  app.get('/guest/v1/catalog',c=>c.json({ok:true,catalog:pilotCatalog}));
  app.post('/guest/v1/requests',async c=>c.json({ok:true,request:await submitBookingInquiry(db,await actor(c.req.raw),c.req.header('Idempotency-Key')??'',await body(c.req))}));
  for(const [path,byKey] of [['/guest/v1/requests/:id',false],['/guest/v1/submissions/:id',true]] as const) {
    app.get(path,async c=>{const row=await findSubmission(db,await actor(c.req.raw),c.req.param('id'),byKey);if(!row)throw new GuestError('request_not_found',404);return c.json({ok:true,request:receipt(row)});});
  }
  // No admin or LINE secrets are used in this dedicated, loopback-only test process.
  app.get('/test/owner',c=>c.html(guestOwnerHtml));
  app.get('/test/owner/inquiries',async c=>c.json({ok:true,requests:await listGuestInquiries(db)}));
  app.post('/test/owner/inquiries/:id/handle',async c=>{
    const input=await body(c.req) as {reason?:unknown};
    if(!input || typeof input.reason!=='string')throw new GuestError('reason_required',422);
    const ok=await handleGuestInquiry(db,c.req.param('id'),input.reason,'local-test-owner');
    return c.json({ok},ok?200:409);
  });
  return app;
}
