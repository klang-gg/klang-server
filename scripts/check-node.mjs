/**
 * Checks the Node version before starting anything.
 *
 * uWebSockets.js isn't compiled on install: it ships prebuilt binaries, one per Node ABI
 * version. With a version that has no binary, the gateways (the people's and the bots')
 * blow up with a `Cannot find module './uws_win32_x64_141.node'` that says nowhere what's
 * really going on or how to fix it.
 *
 * So it's checked beforehand, and said.
 */
const REQUIRED_MAJOR = 22;

const [major] = process.versions.node.split('.').map(Number);

if (major !== REQUIRED_MAJOR) {
  const lines = [
    '',
    `  This project needs Node ${String(REQUIRED_MAJOR)} and you're on ${process.versions.node}.`,
    '',
    "  It's not a whim: uWebSockets.js ships prebuilt binaries and there's",
    `  none for this version's ABI, so the gateways (people and bots) wouldn't start.`,
    '',
    '  To switch, in this terminal:',
    '',
    '      fnm use            (reads the version from .nvmrc)',
    '',
    '  And so you never have to remember again, once:',
    '',
    '      fnm env --use-on-cd | Out-String | Invoke-Expression     # PowerShell',
    '',
    '  which switches it by itself when entering the folder. If you use nvm, `nvm use 22`.',
    '',
  ];

  console.error(lines.join('\n'));
  process.exit(1);
}
