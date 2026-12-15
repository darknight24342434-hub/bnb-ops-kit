import { isUnverifiedLineAiReply } from '../worker/src/lineReplyResolution.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SYS = 'C:\\ExampleBnB\\project\\03.系統';
const BUILD = 'C:\\ExampleBnB\\ops\\watch\\runtime';
const WRANGLER = SYS + '\\node_modules\\wrangler\\bin\\wrangler.js';
const LOCAL_JSON = process.env.SHADOW_LOCAL_JSON || 'C:\\ExampleBnB\\logs\\scan\\shadow_scan_out.json';
const SQL_FILE = process.env.SHADOW_SQL_FILE || BUILD + '\\shadow_import.sql';
const REPORT_FILE = process.env.SHADOW_IMPORT_REPORT || BUILD + '\\shadow_import_report.json';
const TARGET = process.env.SHADOW_IMPORT_TARGET || 'remote';
const LOCAL_WORKER_PERSIST = process.env.SHADOW_LOCAL_WORKER_PERSIST || 'C:\\ExampleBnB\\data\\local_backend\\wrangler_main';
const EMPTY_SENT = process.env.SHADOW_EMPTY_SENT === '1';
const LEDGER_ONLY = process.env.SHADOW_LEDGER_ONLY === '1';
const LOCAL_WORKER_BASE = (process.env.SHADOW_LOCAL_WORKER_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '');
const LOCAL_WORKER_TOKEN = process.env.SHADOW_LOCAL_WORKER_TOKEN || '';

const LINE_RICH_MENU_TRIGGER_TEXTS = [
  '房型.餐飲介紹', '各館房型', '餐飲服務', '一泊二食', '晚餐燒肉方案',
  '日式燒肉套餐', '6-7人套餐', '8-9人套餐', '10-11人套餐', '12-13人套餐',
  '加購生啤酒', '加購飲品 A', '加購飲品 B',
  '最新消費&住房需知', '入住需知', '訂金收取與取消訂房流程', '入住/退房流程',
  '盥洗用品', '押金說明', '交通&停車位置', '住宿期間需知', '聯絡管家',
  '交通&景點', '週邊景點', '早餐方案',
];

const LINE_RICH_MENU_GENERATED_TEXT_PATTERNS = [
  /^依入住人數提供\s*(?:自煮韓式\/日式拉麵|餅乾、零食、飲料)$/u,
];

function execText(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: options.timeout || 180000,
    cwd: options.cwd || process.cwd(),
  });
}

function parseWranglerJson(out) {
  const start = out.indexOf('[');
  if (start < 0) throw new Error('wrangler JSON start not found');
  return JSON.parse(out.slice(start));
}

function isOperationalTarget(target) {
  return target === 'remote' || target === 'local-worker';
}

function wranglerTargetArgs(target) {
  if (target === 'local-worker') return ['--local', '--persist-to', LOCAL_WORKER_PERSIST];
  return ['--remote'];
}

function wranglerCommand(sql, target = TARGET) {
  const out = execText(process.execPath, [
    WRANGLER,
    'd1',
    'execute',
    'bnb-ops-db',
    ...wranglerTargetArgs(target),
    '--json',
    '--command',
    sql,
  ], {
    cwd: SYS,
    timeout: 180000,
  });
  const parsed = parseWranglerJson(out);
  return (parsed[0] && parsed[0].results) || [];
}

function sqlString(value) {
  if (value === null || value === undefined) return 'NULL';
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function normalizeText(value) {
  return Array.from(String(value || '').normalize('NFKC').replace(/\s+/g, '')).join('');
}

function normalizeTriggerText(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[．。]/g, '.')
    .replace(/[＆]/g, '&')
    .toLowerCase();
}

const NORMALIZED_LINE_RICH_MENU_TRIGGERS = new Set(
  LINE_RICH_MENU_TRIGGER_TEXTS.map(normalizeTriggerText)
);

// LINE's rich-menu/keyword auto response normally follows its trigger within
// one or two seconds.  Keep a generous window for slow OA rendering without
// letting an automatic response claim an unrelated earlier guest question.
const LINE_AUTO_TRIGGER_BIND_WINDOW_MS = 30 * 1000;

const CHECKIN_REQUEST_TERMS = [
  ['兒童椅', ['兒童椅', '寶寶椅', '嬰兒椅', '兒童餐椅', '寶寶餐椅']],
  ['澡盆', ['澡盆', '浴盆', '嬰兒浴盆', '寶寶澡盆']],
  ['消毒鍋', ['消毒鍋', '消鍋', '奶瓶消毒鍋', '奶瓶消毒器']],
  ['烤網', ['烤網', '烤肉網']],
  ['嬰兒床', ['嬰兒床', '寶寶床']],
  ['床圍／護欄', ['床圍', '床護欄', '嬰兒床護欄']],
  ['溫奶器', ['溫奶器', '暖奶器']],
  ['加棉被', ['加棉被', '多一床棉被', '多一件棉被']],
  ['加枕頭', ['加枕頭', '多一顆枕頭', '多一個枕頭']],
];

const CHECKIN_REQUEST_NEGATION = /(不需要|不用|無需|不要|取消|撤掉|先不用|不必)/;
const CHECKIN_OWN_EQUIPMENT = /(?:自備|自行(?:帶|攜帶|準備)|自己(?:帶|攜帶|準備))/;
const CHECKIN_INTENT_PREFIXES = ['客人自備：', '不需提供：', '需求待確認：'];

const CHECKIN_QUANTITY_UNITS = '(?:個|張|座|台|片|組|床|件|顆|份)?';
const CHECKIN_QUANTITY_TOKEN = '([0-9]{1,2}|[零〇一二兩三四五六七八九十]{1,3})';

function regexEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseCheckinQuantity(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^[0-9]{1,2}$/.test(text)) {
    const parsed = Number(text);
    return parsed >= 1 && parsed <= 99 ? parsed : null;
  }
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (text === '十') return 10;
  if (text.includes('十')) {
    const [tensRaw, onesRaw] = text.split('十', 2);
    const tens = tensRaw ? digits[tensRaw] : 1;
    const ones = onesRaw ? digits[onesRaw] : 0;
    const parsed = Number(tens) * 10 + Number(ones);
    return Number.isFinite(parsed) && parsed >= 1 && parsed <= 99 ? parsed : null;
  }
  const parsed = digits[text];
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
}

function quantityNearTerm(clause, term) {
  const escapedTerm = regexEscape(term);
  const before = new RegExp(CHECKIN_QUANTITY_TOKEN + CHECKIN_QUANTITY_UNITS + escapedTerm, 'u').exec(clause);
  const after = new RegExp(escapedTerm + '(?:要|需要|準備|共|總共)?' + CHECKIN_QUANTITY_TOKEN + CHECKIN_QUANTITY_UNITS, 'u').exec(clause);
  return parseCheckinQuantity((before || after || [])[1]);
}

function extractCheckinRequestItems(value) {
  const text = String(value || '').normalize('NFKC');
  const compact = text.replace(/\s+/g, '');
  const clauses = compact
    .split(/(?:但是|不過|可是|但)|[，,。；;！？!?]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const termLabels = new Map(CHECKIN_REQUEST_TERMS.flatMap(([label, terms]) => terms.map((term) => [term, label])));
  const pattern = [...termLabels.keys()].sort((a, b) => b.length - a.length).map(regexEscape).join('|');
  const found = new Map();
  const conjunction = /(?:以及|還有|另外|並且)|[、和跟及]/;
  for (const clause of clauses) {
    const mentions = [...clause.matchAll(new RegExp(pattern, 'gu'))];
    let inheritedIntent = null;
    for (let i = 0; i < mentions.length; i++) {
      const mention = mentions[i];
      const previousEnd = i ? mentions[i - 1].index + mentions[i - 1][0].length : 0;
      const nextStart = i + 1 < mentions.length ? mentions[i + 1].index : clause.length;
      // Scope verbs to the adjacent item. A list (自備烤網、澡盆) inherits its
      // prefix, while a new verb (自備烤網和需要兒童椅) overrides that prefix.
      const head = clause.slice(previousEnd, mention.index).split(conjunction).at(-1);
      const tail = clause.slice(mention.index + mention[0].length, nextStart).split(conjunction)[0];
      const context = head + mention[0] + tail;
      const withoutDoubleNegation = context
        .replace(/(?:沒有|不是|並非|沒)(?:要|想)?(?:取消|撤掉)/g, '保留')
        .replace(/(?:沒有|沒|未)(?:要|想)?(?:自備|自行(?:帶|攜帶|準備)|自己(?:帶|攜帶|準備))/g, '未攜帶');
      const ownQuestion = /(?:要|需要|需不需要|是否|可以|能否|能不能).*(?:自備|自己帶|自行攜帶)|(?:自備|自己帶|自行攜帶).*(?:嗎|呢)/.test(withoutDoubleNegation);
      const noOwn = /(?:不用|不需要|無需|不必|不要)(?:自備|自行(?:帶|攜帶|準備)|自己(?:帶|攜帶|準備))/.test(withoutDoubleNegation);
      let intent;
      if (noOwn || ownQuestion) intent = '需求待確認：';
      else if (CHECKIN_OWN_EQUIPMENT.test(withoutDoubleNegation)) intent = '客人自備：';
      else if (CHECKIN_REQUEST_NEGATION.test(withoutDoubleNegation)) intent = '不需提供：';
      else if (/(?:需要|準備|提供|麻煩|幫我|幫忙|保留)/.test(withoutDoubleNegation)) intent = '';
      else intent = inheritedIntent ?? '';
      inheritedIntent = intent;
      const label = termLabels.get(mention[0]);
      const quantity = quantityNearTerm(head + mention[0] + tail, mention[0]);
      const item = intent + label + (quantity && quantity > 1 ? ` ×${quantity}` : '');
      // Later statements about the same item replace an earlier instruction.
      // Do not leave a stale "provide" item beside a self-supplied/cancelled one.
      found.set(label, item);
    }
  }
  return CHECKIN_REQUEST_TERMS.map(([label]) => found.get(label)).filter(Boolean);
}

function isLineRichMenuTrigger(value) {
  const normalized = normalizeTriggerText(value);
  return Boolean(normalized) && (
    NORMALIZED_LINE_RICH_MENU_TRIGGERS.has(normalized) ||
    LINE_RICH_MENU_GENERATED_TEXT_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function isOperationalGroup(item) {
  return /房務(?:群|$)|民宿房務/iu.test(String(item && item.nickname || ''));
}

function isDirectConversation(item) {
  // OA conversation IDs are opaque delivery identifiers; do not infer routing
  // from their prefix or replace them with a participant's source_user_id.
  return Boolean(item && item.chat_id) && !isOperationalGroup(item);
}

function baseCheckinItem(value) {
  return String(value || '').replace(/^(?:客人自備：|不需提供：|需求待確認：)/u, '').replace(/\s*×\s*[0-9]+$/u, '').trim();
}

function checkinItemMatchesSql(base) {
  return ['', ...CHECKIN_INTENT_PREFIXES].map((prefix) =>
    `(value=${sqlString(prefix + base)} OR value LIKE ${sqlString(prefix + base + ' ×%')})`
  ).join(' OR ');
}

function inferredCheckinOrderSql(item) {
  const userId = sqlString(item.chat_id);
  const activeBooking = "COALESCE(b.payment_status,'') NOT IN ('已取消','付訂逾期','付款失敗')";
  const messageDay = `date(${sqlString(item.msg_time)},'+8 hours')`;
  // A LINE contact can have multiple stays. Only a unique active stay is a
  // safe automatic match; the owner resolves ambiguity instead of nearest-date guessing.
  const direct = `(SELECT MIN(b.order_no) FROM bookings b WHERE b.line_user_id=${userId} AND ${activeBooking} ` +
    `AND COALESCE(NULLIF(b.checkout_date,''),b.checkin_date)>=${messageDay} HAVING COUNT(*)=1)`;
  const inferred = `(SELECT MIN(candidate.order_no) FROM (` +
    `SELECT b.order_no FROM bookings b WHERE ${activeBooking} ` +
    "AND COALESCE(b.checkin_date,'')>=date('now','+8 hours','-7 days') " +
    `AND EXISTS (SELECT 1 FROM console_shadow_messages n WHERE n.chat_id=${userId} ` +
      "AND instr(replace(COALESCE(n.nickname,''),' ',''), replace(COALESCE(b.customer_last_name,'')||COALESCE(b.customer_first_name,''),' ',''))>0 " +
      "AND length(replace(COALESCE(b.customer_last_name,'')||COALESCE(b.customer_first_name,''),' ',''))>=2) " +
    `AND EXISTS (SELECT 1 FROM console_shadow_messages n WHERE n.chat_id=${userId} ` +
      "AND instr(COALESCE(n.nickname,''), ltrim(strftime('%m',b.checkin_date),'0')||'/'||ltrim(strftime('%d',b.checkin_date),'0'))>0)" +
    `) candidate HAVING COUNT(*)=1)`;
  return `COALESCE(${direct}, ${inferred})`;
}

function checkinMergeCandidateSql(item) {
  const inferredOrder = inferredCheckinOrderSql(item);
  // Different equipment belongs on the same checklist. Never merge two stays
  // just because they request the same item, or guess between multiple cards.
  // Without an order, only combine a single recent unconfirmed conversation.
  return `(SELECT MIN(prior.id) FROM checkin_requests prior ` +
    `WHERE prior.line_user_id=${sqlString(item.chat_id)} AND prior.status='needs_review' ` +
    `AND (prior.order_no IS ${inferredOrder} OR prior.order_no IS NULL) ` +
    `AND (prior.order_no IS NOT NULL OR julianday(prior.updated_at)>=julianday(${sqlString(item.msg_time)})-2) ` +
    `HAVING COUNT(*)=1)`;
}

function mergedCheckinItemsSql(requestItems) {
  const bases = [...new Set(requestItems.map(baseCheckinItem).filter(Boolean))];
  const keep = bases.map((base) => `NOT (${checkinItemMatchesSql(base)})`).join(' AND ') || '1';
  // workerd limits a compound SELECT to five terms. Read the incoming JSON
  // array as one set so five or more requested items still use only two terms.
  const additions = requestItems.length
    ? `SELECT value FROM json_each(${sqlString(JSON.stringify(requestItems))})`
    : '';
  return `(SELECT json_group_array(value) FROM (` +
    `SELECT value FROM json_each(checkin_requests.items_json) WHERE ${keep}` +
    (additions ? ` UNION ALL ${additions}` : '') +
    `))`;
}

function prefix30(value) {
  return Array.from(normalizeText(value)).slice(0, 30).join('');
}

function parseTime(value) {
  const t = Date.parse(value || '');
  return Number.isFinite(t) ? t : NaN;
}

function classifyMessage(message, sentRecords) {
  if (message.direction === 'guest') return {
    // Legacy production CHECK constraint has no internal_group enum. Keep it
    // out of guest counts using unclassified; chat identity/hold handles routing.
    sender_class: isOperationalGroup(message) ? 'unclassified' : 'guest',
    matched_our_ref: null,
  };
  // Explicit native provenance outranks coincidentally matching sent text.
  const bizId = String(message.biz_id || '');
  if (bizId === '__AUTO_RESPONSE' || bizId === '__LLM_RESPONSE') return { sender_class: 'platform_auto', matched_our_ref: null };
  const p = prefix30(message.text);
  const mt = parseTime(message.msg_time);
  if (p && Number.isFinite(mt)) {
    let best = null;
    for (const rec of sentRecords) {
      const rt = parseTime(rec.sent_at);
      if (!Number.isFinite(rt)) continue;
      const distance = Math.abs(mt - rt);
      if (distance > 10 * 60 * 1000) continue;
      if (prefix30(rec.text) !== p) continue;
      if (rec.chat_id && message.chat_id && rec.chat_id !== message.chat_id) continue;
      if (!best || distance < best.distance) best = { rec, distance };
    }
    if (best) return { sender_class: 'ours', matched_our_ref: best.rec.ref };
  }
  if (message.send_id || bizId) return { sender_class: 'owner_manual', matched_our_ref: null };
  return { sender_class: 'unclassified', matched_our_ref: null };
}

async function localWorkerJson(path, options = {}) {
  if (!LOCAL_WORKER_TOKEN) throw new Error('SHADOW_LOCAL_WORKER_TOKEN is missing');
  const response = await fetch(LOCAL_WORKER_BASE + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Admin-Token': LOCAL_WORKER_TOKEN,
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok) {
    throw new Error(
      `local worker ${path} failed: ${response.status} ${body.error || 'unknown_error'}` +
      (body.detail ? `: ${String(body.detail).slice(0, 500)}` : '')
    );
  }
  return body;
}

async function getSentRecords() {
  if (EMPTY_SENT) return [];
  if (TARGET === 'local-worker') {
    const body = await localWorkerJson('/admin/local/sent-records');
    return Array.isArray(body.records) ? body.records : [];
  }
  const sql = `
SELECT 'reply_review_items:' || id AS ref, coalesce(final_text, draft_text) AS text,
       sent_at, conversation_id AS chat_id
FROM reply_review_items
WHERE status IN ('sent', 'approved') AND sent_at IS NOT NULL AND coalesce(final_text, draft_text) IS NOT NULL
UNION ALL
SELECT 'notification_log:' || id AS ref, payload_preview AS text, sent_at, target AS chat_id
FROM notification_log
WHERE status='sent' AND payload_preview IS NOT NULL`;
  return wranglerCommand(sql);
}

function uniqueMessages(messages) {
  const seen = new Set();
  const out = [];
  for (const msg of messages || []) {
    if (!msg || !msg.id || seen.has(msg.id)) continue;
    seen.add(msg.id);
    out.push(msg);
  }
  return out;
}

function taipeiYesterdayStartMs(runAt) {
  const runMs = Date.parse(runAt || '');
  if (!Number.isFinite(runMs)) return NaN;
  const taipei = new Date(runMs + 8 * 60 * 60 * 1000);
  return Date.UTC(taipei.getUTCFullYear(), taipei.getUTCMonth(), taipei.getUTCDate() - 1) - 8 * 60 * 60 * 1000;
}

function guestWorkWindow(runAt, recoverySinceMs) {
  if (recoverySinceMs === undefined) {
    return { sinceMs: taipeiYesterdayStartMs(runAt), untilMs: Infinity, recovery: false };
  }
  const untilMs = parseTime(runAt);
  if (!Number.isSafeInteger(recoverySinceMs) || recoverySinceMs <= 0
      || !Number.isFinite(untilMs) || recoverySinceMs > untilMs) {
    throw new Error('invalid recovery_since_ms: expected a positive epoch millisecond at or before run_at');
  }
  // Recovery is explicit and bounded. A normal scan's recent_since_ms only
  // limits browser collection; it must not silently change inbox policy.
  return { sinceMs: recoverySinceMs, untilMs, recovery: true };
}

function messageInWorkWindow(item, window) {
  const messageMs = parseTime(item && item.msg_time);
  return Number.isFinite(window.sinceMs) && messageMs >= window.sinceMs && messageMs <= window.untilMs;
}

function unansweredGuestCandidates(messages, runAt, options = {}) {
  const window = guestWorkWindow(runAt, options.recoverySinceMs);
  return (messages || []).filter(
    (item) => item
      && item.id
      && item.chat_id
      && isDirectConversation(item)
      && item.msg_time
      && item.direction === 'guest'
      && item.msg_type !== 'unsent'
      && !isLineRichMenuTrigger(item.text)
      && messageInWorkWindow(item, window)
      && !lineReplyAfterGuest(item, messages)
  );
}

function noDecidedReviewSql(item) {
  // Missing/paused inbox rows are not permission to reopen owner decisions or
  // a recorded send, even if that outgoing OA event is absent from this batch.
  return 'NOT EXISTS (SELECT 1 FROM reply_review_items WHERE source_message_id=' + sqlString(item.id) +
    " AND (status<>'pending' OR sent_at IS NOT NULL OR draft_kind='line_oa_manual_reply'))";
}

// Backwards-compatible export for older diagnostics. The behavior is now
// intentionally "every unanswered guest event", not only the last chat event.
const latestGuestCandidates = unansweredGuestCandidates;

function guestPayload(item) {
  if (item.msg_type === 'sticker') {
    return JSON.stringify({
      package_id: item.package_id ? String(item.package_id) : null,
      sticker_id: item.sticker_id ? String(item.sticker_id) : null,
      resource_type: item.sticker_resource_type ? String(item.sticker_resource_type) : null,
      keywords: Array.isArray(item.sticker_keywords)
        ? item.sticker_keywords.filter((value) => typeof value === 'string')
        : [],
      text: item.sticker_text ? String(item.sticker_text) : null,
    });
  }
  if (item.text) return String(item.text);
  const labels = {
    sticker: '[貼圖]',
    image: '[圖片]',
    video: '[影片]',
    audio: '[語音]',
    file: '[檔案]',
    location: '[位置]',
    callHistory: '[通話紀錄]',
  };
  return labels[item.msg_type] || `[${item.msg_type || '非文字訊息'}]`;
}

function reviewSourceText(item) {
  // 後台給業主看簡潔標籤；完整貼圖 metadata 只存 there_inbox.payload 給AI小幫手判讀。
  if (item.msg_type === 'sticker') return '[貼圖]';
  return guestPayload(item);
}

function looksLikeLineAutoReply(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  const patterns = [
    '我們是範例民宿ㆍbed and breakfast',
    '這裡是官方LINE',
    '所有關於我們民宿的資訊，都可以在下方圖文選單獲得',
    '官網訂房立即點',
    '操作方式',
    '進入官網',
    '輸入訂房日期',
    '訂房折扣部份',
    '關於我們',
  ];
  return patterns.some((pattern) => value.includes(pattern));
}

function lineReplyDraft(item, text) {
  if (item.sender_class === 'ours') {
    return { draftKind: 'line_oa_replied', draftText: 'Codex 已回覆：' + text };
  }
  if (item.sender_class === 'platform_auto') {
    return { draftKind: 'line_oa_auto_reply', draftText: 'LINE 自動回覆：' + text };
  }
  if (item.sender_class === 'owner_manual') {
    return { draftKind: 'line_oa_manual_reply', draftText: '業主人工回覆：' + text };
  }
  // 舊資料尚未保存 bizId 時才使用文字特徵回退；不得用特徵覆蓋已有的人工證據。
  if (item.sender_class === 'unclassified' && looksLikeLineAutoReply(text)) {
    return { draftKind: 'line_oa_auto_reply', draftText: 'LINE 自動回覆：' + text };
  }
  return { draftKind: 'line_oa_unclassified_reply', draftText: 'LINE 回覆（來源待辨識）：' + text };
}

function lineAutomaticReplyTarget(outgoing, classified) {
  const outgoingTime = parseTime(outgoing && outgoing.msg_time);
  if (!outgoing || outgoing.sender_class !== 'platform_auto' || !outgoing.chat_id || !Number.isFinite(outgoingTime)) {
    return null;
  }
  const priorGuests = (classified || [])
    .filter((candidate) => candidate
      && candidate.direction === 'guest'
      && candidate.msg_type !== 'unsent'
      && candidate.chat_id === outgoing.chat_id
      && parseTime(candidate.msg_time) < outgoingTime)
    .sort((a, b) => parseTime(b.msg_time) - parseTime(a.msg_time));

  // Prefer a known rich-menu trigger even if the guest typed a quick follow-up
  // before LINE rendered the automatic answer.  This preserves the follow-up
  // as unanswered work instead of attaching the menu answer to it.
  // LLM responses belong to the conversational turn, not a prior menu click.
  if (outgoing.biz_id === '__LLM_RESPONSE') return priorGuests[0] || null;
  const recentKnownTrigger = priorGuests.find((candidate) => {
    const candidateTime = parseTime(candidate.msg_time);
    return isLineRichMenuTrigger(candidate.text)
      && Number.isFinite(candidateTime)
      && outgoingTime - candidateTime <= LINE_AUTO_TRIGGER_BIND_WINDOW_MS;
  });
  return recentKnownTrigger || priorGuests[0] || null;
}

function lineReplyAfterGuest(item, classified) {
  const guestTime = parseTime(item.msg_time);
  if (!Number.isFinite(guestTime)) return null;
  const laterSameChat = (classified || [])
    .filter((candidate) => candidate.chat_id === item.chat_id && parseTime(candidate.msg_time) > guestTime)
    .sort((a, b) => parseTime(a.msg_time) - parseTime(b.msg_time));
  for (const candidate of laterSameChat) {
    // A withdrawal is ledger evidence, not a reply to the guest's question.
    if (candidate.msg_type === 'unsent') continue;
    // Consecutive guest messages form one inbound turn.  A later OA response
    // answers the whole turn, not only the final guest bubble.
    if (candidate.direction === 'guest') continue;
    if (candidate.direction !== 'oa') continue;
    if (isUnverifiedLineAiReply(candidate)) continue;
    if (candidate.sender_class === 'platform_auto' && candidate.biz_id !== '__LLM_RESPONSE') {
      const automaticTarget = lineAutomaticReplyTarget(candidate, classified);
      // Automatic OA replies are event-specific.  They may close their own
      // trigger, but must never close an unrelated earlier guest question.  It
      // also ends this inbound turn: a much later owner reply belongs to a new
      // turn and cannot be retroactively attached to this earlier question.
      if (!automaticTarget || automaticTarget.id !== item.id) return null;
    }
    const text = String(candidate.text || '').trim() || reviewSourceText(candidate);
    // Images/stickers sent by LINE or the owner are still replies even when the
    // event has no text payload.  Any OA event after the inbound turn suppresses
    // new Codex work.
    return lineReplyDraft(candidate, text || '[非文字訊息]');
  }
  return null;
}

function reviewDraftForGuest(item, classified) {
  const lineReply = lineReplyAfterGuest(item, classified);
  if (lineReply) return lineReply;
  return { draftKind: 'line_oa_shadow_monitor', draftText: '（待產答）請依客服規則產生回覆。' };
}

function buildImportSql(scan, classified, options = {}) {
  // A new event can omit its name while another durable event identifies the chat.
  const operationalNames = new Map(classified.filter(isOperationalGroup).map((item) => [item.chat_id, item.nickname]));
  classified = classified.map((item) => {
    if (!operationalNames.has(item.chat_id)) return item;
    const hydrated = { ...item, nickname: operationalNames.get(item.chat_id) };
    return item.direction === 'guest' ? { ...hydrated, ...classifyMessage(hydrated, []) } : hydrated;
  });
  const target = options.target || TARGET;
  const operational = isOperationalTarget(target);
  const workflowWrites = operational && !options.ledgerOnly;
  const recoverySinceMs = Object.hasOwn(options, 'recoverySinceMs')
    ? options.recoverySinceMs
    : scan.recovery_since_ms;
  const workWindow = guestWorkWindow(scan.run_at, recoverySinceMs);
  const lines = [];
  lines.push('-- generated by minsu_shadow_import.mjs');
  // Remote D1 rejects SQL-level BEGIN TRANSACTION/COMMIT (use its implicit batching);
  // keep the wrapper only for the local SQLite calibration target.
  if (!operational) lines.push('BEGIN TRANSACTION;');
  if (workflowWrites) {
    for (const chatId of new Set(classified.filter(isOperationalGroup).map((item) => item.chat_id).filter(Boolean))) {
      // Quarantine, never reject/delete: preserve status, source, draft, final text and decisions.
      lines.push(
        "UPDATE reply_review_items SET draft_kind='internal_group_hold', " +
        "blocked_reason='operational_group_excluded', updated_at=" + sqlString(scan.run_at) +
        " WHERE status IN ('pending','approved') AND sent_at IS NULL" +
        " AND draft_kind IN ('line_oa_shadow_monitor','there_bridge_reply','internal_direct_reply')" +
        ' AND (conversation_id=' + sqlString(chatId) +
        ' OR source_message_id IN (SELECT id FROM console_shadow_messages WHERE chat_id=' + sqlString(chatId) + '));'
      );
      lines.push(
        "UPDATE there_inbox SET source_type='group', last_error='operational_group_excluded', updated_at=" + sqlString(scan.run_at) +
        ' WHERE target=' + sqlString(chatId) + " AND source_type='user' AND status IN ('pending','paused_skip');"
      );
    }
  }
  if (workflowWrites) {
    for (const item of classified || []) {
      if (!item || item.direction !== 'guest' || item.msg_type === 'unsent' || !item.id || !item.chat_id) continue;
      if (!isDirectConversation(item)) continue;
      if (workWindow.recovery && !messageInWorkWindow(item, workWindow)) continue;
      if (isLineRichMenuTrigger(item.text)) {
        lines.push(
          "UPDATE there_inbox SET status='done', last_error='line_rich_menu_trigger_auto_reply_managed', updated_at=" +
            sqlString(scan.run_at) + ' WHERE id=' + sqlString(item.id) +
            " AND status IN ('pending','paused_skip');"
        );
        lines.push(
          "UPDATE reply_review_items SET draft_kind='line_oa_auto_reply', " +
            "draft_text='LINE 自動回覆：圖文選單已觸發', " +
            "blocked_reason='line_rich_menu_trigger_auto_reply_managed', updated_at=" + sqlString(scan.run_at) +
            ' WHERE source_message_id=' + sqlString(item.id) + " AND status='pending';"
        );
        continue;
      }
      const payload = guestPayload(item);
      const draft = reviewDraftForGuest(item, classified);
      lines.push(
        'INSERT INTO reply_review_items ' +
          '(id, conversation_id, source_message_id, source_text, draft_text, draft_kind, status, ' +
          'sent_at, line_status, blocked_reason, final_text, annotation, created_at, updated_at) ' +
          'SELECT ' +
          [
            sqlString('shadow_review:' + item.id),
            'COALESCE((SELECT target FROM there_inbox WHERE id=' + sqlString(item.id) +
              " AND source_type='user'), " + sqlString(item.chat_id) + ')',
            sqlString(item.id),
            sqlString(reviewSourceText(item)),
            sqlString(draft.draftText),
            sqlString(draft.draftKind),
            "'pending'",
            'NULL',
            'NULL',
            'NULL',
            'NULL',
            sqlString(item.nickname ? 'LINE OA 暱稱：' + item.nickname : null),
            sqlString(scan.run_at),
            sqlString(scan.run_at),
          ].join(', ') +
          ' WHERE NOT EXISTS (SELECT 1 FROM console_shadow_messages WHERE id=' + sqlString(item.id) + ') ' +
          'AND NOT EXISTS (\n' +
          '  SELECT 1 FROM reply_review_items WHERE source_message_id=' + sqlString(item.id) + '\n' +
          ');'
      );
      if (draft.draftKind !== 'line_oa_shadow_monitor') {
        // Reconciliation must also repair an existing Codex/shadow card.  The
        // insert above is intentionally idempotent, so without this update an
        // older pending row would survive even though the local chat history now
        // proves that LINE, the owner, or Codex already answered the guest turn.
        lines.push(
          'UPDATE reply_review_items SET ' +
            'draft_kind=' + sqlString(draft.draftKind) + ', ' +
            'draft_text=' + sqlString(draft.draftText) + ', ' +
            'blocked_reason=\'oa_replied_after_inbound\', updated_at=' + sqlString(scan.run_at) +
            ' WHERE source_message_id=' + sqlString(item.id) +
            " AND status='pending' AND draft_kind IN ('line_oa_shadow_monitor','there_bridge_reply');"
        );
      }
    }
  }
  for (const item of classified) {
    lines.push(
      'INSERT INTO console_shadow_messages ' +
        '(id, chat_id, nickname, msg_time, direction, sender_class, matched_our_ref, msg_type, text, send_id, biz_id, scanned_at, source) VALUES (' +
        [
          sqlString(item.id),
          sqlString(item.chat_id),
          sqlString(item.nickname),
          sqlString(item.msg_time),
          sqlString(item.direction),
          sqlString(item.sender_class),
          sqlString(item.matched_our_ref),
          sqlString(item.msg_type),
          sqlString(item.text),
          sqlString(item.send_id),
          sqlString(item.biz_id),
          sqlString(scan.run_at),
          sqlString(scan.source || 'console_scan'),
        ].join(', ') +
        ') ON CONFLICT(id) DO UPDATE SET ' +
        'chat_id=excluded.chat_id, nickname=excluded.nickname, msg_time=excluded.msg_time, ' +
        'direction=excluded.direction, sender_class=excluded.sender_class, ' +
        'matched_our_ref=excluded.matched_our_ref, msg_type=excluded.msg_type, ' +
        'text=excluded.text, send_id=excluded.send_id, biz_id=excluded.biz_id, ' +
        'scanned_at=excluded.scanned_at, source=excluded.source;'
    );
    if (workflowWrites && item.direction === 'guest' && item.msg_type === 'text' && isDirectConversation(item)
        && (!workWindow.recovery || messageInWorkWindow(item, workWindow))) {
      const requestItems = extractCheckinRequestItems(item.text);
      if (requestItems.length) {
        const inferredOrder = inferredCheckinOrderSql(item);
        const mergeCandidate = checkinMergeCandidateSql(item);
        lines.push(
          'UPDATE checkin_requests SET ' +
            'source_text=source_text||char(10)||\'【後續】\'||' + sqlString(String(item.text || '').trim()) + ', ' +
            'items_json=' + mergedCheckinItemsSql(requestItems) + ', ' +
            'order_no=COALESCE(order_no,' + inferredOrder + '), ' +
            'updated_at=' + sqlString(scan.run_at) + ' ' +
          'WHERE id=' + mergeCandidate + ' ' +
            'AND NOT EXISTS (SELECT 1 FROM checkin_request_sources WHERE source_message_id=' + sqlString(item.id) + ');'
        );
        lines.push(
          'INSERT INTO checkin_requests ' +
            '(id, line_user_id, source_message_id, source_text, items_json, extracted_by, order_no, status, created_at, updated_at) ' +
            'SELECT ' +
            [
              sqlString('checkin_request:' + item.id),
              sqlString(item.chat_id),
              sqlString(item.id),
              sqlString(String(item.text || '').trim()),
              sqlString(JSON.stringify(requestItems)),
              "'keyword_v2_equipment_intent'",
              inferredOrder,
              "'needs_review'",
              sqlString(item.msg_time || scan.run_at),
              sqlString(scan.run_at),
            ].join(', ') + ' ' +
            'WHERE ' + mergeCandidate + ' IS NULL ' +
            'AND NOT EXISTS (SELECT 1 FROM checkin_request_sources WHERE source_message_id=' + sqlString(item.id) + ') ' +
            'ON CONFLICT(source_message_id) DO UPDATE SET ' +
            'source_text=excluded.source_text, items_json=excluded.items_json, updated_at=excluded.updated_at ' +
            "WHERE checkin_requests.status='needs_review';"
        );
        lines.push(
          'INSERT OR IGNORE INTO checkin_request_sources ' +
            '(source_message_id, request_id, source_text, created_at) ' +
          'SELECT ' + sqlString(item.id) + ', COALESCE(' + mergeCandidate + ', ' +
            sqlString('checkin_request:' + item.id) + '), ' + sqlString(String(item.text || '').trim()) + ', ' +
            sqlString(item.msg_time || scan.run_at) + ' ' +
          'WHERE EXISTS (SELECT 1 FROM checkin_requests WHERE id=COALESCE(' + mergeCandidate + ', ' +
            sqlString('checkin_request:' + item.id) + '));'
        );
      }
    }
  }
  if (workflowWrites) {
    lines.push(
      "UPDATE reply_review_items SET conversation_id=(" +
        "SELECT target FROM there_inbox WHERE id=reply_review_items.source_message_id AND source_type='user'" +
        ") WHERE id LIKE 'shadow_review:%' AND status IN ('pending','approved') " +
        "AND EXISTS (SELECT 1 FROM there_inbox WHERE id=reply_review_items.source_message_id " +
        "AND source_type='user' AND target<>reply_review_items.conversation_id);"
    );
  }
  if (workflowWrites) {
    for (const item of classified || []) {
      if (!item || item.direction !== 'oa' || item.msg_type === 'unsent' || item.sender_class === 'ours' || !item.chat_id || !item.msg_time) continue;
      if (!isDirectConversation(item)) continue;
      if (isUnverifiedLineAiReply(item)) continue;
      const text = String(item.text || '').trim();
      if (!text) continue;
      const draft = lineReplyDraft(item, text);
      const automaticTarget = item.sender_class === 'platform_auto'
        ? lineAutomaticReplyTarget(item, classified)
        : null;
      if (item.sender_class === 'platform_auto' && !automaticTarget) continue;
      const sourceMessagePredicate = automaticTarget
        ? ' AND source_message_id=' + sqlString(automaticTarget.id)
        : ' AND source_message_id=(' +
          'SELECT prior.id FROM console_shadow_messages AS prior ' +
          'WHERE prior.chat_id=' + sqlString(item.chat_id) +
          " AND prior.direction='guest' AND prior.msg_time<" + sqlString(item.msg_time) +
          ' ORDER BY prior.msg_time DESC, prior.id DESC LIMIT 1)';
      lines.push(
        'UPDATE reply_review_items SET ' +
          'draft_kind=' + sqlString(draft.draftKind) + ', ' +
          'draft_text=' + sqlString(draft.draftText) + ', ' +
          'updated_at=' + sqlString(scan.run_at) +
          " WHERE status='pending' AND draft_kind IN ('line_oa_shadow_monitor','there_bridge_reply')" +
          sourceMessagePredicate + ';'
      );
    }
  }
  // Repair webhook/legacy gaps for every unanswered guest event in the scan.
  // Consecutive guest text/image/sticker events must each become durable work;
  // SQLite message IDs keep this idempotent while a following OA response keeps
  // already-answered events out of Codex work.
  if (workflowWrites) {
    for (const item of unansweredGuestCandidates(classified, scan.run_at, { recoverySinceMs })) {
      const payload = guestPayload(item);
      const messageType = item.msg_type === 'image' || item.msg_type === 'sticker' ? item.msg_type : 'text';
      // A previous scan may have attached a later automatic reply to this
      // question.  Reopen only a still-pending mirror row that the corrected
      // event association now proves is unanswered; never touch owner-decided
      // or sent rows.
      lines.push(
        "UPDATE reply_review_items SET draft_kind='line_oa_shadow_monitor', " +
          "draft_text='（待產答）請依客服規則產生回覆。', " +
          "blocked_reason='shadow_reclassified_unanswered', updated_at=" + sqlString(scan.run_at) +
          ' WHERE source_message_id=' + sqlString(item.id) +
          " AND status='pending' AND draft_kind IN ('line_oa_auto_reply','line_oa_unclassified_reply','line_oa_replied')" +
          ' AND ' + noDecidedReviewSql(item) + ';'
      );
      // Repair only still-pending mirrors in the normal bounded work window.
      // Decided/sent siblings and preserved generated drafts remain protected.
      lines.push(
        "UPDATE there_inbox SET status='pending', last_error=NULL, updated_at=" + sqlString(scan.run_at) +
        ' WHERE id=' + sqlString(item.id) + " AND status='done' AND " + noDecidedReviewSql(item) +
        ' AND EXISTS (SELECT 1 FROM reply_review_items WHERE source_message_id=' + sqlString(item.id) +
        " AND status='pending' AND draft_kind='line_oa_shadow_monitor' AND blocked_reason='shadow_reclassified_unanswered')" +
        ' AND NOT EXISTS (SELECT 1 FROM reply_review_items WHERE source_message_id=' + sqlString(item.id) +
        " AND draft_kind='there_bridge_reply');"
      );
      lines.push(
        'UPDATE there_inbox SET status=\'pending\', attempts=CASE WHEN attempts < 1 THEN 1 ELSE attempts END, ' +
          'last_error=NULL, updated_at=' + sqlString(scan.run_at) +
          ' WHERE id=' + sqlString(item.id) +
          " AND status='paused_skip' AND last_error='reply_allowlist_skip'" +
          ' AND ' + noDecidedReviewSql(item) + ';'
      );
      lines.push(
        'INSERT OR IGNORE INTO there_inbox ' +
          '(id, target, source_type, message_type, payload, status, attempts, last_error, received_at, updated_at) SELECT ' +
          [
            sqlString(item.id),
            sqlString(item.chat_id),
            "'user'",
            sqlString(messageType),
            sqlString(payload),
            "'pending'",
            '1',
            'NULL',
            sqlString(item.msg_time),
            sqlString(scan.run_at),
          ].join(', ') +
          ' WHERE ' + noDecidedReviewSql(item) + ';'
      );
    }
  }
  lines.push(
    'INSERT OR REPLACE INTO console_shadow_scans (run_at, ok, chats_seen, msgs_ingested, error) VALUES (' +
      [sqlString(scan.run_at), scan.ok ? 1 : 0, Number(scan.chats_seen || 0), classified.length, sqlString((scan.errors || []).length ? JSON.stringify(scan.errors) : null)].join(', ') +
      ');'
  );
  if (!operational) lines.push('COMMIT;');
  return lines.join('\n') + '\n';
}

function copyScanJson() {
  if (!existsSync(LOCAL_JSON)) throw new Error('scan JSON missing: ' + LOCAL_JSON);
}

function applyRemote(expectedCount, currentScan) {
  execText(process.execPath, [WRANGLER, 'd1', 'execute', 'bnb-ops-db', '--remote', '--file', SQL_FILE], {
    cwd: SYS,
    timeout: 180000,
  });
  const rows = wranglerCommand(
    'SELECT COUNT(*) AS n FROM console_shadow_messages WHERE scanned_at = ' + sqlString(currentScan.run_at),
    'remote'
  );
  const found = Number((rows[0] && rows[0].n) || 0);
  if (found !== expectedCount) throw new Error('remote readback mismatch expected=' + expectedCount + ' found=' + found);
  return { target: 'remote', found };
}

async function applyLocalWorker(expectedCount, currentScan) {
  const body = await localWorkerJson('/admin/local/shadow-import', {
    method: 'POST',
    body: JSON.stringify({
      sql: readFileSync(SQL_FILE, 'utf8'),
      run_at: currentScan.run_at,
      expected_count: expectedCount,
    }),
  });
  const found = Number(body.found || 0);
  if (found !== expectedCount) throw new Error('local worker readback mismatch expected=' + expectedCount + ' found=' + found);
  return { target: 'local-worker', found, persist: LOCAL_WORKER_PERSIST };
}

function applyLocal(expectedCount, currentScan) {
  const db = process.env.SHADOW_LOCAL_DB || BUILD + '\\shadow_local.sqlite';
  if (process.env.SHADOW_LOCAL_RESET === '1' && existsSync(db)) unlinkSync(db);
  const py = BUILD + '\\shadow_local_apply.py';
  const migration = SYS + '\\migrations\\0022_console_shadow_ledger.sql';
  const provenanceMigration = SYS + '\\migrations\\0026_line_reply_provenance.sql';
  const code = String.raw`
import json, sqlite3, sys
db, migration, provenance_migration, sql_file, run_at, expected = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6])
con = sqlite3.connect(db)
try:
    con.executescript(open(migration, 'r', encoding='utf-8').read())
    columns = {row[1] for row in con.execute("PRAGMA table_info(console_shadow_messages)")}
    if 'send_id' not in columns:
        con.executescript(open(provenance_migration, 'r', encoding='utf-8').read())
    con.executescript(open(sql_file, 'r', encoding='utf-8').read())
    row = con.execute("SELECT COUNT(*) FROM console_shadow_messages WHERE scanned_at = ?", (run_at,)).fetchone()
    found = int(row[0])
    scan = con.execute("SELECT ok, chats_seen, msgs_ingested FROM console_shadow_scans WHERE run_at = ?", (run_at,)).fetchone()
    print(json.dumps({"target":"local","found":found,"scan":scan}, ensure_ascii=False))
    if found != expected:
        raise SystemExit("local readback mismatch expected=%s found=%s" % (expected, found))
finally:
    con.close()
`;
  writeFileSync(py, code, 'utf8');
  const out = execText('python', [py, db, migration, provenanceMigration, SQL_FILE, currentScan.run_at, String(expectedCount)], {
    cwd: BUILD,
    timeout: 120000,
  });
  return JSON.parse(out.trim().split(/\r?\n/).at(-1));
}

async function main() {
  mkdirSync(BUILD, { recursive: true });
  copyScanJson();
  const currentScan = JSON.parse(readFileSync(LOCAL_JSON, 'utf8'));
  if (!currentScan.ok) throw new Error('scan JSON reports ok=false');
  const sentRecords = await getSentRecords();
  const messages = uniqueMessages(currentScan.messages);
  const classified = messages.map((msg) => ({ ...msg, ...classifyMessage(msg, sentRecords) }));
  const reconcileCandidates = unansweredGuestCandidates(classified, currentScan.run_at, {
    recoverySinceMs: currentScan.recovery_since_ms,
  });
  const sql = buildImportSql(currentScan, classified, {
    target: TARGET,
    ledgerOnly: LEDGER_ONLY,
  });
  writeFileSync(SQL_FILE, sql, 'utf8');
  readFileSync(SQL_FILE).toString('utf8');

  let applyResult;
  if (TARGET === 'local') applyResult = applyLocal(classified.length, currentScan);
  else if (TARGET === 'local-worker') applyResult = await applyLocalWorker(classified.length, currentScan);
  else applyResult = applyRemote(classified.length, currentScan);

  const report = {
    ok: true,
    target: TARGET,
    ledger_only: LEDGER_ONLY,
    scan_run_at: currentScan.run_at,
    recovery_since_ms: currentScan.recovery_since_ms ?? null,
    chats_seen: currentScan.chats_seen,
    changed_chats: currentScan.changed_chats,
    messages: classified.length,
    reconcile_candidates: reconcileCandidates.length,
    sent_records: sentRecords.length,
    class_counts: classified.reduce((acc, row) => {
      acc[row.sender_class] = (acc[row.sender_class] || 0) + 1;
      return acc;
    }, {}),
    sql_file: SQL_FILE,
    local_json: LOCAL_JSON,
    apply: applyResult,
  };
  writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

export { buildImportSql, classifyMessage, extractCheckinRequestItems, guestPayload, isLineRichMenuTrigger, latestGuestCandidates, lineAutomaticReplyTarget, lineReplyAfterGuest, looksLikeLineAutoReply, reviewDraftForGuest, reviewSourceText, unansweredGuestCandidates };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
