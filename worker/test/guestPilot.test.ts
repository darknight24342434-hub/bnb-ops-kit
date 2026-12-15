import {afterEach,describe,expect,it,vi} from 'vitest';
import {WorkflowD1} from './workflowD1';
import {createIsolatedGuestPilot} from '../src/guest/pilot';
import {submitBookingInquiry} from '../src/guest/service';
import {resolveWorkflowReview} from '../src/workflow/review';
import {captureWorkflow,processWorkflow} from '../src/workflow/pipeline';
import type {Env} from '../src/config';
const stores:WorkflowD1[]=[];
const data={schemaVersion:'1',type:'booking_inquiry',propertyId:'demo-property',stayPlanId:'demo-whole',checkIn:'2090-01-02',checkOut:'2090-01-04',adults:2,childrenAges:[5],extras:['pet'],note:'測試資料'};
const key='same-key-123456789';
function setup(){const store=new WorkflowD1();stores.push(store);return {store,app:createIsolatedGuestPilot(store.db,async req=>req.headers.get('x-test-actor'))}}
afterEach(()=>{vi.useRealTimers();for(const s of stores.splice(0))s.close()});
function post(app:ReturnType<typeof createIsolatedGuestPilot>,body:unknown=data,k=key,actor='test:a'){
  return app.request('http://127.0.0.1/guest/v1/requests',{method:'POST',headers:{'content-type':'application/json',origin:'http://127.0.0.1','x-test-actor':actor,'Idempotency-Key':k},body:JSON.stringify(body)})
}
describe('isolated guest inquiry pilot',()=>{
  it('persists one inquiry and one unapproved outbox through duplicate and concurrent submits',async()=>{
    const {app,store}=setup();
    const responses=await Promise.all([post(app),post(app)]);
    const payloads=await Promise.all(responses.map(r=>r.json())) as any[];
    expect(responses.map(r=>r.status)).toEqual([200,200]);expect(payloads[0].request.id).toBe(payloads[1].request.id);
    expect(store.sqlite.prepare('SELECT count(*) n FROM draft_inquiries').get()?.n).toBe(1);
    expect(store.sqlite.prepare('SELECT status FROM workflow_outbox').get()?.status).toBe('pending_review');
    const replay=await post(app);expect((await replay.json() as any).request.id).toBe(payloads[0].request.id);
  });
  it('keeps idempotency keys bound to content and actor; prevents cross-actor receipt lookup',async()=>{
    const {app}=setup();const original=await (await post(app)).json() as any;
    expect((await post(app,{...data,note:'不同內容'})).status).toBe(409);
    for(const path of ['/requests/'+original.request.id,'/submissions/'+key]){
      expect((await app.request('http://127.0.0.1/guest/v1'+path,{headers:{'x-test-actor':'test:b'}})).status).toBe(404);
      expect((await app.request('http://127.0.0.1/guest/v1'+path,{headers:{'x-test-actor':'test:a'}})).status).toBe(200);
    }
    expect((await post(app,data,key,'test:b')).status).toBe(200);
  });
  it.each([
    {...data,checkIn:'2090-02-30'}, {...data,checkOut:data.checkIn}, {...data,adults:100},
    {...data,childrenAges:[18]}, {...data,propertyId:'real-property'}, {...data,extras:['pet','pet']},
    {...data,note:'x'.repeat(501)}, {...data,userId:'victim'}
  ])('rejects invalid or injected input before saving',async input=>{
    const {app,store}=setup();expect((await post(app,input)).status).toBe(422);
    expect(store.sqlite.prepare('SELECT count(*) n FROM draft_inquiries').get()?.n).toBe(0);
  });
  it('rolls back the inquiry when an outbox write fails; same key can retry safely',async()=>{
    const {app,store}=setup();store.sqlite.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON workflow_outbox BEGIN SELECT RAISE(ABORT,'test-failure'); END;");
    expect((await post(app)).status).toBe(503);
    expect(store.sqlite.prepare('SELECT count(*) n FROM draft_inquiries').get()?.n).toBe(0);
    expect(store.sqlite.prepare('SELECT count(*) n FROM guest_submissions').get()?.n).toBe(0);
    store.sqlite.exec('DROP TRIGGER fail_outbox');expect((await post(app)).status).toBe(200);
  });
  it('records owner handling and updates the same guest receipt without sending',async()=>{
    const {app,store}=setup();const {request}=await (await post(app)).json() as any;
    const response=await app.request('http://127.0.0.1/test/owner/inquiries/'+request.id+'/handle',{method:'POST',headers:{'content-type':'application/json',origin:'http://127.0.0.1'},body:JSON.stringify({reason:'完成測試'})});
    expect(response.status).toBe(200);
    const receipt=await app.request('http://127.0.0.1/guest/v1/requests/'+request.id,{headers:{'x-test-actor':'test:a'}});
    expect((await receipt.json() as any).request.status).toBe('handled');
    expect(store.sqlite.prepare('SELECT reason FROM guest_owner_audit').get()?.reason).toBe('完成測試');
    expect(store.sqlite.prepare('SELECT status FROM workflow_outbox').get()?.status).toBe('pending_review');
  });
  it('blocks public hosts, cross-origin writes, missing sessions and malformed JSON',async()=>{
    const {app}=setup();expect((await app.request('https://example.com/guest')).status).toBe(403);
    expect((await app.request('http://127.0.0.1/guest/v1/requests',{method:'POST'})).status).toBe(403);
    expect((await post(app,data,key,'')).status).toBe(401);
    expect((await app.request('http://127.0.0.1/guest/v1/requests',{method:'POST',headers:{origin:'http://127.0.0.1','Content-Type':'application/json','x-test-actor':'test:a'},body:'{'})).status).toBe(400);
  });
  it('replays a saved request even when its date is now in the past',async()=>{
    const {store}=setup();const saved=await submitBookingInquiry(store.db,'test:a',key,data);
    expect(saved.status).toBe('pending');
    vi.useFakeTimers();vi.setSystemTime(new Date('2091-01-01T00:00:00Z'));
    expect((await submitBookingInquiry(store.db,'test:a',key,data)).id).toBe(saved.id);
    const {app}=setup();expect((await post(app,{...data,checkIn:'2000-01-01',checkOut:'2000-01-02'})).status).toBe(422);
  });
  it('does not race an active workflow processor',async()=>{
    const {app,store}=setup();store.sqlite.prepare("UPDATE workflow_locks SET lease_until=? WHERE id='processor'").run(Date.now()+60000);
    expect((await post(app)).status).toBe(503);
    expect(store.sqlite.prepare('SELECT count(*) n FROM draft_inquiries').get()?.n).toBe(0);
  });
});
describe('owner workflow resolution',()=>{
  it('requires current revision, records resolution, invalidates drafts and cannot revive them',async()=>{
    const {store}=setup();const user='U'+'e'.repeat(32);const env:Env={DB:store.db,LINE_WORKFLOW_ENABLED:'1',LINE_WORKFLOW_TEST_USERS:user};
    await captureWorkflow(env,{events:[{webhookEventId:'review-event',timestamp:Date.now(),type:'message',source:{type:'user',userId:user},message:{type:'text',id:'m',text:'找管家'}}]});
    await processWorkflow(env);
    store.sqlite.prepare(`INSERT INTO workflow_outbox(id,event_id,conversation_id,revision,text,retry_key,status,created_at,expires_at) VALUES ('old','old-event',?,1,'old','old-retry','ready',?,?)`).run(user,Date.now(),Date.now()+60000);
    expect(await resolveWorkflowReview(env,'review-event',99,'錯誤版本')).toBe(false);
    expect(await resolveWorkflowReview(env,'review-event',1,'已人工查核')).toBe(true);
    expect(await resolveWorkflowReview(env,'review-event',1,'重複')).toBe(false);
    expect(store.sqlite.prepare('SELECT actor,reason FROM workflow_review_audit').get()).toMatchObject({actor:'admin',reason:'已人工查核'});
    expect(store.sqlite.prepare('SELECT revision,state_json FROM workflow_sessions').get()).toMatchObject({revision:2,state_json:null});
    expect(store.sqlite.prepare("SELECT status FROM workflow_outbox WHERE id='old'").get()?.status).toBe('blocked');
  });
});
