import { getThereReplyPriority } from "./there";

export interface InternalLineIdentity {
  line_user_id: string;
  label: "owner" | "test" | string;
  verified_by: string;
  verified_at: string;
  protected: boolean;
}

export const INTERNAL_LINE_IDS_KEY = "internal_line_ids";

// 只能當設定列尚未建立時的種子，不可當讀取失敗時的替代品。
const defaultInternalLineIdentities: InternalLineIdentity[] = [
  {
    line_user_id: "U00000000000000000000000000000001",
    label: "test",
    verified_by: "system_default",
    verified_at: "2026-07-29T00:00:00.000Z",
    protected: true
  },
  {
    line_user_id: "U00000000000000000000000000000002",
    label: "owner",
    verified_by: "system_default",
    verified_at: "2026-07-29T00:00:00.000Z",
    protected: true
  }
];

export async function listInternalLineIdentities(db: D1Database): Promise<InternalLineIdentity[]> {
  let row: { value: string } | null;
  try {
    row = await db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .bind(INTERNAL_LINE_IDS_KEY)
      .first<{ value: string }>();
  } catch (error) {
    console.warn("internal_line_ids.load_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    // 這裡 fallback 的方向不能反過來：讀不到設定時，只能退回預設清單，讓不在預設清單裡的內部人暫時被當成客人。
    // 這個代價是多送一則不該送的自動回覆，並把他算進待回客人數；難看，但訊息至少有被處理。
    // 若為了「fail-closed」改成讀不到就一律當內部人，真客人的訊息會被靜默丟掉，不建單、不通知，也沒有人知道有人寫信進來。
    // 所以這不是可接受而已，而是唯一正確的失效方向；把它改掉，是把難看的錯換成看不見的錯。
    // catch 已用 internal_line_ids.load_failed 留痕，不是無聲失敗；但目前只有一行 log，事後無法回答「被當成客人持續了多久」，這是已知待辦，不是缺陷。
    return defaultInternalLineIdentities.map((identity) => ({ ...identity }));
  }
  if (!row) {
    return defaultInternalLineIdentities.map((identity) => ({ ...identity }));
  }
  return parseInternalLineIdentities(row.value);
}

export async function isInternalLineUser(db: D1Database, lineUserId: string | null | undefined): Promise<boolean> {
  const normalized = normalizeLineUserId(lineUserId);
  if (!normalized) {
    return false;
  }
  const identities = await listInternalLineIdentities(db);
  return identities.some((identity) => identity.line_user_id === normalized);
}

// 內部身分排除的本意只限於「客人待遇」；there_reply_allowlist 是管理者更明確的意思表示，必須優先。
// 已讀白名單參數供同一流程仍需使用白名單的呼叫點傳入，避免重讀並保留既有失敗處理語意。
export async function isExcludedFromGuestTreatment(
  db: D1Database,
  lineUserId: string | null | undefined,
  loadedReplyAllowlist?: readonly string[]
): Promise<boolean> {
  const normalized = normalizeLineUserId(lineUserId);
  if (!normalized || !(await isInternalLineUser(db, normalized))) {
    return false;
  }
  const allowlist = loadedReplyAllowlist ?? (await loadGuestTreatmentAllowlist(db));
  if (allowlist === null) {
    // 白名單暫時讀不到時沿用舊行為：內部身分仍排除，不讓一次設定讀取失敗拖垮 webhook。
    return true;
  }
  return !allowlist.includes(normalized);
}

// SQL 清單與逐筆 isExcludedFromGuestTreatment 共用同一份白名單失敗語意：
// 只排除「內部身分且不在白名單」；白名單讀不到時則安全退回排除全部內部身分。
export async function guestOnlyExclusionSql(
  db: D1Database,
  columnName: string
): Promise<{ sql: string; values: string[] }> {
  const identities = await listInternalLineIdentities(db);
  const allowlist = await loadGuestTreatmentAllowlist(db);
  const allowlistedIds = new Set(allowlist ?? []);
  const values = identities
    .map((identity) => normalizeLineUserId(identity.line_user_id))
    .filter((lineUserId) => lineUserId && !allowlistedIds.has(lineUserId));

  if (values.length === 0) {
    return { sql: "", values: [] };
  }
  return {
    sql: `AND COALESCE(${columnName}, '') NOT IN (${values.map(() => "?").join(", ")})`,
    values
  };
}

export async function upsertInternalLineIdentity(
  db: D1Database,
  input: { lineUserId: string; label?: string | null; verifiedBy?: string | null; protected?: boolean | null },
  now = new Date()
): Promise<InternalLineIdentity[]> {
  const lineUserId = normalizeLineUserId(input.lineUserId);
  if (!lineUserId) {
    throw new InternalIdentityInputError("line_user_id_required");
  }
  const label = normalizeLabel(input.label);
  const verifiedBy = normalizeVerifiedBy(input.verifiedBy);
  const verifiedAt = now.toISOString();
  const protectedIdentity = input.protected ?? label === "owner";
  const identities = await loadInternalLineIdentitiesForMutation(db);
  const existing = identities.find((identity) => identity.line_user_id === lineUserId);
  if (existing) {
    existing.label = label;
    existing.verified_by = verifiedBy;
    existing.verified_at = verifiedAt;
    existing.protected = protectedIdentity;
  } else {
    identities.push({ line_user_id: lineUserId, label, verified_by: verifiedBy, verified_at: verifiedAt, protected: protectedIdentity });
  }
  return saveInternalLineIdentities(db, identities, now);
}

export async function removeInternalLineIdentity(
  db: D1Database,
  lineUserId: string,
  options: { confirmLineUserId?: string | null; allowProtected?: boolean | null } = {},
  now = new Date()
): Promise<InternalLineIdentity[]> {
  const normalized = normalizeLineUserId(lineUserId);
  if (!normalized) {
    throw new InternalIdentityInputError("line_user_id_required");
  }
  if (normalizeLineUserId(options.confirmLineUserId) !== normalized) {
    throw new InternalIdentityInputError("delete_confirmation_required");
  }
  const identities = await loadInternalLineIdentitiesForMutation(db);
  const existing = identities.find((identity) => identity.line_user_id === normalized);
  if (!existing) {
    throw new InternalIdentityInputError("line_user_id_not_found");
  }
  if (isProtectedIdentity(existing) && options.allowProtected !== true) {
    throw new InternalIdentityInputError("protected_identity_requires_override");
  }
  return saveInternalLineIdentities(
    db,
    identities.filter((identity) => identity.line_user_id !== normalized),
    now
  );
}

export function parseInternalLineIdentities(value: string | null | undefined): InternalLineIdentity[] {
  const trimmed = (value ?? "").trim();
  if (!trimmed) {
    return [];
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return dedupeInternalLineIdentities(parsed.map(parseIdentityItem).filter(isIdentity));
    }
  } catch {
    // Fall through to legacy comma-separated parsing.
  }

  return dedupeInternalLineIdentities(
    trimmed
      .split(",")
      .map((item): InternalLineIdentity | null => {
        const lineUserId = normalizeLineUserId(item);
        return lineUserId
          ? {
              line_user_id: lineUserId,
              label: "internal",
              verified_by: "legacy_app_settings",
              verified_at: "unknown",
              protected: false
            }
          : null;
      })
      .filter(isIdentity)
  );
}

async function loadGuestTreatmentAllowlist(db: D1Database): Promise<readonly string[] | null> {
  try {
    return await getThereReplyPriority(db);
  } catch (error) {
    console.warn("guest_treatment.reply_allowlist_load_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return null;
  }
}

async function saveInternalLineIdentities(
  db: D1Database,
  identities: InternalLineIdentity[],
  now: Date
): Promise<InternalLineIdentity[]> {
  const normalized = dedupeInternalLineIdentities(identities);
  await db
    .prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    .bind(INTERNAL_LINE_IDS_KEY, JSON.stringify(normalized), now.toISOString())
    .run();
  return normalized;
}

// 這條路徑會接著寫回 app_settings，所以讀取拋錯代表「我不知道現在清單上有誰」。
// 原本錯在這時若改用寫死的預設清單當基底寫回去，會把資料庫中其他身分靜默刪掉。
// listInternalLineIdentities 是唯讀判斷路徑，保留 fallback 是刻意的，因為它不會寫入；兩者差別不是疏漏。
// 不要把這兩個函式合併，否則會重新引入「讀取失敗後用預設清單覆寫並刪掉既有成員」的缺陷。
async function loadInternalLineIdentitiesForMutation(db: D1Database): Promise<InternalLineIdentity[]> {
  let row: { value: string } | null;
  try {
    row = await db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .bind(INTERNAL_LINE_IDS_KEY)
      .first<{ value: string }>();
  } catch (error) {
    console.warn("internal_line_ids.mutation_load_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    throw new Error("內部身分清單讀取失敗，已中止，沒有寫入 app_settings。請稍後重試。");
  }
  if (!row) {
    return defaultInternalLineIdentities.map((identity) => ({ ...identity }));
  }
  return parseInternalLineIdentities(row.value);
}

function parseIdentityItem(item: unknown): InternalLineIdentity | null {
  if (typeof item === "string") {
    const lineUserId = normalizeLineUserId(item);
    return lineUserId
      ? {
          line_user_id: lineUserId,
          label: "internal",
          verified_by: "legacy_app_settings",
          verified_at: "unknown",
          protected: false
        }
      : null;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return null;
  }
  const input = item as Record<string, unknown>;
  const lineUserId = normalizeLineUserId(
    typeof input.line_user_id === "string"
      ? input.line_user_id
      : typeof input.userId === "string"
        ? input.userId
        : typeof input.id === "string"
          ? input.id
          : ""
  );
  if (!lineUserId) {
    return null;
  }
  return {
    line_user_id: lineUserId,
    label: normalizeLabel(typeof input.label === "string" ? input.label : null),
    verified_by: normalizeVerifiedBy(typeof input.verified_by === "string" ? input.verified_by : typeof input.added_by === "string" ? input.added_by : null),
    verified_at:
      typeof input.verified_at === "string" && input.verified_at.trim()
        ? input.verified_at.trim()
        : typeof input.added_at === "string" && input.added_at.trim()
          ? input.added_at.trim()
          : "unknown",
    protected: typeof input.protected === "boolean" ? input.protected : normalizeLabel(typeof input.label === "string" ? input.label : null) === "owner"
  };
}

function dedupeInternalLineIdentities(identities: InternalLineIdentity[]): InternalLineIdentity[] {
  const byId = new Map<string, InternalLineIdentity>();
  for (const identity of identities) {
    const lineUserId = normalizeLineUserId(identity.line_user_id);
    if (!lineUserId) {
      continue;
    }
    byId.set(lineUserId, {
      line_user_id: lineUserId,
      label: normalizeLabel(identity.label),
      verified_by: normalizeVerifiedBy(identity.verified_by),
      verified_at: identity.verified_at?.trim() || "unknown",
      protected: Boolean(identity.protected)
    });
  }
  return [...byId.values()].sort((a, b) => a.line_user_id.localeCompare(b.line_user_id));
}

function normalizeLineUserId(value: string | null | undefined): string {
  return (value ?? "").trim();
}

function normalizeLabel(value: string | null | undefined): string {
  const normalized = (value ?? "").trim();
  return normalized || "internal";
}

function normalizeVerifiedBy(value: string | null | undefined): string {
  const normalized = (value ?? "").trim();
  return normalized || "admin";
}

function isProtectedIdentity(identity: InternalLineIdentity): boolean {
  return identity.protected || identity.label === "owner";
}

function isIdentity(value: InternalLineIdentity | null): value is InternalLineIdentity {
  return Boolean(value?.line_user_id);
}

export class InternalIdentityInputError extends Error {
  constructor(readonly code: "line_user_id_required" | "delete_confirmation_required" | "line_user_id_not_found" | "protected_identity_requires_override") {
    super(code);
  }
}
