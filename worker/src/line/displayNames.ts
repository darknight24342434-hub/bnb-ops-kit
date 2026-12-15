import type { Env } from "../config";

interface LineDisplayNameRow {
  display_name: string;
}

interface LineProfileResponse {
  displayName?: unknown;
}

export interface LineConversationItem {
  conversation_id: string;
  source_display_name?: string | null;
}

export type WithLineDisplayName<T> = T & { display_name: string | null };

const lineProfileApiBase = "https://api.line.me/v2/bot/profile";

export async function addLineDisplayNames<T extends LineConversationItem>(
  env: Env,
  db: D1Database,
  items: T[]
): Promise<Array<WithLineDisplayName<T>>> {
  const lookups = new Map<string, Promise<string | null>>();

  for (const item of items) {
    const sourceDisplayName = item.source_display_name?.trim();
    if (!sourceDisplayName && !lookups.has(item.conversation_id)) {
      lookups.set(item.conversation_id, getLineDisplayName(env, db, item.conversation_id));
    }
  }

  const displayNames = new Map<string, string | null>();
  await Promise.all(
    [...lookups].map(async ([lineUserId, lookup]) => {
      displayNames.set(lineUserId, await lookup);
    })
  );

  return items.map((item) => ({
    ...item,
    display_name: item.source_display_name?.trim() || displayNames.get(item.conversation_id) || null
  }));
}

export async function getLineDisplayName(env: Env, db: D1Database, lineUserId: string): Promise<string | null> {
  try {
    const cached = await db
      .prepare("SELECT display_name FROM line_display_names WHERE line_user_id = ?")
      .bind(lineUserId)
      .first<LineDisplayNameRow>();
    if (cached) {
      return cached.display_name;
    }

    if (!env.LINE_CHANNEL_ACCESS_TOKEN) {
      return null;
    }

    // callLineApi is intentionally for outbound message POSTs and enforces the 423
    // global send pause. Profile lookup is read-only, so it must bypass that send gate.
    const response = await fetch(`${lineProfileApiBase}/${encodeURIComponent(lineUserId)}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
      }
    });
    if (!response.ok) {
      return null;
    }

    const profile = (await response.json()) as LineProfileResponse;
    const displayName = typeof profile.displayName === "string" ? profile.displayName.trim() : "";
    if (!displayName) {
      return null;
    }

    const fetchedAt = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO line_display_names (line_user_id, display_name, fetched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(line_user_id) DO UPDATE SET
           display_name = excluded.display_name,
           fetched_at = excluded.fetched_at`
      )
      .bind(lineUserId, displayName, fetchedAt)
      .run();

    return displayName;
  } catch (error) {
    console.warn("line.profile_lookup.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return null;
  }
}
