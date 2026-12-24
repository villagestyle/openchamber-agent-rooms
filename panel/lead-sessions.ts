import type { GuestSessionRecord } from '@openchamber/sdk';

export type LeadEntry = { id: string; label: string };
export type LeadSessionRow = GuestSessionRecord & {
  projectName: string;
  doneSuggested?: boolean;
  leadLabel?: string;
};

export const LEAD_CHATS_PROJECT_ID = 'openchamber-chats';
export const LEAD_CHATS_PROJECT_NAME = 'Chats';

export function leadAutoHandle(session: { id: string; title: string }): string {
  const slug = session.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return slug || `agent-${session.id.slice(-4)}`;
}

export function leadTitleForId(entries: LeadEntry[] | undefined, id: string): string {
  const entry = entries?.find((candidate) => candidate.id === id);
  if (!entry) return '';
  return entry.label.trim() || `负责人 ${id.slice(-4)}`;
}

/**
 * Merge OpenChamber Chats leads that the host session enumeration cannot see
 * (their directory is outside every project root) into the candidate list.
 * Real host sessions always win on id; synthetic rows are never written back
 * to the host or service.
 */
export function mergeLeadSessions(
  hostRows: LeadSessionRow[],
  entries: LeadEntry[] | undefined,
): LeadSessionRow[] {
  const labels = new Map<string, string>();
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    if (!labels.has(entry.id)) labels.set(entry.id, typeof entry.label === 'string' ? entry.label : '');
  }

  const hostIds = new Set<string>();
  const merged: LeadSessionRow[] = hostRows.map((row) => {
    hostIds.add(row.id);
    if (!labels.has(row.id)) return row;
    return { ...row, leadLabel: labels.get(row.id)?.trim() ?? '' };
  });

  for (const [id, rawLabel] of labels) {
    if (hostIds.has(id)) continue;
    const label = rawLabel.trim();
    const synthetic: LeadSessionRow = {
      id,
      title: label || `负责人 ${id.slice(-4)}`,
      projectId: LEAD_CHATS_PROJECT_ID,
      projectName: LEAD_CHATS_PROJECT_NAME,
      directory: '',
      parentId: null,
      createdAt: 0,
      updatedAt: 0,
      archivedAt: null,
      worktree: null,
      activity: 'unknown',
      outcome: null,
      items: [],
      doneSuggested: false,
      leadLabel: label,
    };
    merged.push(synthetic);
  }

  return merged.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function leadSessionMatchesQuery(session: LeadSessionRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return session.title.toLowerCase().includes(needle)
    || (session.leadLabel ?? '').toLowerCase().includes(needle)
    || session.projectName.toLowerCase().includes(needle)
    || leadAutoHandle(session).toLowerCase().includes(needle)
    || (session.agent ?? '').toLowerCase().includes(needle);
}
