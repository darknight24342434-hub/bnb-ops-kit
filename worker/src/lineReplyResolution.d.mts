export interface ReplyProvenance {
  direction?: string | null;
  biz_id?: string | null;
  sender_class?: string | null;
}
export function isUnverifiedLineAiReply(event: ReplyProvenance | null | undefined): boolean;
export function unverifiedLineAiReplySql(alias?: string): string;
