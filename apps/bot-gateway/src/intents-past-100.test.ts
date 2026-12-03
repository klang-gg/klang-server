import type { ChildProcess } from 'node:child_process';

import { eq, inArray, schema } from '@klang/db';
import { ApplicationFlag, generate, toCompatId } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASIC_INTENTS,
  BotClient,
  GUILD_MEMBERS,
  MESSAGE_CONTENT,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  db,
  freePort,
  identify,
  install,
  startBotGateway,
  type Bot,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * A verified bot past 100 servers (Klang 0.0.30; docs/12, 12.5; docs/03,
 * the bot gateway): the install of its 101st server turns off the privileged intents the staff
 * hasn't reviewed, so an `IDENTIFY` that still asks for one closes with `4014` and a reviewed one
 * keeps working. A session connected before goes on as it was (as when the portal switches an
 * intent off) until its next `RESUME`, which closes with `4014`.
 */
let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let hundredth: TestServer;
let hundredFirst: TestServer;
let bot: Bot;
const fillers: bigint[] = [];

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  hundredth = await createGuild(owner, 'The 100th');
  hundredFirst = await createGuild(owner, 'The 101st');
  bot = await createBot(owner, { guildMembers: true, messageContent: true });
  // 99 bare servers with the bot in them, and the 100th by the API.
  for (let i = 0; i < 99; i++) fillers.push(generate());
  await db
    .insert(schema.guilds)
    .values(fillers.map((id) => ({ id, type: 'server' as const, name: 'Filler' })));
  await db
    .insert(schema.applicationInstallations)
    .values(fillers.map((guildId) => ({ applicationId: BigInt(bot.id), guildId })));
  await install(owner, bot, hundredth.id);
  // Verified, with MESSAGE_CONTENT reviewed and GUILD_MEMBERS only free (what the panel leaves
  // when the request explains only the first one; app-verification.test covers the panel).
  await db
    .update(schema.applications)
    .set({
      verifiedAt: new Date(),
      verificationStatus: 'verified',
      guildLimit: 2500,
      flags:
        ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED | ApplicationFlag.GATEWAY_MESSAGE_CONTENT,
    })
    .where(eq(schema.applications.id, BigInt(bot.id)));
}, 60_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  if (fillers.length > 0) await db.delete(schema.guilds).where(inArray(schema.guilds.id, fillers));
  await closeHarness();
});

describe('past 100 servers', () => {
  it('turns off the unreviewed intent at the 101st: IDENTIFY 4014, the reviewed one works, RESUME 4014', async () => {
    // In 100 servers, both work.
    const before = await identify(port, bot, BASIC_INTENTS | GUILD_MEMBERS | MESSAGE_CONTENT);
    const ready = await before.waitFor((frame) => frame.t === 'READY', 'READY in 100 servers');
    expect((ready.d as { application: { flags: number } }).application.flags).toBe(
      ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED | ApplicationFlag.GATEWAY_MESSAGE_CONTENT,
    );

    await install(owner, bot, hundredFirst.id);

    // The session connected before goes on: it gets its 101st server.
    await before.waitFor(
      (frame) =>
        frame.t === 'GUILD_CREATE' && (frame.d as { id: string }).id === compat(hundredFirst.id),
      'the 101st server on the old session',
    );

    // A new IDENTIFY with the intent it lost: 4014.
    const members = await identify(port, bot, BASIC_INTENTS | GUILD_MEMBERS);
    expect(await members.waitClose()).toBe(4014);

    // The reviewed one keeps working, and READY says so.
    const content = await identify(port, bot, BASIC_INTENTS | MESSAGE_CONTENT);
    const again = await content.waitFor((frame) => frame.t === 'READY', 'READY in 101 servers');
    expect((again.d as { application: { flags: number } }).application.flags).toBe(
      ApplicationFlag.GATEWAY_MESSAGE_CONTENT,
    );
    content.close();
    await content.waitClose();

    // The old session's next RESUME: 4014, it has to identify without the intent.
    const seq = before.seq;
    before.close(4000);
    await before.waitClose();
    const resume = new BotClient(port);
    await resume.waitFor((frame) => frame.op === 10, 'HELLO');
    resume.send(6, {
      token: bot.token,
      session_id: (ready.d as { session_id: string }).session_id,
      seq,
    });
    expect(await resume.waitClose()).toBe(4014);
  });
});
