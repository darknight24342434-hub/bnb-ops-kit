export const FAST_TEXT_ACK = "收到～我正在幫您確認資料，馬上回覆您 😊";

// LINE OA is scanned once per minute. Five minutes allows for a few transient
// scan delays while still failing closed before an owner-approved draft is sent.
export const SHADOW_MAX_AGE_MS = 5 * 60 * 1000;

// These texts are emitted by the LINE OA rich menu/keyword UI. LINE sends its
// configured answer immediately after the guest event, so the guest event is
// evidence to monitor, not a question for Codex to answer.
export const LINE_RICH_MENU_TRIGGER_TEXTS = [
  "房型.餐飲介紹",
  "各館房型",
  "餐飲服務",
  "一泊二食",
  "晚餐燒肉方案",
  "日式燒肉套餐",
  "6-7人套餐",
  "8-9人套餐",
  "10-11人套餐",
  "12-13人套餐",
  "加購生啤酒",
  "三寶樂 生啤酒 黑標 10L",
  "惠比壽生啤酒 10L",
  "最新消費&住房需知",
  "入住需知",
  "訂金收取與取消訂房流程",
  "入住/退房流程",
  "盥洗用品",
  "押金說明",
  "交通&停車位置",
  "住宿期間需知",
  "聯絡管家",
  "交通&景點",
  "週邊景點"
] as const;

function normalizeLineTriggerText(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[．。]/g, ".")
    .replace(/[＆]/g, "&")
    .toLowerCase();
}

const normalizedLineRichMenuTriggers = new Set(
  LINE_RICH_MENU_TRIGGER_TEXTS.map(normalizeLineTriggerText)
);

export function isLineRichMenuTrigger(value: string | null | undefined): boolean {
  if (!value?.trim()) return false;
  return normalizedLineRichMenuTriggers.has(normalizeLineTriggerText(value));
}
