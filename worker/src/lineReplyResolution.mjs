// Native LINE AI output is evidence of a message, not evidence that the guest's
// question was resolved. It may only lead to an owner-reviewed follow-up.
export function isUnverifiedLineAiReply(event) {
  return event?.direction === 'oa' && event.biz_id === '__LLM_RESPONSE';
}

// Keep importer and all D1 lifecycle gates on the same provenance rule.
export function unverifiedLineAiReplySql(alias = '') {
  if (alias && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('invalid_sql_alias');
  const p = alias ? `${alias}.` : '';
  return `(${p}direction='oa' AND COALESCE(${p}biz_id, '')='__LLM_RESPONSE')`;
}
