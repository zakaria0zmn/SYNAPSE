import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const local = name => new URL(name, import.meta.url);

export function makeWorkerSource() {
  const catalog = JSON.parse(readFileSync(local('worker/catalog.json'), 'utf8'));
  const marker = '/* OWNER_TOOL_CATALOG */';
  const source = readFileSync(local('worker/index.js'), 'utf8');
  if (source.split(marker).length !== 2 || !Array.isArray(catalog)) {
    throw Error('Expected exactly one owner catalog in the Worker source.');
  }
  return source.replace(marker, () => 'const ownerTools = ' + JSON.stringify(catalog) + ';\n' +
    readFileSync(local('worker/attachments.js'), 'utf8') + '\n' +
    readFileSync(local('worker/downloads.js'), 'utf8') + '\nconst imagePreviewPage = ' +
    JSON.stringify(readFileSync(local('worker/image-preview.html'), 'utf8')) + ';');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => arg !== '--worker-only')) throw Error('Usage: node build.mjs [--worker-only]');
  const workerOnly = args.includes('--worker-only');
  const hosting = local('.openai/hosting.json');
  if (!workerOnly && !existsSync(hosting)) {
    throw Error('Missing your own hosting configuration. Run node build.mjs --worker-only to build only the generic Worker.');
  }
  mkdirSync(local('dist/server'), { recursive: true });
  writeFileSync(local('dist/server/index.js'), makeWorkerSource());
  if (!workerOnly) {
    mkdirSync(local('dist/.openai'), { recursive: true });
    copyFileSync(hosting, local('dist/.openai/hosting.json'));
  }
}
