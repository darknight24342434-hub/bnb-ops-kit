export interface Env {
  LINE_CHANNEL_SECRET?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  LINE_RELAY_URL?: string;
  LINE_RELAY_TOKEN?: string;
  LOCAL_PRIMARY_MODE?: string;
  // Opt-in pilot only. No production configuration is changed by adding these.
  LINE_WORKFLOW_ENABLED?: string;
  LINE_WORKFLOW_TEST_USERS?: string;
  LOCAL_ORIGIN_URL?: string;
  LOCAL_ORIGIN_TOKEN?: string;
  /** Milliseconds the edge waits for local-node response headers; default 10000. */
  LOCAL_ORIGIN_TIMEOUT_MS?: string;
  ADMIN_API_TOKEN?: string;
  ODIN_IMPORT_TOKEN?: string;
  BOOKING_EVIDENCE_TOKEN?: string;
  BOOKING_EVIDENCE_HMAC_KEY?: string;
  VIEWER_API_TOKEN?: string;
  MANAGER_NOTIFY_TARGET?: string;
  CLEANING_GROUP_TARGET?: string;
  ANTHROPIC_API_KEY?: string;
  THERE_BRIDGE_TOKEN?: string;
  NOTIFICATION_RETRY_DELAYS_MS?: string;
  DB?: D1Database;
}

export interface LineConfig {
  channelSecret: string;
  channelAccessToken?: string;
}

export function getLineConfig(env: Env): LineConfig {
  if (!env.LINE_CHANNEL_SECRET) {
    throw new Error("LINE_CHANNEL_SECRET is not configured");
  }

  return {
    channelSecret: env.LINE_CHANNEL_SECRET,
    channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN
  };
}

