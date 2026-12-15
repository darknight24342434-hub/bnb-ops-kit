import { validBookingDate as validDate, validBookingPeople } from '../guest/validation';

export type BookingState = {
  step: "dates" | "people" | "needs" | "confirm" | "done" | "cancelled";
  checkin?: string;
  checkout?: string;
  adults?: number;
  children?: number;
  childAges?: number[];
  needs?: string;
};

type AdvanceResult = { state: BookingState; reply: string; completed: boolean } | null;

const BRAND = "範例民宿管家";
const START_REPLY = `${BRAND}為您記錄包棟訂房詢問。請提供入住與退房日期，格式：YYYY-MM-DD YYYY-MM-DD。`;
const LIMIT_REPLY = "請重新輸入，單項人數請勿超過 99；這是輸入上限，不代表房屋可容納人數或房況。";

function dateOrdinal(value: string): number {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function result(state: BookingState, reply: string, completed = false): AdvanceResult {
  return { state, reply: reply.slice(0, 2000), completed };
}

function confirmation(state: BookingState): string {
  const ages = state.children ? `；兒童年齡：${state.childAges!.join("、")}` : "";
  return `請確認包棟詢問：入住 ${state.checkin}，退房 ${state.checkout}；成人 ${state.adults} 位、兒童 ${state.children} 位${ages}；特殊需求：${state.needs || "無"}。回覆「確認」送出，或回覆「修改日期／修改人數／修改需求」；也可回覆「booking:start」重新開始。`;
}

export function advanceBooking(state: BookingState | null, input: string, today: string): AdvanceResult {
  const text = input.trim();
  if (text === "booking:start" || text === "訂房詢問") return result({ step: "dates" }, START_REPLY);
  if (state === null) return null;
  if (state.step === "done" || state.step === "cancelled") return null;
  if (text === "booking:cancel" || text === "取消詢問") {
    return result({ ...state, step: "cancelled" }, `${BRAND}已取消本次訂房詢問。`);
  }

  if (state.step === "dates") {
    const dates = /^(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2})$/.exec(text);
    if (!dates || !validDate(dates[1]) || !validDate(dates[2]) || !validDate(today) || dates[1] < today || dateOrdinal(dates[2]) <= dateOrdinal(dates[1])) {
      return result(state, "日期格式或順序不正確。請提供有效日期，且入住日不得早於今日、退房日須晚於入住日；格式：YYYY-MM-DD YYYY-MM-DD。");
    }
    return result({ ...state, step: "people", checkin: dates[1], checkout: dates[2], adults: undefined, children: undefined, childAges: undefined, needs: undefined }, "請提供人數及兒童年齡，格式：成人 2，兒童 1；兒童年齡：5。沒有兒童請填「成人 2，兒童 0；兒童年齡：無」。年齡須逐位列出，範圍 0–17。");
  }

  if (state.step === "people") {
    const people = /^成人\s*(\d+)\s*[，,;；]\s*兒童\s*(\d+)\s*[；;]\s*兒童年齡\s*[:：]\s*(無|\d+(?:\s*[,，、 ]\s*\d+)*)$/u.exec(text);
    if (!people) return result(state, `格式不正確。${LIMIT_REPLY} 請照格式輸入：成人 2，兒童 1；兒童年齡：5。`);
    const adults = Number(people[1]);
    const children = Number(people[2]);
    const ages = people[3] === "無" ? [] : people[3].split(/\s*[,，、 ]\s*/).map(Number);
    if (!validBookingPeople(adults, ages) || children !== ages.length) {
      return result(state, `人數或兒童年齡不符合格式。${LIMIT_REPLY} 成人至少 1 位；兒童年齡須逐位提供且介於 0–17。`);
    }
    return result({ ...state, step: "needs", adults, children, childAges: ages }, "請描述特殊需求；沒有需求請回覆「無」。這是包棟詢問，房況與報價仍待確認。");
  }

  if (state.step === "needs") {
    if (!text) return result(state, "請描述特殊需求；沒有需求請回覆「無」。");
    if (text.length > 500) return result(state, "特殊需求請控制在 500 字內，再重新送出。");
    const next = { ...state, step: "confirm" as const, needs: text === "無" ? "" : text };
    return result(next, confirmation(next));
  }

  if (state.step === "confirm") {
    if (text === "修改日期") return result({ step: "dates" }, "請重新提供入住與退房日期，格式：YYYY-MM-DD YYYY-MM-DD。人數、年齡及需求會一併清除。");
    if (text === "修改人數") return result({ ...state, step: "people", adults: undefined, children: undefined, childAges: undefined, needs: undefined }, "請重新提供人數及兒童年齡，格式：成人 2，兒童 1；兒童年齡：5。需求會一併清除。");
    if (text === "修改需求") return result({ ...state, step: "needs", needs: undefined }, "請重新描述特殊需求；沒有需求請回覆「無」。");
    if (text === "確認" || text === "送出" || text === "確認送出") {
      if (!state.checkin || !state.checkout || !validDate(today) || state.checkin < today) {
        return result({ step: "dates" }, "原訂入住日期已不適用，請重新提供入住與退房日期：YYYY-MM-DD YYYY-MM-DD。");
      }
      return result({ ...state, step: "done" }, "已收到訂房詢問，房況與報價待確認，尚未成立訂單。", true);
    }
    return result(state, `請回覆「確認」送出，或「修改日期／修改人數／修改需求」。${confirmation(state)}`);
  }
  return null;
}
