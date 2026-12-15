export function validBookingDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function validBookingPeople(adults: unknown, ages: unknown): ages is number[] {
  return Number.isInteger(adults) && Number(adults) >= 1 && Number(adults) <= 99 &&
    Array.isArray(ages) && ages.length <= 99 && ages.every(age => Number.isInteger(age) && age >= 0 && age <= 17);
}

export const pilotCatalog = {
  version: 'pilot-1', testMode: true,
  properties: [{ id: 'demo-property', name: '測試館別（示意）', plans: [{ id: 'demo-whole', name: '包棟詢問（測試方案，非正式房源）' }] }]
};
export type BookingInquiry = {
  schemaVersion: '1'; type: 'booking_inquiry'; propertyId: string; stayPlanId: string;
  checkIn: string; checkOut: string; adults: number; childrenAges: number[]; extras: string[]; note: string;
};
export class GuestError extends Error {
  constructor(public code: string, public status: 400 | 401 | 403 | 404 | 409 | 422 | 503, public fields?: Record<string, string>) { super(code); }
}
export function taipeiToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  return ['year','month','day'].map(key => parts.find(p => p.type === key)!.value).join('-');
}
export function validateBookingInquiry(value: unknown, today = taipeiToday()): BookingInquiry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GuestError('invalid_body', 400);
  const data = value as Record<string, unknown>, fields: Record<string,string> = {};
  const allowed = ['schemaVersion','type','propertyId','stayPlanId','checkIn','checkOut','adults','childrenAges','extras','note'];
  if (Object.keys(data).some(key => !allowed.includes(key))) fields.body = '含有不支援的欄位，請重新整理後重試。';
  if (data.schemaVersion !== '1' || data.type !== 'booking_inquiry') fields.type = '僅支援第一版訂房詢問。';
  if (!pilotCatalog.properties.some(p => p.id === data.propertyId && p.plans.some(plan => plan.id === data.stayPlanId))) fields.stayPlanId = '請選擇有效的測試方案。';
  if (!validBookingDate(data.checkIn) || !validBookingDate(today) || data.checkIn < today) fields.checkIn = '入住日須為今日或之後的有效日期。';
  if (!validBookingDate(data.checkOut) || !validBookingDate(data.checkIn) || String(data.checkOut) <= data.checkIn) fields.checkOut = '退房日須晚於入住日。';
  if (!validBookingPeople(data.adults, data.childrenAges)) fields.people = '成人須為 1–99 位，兒童最多 99 位，年齡須逐位填寫 0–17 歲；輸入上限不代表房屋容量。';
  const extras = data.extras;
  if (!Array.isArray(extras) || extras.length > 4 || new Set(extras).size !== extras.length || extras.some(x => !['extra_bed','baby_supplies','pet','other'].includes(String(x)) || typeof x !== 'string')) fields.extras = '請選擇支援的需求且勿重複。';
  if (data.note !== undefined && (typeof data.note !== 'string' || data.note.length > 500)) fields.note = '補充說明限 500 字。';
  if (Object.keys(fields).length) throw new GuestError('validation_failed', 422, fields);
  return {
    schemaVersion:'1',type:'booking_inquiry',propertyId:data.propertyId as string,stayPlanId:data.stayPlanId as string,
    checkIn:data.checkIn as string,checkOut:data.checkOut as string,adults:data.adults as number,
    childrenAges:[...data.childrenAges as number[]],extras:[...extras as string[]].sort(),note:(data.note as string ?? '').trim()
  };
}
