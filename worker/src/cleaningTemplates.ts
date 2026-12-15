export type CleaningBuilding = "一館" | "二館" | "三館" | "四館";
export type CleaningCondition = "bbq";
export type CleaningFee = number | string | null;

export interface CleaningTemplateItem {
  area: string;
  fee: CleaningFee;
  condition?: CleaningCondition;
}

export interface CleaningTemplate {
  totalFee?: number;
  items: CleaningTemplateItem[];
}

export interface CleaningDispatchMessageInput {
  building: CleaningBuilding;
  dispatchDate: string;
  hasBbq: boolean;
  hasBreakfast: boolean;
}

export class CleaningTemplateError extends Error {
  constructor(
    readonly code: "unknown_building" | "invalid_dispatch_date",
    message: string
  ) {
    super(message);
  }
}

export const CLEANING_TEMPLATES: Record<CleaningBuilding, CleaningTemplate> = {
  "一館": {
    items: [
      { area: "1樓含外圍", fee: 600 },
      { area: "四樓餐廳", fee: 600 },
      { area: "火鍋設備/一般餐具設備清潔", fee: null },
      { area: "露台", fee: 100 },
      { area: "2樓", fee: "小房250+大房350" },
      { area: "3樓", fee: "小房250+大房350" },
      { area: "樓梯/電梯", fee: 300 }
    ]
  },
  "二館": {
    items: [
      { area: "1樓餐廳", fee: 600 },
      { area: "烤肉設備/一般餐具設備清潔", fee: null, condition: "bbq" },
      { area: "1樓環境清潔/室外露台", fee: 200 },
      { area: "4樓-客廳含兒童室露台", fee: 500 },
      { area: "2樓", fee: "小房250+大房350" },
      { area: "3樓", fee: "大房350" },
      { area: "樓梯/電梯", fee: 300 }
    ]
  },
  "三館": {
    totalFee: 3400,
    items: [
      { area: "1樓", fee: "遊戲室(雙人房)含廁所250" },
      { area: "1樓茶水間含外圍", fee: 300 },
      { area: "2樓", fee: "大房375+大房375" },
      { area: "3樓", fee: "大房375+大房375" },
      { area: "樓梯.走道/電梯", fee: 300 },
      { area: "四樓餐廳", fee: 600 },
      { area: "烤肉設備/火鍋設備/一般餐具設備清潔", fee: null, condition: "bbq" },
      { area: "客廳", fee: 250 },
      { area: "拆床", fee: 200 }
    ]
  },
  "四館": {
    items: [
      { area: "4樓餐廳", fee: 600 },
      { area: "烤肉設備/一般餐具設備清潔", fee: null, condition: "bbq" },
      { area: "1樓環境清潔/室外露台", fee: 200 },
      { area: "4樓", fee: "客廳250/1樓遊戲室含茶水間250" },
      { area: "2樓", fee: "小房250+大房350" },
      { area: "3樓", fee: "小房250" },
      { area: "樓梯/電梯", fee: 300 }
    ]
  }
};

const CLEANING_BUILDING_ALIASES: Record<CleaningBuilding, string[]> = {
  "一館": ["一館", "範例一館", "範例風格一 包棟"],
  "二館": ["二館", "範例二館", "範例風格二 包棟"],
  "三館": ["三館", "範例三館", "範例風格三 大棟"],
  "四館": ["四館", "範例四館", "範例風格四 包棟"]
};

export function resolveCleaningBuilding(value: string | null | undefined): CleaningBuilding {
  const building = normalizeCleaningBuilding(value);
  if (!building) {
    throw new CleaningTemplateError("unknown_building", "無法辨識館別");
  }
  return building;
}

export function resolveCleaningBuildingFromBooking(
  building: string | null | undefined,
  roomTypeRaw: string | null | undefined
): CleaningBuilding {
  const resolved = normalizeCleaningBuilding(building) ?? normalizeCleaningBuilding(roomTypeRaw);
  if (!resolved) {
    throw new CleaningTemplateError("unknown_building", "無法辨識館別");
  }
  return resolved;
}

export function generateCleaningDispatchMessage(input: CleaningDispatchMessageInput): string {
  const template = CLEANING_TEMPLATES[input.building];
  const conditionText = formatConditionText(input.hasBbq, input.hasBreakfast);
  const lines = [`${formatDispatchDate(input.dispatchDate)}`, `${input.building}(${conditionText})`];

  if (template.totalFee !== undefined) {
    lines.push(`${template.totalFee}元(${conditionText})`);
  }

  for (const item of template.items) {
    if (!shouldIncludeItem(item, input)) {
      continue;
    }
    lines.push(formatTemplateItem(item));
  }

  return lines.join("\n");
}

function normalizeCleaningBuilding(value: string | null | undefined): CleaningBuilding | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }

  for (const [building, aliases] of Object.entries(CLEANING_BUILDING_ALIASES) as [CleaningBuilding, string[]][]) {
    if (aliases.some((alias) => normalized === alias || normalized.includes(alias))) {
      return building;
    }
  }

  return null;
}

function formatDispatchDate(date: string): string {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date.trim());
  if (!match) {
    throw new CleaningTemplateError("invalid_dispatch_date", "派工日期格式需為 YYYY-MM-DD");
  }

  return `${Number(match[2])}/${Number(match[3])}`;
}

function formatConditionText(hasBbq: boolean, hasBreakfast: boolean): string {
  return `${hasBbq ? "有烤肉" : "無烤肉"}/${hasBreakfast ? "有早餐" : "無早餐"}`;
}

function shouldIncludeItem(item: CleaningTemplateItem, input: CleaningDispatchMessageInput): boolean {
  if (item.condition === "bbq") {
    return input.hasBbq;
  }

  return true;
}

function formatTemplateItem(item: CleaningTemplateItem): string {
  if (item.fee === null) {
    return item.area;
  }

  return `${item.area}-${item.fee}`;
}
