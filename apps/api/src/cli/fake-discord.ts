/**
 * A fake Discord running locally (discord/fake.ts), for the "Import from Discord"
 * e2e tests (that's how it runs in CI) and to try it without depending on Discord.
 *
 *   pnpm --filter @klang/api fake-discord         # on port 3998
 *   pnpm --filter @klang/api fake-discord -- 4000
 *
 * The API uses it with `DISCORD_API_URL=http://127.0.0.1:3998/api/v10`. It serves the
 * templates in packages/shared/fixtures/discord by their code (FakeBookClub, FakeTidewell
 * and FakeRaccoons) and the odd codes in `ODD_CODES`.
 */
import { startFakeDiscord } from '../discord/fake.js';

const port = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 3998);

const discord = await startFakeDiscord({ port });
console.log(`Fake Discord at ${discord.apiUrl}.`);

const close = (): void => {
  void discord.close().then(() => process.exit(0));
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
