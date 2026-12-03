import { describe, expect, it } from 'vitest';

import {
  createUserGameSchema,
  executableFromCommand,
  activitySchema,
  matchProcesses,
  igdbImageIdSchema,
  indexGames,
  coverUrl,
  parseLsofExecutables,
  parsePs,
  parseTasklist,
  tasklistPrograms,
  windowedPrograms,
  realPathResolver,
  reduceDiscordCatalog,
  type GameMatch,
  type CatalogGame,
  type RunningProcess,
  type MatchResult,
} from './games.js';

/** Chunks of Discord's real list (October 2026), with their shape as is. */
const FROM_DISCORD = [
  {
    id: '700136079562375258',
    name: 'VALORANT',
    aliases: ['VALORANT'],
    executables: [{ is_launcher: false, name: 'win64/valorant-win64-shipping.exe', os: 'win32' }],
    cover_image_hash: '9c55c3dbef3b1621d17ee32dc7765dcc',
    themes: ['Action'],
    third_party_skus: [
      { distributor: 'epic', id: 'CBD5B3D310A54B12BF3FE8C41994174F' },
      { distributor: 'xbox', id: '9N1NLJK9SKRN' },
    ],
  },
  {
    id: '357607133254254632',
    name: 'Dead by Daylight',
    aliases: ['Dead by Daylight'],
    executables: [
      { is_launcher: false, name: 'deadbydaylight-win64-shipping.exe', os: 'win32' },
      { is_launcher: true, name: 'dead by daylight/deadbydaylight.exe', os: 'win32' },
      { is_launcher: false, name: 'deadbydaylight-egs-shipping.exe', os: 'win32' },
    ],
    third_party_skus: [
      { distributor: 'epic', id: 'Brill' },
      { distributor: 'steam', id: '381210', sku: '381210' },
    ],
  },
  {
    id: '357607478105735168',
    name: "Garry's Mod",
    aliases: [],
    executables: [
      { is_launcher: false, name: 'win64/gmod.exe', os: 'win32' },
      { is_launcher: false, name: '>hl2.exe', os: 'win32', arguments: '-game garrysmod' },
    ],
    // One that isn't a number doesn't count.
    third_party_skus: [{ distributor: 'steam', id: 'garrysmod' }],
  },
  // No executables: most of the list. It isn't stored.
  { id: '111', name: 'Una app', aliases: [], executables: [] },
  // Malformed: it's skipped without bringing anything down.
  { id: 'no-es-un-id', name: 'Raro', executables: [{ name: 'raro.exe', os: 'win32' }] },
  null,
  {
    id: '356875570916753438',
    name: 'Minecraft',
    aliases: [],
    executables: [
      { is_launcher: false, name: 'Minecraft\\MinecraftLauncher.EXE', os: 'win32' },
      { is_launcher: false, name: 'minecraft.app', os: 'darwin' },
    ],
  },
];

describe('reducing the Discord catalogue', () => {
  const games = reduceDiscordCatalog(FROM_DISCORD);

  it('keeps id, name, aliases, executables and the Steam id, and nothing else', () => {
    expect(games.find((j) => j.discordId === '700136079562375258')).toEqual({
      discordId: '700136079562375258',
      name: 'VALORANT',
      // An alias equal to the name adds nothing.
      aliases: [],
      executables: [{ name: 'win64/valorant-win64-shipping.exe', os: 'win32' }],
      // It only has Epic and Xbox.
      steamAppId: null,
    });
  });

  it('the Steam id comes from `third_party_skus`, and only if it is a number', () => {
    expect(games.find((j) => j.name === 'Dead by Daylight')?.steamAppId).toBe(381210);
    expect(games.find((j) => j.name === "Garry's Mod")?.steamAppId).toBeNull();
  });

  it('out go launchers and what only differs by its arguments', () => {
    expect(games.find((j) => j.name === 'Dead by Daylight')?.executables).toEqual([
      { name: 'deadbydaylight-win64-shipping.exe', os: 'win32' },
      { name: 'deadbydaylight-egs-shipping.exe', os: 'win32' },
    ]);
    expect(games.find((j) => j.name === "Garry's Mod")?.executables).toEqual([
      { name: 'win64/gmod.exe', os: 'win32' },
    ]);
  });

  it('normalises: lowercase and forward slashes', () => {
    expect(games.find((j) => j.name === 'Minecraft')?.executables).toEqual([
      { name: 'minecraft/minecraftlauncher.exe', os: 'win32' },
      { name: 'minecraft.app', os: 'darwin' },
    ]);
  });

  it('without executables or malformed, out', () => {
    expect(games.map((j) => j.name)).toEqual([
      'VALORANT',
      'Dead by Daylight',
      "Garry's Mod",
      'Minecraft',
    ]);
  });

  it('what is not a list is not imported', () => {
    expect(() => reduceDiscordCatalog({ message: '429' })).toThrow();
  });
});

describe('reading the process lists', () => {
  it('tasklist in CSV', () => {
    const output = [
      '"System Idle Process","0","Services","0","8 K"',
      '"svchost.exe","1234","Services","0","12.340 K"',
      '"VALORANT-Win64-Shipping.exe","8812","Console","1","2.100.000 K"',
      '',
    ].join('\r\n');
    expect(parseTasklist(output)).toEqual([
      { pid: 1234, name: 'svchost.exe', path: null },
      { pid: 8812, name: 'valorant-win64-shipping.exe', path: null },
    ] satisfies RunningProcess[]);
  });

  it('macOS ps: the whole path, with its spaces', () => {
    const output = [
      '    1 /sbin/launchd',
      '  612 /Applications/Dead by Daylight.app/Contents/MacOS/DeadByDaylight',
    ].join('\n');
    expect(parsePs(output, { fullCommands: false })).toEqual([
      { pid: 1, name: 'launchd', path: '/sbin/launchd' },
      {
        pid: 612,
        name: 'deadbydaylight',
        path: '/applications/dead by daylight.app/contents/macos/deadbydaylight',
      },
    ] satisfies RunningProcess[]);
  });

  it('Linux ps: without kernel threads, and the Proton or Wine .exe', () => {
    const output = [
      '    2 [kthreadd]',
      ' 4410 /usr/bin/steam -silent',
      ' 5120 Z:\\home\\ana\\Games\\Mi Juego\\Juego.exe -windowed',
      ' 5121 /home/ana/.steam/proton/bin/wine64-preloader c:\\windows\\system32\\steam.exe',
    ].join('\n');
    expect(parsePs(output, { fullCommands: true })).toEqual([
      { pid: 4410, name: 'steam', path: '/usr/bin/steam' },
      { pid: 5120, name: 'juego.exe', path: 'z:/home/ana/games/mi juego/juego.exe' },
      { pid: 5121, name: 'steam.exe', path: 'c:/windows/system32/steam.exe' },
    ] satisfies RunningProcess[]);
  });

  it('tasklist /v: the programs with a window, without the language filler or the system', () => {
    const row = (name: string, pid: number, title: string) =>
      `"${name}","${String(pid)}","Console","1","10.000 K","Running","PC\\ana","0:00:01","${title}"`;
    const output = [
      row('svchost.exe', 1, 'N/D'),
      row('svchost.exe', 2, 'N/D'),
      row('RuntimeBroker.exe', 3, 'N/D'),
      row('explorer.exe', 4, 'Program Manager'),
      row('Klang.exe', 5, 'Klang'),
      row('Minecraft.Windows.exe', 6, 'Minecraft'),
      row('Minecraft.Windows.exe', 7, 'Minecraft (otra ventana)'),
      row('Juego.exe', 8, 'Juego, el regreso'),
    ].join('\r\n');
    expect(tasklistPrograms(output, ['klang.exe'])).toEqual([
      { executable: 'minecraft.windows.exe', name: 'Minecraft' },
      { executable: 'juego.exe', name: 'Juego, el regreso' },
    ]);
  });

  it('the executable of a command', () => {
    expect(executableFromCommand('/opt/juego/bin/juego --rapido')).toBe('/opt/juego/bin/juego');
    expect(executableFromCommand('C:\\Program Files\\Foo\\foo.exe')).toBe(
      'C:/Program Files/Foo/foo.exe',
    );
  });
});

const CATALOG: CatalogGame[] = [
  {
    id: '1',
    name: 'VALORANT',
    executables: [{ name: 'win64/valorant-win64-shipping.exe', os: 'win32' }],
    cover: 'co2mvt',
  },
  { id: '2', name: 'Dead by Daylight', executables: [{ name: 'deadbydaylight.exe', os: 'win32' }] },
  // Two games with the same executable name: only the path tells them apart.
  { id: '3', name: 'Juego Uno', executables: [{ name: 'uno/game.exe', os: 'win32' }] },
  { id: '4', name: 'Juego Dos', executables: [{ name: 'dos/bin/game.exe', os: 'win32' }] },
  { id: '5', name: 'Minecraft', executables: [{ name: 'minecraft.app', os: 'darwin' }] },
  { id: '6', name: 'Factorio', executables: [{ name: 'bin/x64/factorio', os: 'linux' }] },
];

function runningProcess(pid: number, name: string, path: string | null = null): RunningProcess {
  return { pid, name, path };
}

describe('matching processes', () => {
  const windows = indexGames(CATALOG, [], 'win32');

  it('nothing running, nothing', () => {
    expect(matchProcesses(windows, [runningProcess(4, 'svchost.exe')])).toEqual({
      game: null,
      missingPaths: [],
    } satisfies MatchResult);
  });

  it('a name only one game has is enough without the path (what tasklist gives)', () => {
    const match = matchProcesses(windows, [
      runningProcess(4, 'svchost.exe'),
      runningProcess(8812, 'valorant-win64-shipping.exe'),
    ]).game;
    expect(match).toEqual({
      name: 'VALORANT',
      gameId: '1',
      cover: 'co2mvt',
      executable: 'valorant-win64-shipping.exe',
      pid: 8812,
    } satisfies GameMatch);
  });

  it('without a cover in the catalogue, cover null', () => {
    expect(
      matchProcesses(windows, [runningProcess(9, 'deadbydaylight.exe')]).game?.cover,
    ).toBeNull();
  });

  it('a name several share asks for the path, and with it you know which', () => {
    expect(matchProcesses(windows, [runningProcess(900, 'game.exe')])).toEqual({
      game: null,
      missingPaths: [900],
    } satisfies MatchResult);
    expect(
      matchProcesses(windows, [
        runningProcess(900, 'game.exe', 'd:/steamlibrary/steamapps/common/dos/bin/game.exe'),
      ]).game?.name,
    ).toBe('Juego Dos');
    // With the path and matching none: it's neither of the two.
    expect(
      matchProcesses(windows, [runningProcess(900, 'game.exe', 'c:/otro/game.exe')]).game,
    ).toBeNull();
  });

  it('the path has to match by whole folders', () => {
    expect(
      matchProcesses(windows, [runningProcess(900, 'game.exe', 'c:/juegos/huno/game.exe')]).game,
    ).toBeNull();
  });

  it('the person own ones go before the catalogue, with their name', () => {
    const index = indexGames(
      CATALOG,
      [
        { name: 'Mi Valorant', executable: 'valorant-win64-shipping.exe', gameId: '1' },
        { name: 'Mi juego', executable: 'MiJuego.exe', gameId: null, cover: 'co9abc' },
      ],
      'win32',
    );
    // The renamed one carries the catalogue cover; the own one, its own.
    expect(
      matchProcesses(index, [runningProcess(10, 'valorant-win64-shipping.exe')]).game,
    ).toMatchObject({
      name: 'Mi Valorant',
      gameId: '1',
      cover: 'co2mvt',
    } satisfies Partial<GameMatch>);
    expect(matchProcesses(index, [runningProcess(11, 'mijuego.exe')]).game).toMatchObject({
      name: 'Mi juego',
      gameId: null,
      cover: 'co9abc',
    } satisfies Partial<GameMatch>);
    // An own one wins even if a catalogue one was opened before.
    expect(
      matchProcesses(index, [
        runningProcess(5, 'deadbydaylight.exe'),
        runningProcess(11, 'mijuego.exe'),
      ]).game?.name,
    ).toBe('Mi juego');
  });

  it('with two open the previous one stays, without jumping from one to the other', () => {
    const processes = [
      runningProcess(20, 'deadbydaylight.exe'),
      runningProcess(30, 'valorant-win64-shipping.exe'),
    ];
    expect(matchProcesses(windows, processes).game?.pid).toBe(20);
    expect(
      matchProcesses(windows, processes, { pid: 30, executable: 'valorant-win64-shipping.exe' })
        .game?.pid,
    ).toBe(30);
  });

  it('each system looks at its own; Linux also the .exe ones (Proton)', () => {
    expect(matchProcesses(windows, [runningProcess(1, 'factorio')]).game).toBeNull();

    const linux = indexGames(CATALOG, [], 'linux');
    expect(
      matchProcesses(linux, [
        runningProcess(
          7,
          'factorio',
          '/home/ana/.steam/steamapps/common/factorio/bin/x64/factorio',
        ),
      ]).game?.name,
    ).toBe('Factorio');
    expect(
      matchProcesses(linux, [runningProcess(8, 'deadbydaylight.exe', 'z:/dbd/deadbydaylight.exe')])
        .game?.name,
    ).toBe('Dead by Daylight');
  });

  it('on macOS, a .app bundle is recognised by its folder', () => {
    const mac = indexGames(CATALOG, [], 'darwin');
    expect(
      matchProcesses(mac, [
        runningProcess(3, 'launcher', '/applications/minecraft.app/contents/macos/launcher'),
      ]).game?.name,
    ).toBe('Minecraft');
  });
});

describe('createUserGameSchema', () => {
  it('the executable goes in lowercase and without a path', () => {
    expect(createUserGameSchema.parse({ name: ' Mi juego ', executable: 'MiJuego.EXE' })).toEqual({
      name: 'Mi juego',
      executable: 'mijuego.exe',
    });
    expect(
      createUserGameSchema.safeParse({ name: 'x', executable: 'c:\\juegos\\x.exe' }).success,
    ).toBe(false);
    expect(createUserGameSchema.safeParse({ name: 'a\u0007b', executable: 'x.exe' }).success).toBe(
      false,
    );
  });
});

describe('covers', () => {
  it('the URL comes from the image_id and the size, always on images.igdb.com', () => {
    expect(coverUrl('co1wyy')).toBe('https://images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg');
    expect(coverUrl('co1wyy', 'cover_big')).toBe(
      'https://images.igdb.com/igdb/image/upload/t_cover_big/co1wyy.jpg',
    );
  });

  it('an image_id is lowercase letters and digits: no paths or URLs', () => {
    expect(igdbImageIdSchema.safeParse('mnljdjtrh44x4snmierh').success).toBe(true);
    for (const bad of ['', '../x', 'https://otro.example/x', 'CO1WYY', 'co 1']) {
      expect(igdbImageIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('the activity without a cover (an older gateway) is still valid', () => {
    const withoutCover = { name: 'VALORANT', gameId: null, startedAt: '2026-10-10T10:00:00.000Z' };
    expect(activitySchema.parse(withoutCover)).toEqual(withoutCover);
    expect(activitySchema.parse({ ...withoutCover, cover: 'co2mvt' }).cover).toBe('co2mvt');
    expect(activitySchema.safeParse({ ...withoutCover, cover: 'https://x' }).success).toBe(false);
  });
});

describe('programs with a window', () => {
  it('from "Name|Title" to programs, without the system or own ones, without repeats', () => {
    const output = [
      'DeadByDaylight-Win64-Shipping|DeadByDaylight  ',
      'explorer|Explorador de archivos',
      'Klang|Klang',
      'chrome|Klang - Google Chrome',
      'chrome|Otra pestaña',
      'sin-titulo|',
      'basura',
      '',
    ].join('\r\n');
    expect(windowedPrograms(output, ['klang.exe'])).toEqual([
      { executable: 'deadbydaylight-win64-shipping.exe', name: 'DeadByDaylight' },
      { executable: 'chrome.exe', name: 'Klang - Google Chrome' },
    ]);
  });

  it('the title can carry | inside', () => {
    expect(windowedPrograms('juego|Juego | Edición especial')).toEqual([
      { executable: 'juego.exe', name: 'Juego | Edición especial' },
    ]);
  });
});

describe('macOS games launched by a script (relative path)', () => {
  const mac = indexGames(
    [
      ...CATALOG,
      { id: '7', name: 'Terraria', executables: [{ name: 'terraria.app', os: 'darwin' }] },
      { id: '8', name: 'Celeste', executables: [{ name: 'celeste.app', os: 'darwin' }] },
    ],
    [],
    'darwin',
  );

  // What `ps -A -o pid=,comm=` gives on a Mac with Terraria open from Steam: its script does
  // `cd` into the bundle and runs `./Terraria.bin.osx`.
  const PS = [
    '    1 /sbin/launchd',
    '  402 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder',
    '  951 /bin/bash',
    '  958 ./Terraria.bin.osx',
    ' 1020 /Applications/Minecraft.app/Contents/MacOS/launcher',
  ].join('\n');

  // What `lsof -a -d txt -Fn -p 958` gives: a library of the bundle before the binary, then
  // dyld and the shared cache.
  const LSOF = [
    'p958',
    'ftxt',
    'n/Users/ana/Library/Application Support/Steam/steamapps/common/Terraria/Terraria.app/Contents/MacOS/osx/libSDL2-2.0.0.dylib',
    'ftxt',
    'n/Users/ana/Library/Application Support/Steam/steamapps/common/Terraria/Terraria.app/Contents/MacOS/Terraria.bin.osx',
    'ftxt',
    'n/usr/lib/dyld',
    'ftxt',
    'n/private/var/db/dyld/dyld_shared_cache_x86_64h',
    '',
  ].join('\n');

  const TERRARIA_PATH =
    '/users/ana/library/application support/steam/steamapps/common/terraria/terraria.app/contents/macos/terraria.bin.osx';

  function fakeLsof(output: string | Error) {
    const calls: number[][] = [];
    const run = (pids: readonly number[]) => {
      calls.push([...pids]);
      return output instanceof Error ? Promise.reject(output) : Promise.resolve(output);
    };
    return { calls, run };
  }

  it('ps alone gives a relative path, and the .app is not seen (the bug)', () => {
    const processes = parsePs(PS, { fullCommands: false });
    expect(processes.find((p) => p.pid === 958)).toEqual({
      pid: 958,
      name: 'terraria.bin.osx',
      path: './terraria.bin.osx',
    } satisfies RunningProcess);
    expect(matchProcesses(mac, processes.slice(0, 4)).game).toBeNull();
  });

  it('lsof -F: the executable is the entry with the process name, not a library before it', () => {
    const processes = parsePs(PS, { fullCommands: false });
    expect(parseLsofExecutables(LSOF, processes)).toEqual(new Map([[958, TERRARIA_PATH]]));
  });

  it('with the real path, Terraria is detected by its bundle, asking lsof once and only for it', async () => {
    const lsof = fakeLsof(LSOF);
    const resolve = realPathResolver(lsof.run);
    const processes = await resolve(parsePs(PS, { fullCommands: false }));

    expect(lsof.calls).toEqual([[958]]);
    expect(processes.find((p) => p.pid === 958)).toEqual({
      pid: 958,
      name: 'terraria.bin.osx',
      path: TERRARIA_PATH,
    } satisfies RunningProcess);
    expect(matchProcesses(mac, processes.slice(0, 4)).game).toMatchObject({
      name: 'Terraria',
      gameId: '7',
      executable: 'terraria.bin.osx',
      pid: 958,
    });
    // The rest, untouched.
    expect(processes.filter((p) => p.pid !== 958)).toEqual(
      parsePs(PS, { fullCommands: false }).filter((p) => p.pid !== 958),
    );
  });

  it('a normal .app: no lsof at all', async () => {
    const lsof = fakeLsof(new Error('should not be called'));
    const resolve = realPathResolver(lsof.run);
    const processes = parsePs(
      [' 1020 /Applications/Minecraft.app/Contents/MacOS/launcher', '  951 /bin/bash'].join('\n'),
      { fullCommands: false },
    );
    expect(await resolve(processes)).toEqual(processes);
    expect(lsof.calls).toEqual([]);
    expect(matchProcesses(mac, processes).game?.name).toBe('Minecraft');
  });

  it('a process that exits between ps and lsof stays as ps gave it; the others are resolved', async () => {
    // lsof exits with 1 and lists only the ones still alive (the runner hands that over).
    const lsof = fakeLsof(LSOF);
    const resolve = realPathResolver(lsof.run);
    const processes = await resolve(
      parsePs([PS, ' 1100 ./Celeste.bin.osx'].join('\n'), { fullCommands: false }),
    );
    expect(lsof.calls).toEqual([[958, 1100]]);
    expect(processes.find((p) => p.pid === 958)?.path).toBe(TERRARIA_PATH);
    expect(processes.find((p) => p.pid === 1100)).toEqual({
      pid: 1100,
      name: 'celeste.bin.osx',
      path: './celeste.bin.osx',
    } satisfies RunningProcess);
  });

  it('without lsof (or it fails or times out): today’s behaviour, and it is not asked again', async () => {
    const lsof = fakeLsof(new Error('spawn /usr/sbin/lsof ENOENT'));
    const resolve = realPathResolver(lsof.run);
    const processes = parsePs(PS, { fullCommands: false });
    expect(await resolve(processes)).toEqual(processes);
    expect(await resolve(processes)).toEqual(processes);
    expect(lsof.calls).toEqual([[958]]);
  });

  it('each process is asked once while it lives; a reused PID is asked again', async () => {
    const lsof = fakeLsof(LSOF);
    const resolve = realPathResolver(lsof.run);
    const first = parsePs(PS, { fullCommands: false });

    await resolve(first);
    const again = await resolve(first);
    expect(lsof.calls).toEqual([[958]]);
    expect(again.find((p) => p.pid === 958)?.path).toBe(TERRARIA_PATH);

    // Another program took PID 958: the cached path isn't its own.
    const reused = parsePs('  958 ./Other.bin.osx', { fullCommands: false });
    expect(await resolve(reused)).toEqual(reused);
    expect(lsof.calls).toEqual([[958], [958]]);

    // Terraria comes back after the PID was forgotten: it's asked again.
    await resolve(
      parsePs(' 1020 /Applications/Minecraft.app/Contents/MacOS/launcher', { fullCommands: false }),
    );
    await resolve(first);
    expect(lsof.calls).toEqual([[958], [958], [958]]);
  });

  it('a path with accents arrives escaped from lsof', () => {
    const processes = parsePs('  77 ./game', { fullCommands: false });
    const output = [
      'p77',
      'ftxt',
      'n/Applications/Caf\\xc3\\xa9 Game.app/Contents/MacOS/game',
    ].join('\n');
    const found = parseLsofExecutables(output, processes);
    expect(found.get(77)).toBe('/applications/café game.app/contents/macos/game');
  });
});
