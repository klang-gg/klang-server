/**
 * The compatible CDN in development (`pnpm dev`, docs/12, 12.6): `wrangler dev` on the port of
 * MEDIA_CDN_URL, reading the objects from R2_PUBLIC_BASE_URL (MinIO's public bucket, which stands
 * in for R2) instead of the R2 binding. Both read from the repo's .env. Without MEDIA_CDN_URL in the
 * .env, it's off and does nothing.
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
const url = env.MEDIA_CDN_URL;
const origin = env.R2_PUBLIC_BASE_URL;
if (!url || !origin) {
  console.log(
    'Compatible CDN: MEDIA_CDN_URL or R2_PUBLIC_BASE_URL is not in the .env, so it is off.',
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
    `ORIGIN_BASE_URL:${origin}`,
    '--show-interactive-dev-session=false',
  ],
  { cwd: resolve(here, '..'), stdio: 'inherit', shell: process.platform === 'win32' },
);
child.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
