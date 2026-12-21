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
 *
 * Anything after it goes to the server as is. To reach it from a phone on the same Wi-Fi (the
 * mobile app's call spike, docs/19), announce the PC's LAN address instead of 127.0.0.1:
 *
 *   pnpm livekit --node-ip 192.168.1.179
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

const configPath = join(root, 'infra', 'livekit.yaml');
const config = await readFile(configPath, 'utf8');

// `--node-ip` on the command line loses to the file's `rtc.node_ip`, so the address is
// swapped in a copy of the configuration (next to the binary, out of git).
const args = process.argv.slice(2);
const nodeIpAt = args.indexOf('--node-ip');
let configToUse = configPath;
if (nodeIpAt !== -1) {
  const nodeIp = args[nodeIpAt + 1];
  if (!nodeIp || !/^[\d.]+$/.test(nodeIp)) {
    console.error('--node-ip needs an IPv4 address, e.g. --node-ip 192.168.1.179');
    process.exit(1);
  }
  args.splice(nodeIpAt, 2);
  if (!/^ {2}node_ip: .*$/m.test(config)) {
    console.error(`infra/livekit.yaml has no rtc.node_ip to replace.`);
    process.exit(1);
  }
  configToUse = join(target, 'livekit.node-ip.yaml');
  writeFileSync(configToUse, config.replace(/^ {2}node_ip: .*$/m, `  node_ip: ${nodeIp}`));
  console.log(`Announcing ${nodeIp} instead of 127.0.0.1.`);
}

const child = spawn(binary, ['--config', configToUse, ...args], {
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
