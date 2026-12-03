/**
 * The image proxy in development (`pnpm dev`, docs/09): `wrangler dev` on the port of
 * IMAGE_PROXY_URL, with IMAGE_PROXY_KEY, both read from the repo's .env, the same ones the API
 * signs with. Without them in the .env, the API doesn't use the proxy and this does nothing.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');

function readEnv() {
  let text = '';
  try {
    text = readFileSync(resolve(root, '.env'), 'utf8');
  } catch {
    return {};
  }
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

const env = { ...readEnv(), ...process.env };
const url = env.IMAGE_PROXY_URL;
const key = env.IMAGE_PROXY_KEY;
if (!url || !key) {
  console.log(
    'Image proxy: IMAGE_PROXY_URL and IMAGE_PROXY_KEY are not in the .env, so it is off.',
  );
  process.exit(0);
}
const port = new URL(url).port || '80';

const child = spawn(
  'pnpm',
  [
    'exec',
    'wrangler',
    'dev',
    '--port',
    port,
    '--ip',
    '127.0.0.1',
    '--var',
    `IMAGE_PROXY_KEY:${key}`,
    '--show-interactive-dev-session=false',
  ],
  { cwd: resolve(here, '..'), stdio: 'inherit', shell: process.platform === 'win32' },
);
child.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
