// Hub capability probe used before creating an inquiry-group in a shared room.
//
// A 0.3.10 Hub has /health but no capabilities field and rejects an
// inquiry-group approval.upsert with HTTP 400. The node refuses to create the
// group locally unless the connected Hub explicitly advertises the capability,
// so a rejected group can never leave an entity, message or sync event behind.
// Config validation, the capability decision and the error shape are shared
// with plugin/index.js through shared/hub-capability.js.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  HubCapabilityError,
  inspectHubConfig,
  inspectHubHealth,
} from '../shared/hub-capability.js';
import { parseHubProxy, proxyRequest, type HubProxy } from './hub-proxy.ts';

export { HubCapabilityError };

const CONFIG_FILE = 'hub.json';
const PROBE_TIMEOUT_MS = 5_000;

function parseProxy(raw: Record<string, unknown>): HubProxy | undefined {
  try {
    return parseHubProxy(raw.proxy);
  } catch (error) {
    throw new HubCapabilityError(
      409,
      `Cannot verify Hub support for inquiry-group: the Hub proxy in hub.json is invalid (${error instanceof Error ? error.message : String(error)}).`,
      'hub_unconfigured',
    );
  }
}

/**
 * Read /health from the Hub configured in <dataDir>/hub.json and require the
 * explicit inquiry-group capability. Throws HubCapabilityError on a missing or
 * malformed config, an unreachable Hub, or a Hub that does not support groups.
 */
export async function assertHubSupportsInquiryGroup(
  dataDir: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ version?: string; capabilities: string[] }> {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await fs.readFile(path.join(dataDir, CONFIG_FILE), 'utf8')) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new HubCapabilityError(
      409,
      code === 'ENOENT'
        ? 'Cannot verify Hub support for inquiry-group: this shared room has no hub.json configuration.'
        : 'Cannot verify Hub support for inquiry-group: hub.json could not be read.',
      'hub_unconfigured',
    );
  }
  const { origin } = inspectHubConfig(raw);
  const proxy = parseProxy(raw);
  const target = `${origin}/health`;
  const headers: Record<string, string> = { accept: 'application/json' };
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  let text: string;
  try {
    if (proxy) {
      const answer = await proxyRequest(new URL(target), {
        method: 'GET',
        headers,
        signal,
        timeoutMs,
      }, proxy);
      status = answer.status;
      text = answer.body;
    } else {
      const response = await fetch(target, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal,
      });
      status = response.status;
      text = await response.text();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} did not answer /health (${reason}).`,
      'hub_unavailable',
    );
  }
  return inspectHubHealth(status, text, origin);
}
