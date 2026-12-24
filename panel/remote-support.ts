export const TICKET_DUE_CAPABILITY = 'ticket-due';
export const TICKET_DUE_MIN_NODE_VERSION = '0.5.2';
export const OLD_HUB_DUE_MESSAGE = '当前 Hub 不支持截止时间，请升级 Hub。';
export const OLD_NODE_DUE_MESSAGE = '此节点版本低于 v0.5.2，暂不支持截止时间。';

export function parseSemver(value: string): { major: number; minor: number; patch: number; prerelease: boolean } | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) return null;
  return { major, minor, patch, prerelease: Boolean(match[4]) };
}

export function semverAtLeast(version: string, required = TICKET_DUE_MIN_NODE_VERSION): boolean {
  const left = parseSemver(version);
  const right = parseSemver(required);
  if (!left || !right) return false;
  if (left.major !== right.major) return left.major > right.major;
  if (left.minor !== right.minor) return left.minor > right.minor;
  if (left.patch !== right.patch) return left.patch > right.patch;
  return !left.prerelease || right.prerelease;
}

export function hasHubCapability(capabilities: unknown, capability: string): boolean {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

export function nodeIsOnline(lastSeenAt: number | undefined, now = Date.now(), thresholdMs = 60_000): boolean {
  return typeof lastSeenAt === 'number' && Number.isFinite(lastSeenAt) && now - lastSeenAt <= thresholdMs;
}

export type RemoteDueGate = {
  supported: boolean;
  reason: '' | 'hub' | 'node' | 'writes' | 'offline' | 'readonly';
  message: string;
};

export function remoteDueGate(input: {
  capabilities: unknown;
  nodeVersion?: string | null;
  lastSeenAt?: number | null;
  ticketWrites?: boolean | null;
  syncEnabled?: boolean | null;
  now?: number;
}): RemoteDueGate {
  if (!hasHubCapability(input.capabilities, TICKET_DUE_CAPABILITY)) {
    return { supported: false, reason: 'hub', message: OLD_HUB_DUE_MESSAGE };
  }
  const version = (input.nodeVersion ?? '').trim();
  if (!version || !semverAtLeast(version, TICKET_DUE_MIN_NODE_VERSION)) {
    return { supported: false, reason: 'node', message: OLD_NODE_DUE_MESSAGE };
  }
  if (input.lastSeenAt != null && !nodeIsOnline(input.lastSeenAt, input.now ?? Date.now())) {
    return { supported: false, reason: 'offline', message: '' };
  }
  if (input.syncEnabled === false) {
    return { supported: false, reason: 'readonly', message: '' };
  }
  // The remote due editor is safe only when the Hub explicitly advertises
  // write permission. Missing/unknown is not permission and must fail closed.
  if (input.ticketWrites !== true) {
    return { supported: false, reason: 'writes', message: '' };
  }
  return { supported: true, reason: '', message: '' };
}
