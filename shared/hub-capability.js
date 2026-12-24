// Shared Hub capability check for creating an inquiry-group in a shared room.
//
// This file is plain ESM because plugin/index.js is shipped as plain ESM while
// the service is TypeScript; both import it so the capability decision, config
// validation and error shape stay identical. A 0.3.10 Hub has /health but no
// capabilities field and rejects an inquiry-group approval.upsert with HTTP
// 400, so a group may only be created after the Hub explicitly advertises
// "inquiry-group".

export const HUB_CAPABILITY_INQUIRY_GROUP = 'inquiry-group';
// v0.5.2: ticket.create/ticket.update accept dueAt, and the Hub advertises it.
export const HUB_CAPABILITY_TICKET_DUE = 'ticket-due';
export const HUB_CAPABILITIES = [HUB_CAPABILITY_INQUIRY_GROUP, HUB_CAPABILITY_TICKET_DUE];

export class HubCapabilityError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'HubCapabilityError';
    this.status = status;
    this.code = code;
  }
}

/** A Hub /health response advertises inquiry-group explicitly; 0.3.10 has no capabilities field. */
export function hubHealthSupportsInquiryGroup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const capabilities = value.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(HUB_CAPABILITY_INQUIRY_GROUP);
}

/** v0.5.2: /health advertises ticket-due when ticket create/update accept dueAt. */
export function hubHealthSupportsTicketDue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const capabilities = value.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(HUB_CAPABILITY_TICKET_DUE);
}

/**
 * Validate the origin fields of hub.json before probing /health. Returns the
 * normalized origin; throws HubCapabilityError(409, hub_unconfigured) when the
 * file cannot prove which Hub to ask.
 */
export function inspectHubConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HubCapabilityError(409, 'Cannot verify Hub support for inquiry-group: hub.json is invalid.', 'hub_unconfigured');
  }
  const value = String(raw.url ?? '').trim().replace(/\/+$/, '');
  if (!value) {
    throw new HubCapabilityError(409, 'Cannot verify Hub support for inquiry-group: hub.json has no Hub URL.', 'hub_unconfigured');
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HubCapabilityError(409, 'Cannot verify Hub support for inquiry-group: the Hub URL in hub.json is invalid.', 'hub_unconfigured');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.search || url.hash || (url.pathname !== '' && url.pathname !== '/')) {
    throw new HubCapabilityError(409, 'Cannot verify Hub support for inquiry-group: the Hub URL in hub.json must be an origin without credentials, query or path.', 'hub_unconfigured');
  }
  if (url.protocol === 'http:' && raw.allowPrivateHttp !== true && raw.allowVpnHttp !== true) {
    throw new HubCapabilityError(409, 'Cannot verify Hub support for inquiry-group: HTTP is only allowed for a private local-development Hub in hub.json.', 'hub_unconfigured');
  }
  return { origin: url.origin };
}

/** Interpret the HTTP status and body of GET /health from the configured Hub. */
export function inspectHubHealth(status, text, origin) {
  if (status < 200 || status >= 300) {
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} answered /health with HTTP ${status}.`,
      'hub_unavailable',
    );
  }
  let health;
  try {
    health = text ? JSON.parse(text) : null;
  } catch {
    health = null;
  }
  if (!health || typeof health !== 'object' || Array.isArray(health)) {
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} returned an invalid /health response.`,
      'hub_unavailable',
    );
  }
  const version = typeof health.version === 'string' ? health.version : undefined;
  if (!hubHealthSupportsInquiryGroup(health)) {
    throw new HubCapabilityError(
      409,
      `The connected Hub${version ? ` (${version})` : ''} does not support inquiry-group (missing capability "${HUB_CAPABILITY_INQUIRY_GROUP}"). Upgrade the Hub before creating a group in a shared room; no request was created.`,
      'hub_unsupported',
    );
  }
  const capabilities = Array.isArray(health.capabilities)
    ? health.capabilities.filter((entry) => typeof entry === 'string')
    : [];
  return { ...(version ? { version } : {}), capabilities };
}
