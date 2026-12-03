/**
 * A fake IGDB running locally (igdb/fake.ts), for the admin panel's e2e tests (that's
 * how it runs in CI, which has no IGDB keys) and to try the panel without spending the real
 * ones.
 *
 *   pnpm --filter @klang/api fake-igdb            # on port 3999
 *   pnpm --filter @klang/api fake-igdb -- 4000
 *
 * The API uses it with `IGDB_API_URL=http://127.0.0.1:3999/v4`,
 * `IGDB_TOKEN_URL=http://127.0.0.1:3999/oauth2/token` and any keys in `IGDB_CLIENT_ID` and
 * `IGDB_CLIENT_SECRET`. Its covers don't exist in IGDB's CDN: the panel shows the
 * controller instead.
 */
import { startFakeIgdb, type FakeGame } from '../igdb/fake.js';

const port = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 3999);

/** A few with real names: what the e2e tests search for and what's tried by hand. */
const GAMES: FakeGame[] = [
  { id: 113112, name: 'Hades', cover: 'cohadestest', year: 2020, platforms: ['PC', 'Switch'] },
  { id: 1074, name: 'Hades', cover: 'cohades1995', year: 1995, platforms: ['DOS'] },
  { id: 217590, name: 'Hades II', cover: 'cohades2test', year: 2024, platforms: ['PC', 'Mac'] },
  { id: 1020, name: 'Grand Theft Auto V', cover: 'cogtavtest', year: 2013, platforms: ['PC'] },
  { id: 7346, name: 'The Legend of Zelda: Breath of the Wild', cover: 'cozeldatest', year: 2017 },
  { id: 126459, name: 'Valorant', cover: 'covaloranttest', year: 2020, platforms: ['PC'] },
  { id: 121, name: 'Minecraft', cover: 'cominecrafttest', year: 2011, platforms: ['PC', 'Mac'] },
];

const igdb = await startFakeIgdb({ games: GAMES }, { port });
console.log(`Fake IGDB at ${igdb.apiUrl} (token at ${igdb.tokenUrl}).`);

const close = (): void => {
  void igdb.close().then(() => process.exit(0));
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
