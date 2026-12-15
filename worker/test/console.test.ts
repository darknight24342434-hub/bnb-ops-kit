import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredBooking } from "../src/bookings";
import type { CleaningDispatchRow } from "../src/cleaningDispatches";
import {
  consoleHtml,
  getViewerWriteNotice,
  replyReviewParallelStatuses,
  replyReviewSequentialStatuses,
  replyReviewStatuses,
  viewerWriteActions,
  viewerWriteNotice
} from "../src/console";
import { calendarHtml } from "../src/calendar";
import type { DraftInquiryRow } from "../src/draftInquiries";
import { app } from "../src/index";
import type { PaymentEvent } from "../src/paymentEvents";

const adminToken = "unit-test-token";
const viewerToken = "unit-test-viewer-token";

describe("admin console MVP", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves the public console shell without an admin token", async () => {
    const response = await app.request("/console", { method: "GET" }, {});
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain("範例民宿 管家後台");
    expect(html).toContain("/admin/console-summary");
    expect(html).toContain("請輸入通行碼");
    expect(html).toContain("唯讀檢視");
    expect(html).toContain("即時看板");
    expect(html).toContain("客戶管理");
    expect(html).toContain("待審核回覆");
    expect(html).toContain('href="/calendar"');
    expect(html).toContain('id="mobileNavToggle"');
    expect(html).toContain('aria-controls="primaryNav"');
    expect(html).toContain('id="primaryNav" class="tabs"');
    expect(html.indexOf('data-tab="review"')).toBeLessThan(html.indexOf('data-tab="live"'));
    expect(html.indexOf('data-tab="live"')).toBeLessThan(html.indexOf('href="/calendar"'));
    expect(html.indexOf('href="/calendar"')).toBeLessThan(html.indexOf('data-tab="confirmed"'));
    expect(html).toContain('function setMobileNav(open)');
    expect(html).toContain('new URL(window.location.href).searchParams.get("view")');
    expect(html).toContain('tr.clickrow td:nth-child(1)::before{content:"入住日"}');
    expect(html).toContain('api("/admin/reply-review?status="+encodeURIComponent');
    expect(html).toContain('data-action="review-approve"');
    expect(html).toContain('data-action="review-reject"');
    expect(html).toContain("不可原因（必填）");
    expect(html).toContain("請先填寫不可原因");
    expect(html).toContain("核可後由系統立即發送");
    expect(html).toContain("現在住房");
    expect(html).toContain("訂單平台");
    expect(html).toContain("客人管道");
    expect(html).toContain("Booking.com");
    expect(html).toContain("今日狀況");
    expect(html).toContain("訂單付款狀態");
    expect(html).toContain("付款待確認");
    expect(html).toContain("未結清");
    expect(html).toContain("待付款");
    expect(html).toContain("付訂逾期");
    expect(html).toContain("付款失敗");
    expect(html).toContain("以奧丁丁訂單為單位；LINE 圖片只作附件，不計入訂單數");
    expect(html).not.toContain("張待確認圖片");

    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
  });

  it("serves a read-only calendar with physical inventory and daily sellable stock", async () => {
    const response = await app.request("/calendar", { method: "GET" }, {});
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain("範例民宿 訂房日曆");
    expect(html).toContain("/admin/bookings?stay_from=");
    expect(html).toContain("/admin/availability?from=");
    expect(html).toContain("實體總庫存主檔");
    expect(html).toContain("固定庫存與每日可賣數分開計算");
    expect(html).toContain('id="availabilityModal"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('id="calendarMobileNavToggle"');
    expect(html).toContain('aria-controls="calendarMobileNav"');
    expect(html).toContain('href="/console?view=live"');
    expect(html.indexOf('href="/console?view=review"')).toBeLessThan(html.indexOf('href="/console?view=live"'));
    expect(html.indexOf('href="/console?view=live"')).toBeLessThan(html.indexOf('class="active" href="/calendar"'));
    expect(html.indexOf('class="active" href="/calendar"')).toBeLessThan(html.indexOf('href="/console?view=confirmed"'));
    expect(html).toContain('class="mobile-date"');
    expect(html).toContain('.weekday,.day.outside{display:none}');
    expect(html).toContain('.availability-table,.availability-table tbody,.availability-table tr,.availability-table td{display:block');
    expect(html).toContain("openAvailabilityModal()");
    expect(html).toContain('e.key==="Escape"');
    expect(html).toContain("每 30 秒檢查新匯入批次");
    expect(html).toContain("window.setInterval(checkForImport,30000)");
    expect(html).not.toContain("door_code");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
    expect(calendarHtml).toContain("stay_from");
  });

  it("protects the availability API and validates the requested month", async () => {
    const db = new FakeD1Database();
    const unauthorized = await app.request(
      "/admin/availability?from=2026-08-01&to=2026-08-31",
      { method: "GET" },
      { ADMIN_API_TOKEN: adminToken, DB: db as unknown as D1Database }
    );
    const invalid = await adminGet(db, "/admin/availability?from=2026-08-31&to=2026-08-01");

    expect(unauthorized.status).toBe(401);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ ok: false, error: "invalid_date_range" });
  });

  it("shows the read-only notice when a viewer taps either review decision", () => {
    const script = consoleHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const start = script.indexOf("async function handleClick(e)");
    const end = script.indexOf("\nfunction panel", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const notice = { textContent: "", className: "notice" };
    const setNotice = (text: string, bad?: boolean): void => {
      notice.textContent = text;
      notice.className = "notice" + (text ? " on" : "") + (bad ? " error" : "");
    };
    const handleClick = new Function(
      "summary",
      "VIEWER_WRITE_ACTIONS",
      "VIEWER_WRITE_NOTICE",
      "setNotice",
      `${script.slice(start, end)}; return handleClick;`
    )({ role: "viewer" }, viewerWriteActions, viewerWriteNotice, setNotice) as EventListener;

    class ReviewButtonTarget extends EventTarget {
      constructor(private readonly action: string) {
        super();
      }

      closest(selector: string): { dataset: { action: string } } | null {
        return selector === "[data-action]" ? { dataset: { action: this.action } } : null;
      }
    }

    for (const action of ["review-approve", "review-reject", "review-send-note"]) {
      notice.textContent = "";
      notice.className = "notice";
      const button = new ReviewButtonTarget(action);
      button.addEventListener("click", handleClick);
      button.dispatchEvent(new Event("click"));
      expect(notice.textContent).toBe("此通行碼為唯讀，無法批核；請用可批核的通行碼重新登入");
      expect(notice.className).toBe("notice on error");
    }

    expect(getViewerWriteNotice("admin", "review-approve")).toBeNull();
    expect(consoleHtml).toContain('class="actions review-actions"');
    expect(consoleHtml).not.toContain('(readOnly?"disabled":"")');
  });

  it("auto-grows review textareas up to half the viewport and centers focused fields", () => {
    const autoGrow = compileConsoleFunctions<[ReviewField, number], void>("autoGrow");
    const centerReviewField = compileConsoleFunctions<[ReviewField], void>("centerReviewField");
    const field: ReviewField = {
      scrollHeight: 500,
      style: { height: "", overflowY: "" },
      scrollIntoView: vi.fn()
    };

    autoGrow(field, 600);
    expect(field.style).toEqual({ height: "300px", overflowY: "auto" });

    field.scrollHeight = 180;
    autoGrow(field, 600);
    expect(field.style).toEqual({ height: "180px", overflowY: "hidden" });

    centerReviewField(field);
    expect(field.scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
    expect(consoleHtml).toContain("visualViewport.addEventListener(\"resize\"");
    expect(consoleHtml).toContain("padding-bottom:40vh");
    expect(consoleHtml).toContain("min-height:140px");
    expect(consoleHtml).toContain("max-height:50vh");
    expect(consoleHtml).toContain('class="review-note" rows="2"');
    expect(consoleHtml).toContain('class="review-reject-reason" rows="2"');
    expect(consoleHtml).toContain(".review-actions{position:static");
  });

  it("renders all four status chips with badges", () => {
    const chips = compileReviewStatusChips("approved", {
      pending: 3,
      approved: 2,
      rejected: 1,
      sent: 4
    });

    for (const status of replyReviewStatuses) {
      expect(chips).toContain(status.label);
      expect(chips).toContain(`data-status="${status.value}"`);
    }
    expect(chips).toContain('data-status="approved" role="tab" aria-selected="true"');
    expect(chips).toContain('<span class="count">4</span>');
  });

  it("keeps pending review controls and renders every non-pending card read-only", () => {
    const pending = compileReviewCard("pending")({
      id: "review-pending",
      conversation_id: "U123456abcdef",
      display_name: "林小姐",
      status: "pending",
      source_text: "請問還有房嗎？",
      draft_text: "您好，目前還有房。",
      annotation: "請確認日期",
      created_at: "2026-08-03T10:00:00.000Z"
    });
    expect(pending).toContain('data-action="review-approve"');
    expect(pending).toContain('data-action="review-reject"');
    expect(pending).toContain('data-action="review-send-note"');
    expect(pending).toContain("送出備註");
    expect(pending).toContain('<div class="actions review-actions"><button class="primary" data-action="review-approve">可</button><button class="secondary danger" data-action="review-reject">不可</button><button class="secondary" data-action="review-send-note">送出備註</button>');
    expect(pending).toContain('class="review-note" rows="2"');
    expect(pending).toContain("不可原因（必填）");
    expect(pending).toContain('class="review-reject-reason" rows="2"');

    for (const status of ["approved", "rejected"] as const) {
      const card = compileReviewCard(status)({
        id: `review-${status}`,
        conversation_id: "U123456abcdef",
        display_name: "林小姐",
        status,
        source_text: "客人摘要",
        draft_text: "原草稿",
        final_text: "最終稿內容",
        decided_at: "2026-08-03T10:30:00.000Z",
        decided_by: "console",
        annotation: "已確認",
        line_status: 200,
        created_at: "2026-08-03T10:00:00.000Z"
      });
      expect(card).toContain(`data-status="${status}"`);
      expect(card).toContain("林小姐");
      expect(card).toContain("客人摘要");
      expect(card).toContain("最終稿內容");
      expect(card).toContain("批核時間");
      expect(card).toContain("批核人");
      expect(card).toContain(status === "rejected" ? "不可原因" : "備註");
      expect(card).toContain("送達碼");
      expect(card).not.toContain("<button");
      expect(card).not.toContain("<textarea");
    }

    const sent = compileReviewCard("sent")({
      id: "review-sent",
      conversation_id: "U123456abcdef",
      display_name: "林小姐",
      status: "sent",
      draft_text: "第一行\n第二行完整內容",
      sent_at: "2026-08-03T11:30:00.000Z",
      line_status: 200
    });
    expect(sent).toContain('data-status="sent"');
    expect(sent).toContain("客人暱稱");
    expect(sent).toContain("林小姐");
    expect(sent).toContain("發出時間");
    expect(sent).toContain("2026/08/03");
    expect(sent).toContain("19:30");
    expect(sent).toContain("第一行\n第二行完整內容");
    expect(sent).toContain("送達狀態");
    expect(sent).toContain("LINE 已接受（200）");
    expect(sent).not.toContain("<button");
    expect(sent).not.toContain("<textarea");
  });

  it("shows the fixed duplicate-message notice only on the sent tab", () => {
    const sentNotice = compileSentReviewNotice("sent");
    const pendingNotice = compileSentReviewNotice("pending");

    expect(sentNotice).toContain("以下是系統已發出的訊息");
    expect(sentNotice).toContain("建議您親自致意");
    expect(pendingNotice).toBe("");
  });

  it("shows whether the reply came from the owner, LINE automatic reply, or Codex", () => {
    const render = compileReviewCard("line_replied");
    const base = {
      id: "source-review",
      conversation_id: "U123456abcdef",
      display_name: "林小姐",
      status: "line_replied",
      source_text: "客人訊息",
      draft_text: "回覆內容",
      created_at: "2026-08-09T03:00:00.000Z"
    };

    expect(render({ ...base, draft_kind: "line_oa_manual_reply" })).toContain("業主人工 LINE");
    expect(render({ ...base, draft_kind: "line_oa_auto_reply" })).toContain("LINE 自動");
    expect(render({ ...base, draft_kind: "line_oa_replied" })).toContain("舊資料未辨識");
    expect(compileReviewCard("sent")({
      ...base,
      status: "sent",
      draft_kind: "there_bridge_reply",
      sent_at: "2026-08-09T03:01:00.000Z",
      line_status: 200
    })).toContain("there · 系統回覆");
  });

  it("shows internal there attribution and the existing LINE answer beside a follow-up draft", () => {
    const rendered=compileReviewCard("pending")({id:"followup",conversation_id:"Ufixture",status:"pending",
      draft_kind:"there_bridge_reply",draft_text:"補答草稿",source_text:"原問題",
      line_ai_reply_text:"<script>不可執行</script>",created_at:"2026-11-01T08:00:00Z"});
    expect(rendered).toContain("there · 系統草稿");
    expect(rendered).toContain("LINE 已自動回覆，請確認是否需要補答");
    expect(rendered).toContain("&lt;script&gt;");
    expect(rendered).not.toContain("<script>不可執行</script>");
  });

  it.each(["order", "items", "unchanged"])("checks saved housekeeping contents before send: %s", async (changed) => {
    const marker = 'document.addEventListener("click",async function(e){';
    const body = consoleHtml.split(marker)[1].split('},true);')[0];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ok: true, sent: true})));
    const alert = vi.fn(), reload = vi.fn();
    const handler = new Function("fetch", "window", "localStorage", 'return async function(e){' + body + '}')(
      fetchMock, {alert, location: {reload}}, {getItem: () => "test-token"}
    );
    const card = {dataset: {checkinId: "request-test", originalOrder: "ORDER1", originalItems: '["兒童椅","澡盆"]'},
      querySelector: (selector: string) => ({value: selector === ".checkin-request-order"
        ? (changed === "order" ? "ORDER2" : "ORDER1")
        : (changed === "items" ? "兒童椅 ×2、澡盆" : "兒童椅、澡盆")})};
    const button = {dataset: {action: "checkin-request-send"}, disabled: false, closest: () => card};
    await handler({target: {closest: () => button}, preventDefault() {}, stopImmediatePropagation() {}});
    if(changed === "unchanged") {
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(reload).toHaveBeenCalledOnce();
    } else {
      expect(fetchMock).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledWith(expect.stringContaining("尚未儲存"));
      expect(button.disabled).toBe(false);
    }
  });

  it.each(["approved", "sending", "pending", "failed", "missing"])("does not announce delivery for a %s API result", async (status) => {
    const item = status === "missing" ? undefined : { status };
    const api = vi.fn(async () => new Response(JSON.stringify({ok: true, item}), {status: 200}));
    const notice = vi.fn();
    const load = vi.fn(async () => undefined);
    const handler = compileHandleClick({api, load, setNotice: notice});
    const card = {dataset: {reviewId: "queued"}, querySelector: (selector: string) =>
      selector === ".review-draft" ? {value: "回答", dataset: {original: "回答"}} : {value: ""}};
    const button = {dataset: {action: "review-approve"}, disabled: false, closest: () => card};
    await handler({target: {closest: () => button}});
    expect(notice).not.toHaveBeenCalledWith("已核可並發送");
    expect(load).toHaveBeenCalledOnce();
  });

  it("submits edited pending approvals with the annotation and reloads", async () => {
    const api = vi.fn(async () => new Response(JSON.stringify({ok:true,item:{status:"sent",sent_at:"2026-09-19T00:00:00Z",line_status:200}}), { status: 200 }));
    const load = vi.fn(async () => undefined);
    const notice = vi.fn();
    const handleClick = compileHandleClick({ api, load, setNotice: notice });
    const draft = { value: "修改後草稿", dataset: { original: "原始草稿" } };
    const annotation = { value: "請確認入住日" };
    const card = {
      dataset: { reviewId: "review-pending" },
      querySelector: (selector: string) => selector === ".review-draft" ? draft : annotation
    };
    const button = {
      dataset: { action: "review-approve" },
      disabled: false,
      closest: (selector: string) => selector === "[data-review-id]" ? card : null
    };

    await handleClick({
      target: { closest: (selector: string) => selector === "[data-action]" ? button : null }
    });

    expect(api).toHaveBeenCalledWith(
      "/admin/reply-review/review-pending/approve",
      {
        method: "POST",
        body: JSON.stringify({ actor: "console", annotation: "請確認入住日", edited_text: "修改後草稿" })
      }
    );
    expect(notice).toHaveBeenCalledWith("已核可並發送");
    expect(load).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(false);
  });

  it("sends the note itself as the final LINE reply and reloads the sent list", async () => {
    const api = vi.fn(async () => new Response(JSON.stringify({ok:true,item:{status:"sent",sent_at:"2026-09-19T00:00:00Z",line_status:200}}), { status: 200 }));
    const load = vi.fn(async () => undefined);
    const notice = vi.fn();
    const handleClick = compileHandleClick({ api, load, setNotice: notice });
    const note = { value: "這段備註直接回覆客人" };
    const errorBox = { textContent: "" };
    const card = {
      dataset: { reviewId: "review-note" },
      querySelector: (selector: string) => selector === ".review-note" ? note : errorBox
    };
    const button = {
      dataset: { action: "review-send-note" },
      disabled: false,
      closest: (selector: string) => selector === "[data-review-id]" ? card : null
    };

    await handleClick({
      target: { closest: (selector: string) => selector === "[data-action]" ? button : null }
    });

    expect(api).toHaveBeenCalledWith(
      "/admin/reply-review/review-note/decide-send",
      {
        method: "POST",
        body: JSON.stringify({
          actor: "console",
          action: "approve",
          edited_text: "這段備註直接回覆客人",
          annotation: "備註直接送出"
        })
      }
    );
    expect(notice).toHaveBeenCalledWith("備註已送出");
    expect(load).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(false);
  });

  it("does not move a reply to rejected while its note still has content", async () => {
    const api = vi.fn(async () => new Response("{}", { status: 200 }));
    const load = vi.fn(async () => undefined);
    const notice = vi.fn();
    const handleClick = compileHandleClick({ api, load, setNotice: notice });
    const draft = { value: "草稿", dataset: { original: "草稿" } };
    const note = { value: "請直接這樣回覆" };
    const card = {
      dataset: { reviewId: "review-reject" },
      querySelector: (selector: string) => selector === ".review-draft" ? draft : note
    };
    const button = {
      dataset: { action: "review-reject" },
      disabled: false,
      closest: (selector: string) => selector === "[data-review-id]" ? card : null
    };

    await handleClick({
      target: { closest: (selector: string) => selector === "[data-action]" ? button : null }
    });

    expect(api).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(
      "備註有內容時請按「送出備註」；若要進入不可區域，請先清空備註",
      true
    );
    expect(button.disabled).toBe(false);
  });

  it("requires and submits a separate reason when the owner chooses 不可", async () => {
    const api = vi.fn(async () => new Response("{}", { status: 200 }));
    const load = vi.fn(async () => undefined);
    const notice = vi.fn();
    const handleClick = compileHandleClick({ api, load, setNotice: notice });
    const draft = { value: "草稿", dataset: { original: "草稿" } };
    const note = { value: "" };
    const reason = { value: "業主已人工回覆" };
    const card = {
      dataset: { reviewId: "review-reject-reason" },
      querySelector: (selector: string) => selector === ".review-draft" ? draft
        : selector === ".review-note" ? note
          : reason
    };
    const button = {
      dataset: { action: "review-reject" },
      disabled: false,
      closest: (selector: string) => selector === "[data-review-id]" ? card : null
    };

    await handleClick({
      target: { closest: (selector: string) => selector === "[data-action]" ? button : null }
    });

    expect(api).toHaveBeenCalledWith(
      "/admin/reply-review/review-reject-reason/reject",
      {
        method: "POST",
        body: JSON.stringify({ actor: "console", annotation: "業主已人工回覆" })
      }
    );
    expect(notice).toHaveBeenCalledWith("已標記不可");
    expect(load).toHaveBeenCalledOnce();
  });

  it("blocks 不可 locally when its reason is empty", async () => {
    const api = vi.fn(async () => new Response("{}", { status: 200 }));
    const load = vi.fn(async () => undefined);
    const notice = vi.fn();
    const handleClick = compileHandleClick({ api, load, setNotice: notice });
    const draft = { value: "草稿", dataset: { original: "草稿" } };
    const note = { value: "" };
    const reason = { value: "   " };
    const card = {
      dataset: { reviewId: "review-reject-empty-reason" },
      querySelector: (selector: string) => selector === ".review-draft" ? draft
        : selector === ".review-note" ? note
          : reason
    };
    const button = {
      dataset: { action: "review-reject" },
      disabled: false,
      closest: (selector: string) => selector === "[data-review-id]" ? card : null
    };

    await handleClick({
      target: { closest: (selector: string) => selector === "[data-action]" ? button : null }
    });

    expect(api).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith("請先填寫不可原因", true);
  });

  it("loads the exact reply-review API when a status chip is selected", async () => {
    const api = vi.fn(async () => ({
      json: async () => ({ items: [{ id: "approved-1" }] })
    }));
    const source = extractBrowserFunction(consoleHtml, "loadReviewStatus");
    const loadReviewStatus = new Function(
      "REVIEW_STATUSES",
      "api",
      "setNotice",
      "document",
      "render",
      "err",
      `var reviewStatus="pending",reviewItems=[],reviewCounts={pending:3,approved:0,rejected:0,sent:0};${source};return loadReviewStatus;`
    )(
      replyReviewStatuses,
      api,
      vi.fn(),
      { getElementById: () => ({ textContent: "" }) },
      vi.fn(),
      (error: unknown) => String(error)
    ) as (status: string) => Promise<void>;

    await loadReviewStatus("approved");
    expect(api).toHaveBeenCalledWith("/admin/reply-review?status=approved");
  });

  it("loads pending/approved with the summary, sent/rejected one at a time, and leaves the LINE-replied tabs lazy", async () => {
    const started: Array<{ path: string; inFlight: string[] }> = [];
    const inFlight = new Set<string>();
    const api = vi.fn(async (path: string) => {
      started.push({ path, inFlight: [...inFlight] });
      inFlight.add(path);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight.delete(path);
      const status = new URL(path, "http://x").searchParams.get("status");
      const body = path === "/admin/console-summary"
        ? { role: "admin", today: "2026-11-04", odin: {} }
        : path.startsWith("/admin/bookings") ? { bookings: [] }
          : { items: [{ id: `${status}-1` }], truncated: status === "sent" };
      return { json: async () => body };
    });
    const element = () => ({ hidden: false, textContent: "", className: "", innerHTML: "" });
    const state = new Function(
      "REVIEW_PARALLEL_STATUSES", "REVIEW_SEQUENTIAL_STATUSES", "api", "hideLogin", "setNotice", "render", "err",
      "buildReviewedToday", "formatDateTime", "app", "roleEl", "syncEl", "document",
      `var summary=null,bookings=[],reviewItems=[],liveReviewPending=[],reviewedToday=[],reviewCounts={pending:0,approved:0,rejected:0,sent:0},reviewStatus="pending";${extractBrowserFunction(consoleHtml, "load")};return {load:load,get:function(){return {reviewCounts:reviewCounts,reviewItems:reviewItems,reviewedToday:reviewedToday}},select:function(s){reviewStatus=s}};`
    )(
      replyReviewParallelStatuses, replyReviewSequentialStatuses, api, vi.fn(), vi.fn(), vi.fn(), String,
      (rows: unknown[]) => rows, String, element(), element(), element(), { getElementById: element }
    ) as { load: () => Promise<void>; get: () => { reviewCounts: Record<string, unknown>; reviewItems: Array<{ id: string }>; reviewedToday: unknown[] }; select: (status: string) => void };

    await state.load();
    const paths = started.map((entry) => entry.path);
    expect(paths.slice(0, 4)).toEqual([
      "/admin/console-summary",
      "/admin/bookings?limit=1000",
      "/admin/reply-review?status=pending",
      "/admin/reply-review?status=approved"
    ]);
    expect(paths.slice(4)).toEqual(["/admin/reply-review?status=sent", "/admin/reply-review?status=rejected"]);
    expect(started[4].inFlight).toEqual([]);
    expect(started[5].inFlight).toEqual([]);
    expect(paths.some((path) => /owner_replied|line_replied/.test(path))).toBe(false);
    expect(state.get().reviewCounts).toMatchObject({ pending: 1, approved: 1, sent: "1+", rejected: 1 });
    expect(state.get().reviewCounts.line_replied).toBeUndefined();
    expect(state.get().reviewedToday).toHaveLength(2);

    // A reload while a lazy tab is open refreshes that tab too, still after the others.
    started.length = 0;
    state.select("line_replied");
    await state.load();
    expect(started.at(-1)).toEqual({ path: "/admin/reply-review?status=line_replied", inFlight: [] });
    expect(started.some((entry) => entry.path.includes("owner_replied"))).toBe(false);
    expect(state.get().reviewItems.map((item) => item.id)).toEqual(["line_replied-1"]);
  });

  it("shows an unknown count for unopened tabs and a plus sign for capped history", () => {
    const chips = compileReviewStatusChips("pending", { pending: 2, approved: 0, sent: "200+" as unknown as number });
    expect(chips).toContain('data-status="sent" role="tab" aria-selected="false">已發送<span class="count">200+</span>');
    expect(chips).toContain('data-status="line_replied" role="tab" aria-selected="false">LINE 已回覆<span class="count">—</span>');
    expect(chips).toContain('data-status="approved" role="tab" aria-selected="false">核可但未送達<span class="count">0</span>');
  });

  it("keeps the independent reply-review page from requesting every status at once", async () => {
    const html = await (await app.request("/admin/reply-review/page")).text();
    expect(html).not.toContain("Promise.all(statuses.map");
    expect(html).toContain('var order=["pending","approved"]');
  });

  it("keeps the independent reply-review page in sync with status tabs and read-only history", async () => {
    const response = await app.request("/admin/reply-review/page");
    const html = await response.text();

    expect(response.status).toBe(200);
    for (const status of replyReviewStatuses) {
      expect(html).toContain(`\"value\":\"${status.value}\"`);
      expect(html).toContain(`\"label\":\"${status.label}\"`);
    }
    expect(html).toContain("padding-bottom:40vh");
    expect(html).toContain("overflow-x:auto");
    expect(html).toContain("批核時間");
    expect(html).toContain("送達碼");
    expect(html).toContain("以下是系統已發出的訊息");
    expect(html).toContain("客人暱稱");
    expect(html).toContain("發出時間");
    expect(html).toContain("發出內容");
    expect(html).toContain("送達狀態");
    expect(html).toContain("white-space:pre-wrap");
    expect(html).toContain("width:100%");
    expect(html).toContain('class="review-note" rows="2"');
    expect(html).toContain('data-a="send-note"');
    expect(html).toContain('<div class="actions"><button data-a="approve">可</button><button class="danger" data-a="reject">不可</button><button class="secondary" data-a="send-note">送出備註</button>');
    expect(html).toContain('"/decide-send"');
    expect(html).toContain('b.dataset.a==="approve"?"/approve":"/reject"');
    expect(html).not.toContain('"/decide"');
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
  });

  it.each([undefined, "   ", "test-private-target"])("exposes only housekeeping configuration readiness: %s", async (target) => {
    const response = await app.request("/admin/console-summary", {
      method: "GET", headers: {"x-admin-token": adminToken}
    }, {ADMIN_API_TOKEN: adminToken, DB: new FakeD1Database() as unknown as D1Database,
      CLEANING_GROUP_TARGET: target});
    const payload = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(payload).checkin_delivery_configured).toBe(Boolean(target?.trim()));
    expect(payload).not.toContain("test-private-target");
  });

  it.each([false, true])("disables housekeeping reminders when the target is absent: %s", (configured) => {
    const render = new Function("summary", "checkinRequestItems", "ea", "eh", "empty", "formatDateTime",
      extractBrowserFunction(consoleHtml, "renderCheckinRequests") + ";return renderCheckinRequests();");
    const html = render({checkin_delivery_configured: configured, checkin_requests: [
      {id: "request", status: "confirmed", order_no: "ORDER1"}
    ]}, () => ["兒童椅"], String, String, String, String);
    expect(html.includes('data-action="checkin-request-send" disabled')).toBe(!configured);
    expect(html.includes("房務群發送目標尚未設定")).toBe(!configured);
    expect(html).toContain('data-action="checkin-request-confirm"');
  });

  it("returns an empty console summary across the Taipei day boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T16:05:00.000Z"));
    const db = new FakeD1Database();

    const response = await adminGet(db, "/admin/console-summary");
    const json = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({
      role: "admin",
      today: "2026-07-07",
      odin: {
        last_imported_at: null,
        imported_today: false,
        today_imported_count: 0
      },
      checkins_today: [],
      checkouts_today: [],
      pending_payments: [],
      pending_inquiries: [],
      today_dispatches: [],
      missing_door_codes: []
    });
  });

  it("summarizes today's checkins, checkouts, pending work, dispatches, and Odin imports", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T16:05:00.000Z"));
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE11111111111111111",
        checkin_date: "2026-07-07",
        checkout_date: "2026-07-08",
        customer_last_name: "林",
        customer_first_name: "小明",
        building: "一館",
        amount_unpaid: 3000,
        imported_at: "2026-07-06T16:01:00.000Z",
        booking_source: "官網訂單",
        source: "官網訂單",
        customer_source: null,
        door_code: null
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE22222222222222222",
        checkin_date: "2026-07-06",
        checkout_date: "2026-07-07",
        building: "二館",
        imported_at: "2026-07-06T15:59:00.000Z",
        booking_source: "手動訂單",
        source: "手動訂單",
        customer_source: "Line",
        door_code: "2468"
      })
    );
    db.seedPaymentEvent(paymentEvent({ id: "pay-pending", status: "pending", received_at: "2026-07-06T16:04:00.000Z" }));
    db.seedPaymentEvent(paymentEvent({ id: "pay-confirmed", status: "confirmed" }));
    db.seedDraftInquiry(draftInquiry({ id: "draft-pending-0000-4000-8000-000000000000", status: "pending" }));
    db.seedDraftInquiry(draftInquiry({ id: "draft-handled-0000-4000-8000-000000000000", status: "handled" }));
    db.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-today", dispatch_date: "2026-07-07" }));
    db.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-other", dispatch_date: "2026-07-08" }));

    const response = await adminGet(db, "/admin/console-summary");
    const json = (await response.json()) as {
      today: string;
      odin: { last_imported_at: string | null; imported_today: boolean; today_imported_count: number };
      checkins_today: StoredBooking[];
      checkouts_today: StoredBooking[];
      pending_payments: PaymentEvent[];
      pending_inquiries: DraftInquiryRow[];
      today_dispatches: CleaningDispatchRow[];
      missing_door_codes: StoredBooking[];
      role: "admin";
    };

    expect(response.status).toBe(200);
    expect(json.today).toBe("2026-07-07");
    expect(json.odin).toEqual({
      last_imported_at: "2026-07-06T16:01:00.000Z",
      imported_today: true,
      today_imported_count: 1
    });
    expect(json.checkins_today.map((row) => row.order_no)).toEqual(["OBE11111111111111111"]);
    expect(json.checkouts_today.map((row) => row.order_no)).toEqual(["OBE22222222222222222"]);
    expect(json.checkins_today[0]).toMatchObject({ booking_source: "官網訂單", customer_source: null });
    expect(json.checkouts_today[0]).toMatchObject({ booking_source: "手動訂單", customer_source: "Line" });
    expect(json.checkouts_today[0].door_code).toBe("2468");
    expect(json.pending_payments.map((row) => row.id)).toEqual(["pay-pending"]);
    expect(json.pending_inquiries.map((row) => row.id)).toEqual(["draft-pending-0000-4000-8000-000000000000"]);
    expect(json.today_dispatches.map((row) => row.id)).toEqual(["dispatch-today"]);
    expect(json.missing_door_codes.map((row) => row.order_no)).toEqual(["OBE11111111111111111"]);
    expect(json.role).toBe("admin");
  });

  it("lets a viewer read console summary without leaking door code values", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T16:05:00.000Z"));
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE33333333333333333",
        checkin_date: "2026-07-07",
        checkout_date: "2026-07-08",
        booking_source: "手動訂單",
        customer_source: "電話",
        door_code: "2468"
      })
    );

    const response = await viewerGet(db, "/admin/console-summary");
    const json = (await response.json()) as {
      role: "viewer";
      checkins_today: StoredBooking[];
      missing_door_codes: StoredBooking[];
    };

    expect(response.status).toBe(200);
    expect(json.role).toBe("viewer");
    expect(json.checkins_today).toHaveLength(1);
    expect(json.checkins_today[0]).toMatchObject({ booking_source: "手動訂單", customer_source: "電話" });
    expect(json.checkins_today[0].door_code).toBeNull();
    expect(json.missing_door_codes).toEqual([]);
    expect(JSON.stringify(json)).not.toContain("2468");
  });

  it("ignores viewer tokens when VIEWER_API_TOKEN is not configured", async () => {
    const db = new FakeD1Database();

    const response = await app.request(
      "/admin/console-summary",
      {
        method: "GET",
        headers: {
          "x-admin-token": viewerToken
        }
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );

    expect(response.status).toBe(401);
  });

  it("guards the booking history endpoint with a valid console token", async () => {
    const db = new FakeD1Database();
    const response = await app.request("/admin/bookings", { method: "GET" }, {
      ADMIN_API_TOKEN: adminToken,
      DB: db as unknown as D1Database
    });
    expect(response.status).toBe(401);
  });

  it("guards manual booking creation without an admin token", async () => {
    const db = new FakeD1Database();
    const response = await app.request("/admin/bookings", { method: "POST", body: "{}" }, {
      ADMIN_API_TOKEN: adminToken, DB: db as unknown as D1Database
    });
    expect(response.status).toBe(401);
  });

  it("validates required manual booking fields", async () => {
    const db = new FakeD1Database();
    const response = await adminPost(db, "/admin/bookings", { customer_name: "缺入住日" });
    expect(response.status).toBe(400);
  });

  it("creates a non-OBE manual booking and returns it from booking history", async () => {
    const db = new FakeD1Database();
    const created = await adminPost(db, "/admin/bookings", {
      customer_name: "測試客", checkin_date: "2026-07-25", checkout_date: "2026-07-26",
      building: "2館", room_type_raw: "包棟", total_amount: 5000, amount_received: 2000,
      amount_unpaid: 3000, customer_source: "LINE", note: "smoke"
    });
    const payload = await created.json() as { booking: StoredBooking };
    expect(created.status).toBe(201);
    expect(payload.booking.order_no).toMatch(/^M-\d{8}-[a-f0-9]{4}$/);
    expect(payload.booking.order_no).not.toMatch(/^OBE/);
    expect(payload.booking).toMatchObject({ booking_source: "手動訂單", customer_source: "LINE", manual_note: "smoke" });

    const listed = await adminGet(db, `/admin/bookings?q=${encodeURIComponent(payload.booking.order_no)}`);
    const listPayload = await listed.json() as { bookings: StoredBooking[] };
    expect(listPayload.bookings.map((row) => row.order_no)).toContain(payload.booking.order_no);
  });

  it("shows only door-code presence to viewers on the booking history endpoint", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "WITH-CODE", door_code: "2468" }));
    db.seedBooking(booking({ order_no: "WITHOUT-CODE", door_code: null }));
    const response = await viewerGet(db, "/admin/bookings");
    const json = await response.json() as { role: string; bookings: StoredBooking[] };
    expect(response.status).toBe(200);
    expect(json.role).toBe("viewer");
    expect(json.bookings.map((row) => row.door_code)).toEqual(["有", "無"]);
    expect(JSON.stringify(json)).not.toContain("2468");
  });

  it("filters booking history by check-in range, source, and guest query", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "MATCH", checkin_date: "2026-07-10", booking_source: "官網", customer_last_name: "林", customer_first_name: "小雨" }));
    db.seedBooking(booking({ order_no: "WRONG-SOURCE", checkin_date: "2026-07-10", booking_source: "Agoda", customer_last_name: "林", customer_first_name: "小雨" }));
    db.seedBooking(booking({ order_no: "WRONG-DATE", checkin_date: "2026-06-10", booking_source: "官網", customer_last_name: "林", customer_first_name: "小雨" }));
    const response = await adminGet(db, "/admin/bookings?from=2026-07-01&to=2026-07-31&source=%E5%AE%98%E7%B6%B2&q=%E5%B0%8F%E9%9B%A8");
    const json = await response.json() as { bookings: StoredBooking[] };
    expect(response.status).toBe(200);
    expect(json.bookings.map((row) => row.order_no)).toEqual(["MATCH"]);
  });

  it("lists stays overlapping a calendar month, including a booking that began in the prior month", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "CROSS-MONTH", checkin_date: "2026-07-30", checkout_date: "2026-08-03" }));
    db.seedBooking(booking({ order_no: "IN-MONTH", checkin_date: "2026-08-12", checkout_date: "2026-08-14" }));
    db.seedBooking(booking({ order_no: "PAST", checkin_date: "2026-07-01", checkout_date: "2026-07-02" }));

    const response = await adminGet(db, "/admin/bookings?stay_from=2026-08-01&stay_to=2026-08-31");
    const json = await response.json() as { bookings: StoredBooking[] };

    expect(response.status).toBe(200);
    expect(json.bookings.map((row) => row.order_no)).toEqual(["IN-MONTH", "CROSS-MONTH"]);
  });

  it("rejects viewer tokens on write endpoints", async () => {
    const db = new FakeD1Database();
    const writeRequests = [
      { path: "/admin/import-bookings", body: "not-xlsx" },
      { path: "/admin/bookings", body: JSON.stringify({ customer_name: "viewer", checkin_date: "2026-07-25" }) },
      { path: "/admin/bookings/OBE11111111111111111/door-code", body: JSON.stringify({ door_code: "2468" }) },
      { path: "/admin/draft-inquiries/auth1111/close", body: "{}" },
      { path: "/admin/payment-events/pay-pending/confirm", body: JSON.stringify({ order_no: "OBE11111111111111111" }) },
      { path: "/admin/payment-events/pay-pending/reject", body: "{}" },
      { path: "/admin/cleaning-dispatches/generate", body: "{}" },
      { path: "/admin/cleaning-dispatches/dispatch-1/send", body: "{}" },
      { path: "/admin/notifications/run", body: JSON.stringify({ job: "daily" }) },
      { path: "/admin/notify-manager", body: JSON.stringify({ text: "test" }) }
    ];

    for (const request of writeRequests) {
      const response = await app.request(
        request.path,
        {
          method: "POST",
          headers: {
            "x-admin-token": viewerToken,
            "content-type": "application/json"
          },
          body: request.body
        },
        {
          ADMIN_API_TOKEN: adminToken,
          VIEWER_API_TOKEN: viewerToken,
          DB: db as unknown as D1Database
        }
      );

      expect(response.status, request.path).toBe(401);
    }
  });

  it("closes a pending draft inquiry by an eight-character prefix", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draftInquiry({ id: "abcd1111-0000-4000-8000-000000000001" }));

    const response = await adminPost(db, "/admin/draft-inquiries/abcd1111/close");
    const json = (await response.json()) as { ok: true; closed_id: string };

    expect(response.status).toBe(200);
    expect(json).toEqual({ ok: true, closed_id: "abcd1111-0000-4000-8000-000000000001" });
    expect(db.draftInquiries[0].status).toBe("handled");
  });

  it("returns 409 for an ambiguous draft inquiry prefix and changes nothing", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draftInquiry({ id: "abcd1111-0000-4000-8000-000000000001" }));
    db.seedDraftInquiry(draftInquiry({ id: "abcd1111-0000-4000-8000-000000000002" }));

    const response = await adminPost(db, "/admin/draft-inquiries/abcd1111/close");

    expect(response.status).toBe(409);
    expect(db.draftInquiries.map((row) => row.status)).toEqual(["pending", "pending"]);
  });

  it("returns 404 for an unknown draft inquiry prefix", async () => {
    const db = new FakeD1Database();

    const response = await adminPost(db, "/admin/draft-inquiries/missing1/close");

    expect(response.status).toBe(404);
  });

  it("does not close a non-pending draft inquiry", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draftInquiry({ id: "done1111-0000-4000-8000-000000000001", status: "handled" }));

    const response = await adminPost(db, "/admin/draft-inquiries/done1111/close");

    expect(response.status).toBe(409);
    expect(db.draftInquiries[0].status).toBe("handled");
  });

  it("guards the admin console APIs with X-Admin-Token", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draftInquiry({ id: "auth1111-0000-4000-8000-000000000001" }));

    const summary = await app.request(
      "/admin/console-summary",
      { method: "GET" },
      { ADMIN_API_TOKEN: adminToken, DB: db as unknown as D1Database }
    );
    const close = await app.request(
      "/admin/draft-inquiries/auth1111/close",
      { method: "POST" },
      { ADMIN_API_TOKEN: adminToken, DB: db as unknown as D1Database }
    );
    const authorizedSummary = await adminGet(db, "/admin/console-summary");
    const authorizedClose = await adminPost(db, "/admin/draft-inquiries/auth1111/close");

    expect(summary.status).toBe(401);
    expect(close.status).toBe(401);
    expect(authorizedSummary.status).toBe(200);
    expect(authorizedClose.status).toBe(200);
  });
});

interface ReviewField {
  scrollHeight: number;
  style: { height: string; overflowY: string };
  scrollIntoView: (options?: { block?: string; behavior?: string }) => void;
}

function compileConsoleFunctions<Args extends unknown[], Result>(name: string): (...args: Args) => Result {
  const source = extractBrowserFunction(consoleHtml, name);
  return new Function(`${source}\nreturn ${name};`)() as (...args: Args) => Result;
}

function compileReviewStatusChips(
  status: string,
  counts: Record<string, number>
): string {
  const source = ["eh", "ea", "reviewStatusChips"].map((name) => extractBrowserFunction(consoleHtml, name)).join("\n");
  const render = new Function(
    "REVIEW_STATUSES",
    "reviewStatus",
    "reviewCounts",
    `${source}\nreturn reviewStatusChips;`
  )(replyReviewStatuses, status, counts) as () => string;
  return render();
}

function compileReviewCard(status: string): (item: Record<string, unknown>) => string {
  const source = ["eh", "ea", "formatDateTime", "reviewStatusLabel", "reviewGuestLabel", "lineDeliveryStatus", "reviewReplySource", "reviewSourceBadge", "reviewCard"]
    .map((name) => extractBrowserFunction(consoleHtml, name))
    .join("\n");
  return new Function(
    "summary",
    "reviewStatus",
    "REVIEW_STATUSES",
    `${source}\nreturn reviewCard;`
  )({ role: "admin" }, status, replyReviewStatuses) as (item: Record<string, unknown>) => string;
}

function compileSentReviewNotice(status: string): string {
  const source = extractBrowserFunction(consoleHtml, "sentReviewNotice");
  const render = new Function("reviewStatus", `${source}\nreturn sentReviewNotice;`)(status) as () => string;
  return render();
}

function compileHandleClick(dependencies: {
  api: (path: string, options?: unknown) => Promise<unknown>;
  load: () => Promise<unknown>;
  setNotice: (text: string, bad?: boolean) => void;
}): (event: unknown) => Promise<void> {
  const source = extractBrowserFunction(consoleHtml, "showReviewSendResult") + "\n" + extractBrowserFunction(consoleHtml, "handleClick");
  return new Function(
    "summary",
    "VIEWER_WRITE_ACTIONS",
    "VIEWER_WRITE_NOTICE",
    "setNotice",
    "api",
    "load",
    "loadReviewStatus",
    "err",
    `${source}\nreturn handleClick;`
  )(
    { role: "admin" },
    viewerWriteActions,
    viewerWriteNotice,
    dependencies.setNotice,
    dependencies.api,
    dependencies.load,
    vi.fn(),
    (error: unknown) => error instanceof Error ? error.message : String(error)
  ) as (event: unknown) => Promise<void>;
}

function extractBrowserFunction(source: string, name: string): string {
  let start = source.indexOf(`function ${name}(`);
  if (start < 0) {
    throw new Error(`function not found: ${name}`);
  }
  if (source.slice(Math.max(0, start - 6), start) === "async ") {
    start -= 6;
  }
  let depth = 0;
  let bodyStarted = false;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") {
      depth += 1;
      bodyStarted = true;
    } else if (source[index] === "}") {
      depth -= 1;
      if (bodyStarted && depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  throw new Error(`function not closed: ${name}`);
}

async function adminGet(db: FakeD1Database, path: string): Promise<Response> {
  return await app.request(
    path,
    {
      method: "GET",
      headers: {
        "x-admin-token": adminToken
      }
    },
    {
      ADMIN_API_TOKEN: adminToken,
      DB: db as unknown as D1Database
    }
  );
}

async function adminPost(db: FakeD1Database, path: string, body: unknown = {}): Promise<Response> {
  return await app.request(
    path,
    {
      method: "POST",
      headers: {
        "x-admin-token": adminToken,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    },
    {
      ADMIN_API_TOKEN: adminToken,
      DB: db as unknown as D1Database
    }
  );
}

async function viewerGet(db: FakeD1Database, path: string): Promise<Response> {
  return await app.request(
    path,
    {
      method: "GET",
      headers: {
        "x-admin-token": viewerToken
      }
    },
    {
      ADMIN_API_TOKEN: adminToken,
      VIEWER_API_TOKEN: viewerToken,
      DB: db as unknown as D1Database
    }
  );
}

function booking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  return {
    order_no: "OBE00000000000000000",
    ordered_at: null,
    checkin_date: "2026-07-07",
    checkout_date: "2026-07-08",
    customer_last_name: null,
    customer_first_name: null,
    room_type_raw: null,
    building: null,
    project_amount: null,
    room_revenue: null,
    venue_consumption: null,
    resale_product: null,
    extra_item: null,
    other_amount: null,
    addon_amount: null,
    discount_amount: null,
    total_amount: null,
    amount_received: null,
    amount_unpaid: null,
    refund_amount: null,
    self_cancel_fee: null,
    owlting_fee: null,
    booking_source: null,
    source: null,
    ota_order_no: null,
    customer_source: null,
    payment_method: null,
    payment_status: null,
    line_user_id: null,
    door_code: null,
    has_bbq: null,
    has_breakfast: null,
    breakfast_count: null,
    imported_at: "2026-07-06T16:00:00.000Z",
    created_at: "2026-07-06T16:00:00.000Z",
    ...overrides
  };
}

function paymentEvent(overrides: Partial<PaymentEvent> = {}): PaymentEvent {
  return {
    id: "payment-1",
    line_user_id: "Uline",
    image_message_id: "image-1",
    status: "pending",
    matched_order_no: null,
    note: null,
    received_at: "2026-07-06T16:00:00.000Z",
    confirmed_at: null,
    confirmed_by: null,
    ...overrides
  };
}

function draftInquiry(overrides: Partial<DraftInquiryRow> = {}): DraftInquiryRow {
  return {
    id: "draft1111-0000-4000-8000-000000000001",
    line_user_id: "Ucustomer",
    text: "想訂房 7/12 包棟",
    matched_keyword: "訂房",
    created_at: "2026-07-06T16:03:00.000Z",
    status: "pending",
    ...overrides
  };
}

function cleaningDispatch(overrides: Partial<CleaningDispatchRow> = {}): CleaningDispatchRow {
  return {
    id: "dispatch-1",
    order_no: "OBE00000000000000000",
    building: "一館",
    dispatch_date: "2026-07-07",
    has_bbq: 0,
    has_breakfast: 0,
    message_text: "派工單",
    status: "draft",
    created_at: "2026-07-06T16:00:00.000Z",
    sent_at: null,
    ...overrides
  };
}

interface CountRow {
  today_imported_count: number;
}

class FakeD1Database {
  readonly bookings = new Map<string, StoredBooking>();
  readonly paymentEvents = new Map<string, PaymentEvent>();
  readonly draftInquiries: DraftInquiryRow[] = [];
  readonly cleaningDispatches = new Map<string, CleaningDispatchRow>();

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, clone(row));
  }

  seedPaymentEvent(row: PaymentEvent): void {
    this.paymentEvents.set(row.id, clone(row));
  }

  seedDraftInquiry(row: DraftInquiryRow): void {
    this.draftInquiries.push(clone(row));
  }

  seedCleaningDispatch(row: CleaningDispatchRow): void {
    this.cleaningDispatches.set(row.id, clone(row));
  }
}

class FakeD1PreparedStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1Database,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeD1PreparedStatement {
    this.values = values;
    return this;
  }

  async run(): Promise<D1Result> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("insert into bookings")) {
      const columns = this.sql.match(/insert into bookings\s*\(([^)]+)\)/i)?.[1].split(",").map((value) => value.trim()) ?? [];
      const row = Object.fromEntries(columns.map((column, index) => [column, this.values[index]])) as unknown as StoredBooking;
      this.db.bookings.set(row.order_no, clone(row));
      return d1Result();
    }

    if (normalized.startsWith("update draft_inquiries set status")) {
      const [id] = this.values as [string];
      const row = this.db.draftInquiries.find((item) => item.id === id && item.status === "pending");
      if (row) {
        row.status = "handled";
      }
      return d1Result();
    }

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select value from app_settings where key")) {
      if (String(this.values[0]) === "there_auto_reply_paused") {
        return { value: "0" } as T;
      }
      return null;
    }

    if (normalized.startsWith("select order_no from bookings where order_no = ?")) {
      const row = this.db.bookings.get(String(this.values[0]));
      return (row ? { order_no: row.order_no } : null) as T | null;
    }

    if (normalized.startsWith("select max(imported_at)")) {
      const imported = [...this.db.bookings.values()]
        .map((row) => row.imported_at)
        .filter((value): value is string => typeof value === "string")
        .sort((a, b) => b.localeCompare(a))[0] ?? null;
      return { last_imported_at: imported } as T;
    }

    if (normalized.startsWith("select count(*) as today_imported_count")) {
      const [startIso, endIso] = this.values as [string, string];
      const count = [...this.db.bookings.values()].filter(
        (row) => row.imported_at >= startIso && row.imported_at < endIso
      ).length;
      return { today_imported_count: count } as CountRow as T;
    }

    if (normalized.startsWith("select count(*) as total") && normalized.includes("from there_inbox")) {
      return { total: 0, distinct_senders: 0, last_24h: 0, latest_at: null } as T;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from bookings") && normalized.includes(" limit ? offset ?")) {
      let rows = [...this.db.bookings.values()];
      let valueIndex = 0;
      if (normalized.includes("coalesce(nullif(checkout_date, ''), checkin_date) >= ?")) {
        const stayTo = String(this.values[valueIndex++]);
        const stayFrom = String(this.values[valueIndex++]);
        rows = rows.filter((row) => {
          const checkin = String(row.checkin_date ?? "");
          const checkout = String(row.checkout_date ?? row.checkin_date ?? "");
          return checkin <= stayTo && checkout >= stayFrom;
        });
      } else if (normalized.includes("checkin_date >= ?")) {
        const from = String(this.values[valueIndex++]);
        rows = rows.filter((row) => String(row.checkin_date ?? "") >= from);
      }
      if (!normalized.includes("coalesce(nullif(checkout_date, ''), checkin_date) >= ?") && normalized.includes("checkin_date <= ?")) {
        const to = String(this.values[valueIndex++]);
        rows = rows.filter((row) => String(row.checkin_date ?? "") <= to);
      }
      if (normalized.includes("coalesce(booking_source, source, customer_source, '') = ?")) {
        const source = String(this.values[valueIndex++]);
        rows = rows.filter((row) => (row.booking_source ?? row.source ?? row.customer_source ?? "") === source);
      }
      if (normalized.includes("lower(order_no) like ?")) {
        const pattern = String(this.values[valueIndex++]).replaceAll("%", "");
        valueIndex += 2;
        const phonePattern = String(this.values[valueIndex++]).replaceAll("%", "");
        rows = rows.filter((row) => {
          const phone = String(row.customer_phone ?? "");
          const phoneDigits = phone.replace(/\D/g, "");
          return row.order_no.toLowerCase().includes(pattern)
            || `${row.customer_last_name ?? ""}${row.customer_first_name ?? ""}`.toLowerCase().includes(pattern)
            || phone.toLowerCase().includes(pattern)
            || (Boolean(phonePattern) && phoneDigits.includes(phonePattern));
        });
      }
      const limit = Number(this.values[valueIndex++]);
      const offset = Number(this.values[valueIndex]);
      rows.sort((a, b) => String(b.checkin_date ?? "").localeCompare(String(a.checkin_date ?? "")) || a.order_no.localeCompare(b.order_no));
      return d1Result(rows.slice(offset, offset + limit) as T[]);
    }

    if (normalized.startsWith("select * from bookings where checkin_date = ? and")) {
      const [date] = this.values as [string];
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.checkin_date === date && !(row.door_code ?? "").trim())
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select * from bookings where checkin_date")) {
      const [date] = this.values as [string];
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.checkin_date === date)
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select * from bookings where checkout_date")) {
      const [date] = this.values as [string];
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.checkout_date === date)
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select * from payment_events where status = 'pending'")) {
      return d1Result(
        [...this.db.paymentEvents.values()]
          .filter((row) => row.status === "pending")
          .sort((a, b) => b.received_at.localeCompare(a.received_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from draft_inquiries where lower(id) like")) {
      const [pattern] = this.values as [string];
      const prefix = pattern.replace(/%$/, "");
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.id.toLowerCase().startsWith(prefix))
          .sort((a, b) => a.id.localeCompare(b.id)) as T[]
      );
    }

    if (normalized.startsWith("select * from draft_inquiries where status = 'pending'")) {
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.status === "pending")
          .sort((a, b) => b.created_at.localeCompare(a.created_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from cleaning_dispatches where dispatch_date")) {
      const [date] = this.values as [string];
      return d1Result(
        [...this.db.cleaningDispatches.values()]
          .filter((row) => row.dispatch_date === date)
          .sort((a, b) => a.building.localeCompare(b.building) || a.created_at.localeCompare(b.created_at)) as T[]
      );
    }

    if (normalized.includes("from checkin_requests")) {
      return d1Result([]);
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T = unknown>(results: T[] = []): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      served_by: "fake",
      duration: 0,
      changes: 1,
      last_row_id: 0,
      changed_db: true,
      size_after: 0,
      rows_read: 0,
      rows_written: 1
    }
  };
}

function clone<T>(value: T): T {
  return value === null ? value : JSON.parse(JSON.stringify(value));
}
