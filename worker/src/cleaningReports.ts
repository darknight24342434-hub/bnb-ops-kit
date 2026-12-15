export type CleaningReportType = "done" | "damage" | "lost_item" | "photo";

export interface LineGroupRow {
  group_id: string;
  joined_at: string | null;
  left_at: string | null;
  last_event_at: string | null;
}

export interface CleaningReport {
  id: string;
  group_id: string;
  line_user_id: string | null;
  report_type: CleaningReportType;
  text: string | null;
  line_message_id: string | null;
  dispatch_id: string | null;
  reported_at: string;
}

interface CleaningDispatchRow {
  id: string;
  order_no: string;
  building: string;
  dispatch_date: string;
  has_bbq: number;
  has_breakfast: number;
  message_text: string;
  status: "draft" | "sent";
  created_at: string;
  sent_at: string | null;
}

export interface CleaningSummaryDispatch {
  id: string;
  building: string;
  status: "draft" | "sent";
  message_preview: string;
  sent_at: string | null;
}

export interface CleaningSummaryReport {
  id: string;
  group_id: string;
  report_type: CleaningReportType;
  type_label: string;
  text: string | null;
  line_user_id: string | null;
  line_message_id: string | null;
  dispatch_id: string | null;
  reported_at: string;
}

export interface CleaningReportGroup {
  group_id: string;
  reports: CleaningSummaryReport[];
}

export interface CleaningSummary {
  date: string;
  dispatches: CleaningSummaryDispatch[];
  report_groups: CleaningReportGroup[];
  summary_text: string;
}

export interface CreateCleaningReportInput {
  groupId: string;
  lineUserId?: string | null;
  reportType: CleaningReportType;
  text?: string | null;
  lineMessageId?: string | null;
  reportedAt: string;
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const reportTypeLabels: Record<CleaningReportType, string> = {
  done: "完成",
  damage: "損壞",
  lost_item: "遺留物",
  photo: "照片"
};

export function lineEventTimestampIso(timestamp?: number): string {
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return new Date(timestamp).toISOString();
  }

  return new Date().toISOString();
}

export function currentTaipeiDateString(now = new Date()): string {
  return new Date(now.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

export function isIsoDateString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));
}

export function taipeiDateStringFromIso(iso: string): string {
  return currentTaipeiDateString(new Date(iso));
}

export function classifyCleaningReportText(text: string): CleaningReportType | null {
  if (text.includes("完成")) {
    return "done";
  }

  if (text.includes("損壞") || text.includes("破損")) {
    return "damage";
  }

  if (text.includes("遺留物") || text.includes("遺留")) {
    return "lost_item";
  }

  return null;
}

export function cleaningReportTypeLabel(type: CleaningReportType): string {
  return reportTypeLabels[type];
}

export async function recordLineGroupJoin(db: D1Database, groupId: string, happenedAt: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO line_groups (group_id, joined_at, left_at, last_event_at)
       VALUES (?, ?, NULL, ?)
       ON CONFLICT(group_id) DO UPDATE SET
         joined_at = COALESCE(line_groups.joined_at, excluded.joined_at),
         left_at = NULL,
         last_event_at = excluded.last_event_at`
    )
    .bind(groupId, happenedAt, happenedAt)
    .run();
}

export async function recordLineGroupLeave(db: D1Database, groupId: string, happenedAt: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO line_groups (group_id, joined_at, left_at, last_event_at)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(group_id) DO UPDATE SET
         left_at = excluded.left_at,
         last_event_at = excluded.last_event_at`
    )
    .bind(groupId, happenedAt, happenedAt)
    .run();
}

export async function recordLineGroupSeen(db: D1Database, groupId: string, happenedAt: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO line_groups (group_id, joined_at, left_at, last_event_at)
       VALUES (?, NULL, NULL, ?)
       ON CONFLICT(group_id) DO UPDATE SET
         last_event_at = excluded.last_event_at`
    )
    .bind(groupId, happenedAt)
    .run();
}

export async function listLineGroups(db: D1Database): Promise<LineGroupRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM line_groups
       ORDER BY COALESCE(last_event_at, joined_at, left_at, group_id) DESC`
    )
    .all<LineGroupRow>();
  return result.results ?? [];
}

export async function createCleaningReport(
  db: D1Database,
  input: CreateCleaningReportInput
): Promise<CleaningReport> {
  const id = crypto.randomUUID();
  const dispatchId = await findUniqueSentDispatchId(db, taipeiDateStringFromIso(input.reportedAt));
  const report: CleaningReport = {
    id,
    group_id: input.groupId,
    line_user_id: input.lineUserId ?? null,
    report_type: input.reportType,
    text: input.text ?? null,
    line_message_id: input.lineMessageId ?? null,
    dispatch_id: dispatchId,
    reported_at: input.reportedAt
  };

  await db
    .prepare(
      `INSERT INTO cleaning_reports (
        id, group_id, line_user_id, report_type, text, line_message_id, dispatch_id, reported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      report.id,
      report.group_id,
      report.line_user_id,
      report.report_type,
      report.text,
      report.line_message_id,
      report.dispatch_id,
      report.reported_at
    )
    .run();

  return report;
}

export async function buildCleaningSummary(db: D1Database, date: string): Promise<CleaningSummary> {
  const { startIso, endIso } = taipeiDayRangeUtc(date);
  const [dispatches, reports] = await Promise.all([
    listDispatchesForDate(db, date),
    listReportsForRange(db, startIso, endIso)
  ]);

  return {
    date,
    dispatches: dispatches.map((dispatch) => ({
      id: dispatch.id,
      building: dispatch.building,
      status: dispatch.status,
      message_preview: firstTwoLines(dispatch.message_text),
      sent_at: dispatch.sent_at
    })),
    report_groups: groupReportsByLineGroup(reports),
    summary_text: buildSummaryText(date, dispatches, reports)
  };
}

async function findUniqueSentDispatchId(db: D1Database, dispatchDate: string): Promise<string | null> {
  const result = await db
    .prepare(
      `SELECT id FROM cleaning_dispatches
       WHERE status = 'sent' AND dispatch_date = ?
       ORDER BY created_at ASC`
    )
    .bind(dispatchDate)
    .all<{ id: string }>();
  const rows = result.results ?? [];

  return rows.length === 1 ? rows[0].id : null;
}

async function listDispatchesForDate(db: D1Database, dispatchDate: string): Promise<CleaningDispatchRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM cleaning_dispatches
       WHERE dispatch_date = ?
       ORDER BY building ASC, created_at ASC`
    )
    .bind(dispatchDate)
    .all<CleaningDispatchRow>();
  return result.results ?? [];
}

async function listReportsForRange(db: D1Database, startIso: string, endIso: string): Promise<CleaningReport[]> {
  const result = await db
    .prepare(
      `SELECT * FROM cleaning_reports
       WHERE reported_at >= ? AND reported_at < ?
       ORDER BY group_id ASC, reported_at ASC`
    )
    .bind(startIso, endIso)
    .all<CleaningReport>();
  return (result.results ?? []).map((report) => ({
    ...report,
    report_type: report.report_type as CleaningReportType
  }));
}

function taipeiDayRangeUtc(date: string): { startIso: string; endIso: string } {
  const [year, month, day] = date.split("-").map(Number);
  const startMs = Date.UTC(year, month - 1, day) - TAIPEI_OFFSET_MS;

  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(startMs + DAY_MS).toISOString()
  };
}

function groupReportsByLineGroup(reports: CleaningReport[]): CleaningReportGroup[] {
  const groups = new Map<string, CleaningSummaryReport[]>();

  for (const report of reports) {
    const group = groups.get(report.group_id) ?? [];
    group.push(toSummaryReport(report));
    groups.set(report.group_id, group);
  }

  return [...groups.entries()].map(([groupId, groupedReports]) => ({
    group_id: groupId,
    reports: groupedReports
  }));
}

function toSummaryReport(report: CleaningReport): CleaningSummaryReport {
  return {
    id: report.id,
    group_id: report.group_id,
    report_type: report.report_type,
    type_label: cleaningReportTypeLabel(report.report_type),
    text: report.text,
    line_user_id: report.line_user_id,
    line_message_id: report.line_message_id,
    dispatch_id: report.dispatch_id,
    reported_at: report.reported_at
  };
}

function buildSummaryText(date: string, dispatches: CleaningDispatchRow[], reports: CleaningReport[]): string {
  if (dispatches.length === 0 && reports.length === 0) {
    return `${date} 本日無派工與回報`;
  }

  const dispatchIds = new Set(dispatches.map((dispatch) => dispatch.id));
  const paragraphs = dispatches.map((dispatch) => buildDispatchParagraph(dispatch, reports));
  const unlinkedReports = reports.filter((report) => !report.dispatch_id || !dispatchIds.has(report.dispatch_id));

  if (unlinkedReports.length > 0) {
    paragraphs.push(buildUnlinkedParagraph(unlinkedReports));
  }

  return [`${date} 退房檢查總表`, ...paragraphs].join("\n\n");
}

function buildDispatchParagraph(dispatch: CleaningDispatchRow, reports: CleaningReport[]): string {
  const relatedReports = reports.filter((report) => report.dispatch_id === dispatch.id);
  const counts = countCoreReportTypes(relatedReports);
  const lines = [
    `${dispatch.building}｜派工狀態：${dispatch.status}｜完成 ${counts.done}｜損壞 ${counts.damage}｜遺留物 ${counts.lost_item}`,
    `派工摘要：${firstTwoLines(dispatch.message_text).replace(/\n/g, " / ")}`
  ];

  appendIssueLines(lines, "損壞", relatedReports.filter((report) => report.report_type === "damage"));
  appendIssueLines(lines, "遺留物", relatedReports.filter((report) => report.report_type === "lost_item"));

  return lines.join("\n");
}

function buildUnlinkedParagraph(reports: CleaningReport[]): string {
  const counts = countCoreReportTypes(reports);
  const lines = [
    `未關聯回報｜派工狀態：無唯一派工｜完成 ${counts.done}｜損壞 ${counts.damage}｜遺留物 ${counts.lost_item}`
  ];

  appendIssueLines(lines, "損壞", reports.filter((report) => report.report_type === "damage"));
  appendIssueLines(lines, "遺留物", reports.filter((report) => report.report_type === "lost_item"));

  return lines.join("\n");
}

function countCoreReportTypes(reports: CleaningReport[]): Record<"done" | "damage" | "lost_item", number> {
  return {
    done: reports.filter((report) => report.report_type === "done").length,
    damage: reports.filter((report) => report.report_type === "damage").length,
    lost_item: reports.filter((report) => report.report_type === "lost_item").length
  };
}

function appendIssueLines(lines: string[], label: string, reports: CleaningReport[]): void {
  if (reports.length === 0) {
    return;
  }

  lines.push(`${label}明細：`);
  for (const report of reports) {
    lines.push(`- ${formatIssueLine(report)}`);
  }
}

function formatIssueLine(report: CleaningReport): string {
  const text = report.text?.trim() || "(無文字)";
  return `${text}（${formatTaipeiTime(report.reported_at)}｜${report.line_user_id ?? "unknown"}｜${report.group_id}）`;
}

function formatTaipeiTime(iso: string): string {
  const date = new Date(new Date(iso).getTime() + TAIPEI_OFFSET_MS);
  return date.toISOString().slice(11, 16);
}

function firstTwoLines(text: string): string {
  return text.split(/\r?\n/).slice(0, 2).join("\n");
}
