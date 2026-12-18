#!/usr/bin/env bun
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { GUEST_PROVIDER_LOGO_BYTES_MAX } from '../node_modules/@openchamber/sdk/dist/index.js';
import { parseManifestJson } from '../node_modules/@openchamber/sdk/dist/schemas.js';

const root = resolve(process.argv[2] ?? '.');
const problems: string[] = [];
const runFile = promisify(execFile);

// The installed extension is exactly these 11 runtime files (the release
// install mapping). The plugin load check copies only these files into a temp
// folder, so a relative import that is not part of that mapping fails.
const RUNTIME_FILES = [
  'package.json',
  'README.md',
  'panel/index.html',
  'panel/main.css',
  'panel/main.js',
  'plugin/index.js',
  'plugin/package.json',
  'service/main.js',
  'shared/hub-capability.js',
  'shared/message-file-lock.js',
  'shared/session-id-text.js',
];

const PLUGIN_LOADER = `
import { pathToFileURL } from 'node:url';
const entry = process.argv[2];
try {
  const mod = await import(pathToFileURL(entry).href);
  const plugin = mod.default;
  if (!plugin || typeof plugin !== 'object' || typeof plugin.setup !== 'function') {
    console.error('plugin/index.js loaded but its default export has no setup() function.');
    process.exit(1);
  }
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error);
  console.error(code ? code + ': ' + message : message);
  process.exit(1);
}
`;

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Every `.html` file the manifest names, wherever in `contributes` it sits. */
const pagesIn = (manifestText: string): string[] => (
  [...new Set([...manifestText.matchAll(/"([^"]+\.html)"/g)].flatMap(([, page]) => (page ? [page] : [])))]
);

const checkPage = async (page: string): Promise<void> => {
  const path = join(root, page);
  if (!await exists(path)) {
    problems.push(`${page} is missing.`);
    return;
  }
  const html = await readFile(path, 'utf8');
  for (const [, source] of html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/g)) {
    if (!source || /^[a-z]+:/i.test(source)) continue;
    const script = join(dirname(path), source);
    if (source.endsWith('.ts')) problems.push(`${page} loads ${source}. Load the bundled .js file.`);
    else if (!await exists(script)) problems.push(`${page} loads ${source}, which is not built yet. Run the bundler.`);
    else {
      // OpenChamber sandboxes extension panels with "allow-scripts" only.
      // Without allow-modals the browser ignores confirm/alert/prompt and
      // returns immediately, so a control that relies on them silently fails.
      const code = await readFile(script, 'utf8');
      if (/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(code)) {
        problems.push(`${page} calls a browser dialog through ${source}. OpenChamber panels are sandboxed without allow-modals; use an in-panel dialog instead.`);
      }
    }
  }
};

const checkService = async (entry: string): Promise<void> => {
  const path = join(root, entry);
  if (!await exists(path)) {
    problems.push(`${entry} is missing. Bundle it with --node.`);
    return;
  }
  const code = await readFile(path, 'utf8');
  if (/from\s+["']@openchamber\/sdk/.test(code)) problems.push(`${entry} still imports @openchamber/sdk. Bundle it with --node.`);
  if (!code.includes('OPENCHAMBER_SERVICE_PORT')) problems.push(`${entry} never reads OPENCHAMBER_SERVICE_PORT, so the host cannot reach it.`);
};

const checkPlugin = async (): Promise<void> => {
  const entry = 'plugin/index.js';
  if (!await exists(join(root, entry))) {
    problems.push(`${entry} is missing.`);
    return;
  }
  const temp = await mkdtemp(join(tmpdir(), 'agent-rooms-check-guest-'));
  try {
    const fixture = join(temp, 'package');
    for (const file of RUNTIME_FILES) {
      const source = join(root, file);
      if (!await exists(source)) continue;
      const target = join(fixture, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target);
    }
    const loader = join(temp, 'verify-plugin.mjs');
    await writeFile(loader, PLUGIN_LOADER, 'utf8');
    const home = join(temp, 'home');
    const env = {
      ...process.env,
      OPENCHAMBER_AGENT_ROOMS_DIR: join(temp, 'data'),
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: join(temp, 'leads'),
      OPENCHAMBER_SERVICE_DATA_DIR: join(temp, 'service-data'),
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      APPDATA: join(home, 'AppData', 'Roaming'),
    };
    try {
      await runFile(process.execPath, [loader, join(fixture, 'plugin', 'index.js')], {
        cwd: temp,
        env,
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      });
    } catch (error) {
      const stderr = String(error?.stderr ?? '').trim();
      const stdout = String(error?.stdout ?? '').trim();
      const detail = (stderr || stdout || (error instanceof Error ? error.message : String(error)))
        .replace(/\s*\r?\n\s*/g, ' ')
        .trim();
      problems.push(`${entry} failed to load from the 11-file install fixture: ${detail}`);
    }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
};

const checkProviderLogo = async (logo: string): Promise<void> => {
  const path = join(root, logo);
  if (!await exists(path)) {
    problems.push(`${logo} is missing.`);
    return;
  }
  const { size } = await stat(path);
  if (size === 0 || size > GUEST_PROVIDER_LOGO_BYTES_MAX) problems.push(`${logo} must be 1 byte to 1 MB.`);
};

const manifestPath = join(root, 'package.json');
if (!await exists(manifestPath)) {
  console.error(`No package.json in ${root}.`);
  process.exit(1);
}
const parsed = parseManifestJson(await readFile(manifestPath, 'utf8'));
if (!parsed.ok) {
  console.error(`package.json: ${parsed.code}: ${parsed.message}`);
  process.exit(1);
}
const { contributes } = parsed.manifest;
await Promise.all(pagesIn(JSON.stringify(contributes)).map(checkPage));
if (contributes.service) await checkService(contributes.service.entry);
await checkPlugin();
await Promise.all([...new Set(Object.values(contributes.providerLogos ?? {}))].map(checkProviderLogo));
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log('Package is ready to add in Settings â†?Extensions.');
