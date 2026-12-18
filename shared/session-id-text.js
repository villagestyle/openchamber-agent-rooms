// Only a complete ses_<alphanumeric> token is private session text. Ordinary
// underscore-delimited markers (ses_document_body_marker) stay unchanged.
export const containsSessionIdText = (value) => /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/.test(value);
export const redactSessionIdText = (value) => value.replace(/(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/g, '$1[SESSION_ID]');

function findSessionIdText(value) {
  if (typeof value === 'string') return containsSessionIdText(value);
  if (Array.isArray(value)) return value.some(findSessionIdText);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, child]) => key !== 'sessionId' && findSessionIdText(child));
  }
  return false;
}

export function assertNoSessionIdText(value, field = 'Text') {
  if (findSessionIdText(value)) {
    throw new Error(`${field} must not contain a session ID.`);
  }
}

const SEMANTIC_FIELDS = new Set([
  'id', 'roomId', 'docId', 'ticketId', 'approvalId', 'eventId', 'remoteCommandId', 'commandId',
  'decisionId', 'questionId', 'lastId',
]);

function redactIdentifier(value) {
  return value.replace(/(^|[^A-Za-z0-9_])ses_([A-Za-z0-9]+)(?![A-Za-z0-9_])/g, '$1private_$2');
}

export function externalSessionPayload(value, field = '', path = '') {
  if (typeof value === 'string') return SEMANTIC_FIELDS.has(field) ? redactIdentifier(value) : redactSessionIdText(value);
  if (Array.isArray(value)) return value.map((entry) => externalSessionPayload(entry, field, `${path}[]`));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (containsSessionIdText(key)) continue;
    if (/sessionid/i.test(key)) {
      // The Hub protocol requires assignee.sessionId: null as a structural
      // discriminator. A null contains no address; never retain a string ID.
      if (key === 'sessionId' && child === null && /(?:^|\.)(?:approval|approvals\[\])\.assignee$/.test(path)) result[key] = null;
      continue;
    }
    result[key] = externalSessionPayload(child, key, path ? `${path}.${key}` : key);
  }
  return result;
}
