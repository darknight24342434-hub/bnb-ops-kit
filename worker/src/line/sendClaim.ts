export interface SendClaimResult<T> {
  claimed: boolean;
  sent: boolean;
  delivered?: boolean;
  value?: T;
  error?: unknown;
}

export interface SendClaimArgs<T> {
  claim: () => Promise<D1Result>;
  send: () => Promise<T>;
  complete?: (value: T) => Promise<unknown>;
  fail?: (error: unknown) => Promise<unknown>;
  completeFail?: (error: unknown, value: T) => Promise<unknown>;
}

export async function claimThenSend<T>(args: SendClaimArgs<T>): Promise<SendClaimResult<T>> {
  const claim = await args.claim();
  const claimChanges = d1Changes(claim);
  if (claimChanges !== 1) {
    if (claimChanges === null) {
      console.error("claim_then_send.claim_changes_unknown");
    }
    return { claimed: false, sent: false };
  }

  let value: T;
  try {
    value = await args.send();
  } catch (error) {
    if (args.fail) {
      await args.fail(error);
    }
    return { claimed: true, sent: false, delivered: false, error };
  }

  try {
    if (args.complete) {
      await args.complete(value);
    }
    return { claimed: true, sent: true, delivered: true, value };
  } catch (error) {
    if (args.completeFail) {
      await args.completeFail(error, value);
    } else if (args.fail) {
      await args.fail(error);
    }
    return { claimed: true, sent: false, delivered: true, value, error };
  }
}

export function normalizeClaimSendError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown_error";
}

export function d1Changes(result: D1Result): number | null {
  const changes = result.meta?.changes;
  return typeof changes === "number" ? changes : null;
}
