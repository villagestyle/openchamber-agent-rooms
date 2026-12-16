import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// esbuild's JS wrapper spawns its platform binary through a path that some
// Windows security setups refuse (spawn UNKNOWN). Calling the installed binary
// directly is the same build and works everywhere the package is installed.
const platform = process.platform;
const arch = process.arch;
const packageName = `${platform}-${arch}`;
const binaryName = platform === 'win32' ? 'esbuild.exe' : join('bin', 'esbuild');
const binary = join('node_modules', '@esbuild', packageName, binaryName);

if (!existsSync(binary)) {
  console.error(`Agent Rooms: cannot find ${binary}. Run npm install first.`);
  process.exit(1);
}

const run = (args) => {
  execFileSync(binary, args, { stdio: 'inherit' });
};

const capture = (args) => execFileSync(binary, args, {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

run([
  'panel/styles.css',
  '--minify',
  '--outfile=panel/main.css',
]);

run([
  'panel/main.ts',
  '--bundle',
  '--format=iife',
  '--platform=browser',
  '--target=es2022',
  '--minify',
  '--legal-comments=none',
  '--outfile=panel/main.js',
]);

run([
  'service/main.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node20',
  '--legal-comments=none',
  '--outfile=service/main.js',
]);

// The Hub is a separate Linux/systemd deployment. It targets Node 22 for
// node:sqlite and is not part of the extension runtime.
run([
  'hub/main.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--legal-comments=none',
  '--outfile=hub/main.js',
]);

// The Hub is a single-page static deployment with a nonce-only script CSP.
// Inline the shared Markdown renderer bundle into its one inline <script> so
// the panel and the Hub run the exact same renderer without widening CSP.
const markdownBundle = capture([
  'shared/markdown-render.ts',
  '--bundle',
  '--format=iife',
  '--global-name=AgentRoomsMarkdown',
  '--platform=browser',
  '--target=es2022',
  '--minify',
  '--legal-comments=none',
]).trim().replace(/<\/script/gi, '<\\/script');
if (!markdownBundle.includes('renderMarkdown')) {
  console.error('Agent Rooms: shared Markdown renderer bundle is unexpectedly empty.');
  process.exit(1);
}
const hubIndexPath = 'hub/public/index.html';
const startMarker = '/* @shared-markdown-render:start */';
const endMarker = '/* @shared-markdown-render:end */';
const hubHtml = readFileSync(hubIndexPath, 'utf8');
const markerPattern = /\/\* @shared-markdown-render:start \*\/[\s\S]*?\/\* @shared-markdown-render:end \*\//;
if (!markerPattern.test(hubHtml)) {
  console.error(`Agent Rooms: ${hubIndexPath} is missing the shared Markdown renderer markers.`);
  process.exit(1);
}
const hubEol = hubHtml.includes('\r\n') ? '\r\n' : '\n';
const inlinedBlock = `${startMarker}${hubEol}${markdownBundle}${hubEol}${endMarker}`;
const nextHubHtml = hubHtml.replace(markerPattern, () => inlinedBlock);
if (nextHubHtml !== hubHtml) writeFileSync(hubIndexPath, nextHubHtml, 'utf8');

console.log('Built panel/main.js, panel/main.css, service/main.js, hub/main.js and hub/public/index.html');
