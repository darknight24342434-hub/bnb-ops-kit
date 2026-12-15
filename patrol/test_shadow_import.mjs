import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildImportSql, classifyMessage, extractCheckinRequestItems, guestPayload, isLineRichMenuTrigger, reviewSourceText, unansweredGuestCandidates } from './shadow_import.mjs';

function recoveryTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE console_shadow_messages (
      id TEXT PRIMARY KEY, chat_id TEXT, nickname TEXT, msg_time TEXT,
      direction TEXT, sender_class TEXT CHECK (sender_class IN ('guest','ours','platform_auto','owner_manual','unclassified')), matched_our_ref TEXT, msg_type TEXT,
      text TEXT, send_id TEXT, biz_id TEXT, scanned_at TEXT, source TEXT
    );
    CREATE TABLE console_shadow_scans (
      run_at TEXT PRIMARY KEY, ok INTEGER, chats_seen INTEGER, msgs_ingested INTEGER, error TEXT
    );
    CREATE TABLE there_inbox (
      id TEXT PRIMARY KEY, target TEXT, source_type TEXT, message_type TEXT,
      payload TEXT, status TEXT, attempts INTEGER, last_error TEXT, received_at TEXT, updated_at TEXT
    );
    CREATE TABLE reply_review_items (
      id TEXT PRIMARY KEY, conversation_id TEXT, source_message_id TEXT,
      source_text TEXT, draft_text TEXT, draft_kind TEXT, status TEXT, sent_at TEXT,
      line_status INTEGER, blocked_reason TEXT, final_text TEXT, annotation TEXT,
      created_at TEXT, updated_at TEXT
    );
  `);
  return db;
}

const recoveryRunAt = '2026-09-05T04:00:00.000Z';
test('unnamed events inherit confirmed housekeeping identity from the same chat, not its prefix', () => {
  for (const chat_id of ['Cfixture', 'Rfixture']) {
    const item = { id: 'group', chat_id, nickname: null, direction: 'guest', msg_type: 'text', text: '請準備兒童椅', msg_time: recoveryRunAt };
    const context = { ...item, id: 'known-group', nickname: '民宿房務群', direction: 'oa' };
    const db = recoveryTestDb();
    const sql = buildImportSql({ ok: true, run_at: recoveryRunAt }, [context, item], { target: 'local-worker' });
    db.exec(sql);
    assert.equal(db.prepare("SELECT sender_class FROM console_shadow_messages WHERE id='group'").get().sender_class, 'unclassified');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM there_inbox').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_review_items').get().n, 0);
    assert.doesNotMatch(sql, /INSERT INTO checkin_requests/);
    db.close();
  }
});

test('confirmed housekeeping quarantine preserves messages, decisions and review states idempotently', () => {
  const db = recoveryTestDb();
  for (const [id, status, chat] of [['pending', 'pending', 'Cfixture'], ['approved', 'approved', 'Cfixture'], ['sent', 'sent', 'Cfixture'], ['customer', 'pending', 'Ufixture']]) {
    db.prepare('INSERT INTO reply_review_items (id,conversation_id,source_message_id,source_text,draft_text,final_text,draft_kind,status,sent_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, chat, id, 'source preserved', 'draft preserved', 'final preserved', 'there_bridge_reply', status, status === 'sent' ? recoveryRunAt : null);
    db.prepare('INSERT INTO there_inbox (id,target,source_type,payload,status) VALUES (?,?,?,?,?)').run(id, chat, 'user', 'payload preserved', 'pending');
  }
  const item = { id: 'pending', chat_id: 'Cfixture', nickname: '民宿房務群', direction: 'guest', msg_type: 'text', text: '請準備兒童椅', msg_time: recoveryRunAt };
  const sql = buildImportSql({ ok: true, run_at: recoveryRunAt }, [item], { target: 'local-worker' });
  assert.doesNotMatch(sql, /\bDELETE\b|status='rejected'/i);
  db.exec(sql);
  const snapshot = JSON.stringify(db.prepare('SELECT * FROM reply_review_items ORDER BY id').all());
  db.exec(sql);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM reply_review_items ORDER BY id').all()), snapshot);
  for (const row of db.prepare('SELECT * FROM reply_review_items').all()) {
    assert.equal(row.source_text, 'source preserved');
    assert.equal(row.draft_text, 'draft preserved');
    assert.equal(row.final_text, 'final preserved');
    assert.equal(row.status, row.id === 'customer' ? 'pending' : row.id);
    assert.equal(row.draft_kind, ['pending', 'approved'].includes(row.id) ? 'internal_group_hold' : 'there_bridge_reply');
  }
  assert.equal(db.prepare('SELECT sender_class FROM console_shadow_messages').get().sender_class, 'unclassified');
  assert.equal(db.prepare("SELECT source_type FROM there_inbox WHERE id='pending'").get().source_type, 'group');
  assert.equal(db.prepare("SELECT source_type FROM there_inbox WHERE id='customer'").get().source_type, 'user');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM there_inbox WHERE payload='payload preserved' AND status='pending'").get().n, 4);
  db.close();
});
const recoverySinceMs = Date.parse('2026-09-02T06:20:00.000Z'); // Taipei 9/2 14:20.
function recoveryGuest(id, msg_time, chat_id = `U${id}`) {
  return { id, chat_id, msg_time, nickname: '客人', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '請問還有空房嗎？' };
}

test('explicit recovery enrolls old unanswered guests only within the requested inclusive time window', () => {
  const db = recoveryTestDb();
  const messages = [
    recoveryGuest('before-start', '2026-09-02T06:19:59.999Z'),
    recoveryGuest('at-start', '2026-09-02T06:20:00.000Z'),
    recoveryGuest('missed-day', '2026-09-03T01:00:00.000Z'),
    recoveryGuest('at-end', recoveryRunAt),
    recoveryGuest('after-end', '2026-09-05T04:00:00.001Z'),
  ];
  const scan = { ok: true, run_at: recoveryRunAt, recovery_since_ms: recoverySinceMs };
  db.exec(buildImportSql(scan, messages, { target: 'local-worker' }));
  assert.deepEqual(db.prepare('SELECT id FROM there_inbox ORDER BY id').all().map((row) => row.id), [
    'at-end', 'at-start', 'missed-day',
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM console_shadow_messages').get().n, 5);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_review_items').get().n, 3);
  // A second pass must not duplicate durable work or review cards.
  db.exec(buildImportSql(scan, messages, { target: 'local-worker' }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM there_inbox').get().n, 3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_review_items').get().n, 3);
  db.close();
});

test('normal scans retain yesterday policy regardless of browser recent_since_ms', () => {
  const db = recoveryTestDb();
  const messages = [
    recoveryGuest('old', '2026-09-03T01:00:00.000Z'),
    recoveryGuest('yesterday-start', '2026-09-03T16:00:00.000Z'),
  ];
  db.exec(buildImportSql({
    ok: true, run_at: recoveryRunAt,
    recent_since_ms: Date.parse('2026-09-04T16:00:00.000Z'),
  }, messages, { target: 'local-worker' }));
  assert.deepEqual(db.prepare('SELECT id FROM there_inbox').all().map((row) => row.id), ['yesterday-start']);
  assert.deepEqual(unansweredGuestCandidates(messages, recoveryRunAt).map((row) => row.id), ['yesterday-start']);
  db.close();
});

test('invalid explicit recovery bounds fail closed before SQL is built', () => {
  for (const value of [null, '', 0, -1, NaN, Infinity, '1788330000000', Date.parse(recoveryRunAt) + 1]) {
    assert.throws(() => buildImportSql({
      ok: true, run_at: recoveryRunAt, recovery_since_ms: value,
    }, [], { target: 'local-worker' }), /invalid recovery_since_ms/);
    assert.throws(() => buildImportSql({
      ok: true, run_at: recoveryRunAt, recovery_since_ms: recoverySinceMs,
    }, [], { target: 'local-worker', recoverySinceMs: value }), /invalid recovery_since_ms/);
  }
});

test('withdrawn guest events are ledger-only in normal and recovery scans, while call history remains eligible', () => {
  for (const recovery of [false, true]) {
    const db = recoveryTestDb();
    const messages = [
      { ...recoveryGuest('withdrawn', '2026-09-05T03:00:00.000Z'), msg_type: 'unsent', text: '請準備兒童椅' },
      { ...recoveryGuest('call-record', '2026-09-05T03:01:00.000Z'), msg_type: 'callHistory', text: '' },
    ];
    const scan = { ok: true, run_at: recoveryRunAt, ...(recovery ? { recovery_since_ms: recoverySinceMs } : {}) };
    const sql = buildImportSql(scan, messages, { target: 'local-worker' });
    assert.doesNotMatch(sql, /INSERT INTO checkin_requests/);
    db.exec(sql);
    assert.equal(db.prepare("SELECT msg_type FROM console_shadow_messages WHERE id='withdrawn'").get().msg_type, 'unsent');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM reply_review_items WHERE source_message_id='withdrawn'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM there_inbox WHERE id='withdrawn'").get().n, 0);
    assert.deepEqual(db.prepare('SELECT id FROM there_inbox').all().map(row => row.id), ['call-record']);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM reply_review_items WHERE source_message_id='call-record'").get().n, 1);
    db.close();
  }
});

test('an outgoing withdrawal does not claim to answer a still-unanswered guest question', () => {
  const db = recoveryTestDb();
  db.exec(buildImportSql({ ok: true, run_at: recoveryRunAt, recovery_since_ms: recoverySinceMs }, [
    recoveryGuest('guest-before-withdrawal', '2026-09-03T01:00:00.000Z'),
    { id: 'oa-withdrawn', chat_id: 'Uguest-before-withdrawal', msg_time: '2026-09-03T01:01:00.000Z',
      direction: 'oa', sender_class: 'owner_manual', msg_type: 'unsent', text: '' },
  ], { target: 'local-worker' }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM there_inbox WHERE id='guest-before-withdrawal'").get().n, 1);
  assert.equal(db.prepare("SELECT draft_kind FROM reply_review_items WHERE source_message_id='guest-before-withdrawal'").get().draft_kind, 'line_oa_shadow_monitor');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM console_shadow_messages WHERE id='oa-withdrawn'").get().n, 1);
  db.close();
});

test('historical guest turns already answered by owner, Codex, or LINE are not queued again', () => {
  const db = recoveryTestDb();
  const messages = ['owner_manual', 'ours', 'platform_auto'].flatMap((sender_class) => [
    recoveryGuest(`guest-${sender_class}`, '2026-09-02T07:00:00.000Z', `U${sender_class}`),
    { id: `answer-${sender_class}`, chat_id: `U${sender_class}`, msg_time: '2026-09-02T07:01:00.000Z',
      direction: 'oa', sender_class, msg_type: 'text', text: '已經回覆客人',
      ...(sender_class === 'platform_auto' ? { biz_id: '__AUTO_RESPONSE' } : {}),
    },
  ]);
  db.exec(buildImportSql({
    ok: true, run_at: recoveryRunAt, recovery_since_ms: recoverySinceMs,
  }, messages, { target: 'local-worker' }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM there_inbox').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM reply_review_items WHERE draft_kind='line_oa_shadow_monitor'").get().n, 0);
  db.close();
});

test('recovery does not create or reopen inbox work for existing decisions even without an outgoing event', () => {
  const db = recoveryTestDb();
  const states = ['sent', 'rejected', 'approved', 'edited', 'sending', 'failed'];
  const insertReview = db.prepare(`INSERT INTO reply_review_items
    (id, source_message_id, conversation_id, status, draft_kind, draft_text, sent_at)
    VALUES (?, ?, ?, ?, ?, 'preserve decision', ?)`);
  const insertInbox = db.prepare(`INSERT INTO there_inbox
    (id, target, source_type, message_type, status, attempts, last_error)
    VALUES (?, ?, 'user', 'text', ?, 1, ?)`);
  const messages = [];
  for (const status of states) {
    for (const inboxState of ['missing', 'paused_skip', 'done']) {
      const id = `${status}-${inboxState}`;
      messages.push(recoveryGuest(id, '2026-09-03T01:00:00.000Z'));
      insertReview.run(`decided:${id}`, id, `U${id}`, status, 'there_bridge_reply', status === 'sent' ? '2026-09-03T02:00:00.000Z' : null);
      if (inboxState !== 'missing') insertInbox.run(id, `U${id}`, inboxState, 'reply_allowlist_skip');
    }
  }
  // A still-pending mirror cannot overrule a decided sibling or manual evidence.
  insertReview.run('mirror:sent-paused_skip', 'sent-paused_skip', 'Usent-paused_skip', 'pending', 'line_oa_auto_reply', null);
  messages.push(recoveryGuest('manual-ledger', '2026-09-03T01:00:00.000Z'));
  insertReview.run('manual:ledger', 'manual-ledger', 'Umanual-ledger', 'pending', 'line_oa_manual_reply', null);
  messages.push(recoveryGuest('pending-with-sent-at', '2026-09-03T01:00:00.000Z'));
  insertReview.run('sent:ledger', 'pending-with-sent-at', 'Upending-with-sent-at', 'pending', 'line_oa_replied', '2026-09-03T02:00:00.000Z');
  db.exec(buildImportSql({
    ok: true, run_at: recoveryRunAt, recovery_since_ms: recoverySinceMs,
  }, messages, { target: 'local-worker' }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM there_inbox WHERE status='pending'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM there_inbox').get().n, states.length * 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM reply_review_items WHERE draft_text<>'preserve decision'").get().n, 0);
  assert.equal(db.prepare("SELECT draft_kind FROM reply_review_items WHERE id='mirror:sent-paused_skip'").get().draft_kind, 'line_oa_auto_reply');
  db.close();
});

test('extracts check-in equipment requests and explicitly preserves a cancellation', () => {
  assert.deepEqual(extractCheckinRequestItems('麻煩準備兒童椅、澡盆、消鍋跟烤網'), ['兒童椅', '澡盆', '消毒鍋', '烤網']);
  assert.deepEqual(extractCheckinRequestItems('兒童椅先不用，但需要澡盆'), ['不需提供：兒童椅', '澡盆']);
  assert.deepEqual(extractCheckinRequestItems('那直接幫我準備四片烤網，謝謝'), ['烤網 ×4']);
});

test('distinguishes self-supplied equipment from host requests item by item', () => {
  assert.deepEqual(extractCheckinRequestItems('你好～想跟你說我們有自備烤網三個'), ['客人自備：烤網 ×3']);
  assert.deepEqual(extractCheckinRequestItems('我們自己帶三片烤網，但需要兩張兒童椅'), ['兒童椅 ×2', '客人自備：烤網 ×3']);
  assert.deepEqual(extractCheckinRequestItems('自備烤網、澡盆和消毒鍋'), ['客人自備：澡盆', '客人自備：消毒鍋', '客人自備：烤網']);
  assert.deepEqual(extractCheckinRequestItems('自備烤網和需要兒童椅'), ['兒童椅', '客人自備：烤網']);
  assert.deepEqual(extractCheckinRequestItems('烤網我們自己帶和澡盆要幫忙準備'), ['澡盆', '客人自備：烤網']);
  assert.deepEqual(extractCheckinRequestItems('兒童椅不要和澡盆需要兩個'), ['不需提供：兒童椅', '澡盆 ×2']);
});

test('does not confuse negated self-supply, double negation, or a question with confirmed intent', () => {
  assert.deepEqual(extractCheckinRequestItems('沒有自備烤網，請提供'), ['烤網']);
  assert.deepEqual(extractCheckinRequestItems('沒有要取消兒童椅'), ['兒童椅']);
  assert.deepEqual(extractCheckinRequestItems('烤網不用自備'), ['需求待確認：烤網']);
  assert.deepEqual(extractCheckinRequestItems('需要自備烤網嗎？'), ['需求待確認：烤網']);
  assert.deepEqual(extractCheckinRequestItems('烤網自備，不用幫我們準備'), ['客人自備：烤網']);
  assert.deepEqual(extractCheckinRequestItems('請準備烤網，但後來改成自備烤網'), ['客人自備：烤網']);
});

test('shadow import stores and merges reviewable check-in requests by guest and item', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-27T00:00:00.000Z', source: 'console_scan' },
    [{
      id: 'guest-needs-1', chat_id: 'Uneeds', nickname: '客人',
      msg_time: '2026-08-26T23:59:00.000Z', direction: 'guest', sender_class: 'guest',
      matched_our_ref: null, msg_type: 'text', text: '可以幫我們準備寶寶椅和奶瓶消毒器嗎？',
    }],
    { target: 'local-worker' }
  );
  assert.match(sql, /INSERT INTO checkin_requests/);
  assert.match(sql, /checkin_request:guest-needs-1/);
  assert.match(sql, /\[\"兒童椅\",\"消毒鍋\"\]/);
  assert.match(sql, /ON CONFLICT\(source_message_id\)/);
  assert.match(sql, /INSERT OR IGNORE INTO checkin_request_sources/);
  assert.match(sql, /julianday\(prior\.updated_at\)>=julianday/);
});

test('check-in merge SQL executes atomically and keeps one request with two source messages', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE bookings (
      order_no TEXT PRIMARY KEY, line_user_id TEXT, payment_status TEXT,
      checkin_date TEXT, checkout_date TEXT, customer_last_name TEXT, customer_first_name TEXT
    );
    CREATE TABLE console_shadow_messages (id TEXT PRIMARY KEY, chat_id TEXT, nickname TEXT);
    CREATE TABLE checkin_requests (
      id TEXT PRIMARY KEY, line_user_id TEXT NOT NULL, source_message_id TEXT NOT NULL UNIQUE,
      source_text TEXT NOT NULL, items_json TEXT NOT NULL, extracted_by TEXT NOT NULL,
      order_no TEXT, status TEXT NOT NULL, confirmed_by TEXT, confirmed_at TEXT,
      sent_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE checkin_request_sources (
      source_message_id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
      source_text TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO bookings VALUES ('OBE-TEST', 'Umerge', '待結清', '2026-08-30', '2026-08-31', '林', '小姐');
  `);
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-30T01:00:00.000Z', source: 'console_scan' },
    [
      { id: 'need-1', chat_id: 'Umerge', nickname: '8/30 林小姐', msg_time: '2026-08-30T00:58:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '請準備烤網' },
      { id: 'need-2', chat_id: 'Umerge', nickname: '8/30 林小姐', msg_time: '2026-08-30T00:59:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '需要四片烤網' },
    ],
    { target: 'local-worker' }
  );
  const checkinSql = sql.split('\n').filter((line) =>
    line.includes('checkin_requests') || line.includes('checkin_request_sources')
  ).join('\n');
  db.exec(checkinSql);

  const request = db.prepare("SELECT order_no, items_json, source_text FROM checkin_requests WHERE status='needs_review'").get();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM checkin_requests WHERE status='needs_review'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM checkin_request_sources').get().n, 2);
  assert.equal(request.order_no, 'OBE-TEST');
  assert.equal(request.items_json, '["烤網 ×4"]');
  assert.match(request.source_text, /請準備烤網/);
  assert.match(request.source_text, /需要四片烤網/);
  db.close();
});

test('check-in follow-ups replace self-supply/cancelled/provided intent without reopening confirmed items', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE bookings (
      order_no TEXT PRIMARY KEY, line_user_id TEXT, payment_status TEXT,
      checkin_date TEXT, checkout_date TEXT, customer_last_name TEXT, customer_first_name TEXT
    );
    CREATE TABLE console_shadow_messages (id TEXT PRIMARY KEY, chat_id TEXT, nickname TEXT);
    CREATE TABLE checkin_requests (
      id TEXT PRIMARY KEY, line_user_id TEXT NOT NULL, source_message_id TEXT NOT NULL UNIQUE,
      source_text TEXT NOT NULL, items_json TEXT NOT NULL, extracted_by TEXT NOT NULL,
      order_no TEXT, status TEXT NOT NULL, confirmed_by TEXT, confirmed_at TEXT,
      sent_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE checkin_request_sources (
      source_message_id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
      source_text TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
  const applyMessage = (id, text) => {
    const sql = buildImportSql(
      { ok: true, run_at: '2026-09-06T04:00:00.000Z', source: 'console_scan' },
      [{ id, chat_id: 'Uintent', nickname: '客人', msg_time: '2026-09-06T03:59:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text }],
      { target: 'local-worker' }
    );
    db.exec(sql.split('\n').filter((line) => line.includes('checkin_requests') || line.includes('checkin_request_sources')).join('\n'));
  };
  applyMessage('intent-1', '請準備四片烤網和兒童椅');
  applyMessage('intent-2', '我們自備烤網三個');
  let request = db.prepare("SELECT * FROM checkin_requests WHERE status='needs_review'").get();
  assert.deepEqual(JSON.parse(request.items_json), ['兒童椅', '客人自備：烤網 ×3']);
  assert.match(request.source_text, /請準備四片烤網和兒童椅/);
  assert.match(request.source_text, /我們自備烤網三個/);
  applyMessage('intent-3', '取消烤網');
  request = db.prepare("SELECT * FROM checkin_requests WHERE status='needs_review'").get();
  assert.deepEqual(JSON.parse(request.items_json), ['兒童椅', '不需提供：烤網']);
  applyMessage('intent-4', '改成麻煩準備兩片烤網');
  request = db.prepare("SELECT * FROM checkin_requests WHERE status='needs_review'").get();
  assert.deepEqual(JSON.parse(request.items_json), ['兒童椅', '烤網 ×2']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM checkin_requests').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM checkin_request_sources').get().n, 4);
  assert.equal(request.confirmed_at, null);
  assert.equal(request.sent_at, null);
  applyMessage('intent-4', '改成麻煩準備兩片烤網');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM checkin_request_sources').get().n, 4);

  db.prepare("UPDATE checkin_requests SET status='confirmed', confirmed_by='owner', confirmed_at='2026-09-06T04:01:00Z' WHERE id=?").run(request.id);
  applyMessage('intent-5', '烤網我們自己帶');
  assert.equal(db.prepare('SELECT items_json FROM checkin_requests WHERE id=?').get(request.id).items_json, request.items_json);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM checkin_requests WHERE status='needs_review' AND confirmed_at IS NULL AND sent_at IS NULL").get().n, 1);
  db.close();
});

test('rich-menu trigger texts are ledgered but never become Codex work before the OA answer arrives', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-13T00:00:00.000Z', source: 'console_scan' },
    [{
      id: 'guest-rich-menu', chat_id: 'UrichMenu', nickname: 'guest',
      msg_time: '2026-08-12T23:59:59.000Z', direction: 'guest', sender_class: 'guest',
      matched_our_ref: null, msg_type: 'text', text: '各館房型',
    }],
    { target: 'local-worker' }
  );

  assert.equal(isLineRichMenuTrigger(' 各館房型 '), true);
  assert.equal(isLineRichMenuTrigger('房型．餐飲介紹'), true);
  assert.equal(isLineRichMenuTrigger('早餐方案'), true);
  assert.equal(isLineRichMenuTrigger('依入住人數提供 自煮韓式/日式拉麵'), true);
  assert.equal(isLineRichMenuTrigger('依入住人數提供 餅乾、零食、飲料'), true);
  assert.equal(isLineRichMenuTrigger('請問各館房型？'), false);
  assert.match(sql, /INSERT INTO console_shadow_messages/);
  assert.doesNotMatch(sql, /shadow_review:guest-rich-menu/);
  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
});

test('group messages are ledgered but never enter customer review, Codex inbox, or check-in requests', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-30T01:00:00.000Z', source: 'console_scan' },
    [{
      id: 'group-dispatch-1', chat_id: 'CroomService', nickname: '房務群',
      msg_time: '2026-08-30T00:59:00.000Z', direction: 'guest', sender_class: 'guest',
      matched_our_ref: null, msg_type: 'text', text: '今日退房派工：請準備四片烤網',
    }],
    { target: 'local-worker' }
  );

  assert.match(sql, /INSERT INTO console_shadow_messages/);
  assert.doesNotMatch(sql, /INSERT INTO reply_review_items/);
  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
  assert.doesNotMatch(sql, /INSERT INTO checkin_requests/);
});

test('shadow import inserts every new LINE OA guest question into review and copies the LINE answer when present', () => {
  const scan = {
    ok: true,
    run_at: '2026-08-06T17:00:00.000Z',
    source: 'console_scan',
  };
  const classified = [
    {
      id: 'guest-q-1',
      chat_id: 'UguestA',
      nickname: '8/10 樹也 林小姐-1',
      msg_time: '2026-08-06T16:50:00.000Z',
      direction: 'guest',
      sender_class: 'guest',
      matched_our_ref: null,
      msg_type: 'text',
      text: '請問還有房嗎？',
    },
    {
      id: 'owner-a-1',
      chat_id: 'UguestA',
      nickname: '8/10 樹也 林小姐-1',
      msg_time: '2026-08-06T16:52:00.000Z',
      direction: 'oa',
      sender_class: 'owner_manual',
      matched_our_ref: null,
      msg_type: 'text',
      text: '目前還有房，請提供人數。',
      send_id: 'manual-send-1',
      biz_id: 'operator-biz-1',
    },
  ];

  const sql = buildImportSql(scan, classified, { target: 'remote' });

  assert.match(sql, /INSERT INTO reply_review_items/);
  assert.ok(sql.indexOf('INSERT INTO reply_review_items') < sql.indexOf('INSERT INTO console_shadow_messages'));
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM console_shadow_messages WHERE id='guest-q-1'\)/);
  assert.match(sql, /shadow_review:guest-q-1/);
  assert.match(sql, /COALESCE\(\(SELECT target FROM there_inbox WHERE id='guest-q-1' AND source_type='user'\), 'UguestA'\)/);
  assert.match(sql, /UPDATE reply_review_items SET conversation_id=\(/);
  assert.match(sql, /id LIKE 'shadow_review:%' AND status IN \('pending','approved'\)/);
  assert.match(sql, /業主人工回覆：目前還有房，請提供人數。/);
  assert.match(sql, /line_oa_manual_reply/);
  assert.doesNotMatch(sql, /owner_manual_reply/);
  assert.match(sql, /source_message_id, source_text, draft_text, draft_kind/);
  assert.match(sql, /UPDATE reply_review_items SET/);
  assert.match(sql, /status='pending' AND draft_kind IN \('line_oa_shadow_monitor','there_bridge_reply'\)/);
  assert.doesNotMatch(sql, /conversation_id='UguestA' OR source_message_id/);
  assert.match(sql, /source_message_id=\(SELECT prior\.id FROM console_shadow_messages AS prior/);
  assert.match(sql, /prior\.direction='guest' AND prior\.msg_time<'2026-08-06T16:52:00.000Z'/);
  assert.match(sql, /ORDER BY prior\.msg_time DESC, prior\.id DESC LIMIT 1/);
  assert.match(sql, /send_id, biz_id/);
});

test('shadow import does not duplicate an already-created review item for the same OA message', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-06T17:00:00.000Z' },
    [{
      id: 'guest-q-2',
      chat_id: 'UguestB',
      nickname: '',
      msg_time: '2026-08-06T16:58:00.000Z',
      direction: 'guest',
      sender_class: 'guest',
      matched_our_ref: null,
      msg_type: 'sticker',
      text: '',
    }],
    { target: 'remote' }
  );

  assert.match(sql, /AND NOT EXISTS \(\s*SELECT 1 FROM reply_review_items WHERE source_message_id='guest-q-2'/s);
  assert.match(sql, /\[貼圖\]/);
});

test('ledger-only seed stores source evidence without creating or reopening workflow items', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-11T03:00:00.000Z' },
    [{
      id: 'seed-message-1',
      chat_id: 'Useed',
      nickname: 'seed',
      msg_time: '2026-08-11T02:59:00.000Z',
      direction: 'guest',
      sender_class: 'guest',
      matched_our_ref: null,
      msg_type: 'text',
      text: 'seed text',
    }],
    { target: 'local-worker', ledgerOnly: true }
  );

  assert.match(sql, /INSERT INTO console_shadow_messages/);
  assert.match(sql, /INSERT OR REPLACE INTO console_shadow_scans/);
  assert.doesNotMatch(sql, /INSERT INTO reply_review_items/);
  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
  assert.doesNotMatch(sql, /UPDATE reply_review_items SET/);
});

test('sticker metadata is preserved for Hermes while the owner review keeps a readable label', () => {
  const item = {
    msg_type: 'sticker',
    package_id: '12069',
    sticker_id: '68688595',
    sticker_resource_type: 'STATIC',
    sticker_keywords: ['謝謝', '開心'],
    sticker_text: null,
  };

  assert.deepEqual(JSON.parse(guestPayload(item)), {
    package_id: '12069',
    sticker_id: '68688595',
    resource_type: 'STATIC',
    keywords: ['謝謝', '開心'],
    text: null,
  });
  assert.equal(reviewSourceText(item), '[貼圖]');
});

test('shadow import labels LINE OA automatic rich-menu replies as LINE automatic reply, not owner manual reply', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-07T03:00:00.000Z', source: 'console_scan' },
    [
      {
        id: 'guest-menu-1',
        chat_id: 'UguestMenu',
        nickname: '客人',
        msg_time: '2026-08-07T02:50:00.000Z',
        direction: 'guest',
        sender_class: 'guest',
        matched_our_ref: null,
        msg_type: 'text',
        text: '民宿介紹',
      },
      {
        id: 'line-auto-1',
        chat_id: 'UguestMenu',
        nickname: '客人',
        msg_time: '2026-08-07T02:50:01.000Z',
        direction: 'oa',
        sender_class: 'platform_auto',
        matched_our_ref: null,
        msg_type: 'text',
        text: 'HI! 客人\n我們是範例民宿ㆍbed and breakfast\n這裡是官方LINE，所有關於我們民宿的資訊，都可以在下方圖文選單獲得！',
        biz_id: '__AUTO_RESPONSE',
      },
    ],
    { target: 'remote' }
  );

  assert.match(sql, /line_oa_auto_reply/);
  assert.match(sql, /LINE 自動回覆：HI! 客人/);
  assert.doesNotMatch(sql, /owner_manual_reply/);
  assert.doesNotMatch(sql, /業主已回覆：HI! 客人/);
});

test('shadow import labels non-automatic OA replies after a guest question as LINE already replied', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-07T03:05:00.000Z', source: 'console_scan' },
    [
      {
        id: 'guest-question-1', chat_id: 'UguestQuestion', nickname: '客人',
        msg_time: '2026-08-07T03:00:00.000Z', direction: 'guest', sender_class: 'guest',
        matched_our_ref: null, msg_type: 'text', text: '請問9/20還能包棟嗎',
      },
      {
        id: 'line-reply-1', chat_id: 'UguestQuestion', nickname: '客人',
        msg_time: '2026-08-07T03:02:00.000Z', direction: 'oa', sender_class: 'owner_manual',
        matched_our_ref: null, msg_type: 'text', text: '這天目前還可以安排，我幫您確認價格。',
        send_id: 'manual-send-2', biz_id: 'operator-biz-2',
      },
    ],
    { target: 'remote' }
  );

  assert.match(sql, /line_oa_manual_reply/);
  assert.match(sql, /業主人工回覆：這天目前還可以安排，我幫您確認價格。/);
  assert.doesNotMatch(sql, /業主已回覆：/);
});

test('classifies Codex ledger first, then LINE auto and owner manual by raw OA evidence', () => {
  const sentRecords = [{
    ref: 'reply_review_items:codex-1',
    text: 'Codex 已回覆',
    sent_at: '2026-08-09T03:00:00.000Z',
  }];

  assert.deepEqual(classifyMessage({
    direction: 'oa', text: 'Codex 已回覆', msg_time: '2026-08-09T03:00:10.000Z',
    send_id: 'also-has-send-id', biz_id: 'operator-biz',
  }, sentRecords), {
    sender_class: 'ours', matched_our_ref: 'reply_review_items:codex-1',
  });
  assert.deepEqual(classifyMessage({
    direction: 'oa', text: '自動訊息', msg_time: '2026-08-09T03:01:00.000Z',
    biz_id: '__AUTO_RESPONSE',
  }, []), { sender_class: 'platform_auto', matched_our_ref: null });
  assert.deepEqual(classifyMessage({
    direction: 'oa', text: 'generated answer', msg_time: '2026-08-09T03:01:00.000Z',
    biz_id: '__LLM_RESPONSE', send_id: 'platform-send',
  }, []), { sender_class: 'platform_auto', matched_our_ref: null });
  assert.deepEqual(classifyMessage({
    direction: 'oa', text: '人工訊息', msg_time: '2026-08-09T03:02:00.000Z',
    send_id: 'manual-send', biz_id: 'operator-biz',
  }, []), { sender_class: 'owner_manual', matched_our_ref: null });
});

test('classifies repeated reply text by chat and nearest send time', () => {
  const sentRecords = [
    {
      ref: 'reply_review_items:other-chat', text: 'same reply',
      sent_at: '2026-08-16T03:17:09.000Z', chat_id: 'Uother',
    },
    {
      ref: 'reply_review_items:later', text: 'same reply',
      sent_at: '2026-08-16T03:19:14.000Z', chat_id: 'Uguest',
    },
    {
      ref: 'reply_review_items:nearest', text: 'same reply',
      sent_at: '2026-08-16T03:17:13.000Z', chat_id: 'Uguest',
    },
  ];

  assert.deepEqual(classifyMessage({
    direction: 'oa', text: 'same reply', msg_time: '2026-08-16T03:17:10.000Z',
    chat_id: 'Uguest', send_id: 'send-id', biz_id: 'operator-biz',
  }, sentRecords), {
    sender_class: 'ours', matched_our_ref: 'reply_review_items:nearest',
  });
});

test('an outgoing reply updates only the latest preceding guest message, never a later guest message', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-09T03:10:00.000Z', source: 'console_scan' },
    [
      { id: 'guest-old', chat_id: 'Usame', msg_time: '2026-08-09T03:00:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '第一題' },
      { id: 'owner-answer', chat_id: 'Usame', msg_time: '2026-08-09T03:01:00.000Z', direction: 'oa', sender_class: 'owner_manual', msg_type: 'text', text: '回答第一題', send_id: 's1', biz_id: 'b1' },
      { id: 'guest-new', chat_id: 'Usame', msg_time: '2026-08-09T03:02:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '第二題' },
    ],
    { target: 'remote' }
  );

  const update = sql.split('\n').find((line) =>
    line.includes("draft_text='業主人工回覆：回答第一題'") &&
    line.includes('source_message_id=(SELECT prior.id')
  );
  assert.ok(update);
  assert.match(update, /source_message_id=\(SELECT prior\.id/);
  assert.match(update, /prior\.msg_time<'2026-08-09T03:01:00.000Z'/);
  assert.doesNotMatch(update, /conversation_id='Usame'/);
});

test('every consecutive unanswered guest event is queued instead of only the latest chat event', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-12T04:30:00.000Z', source: 'console_scan' },
    [
      { id: 'guest-text', chat_id: 'Uburst', msg_time: '2026-08-12T04:20:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '已轉帳尾款' },
      { id: 'guest-image', chat_id: 'Uburst', msg_time: '2026-08-12T04:20:02.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'image', text: '' },
      { id: 'guest-confirm', chat_id: 'Uburst', msg_time: '2026-08-12T04:20:04.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '麻煩確認' },
    ],
    { target: 'local-worker' }
  );

  const inboxInserts = sql.match(/INSERT OR IGNORE INTO there_inbox/g) || [];
  assert.equal(inboxInserts.length, 3);
  assert.match(sql, /'guest-text', 'Uburst'/);
  assert.match(sql, /'guest-image', 'Uburst'/);
  assert.match(sql, /'guest-confirm', 'Uburst'/);
});

test('shadow import preserves the LINE OA chat id as the delivery conversation', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-19T03:27:11.000Z', source: 'console_scan' },
    [{
      id: 'guest-with-user-id', chat_id: 'CchatOnly', source_user_id: 'UdeliveryTarget',
      nickname: '範例民宿ai測試', msg_time: '2026-08-19T03:22:34.000Z',
      direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '10/10日還有房嗎？',
    }],
    { target: 'local-worker' }
  );

  assert.match(sql, /'guest-with-user-id', 'CchatOnly', 'user'/);
  assert.doesNotMatch(sql, /UPDATE there_inbox SET target='UdeliveryTarget'/);
  assert.doesNotMatch(sql, /UPDATE reply_review_items SET conversation_id='UdeliveryTarget'/);
  assert.match(sql, /INSERT INTO console_shadow_messages[\s\S]*'CchatOnly'/);
});

test('a guest event followed by a captured LINE reply is not queued for Codex', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-12T04:30:00.000Z', source: 'console_scan' },
    [
      { id: 'guest-menu', chat_id: 'Uauto', msg_time: '2026-08-12T04:20:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '房型介紹' },
      { id: 'auto-answer', chat_id: 'Uauto', msg_time: '2026-08-12T04:20:01.000Z', direction: 'oa', sender_class: 'platform_auto', msg_type: 'text', text: '各館房型', biz_id: '__AUTO_RESPONSE' },
    ],
    { target: 'local-worker' }
  );

  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
  assert.match(sql, /line_oa_auto_reply/);
});

test('one later OA reply closes every consecutive guest message in the same inbound turn', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-14T02:00:00.000Z', source: 'console_scan' },
    [
      { id: 'burst-1', chat_id: 'UansweredBurst', msg_time: '2026-08-14T01:50:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '請問有空房嗎' },
      { id: 'burst-2', chat_id: 'UansweredBurst', msg_time: '2026-08-14T01:50:02.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '兩位入住' },
      { id: 'burst-owner', chat_id: 'UansweredBurst', msg_time: '2026-08-14T01:51:00.000Z', direction: 'oa', sender_class: 'owner_manual', msg_type: 'text', text: '有的，請問入住日期？', send_id: 'manual-burst', biz_id: 'owner-burst' },
    ],
    { target: 'local-worker' }
  );

  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
  assert.match(sql, /shadow_review:burst-1/);
  assert.match(sql, /shadow_review:burst-2/);
  assert.match(sql, /line_oa_manual_reply/);
  assert.match(sql, /source_message_id='burst-1' AND status='pending'/);
  assert.match(sql, /source_message_id='burst-2' AND status='pending'/);
  assert.match(sql, /blocked_reason='oa_replied_after_inbound'/);
});

test('an outgoing OA image without text still marks the guest turn answered', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-14T02:00:00.000Z', source: 'console_scan' },
    [
      { id: 'guest-before-image', chat_id: 'UimageReply', msg_time: '2026-08-14T01:55:00.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '可以給我位置圖嗎' },
      { id: 'owner-image', chat_id: 'UimageReply', msg_time: '2026-08-14T01:55:10.000Z', direction: 'oa', sender_class: 'owner_manual', msg_type: 'image', text: '', send_id: 'manual-image', biz_id: 'owner-image' },
    ],
    { target: 'local-worker' }
  );

  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO there_inbox/);
  assert.match(sql, /業主人工回覆：\[圖片\]/);
});

test('an LLM answer remains unverified and cannot close substantive guest questions', () => {
  const messages = [
    { id: 'menu', chat_id: 'Ullm', msg_time: '2026-08-23T18:25:54.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '各館房型' },
    { id: 'question', chat_id: 'Ullm', msg_time: '2026-08-23T18:25:55.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '早餐九點可以嗎' },
    { id: 'followup', chat_id: 'Ullm', msg_time: '2026-08-23T18:25:56.000Z', direction: 'guest', sender_class: 'guest', msg_type: 'text', text: '有小朋友' },
    { id: 'llm', chat_id: 'Ullm', msg_time: '2026-08-23T18:25:57.000Z', direction: 'oa', sender_class: 'platform_auto', msg_type: 'text', text: '請管家協助確認早餐時間', biz_id: '__LLM_RESPONSE' },
  ];
  const sql = buildImportSql({ ok: true, run_at: '2026-08-23T18:30:00.000Z', source: 'console_scan' }, messages, { target: 'local-worker' });
  assert.equal((sql.match(/INSERT OR IGNORE INTO there_inbox/g) || []).length, 2);
  assert.doesNotMatch(sql, /LINE 自動回覆：請管家協助確認早餐時間/);
  assert.doesNotMatch(sql, /業主人工回覆：請管家協助確認早餐時間/);
});

test('a rich-menu auto reply does not swallow an earlier unrelated booking question', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-23T18:30:00.000Z', source: 'console_scan' },
    [
      {
        id: 'booking-question', chat_id: 'UbookingThenMenu', nickname: '客人',
        msg_time: '2026-08-23T18:25:54.000Z', direction: 'guest', sender_class: 'guest',
        msg_type: 'text', text: '您好，我要預約10/17入住、10/19退房\n房間全開',
      },
      {
        id: 'rich-menu-trigger', chat_id: 'UbookingThenMenu', nickname: '客人',
        msg_time: '2026-08-23T18:25:55.500Z', direction: 'guest', sender_class: 'guest',
        msg_type: 'text', text: '住宿期間需知',
      },
      {
        id: 'rich-menu-answer', chat_id: 'UbookingThenMenu', nickname: '客人',
        msg_time: '2026-08-23T18:25:56.000Z', direction: 'oa', sender_class: 'platform_auto',
        msg_type: 'text', text: '住宿期間需知內容', biz_id: '__AUTO_RESPONSE',
      },
    ],
    { target: 'local-worker' }
  );

  const inboxInserts = sql.match(/INSERT OR IGNORE INTO there_inbox/g) || [];
  assert.equal(inboxInserts.length, 1);
  assert.match(sql, /'booking-question', 'UbookingThenMenu', 'user'/);
  assert.doesNotMatch(sql, /'rich-menu-trigger', 'UbookingThenMenu', 'user'/);
  assert.match(sql, /source_message_id='rich-menu-trigger'/);
  assert.match(sql, /source_message_id='booking-question'.*shadow_reclassified_unanswered|shadow_reclassified_unanswered.*source_message_id='booking-question'/s);
});

test('a quick guest follow-up after a rich-menu trigger remains unanswered when the delayed auto reply arrives', () => {
  const sql = buildImportSql(
    { ok: true, run_at: '2026-08-23T18:30:00.000Z', source: 'console_scan' },
    [
      {
        id: 'menu-first', chat_id: 'UmenuFollowup', nickname: '客人',
        msg_time: '2026-08-23T18:25:55.000Z', direction: 'guest', sender_class: 'guest',
        msg_type: 'text', text: '各館房型',
      },
      {
        id: 'followup-question', chat_id: 'UmenuFollowup', nickname: '客人',
        msg_time: '2026-08-23T18:25:55.500Z', direction: 'guest', sender_class: 'guest',
        msg_type: 'text', text: '那10月17日還有空房嗎？',
      },
      {
        id: 'delayed-menu-answer', chat_id: 'UmenuFollowup', nickname: '客人',
        msg_time: '2026-08-23T18:25:56.000Z', direction: 'oa', sender_class: 'platform_auto',
        msg_type: 'text', text: '各館房型內容', biz_id: '__AUTO_RESPONSE',
      },
    ],
    { target: 'local-worker' }
  );

  const inboxInserts = sql.match(/INSERT OR IGNORE INTO there_inbox/g) || [];
  assert.equal(inboxInserts.length, 1);
  assert.match(sql, /'followup-question', 'UmenuFollowup', 'user'/);
  assert.match(sql, /source_message_id='menu-first'/);
  assert.doesNotMatch(sql, /source_message_id='followup-question';[\s\S]*draft_kind='line_oa_auto_reply'/);
});

function checklistDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE bookings (order_no TEXT PRIMARY KEY, line_user_id TEXT, payment_status TEXT,
      checkin_date TEXT, checkout_date TEXT, customer_last_name TEXT, customer_first_name TEXT);
    CREATE TABLE console_shadow_messages (id TEXT PRIMARY KEY, chat_id TEXT, nickname TEXT);
    CREATE TABLE checkin_requests (id TEXT PRIMARY KEY, line_user_id TEXT, source_message_id TEXT UNIQUE,
      source_text TEXT, items_json TEXT, extracted_by TEXT, order_no TEXT, status TEXT,
      confirmed_by TEXT, confirmed_at TEXT, sent_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE checkin_request_sources (source_message_id TEXT PRIMARY KEY, request_id TEXT,
      source_text TEXT, created_at TEXT);
  `);
  return db;
}
function importChecklist(db, id, text, at = '2026-09-19T01:00:00.000Z') {
  const sql = buildImportSql({ok: true, run_at: at}, [{id, text, chat_id: 'Uchecklist',
    nickname: '客人', msg_time: at, direction: 'guest', sender_class: 'guest', msg_type: 'text'}],
    {target: 'local-worker'});
  db.exec(sql.split('\n').filter(line => line.includes('checkin_requests') || line.includes('checkin_request_sources')).join('\n'));
}
test('combines separate equipment messages into one unconfirmed checklist and keeps replay idempotent', () => {
  const db = checklistDb();
  importChecklist(db, 'chair', '需要兩張兒童椅');
  importChecklist(db, 'bath', '另外要澡盆和消鍋');
  importChecklist(db, 'net', '四片烤網');
  importChecklist(db, 'bath', '另外要澡盆和消鍋');
  const rows = db.prepare('SELECT * FROM checkin_requests').all();
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].items_json), ['兒童椅 ×2', '澡盆', '消毒鍋', '烤網 ×4']);
  assert.equal(db.prepare('SELECT count(*) n FROM checkin_request_sources').get().n, 3);
  db.close();
});
test('keeps different orders separate even when both request the same equipment', () => {
  const db = checklistDb();
  importChecklist(db, 'old', '兒童椅', '2026-09-15T01:00:00.000Z');
  db.prepare("UPDATE checkin_requests SET order_no='OLD'").run();
  db.exec("INSERT INTO bookings VALUES ('NEW','Uchecklist','待結清','2026-09-20','2026-09-21','王','先生')");
  importChecklist(db, 'new', '兒童椅', '2026-09-16T01:00:00.000Z');
  assert.equal(db.prepare('SELECT count(*) n FROM checkin_requests').get().n, 2);
  assert.equal(db.prepare("SELECT order_no FROM checkin_requests WHERE source_message_id='new'").get().order_no, 'NEW');
  db.close();
});

test('does not guess between two recent unbound checklists', () => {
  const db = checklistDb();
  importChecklist(db, 'first', '兒童椅');
  db.exec(`INSERT INTO checkin_requests SELECT 'other', line_user_id, 'other-source', source_text,
    items_json, extracted_by, order_no, status, confirmed_by, confirmed_at, sent_at, created_at, updated_at
    FROM checkin_requests`);
  importChecklist(db, 'third', '澡盆');
  assert.equal(db.prepare('SELECT count(*) n FROM checkin_requests').get().n, 3);
  db.close();
});

test('does not bind equipment to an expired stay or choose between multiple future orders', () => {
  for(const scenario of ['expired', 'ambiguous']) {
    const db = checklistDb();
    db.exec(scenario === 'expired'
      ? "INSERT INTO bookings VALUES ('OLD','Uchecklist','待結清','2026-09-01','2026-09-02','王','先生')"
      : "INSERT INTO bookings VALUES ('ONE','Uchecklist','待結清','2026-09-20','2026-09-21','王','先生'),('TWO','Uchecklist','待結清','2026-09-25','2026-09-26','王','先生')");
    importChecklist(db, 'need', '澡盆');
    assert.equal(db.prepare('SELECT order_no FROM checkin_requests').get().order_no, null);
    db.close();
  }
});

const wrongLineAiFixtures = [
  ['provided-details', '12/25入住，12/27退房，9大1小，5間雙人房，不用餐', '請提供入住退房日期、人數、房型及餐點需求'],
  ['coupon', '假日可以使用優惠券嗎？', '官網日期反灰，不能直接判定滿房'],
  ['dessert', '依入住人數提供 奶凍捲/布丁蛋糕 隨機擇1', '單人床每床1000元，每棟最多加4床'],
  ['building-price', '請問五館的價格是多少呢？', '各館房型介紹：https://example.invalid/rooms'],
  ['occupancy-price', '已訂4間四人房，12人改16人價格不變嗎？', '各館房型介紹：https://example.invalid/rooms'],
  ['space', '如果這間加三床會不會太擠呢？', '各館房型介紹：https://example.invalid/rooms'],
  ['interview', '這次採訪報導邀請計畫是否可以執行？', '官網日期反灰，不能直接判定滿房'],
];
for (const [id, question, answer] of wrongLineAiFixtures) {
  test(`native AI cannot erase or close the audited ${id} question`, () => {
    const db = new DatabaseSync(':memory:');
    const migrations = new URL('../worker/migrations/', import.meta.url);
    for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file,migrations),'utf8'));
    const guest = {...recoveryGuest(id, '2026-09-05T03:00:00.000Z'), text: question};
    const ai = {id:`ai-${id}`,chat_id:guest.chat_id,msg_time:'2026-09-05T03:00:03.000Z',
      direction:'oa',sender_class:'platform_auto',biz_id:'__LLM_RESPONSE',msg_type:'text',text:answer};
    db.prepare(`INSERT INTO reply_review_items(id,source_message_id,conversation_id,status,draft_kind,draft_text,created_at,updated_at)
      VALUES (?,?,?,'pending','there_bridge_reply','preserved correct draft','2026-09-05T03:00:01.000Z','2026-09-05T03:00:01.000Z')`).run(`draft-${id}`, id, guest.chat_id);
    const sql = buildImportSql({ok:true,run_at:recoveryRunAt},[guest,ai],{target:'local-worker'});
    db.exec(sql);
    db.exec(sql);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM there_inbox').get().n,1);
    assert.equal(db.prepare('SELECT draft_text FROM reply_review_items WHERE id=?').get(`draft-${id}`).draft_text,'preserved correct draft');
    assert.equal(db.prepare('SELECT draft_kind FROM reply_review_items WHERE id=?').get(`draft-${id}`).draft_kind,'there_bridge_reply');
    assert.equal(db.prepare('SELECT text FROM console_shadow_messages WHERE id=?').get(ai.id).text, answer);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_review_items').get().n,1);
    db.close();
  });
}

test('a real owner reply after native AI still closes the turn', () => {
  const guest=recoveryGuest('native-then-owner','2026-09-05T03:00:00.000Z');
  const ai={id:'native',chat_id:guest.chat_id,msg_time:'2026-09-05T03:00:03.000Z',direction:'oa',sender_class:'platform_auto',biz_id:'__LLM_RESPONSE',text:'不相關回答'};
  const owner={...ai,id:'owner',msg_time:'2026-09-05T03:01:00.000Z',sender_class:'owner_manual',biz_id:'owner',text:'人工完整回覆'};
  assert.equal(unansweredGuestCandidates([guest,ai,owner],recoveryRunAt).length,0);
});

test('repairs only an undecided native-AI mirror; an existing generated draft is not queued twice', () => {
  for (const kind of ['line_oa_auto_reply','there_bridge_reply']) {
    const db=recoveryTestDb();const guest=recoveryGuest('legacy','2026-09-05T03:00:00.000Z');
    const ai={id:'native-legacy',chat_id:guest.chat_id,msg_time:'2026-09-05T03:00:03.000Z',direction:'oa',sender_class:'platform_auto',biz_id:'__LLM_RESPONSE',msg_type:'text',text:'不相關回答'};
    db.prepare(`INSERT INTO reply_review_items(id,source_message_id,conversation_id,status,draft_kind,draft_text)
      VALUES ('review','legacy',?,'pending',?,'preserve generated text')`).run(guest.chat_id,kind);
    db.prepare(`INSERT INTO there_inbox(id,target,source_type,message_type,status,attempts)
      VALUES ('legacy',?,'user','text','done',1)`).run(guest.chat_id);
    const sql=buildImportSql({ok:true,run_at:recoveryRunAt},[guest,ai],{target:'local-worker'});
    db.exec(sql);db.exec(sql);
    assert.equal(db.prepare("SELECT status FROM there_inbox WHERE id='legacy'").get().status,kind==='line_oa_auto_reply'?'pending':'done');
    if (kind==='there_bridge_reply') assert.equal(db.prepare("SELECT draft_text FROM reply_review_items WHERE id='review'").get().draft_text,'preserve generated text');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_review_items').get().n,1);
    db.close();
  }
});

test('explicit native provenance cannot be relabeled ours just because a sent draft has identical text', () => {
  const record={ref:'reply_review_items:real-send',chat_id:'Ufixture',text:'不客氣🙏',sent_at:'2026-09-05T03:00:01.000Z'};
  for (const biz_id of ['__LLM_RESPONSE','__AUTO_RESPONSE']) {
    assert.deepEqual(classifyMessage({direction:'oa',chat_id:'Ufixture',text:record.text,msg_time:record.sent_at,biz_id},[record]),
      {sender_class:'platform_auto',matched_our_ref:null});
  }
});
