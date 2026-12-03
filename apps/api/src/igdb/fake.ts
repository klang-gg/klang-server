/**
 * A fake IGDB (and Twitch), for the tests and for measuring the sweep without keys: a local
 * HTTP server that answers the token and the queries portadas.ts makes, with the same shape
 * as the real one (api-docs.igdb.com). It only understands the Apicalypse we use:
 * `where id = (…)`, `external_game_source = N & uid = (…)`, `name ~ "…" | …`, `name = (…)`
 * and `search "…"` (which here is "the name contains it").
 *
 * With `retardo` it takes as long as it's told on each response, and with `perSecond` it
 * answers 429 if asked for more (like IGDB): that way the sweep is measured at the real pace.
 *
 * It's not application code: nothing imports it outside the tests and the measurement.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGame {
  readonly id: number;
  readonly name: string;
  readonly cover?: string | null;
  readonly gameType?: number;
  readonly versionOf?: number;
  readonly alternativeNames?: readonly string[];
  /** The release year and the platforms (abbreviated): what the panel shows when choosing. */
  readonly year?: number;
  readonly platforms?: readonly string[];
}

export interface FakeData {
  readonly sources?: readonly { id: number; name: string }[];
  readonly games: readonly FakeGame[];
  /** `fuente` is the `external_game_sources` id; `uid`, the id in that store. */
  readonly externalGames?: readonly { source: number; uid: string; game: number }[];
}

export interface FakeIgdb {
  readonly apiUrl: string;
  readonly tokenUrl: string;
  /** Bodies received, by endpoint. */
  readonly received: { endpoint: string; body: string }[];
  readonly tokensIssued: () => number;
  /** Changes the data on the fly (a new cover, for instance). */
  setData(data: FakeData): void;
  close(): Promise<void>;
}

const SOURCES = [
  { id: 1, name: 'Steam' },
  { id: 5, name: 'GOG' },
  { id: 26, name: 'Epic Game Store' },
];

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      resolve(body);
    });
    request.on('error', reject);
  });
}

/** The quoted strings of a piece of Apicalypse, unescaped. */
function strings(piece: string): string[] {
  return [...piece.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? '').replace(/\\(.)/g, '$1'),
  );
}

/** What a `where` by name asks for: `~` case-insensitive, `=` case-sensitive. */
function byName(body: string): ((name: string) => boolean) | null {
  const equal = /name = \(([^)]*)\)/.exec(body);
  if (equal) {
    const list = new Set(strings(equal[1] ?? ''));
    return (name) => list.has(name);
  }
  const similar = [...body.matchAll(/name ~ ("(?:[^"\\]|\\.)*")/g)].flatMap((m) =>
    strings(m[1] ?? ''),
  );
  if (similar.length === 0) return null;
  const list = new Set(similar.map((n) => n.toLowerCase()));
  return (name) => list.has(name.toLowerCase());
}

/** A game as IGDB gives it; the platforms, expanded if their fields are asked for. */
function expanded(game: FakeGame, body = ''): Record<string, unknown> {
  const platforms = game.platforms ?? [];
  return {
    id: game.id,
    name: game.name,
    game_type: game.gameType ?? 0,
    ...(game.versionOf === undefined ? {} : { version_parent: game.versionOf }),
    ...(game.cover ? { cover: { id: game.id * 10, image_id: game.cover } } : {}),
    ...(game.year === undefined ? {} : { first_release_date: Date.UTC(game.year, 5, 1) / 1000 }),
    ...(platforms.length === 0
      ? {}
      : {
          platforms: body.includes('platforms.abbreviation')
            ? platforms.map((abbreviation, i) => ({ id: 6 + i, abbreviation }))
            : platforms.map((_, i) => 6 + i),
        }),
  };
}

export async function startFakeIgdb(
  initialData: FakeData,
  {
    delay = 0,
    perSecond = Infinity,
    port = 0,
  }: { delay?: number; perSecond?: number; port?: number } = {},
): Promise<FakeIgdb> {
  let data = initialData;
  let byId = new Map(data.games.map((j) => [j.id, j]));
  const received: FakeIgdb['received'] = [];
  let tokens = 0;
  const window: number[] = [];

  const answer = (endpoint: string, body: string): unknown[] => {
    const limit = Number(/limit (\d+)/.exec(body)?.[1] ?? 10);
    const trim = (list: unknown[]): unknown[] => list.slice(0, limit);

    if (endpoint === 'external_game_sources') return trim([...(data.sources ?? SOURCES)]);

    if (endpoint === 'external_games') {
      const source = Number(/external_game_source = (\d+)/.exec(body)?.[1]);
      const uids = new Set(strings(/uid = \(([^)]*)\)/.exec(body)?.[1] ?? ''));
      return trim(
        (data.externalGames ?? [])
          .filter((e) => e.source === source && uids.has(e.uid))
          .flatMap((e, i) => {
            const game = byId.get(e.game);
            return game ? [{ id: i + 1, uid: e.uid, game: expanded(game) }] : [];
          }),
      );
    }

    if (endpoint === 'games') {
      const ids = /where id = \(([\d,]+)\)/.exec(body);
      if (ids) {
        const list = (ids[1] ?? '').split(',').map(Number);
        return trim(
          list.flatMap((id) => {
            const game = byId.get(id);
            return game ? [expanded(game, body)] : [];
          }),
        );
      }
      // IGDB's search (`search "…"`): here, that the name contains it.
      const searched = /search ("(?:[^"\\]|\\.)*")/.exec(body);
      if (searched) {
        const text = (strings(searched[1] ?? '')[0] ?? '').toLowerCase();
        return trim(
          data.games
            .filter((j) => j.name.toLowerCase().includes(text))
            .map((j) => expanded(j, body)),
        );
      }
      const fits = byName(body);
      return fits ? trim(data.games.filter((j) => fits(j.name)).map((j) => expanded(j, body))) : [];
    }

    if (endpoint === 'alternative_names') {
      const fits = byName(body);
      if (!fits) return [];
      return trim(
        data.games.flatMap((game) =>
          (game.alternativeNames ?? [])
            .filter(fits)
            .map((name, i) => ({ id: game.id * 100 + i, name, game: expanded(game) })),
        ),
      );
    }
    return [];
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const path = new URL(request.url ?? '/', 'http://x').pathname;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));

      if (path === '/oauth2/token') {
        tokens += 1;
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            access_token: `fake-${String(tokens)}`,
            expires_in: 5_000_000,
            token_type: 'bearer',
          }),
        );
        return;
      }

      const now = Date.now();
      while (window.length > 0 && (window[0] ?? 0) <= now - 1000) window.shift();
      if (window.length >= perSecond) {
        response.statusCode = 429;
        response.end('Too Many Requests');
        return;
      }
      window.push(now);

      if (!(request.headers.authorization ?? '').startsWith('Bearer fake-')) {
        response.statusCode = 401;
        response.end();
        return;
      }
      const endpoint = path.replace(/^\/v4\//, '');
      received.push({ endpoint, body });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(answer(endpoint, body)));
    })();
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const { port: listeningPort } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${String(listeningPort)}`;
  return {
    apiUrl: `${base}/v4`,
    tokenUrl: `${base}/oauth2/token`,
    received,
    tokensIssued: () => tokens,
    setData(newData) {
      data = newData;
      byId = new Map(data.games.map((j) => [j.id, j]));
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
