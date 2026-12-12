import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

// The Hub is a separate deployment (VPS / Docker). It targets Node 22 for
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

console.log('Built panel/main.js, panel/main.css, service/main.js and hub/main.js');
