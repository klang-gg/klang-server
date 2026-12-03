/**
 * Development LiveKit, native, without Docker.
 *
 * On Windows and macOS, Docker Desktop forwards UDP through a proxy that every now and then
 * loses the DTLS handshake: the call went silent for 15 s and reconnected. The official
 * binary running directly on the machine doesn't have that problem.
 *
 * The first time it downloads the pinned version from GitHub and checks its SHA-256 against
 * the `checksums.txt` published in the same release: a binary that doesn't match isn't run.
 * Then it starts it with `infra/livekit.yaml`.
 *
 *   pnpm livekit
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Pinned: changing it is a commit, not something that happens by itself. It has to keep
 * pace with `livekit-client`: with 1.8 the 2.22 client didn't negotiate the microphone
 * upload ("negotiation timed out").
 */
const VERSION = '1.13.7';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'infra', '.bin', `livekit-${VERSION}`);

const os = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[platform()];
const cpu = { x64: 'amd64', arm64: 'arm64' }[arch()];
if (!os || !cpu) {
  console.error(`There's no LiveKit binary for ${platform()}/${arch()}.`);
  process.exit(1);
}

const extension = os === 'windows' ? 'zip' : 'tar.gz';
const file = `livekit_${VERSION}_${os}_${cpu}.${extension}`;
const base = `https://github.com/livekit/livekit/releases/download/v${VERSION}`;
const binary = join(target, os === 'windows' ? 'livekit-server.exe' : 'livekit-server');

async function download(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Could not download ${url} (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

async function install() {
  console.log(`Downloading LiveKit ${VERSION} (${os}/${cpu})…`);
  const [archive, sums] = await Promise.all([
    download(`${base}/${file}`),
    download(`${base}/checksums.txt`),
  ]);

  const expected = sums
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === file)?.[0];
  const actual = createHash('sha256').update(archive).digest('hex');
  if (!expected || expected !== actual) {
    throw new Error(`The SHA-256 sum of ${file} doesn't match: not installing.`);
  }

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const compressed = join(target, file);
  writeFileSync(compressed, archive);
  // `tar` comes with Windows 10+ and can open zip; on macOS and Linux, the same. On Windows
  // the system one is used on purpose: from Git Bash, `tar` is GNU's, which takes "C:" for a
  // remote server.
  const tar =
    os === 'windows'
      ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  const result = spawnSync(tar, ['-xf', compressed, '-C', target], { stdio: 'inherit' });
  rmSync(compressed, { force: true });
  if (result.status !== 0 || !existsSync(binary)) {
    throw new Error('Could not extract LiveKit.');
  }
  console.log(`LiveKit ${VERSION} installed in ${target} (SHA-256 verified).`);
}

if (!existsSync(binary)) await install();

// Only to check that the configuration exists before starting.
await readFile(join(root, 'infra', 'livekit.yaml'));

const child = spawn(binary, ['--config', join(root, 'infra', 'livekit.yaml')], {
  stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
child.on('exit', (code) => {
  process.exit(code ?? 0);
});
