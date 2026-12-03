import type { ChildProcess } from 'node:child_process';

import { eq, schema } from '@klang/db';
import { CommandOptionType, generate, toCompatId } from '@klang/shared';
import { COMMANDS_INVALIDATION_CHANNEL } from '@klang/shared/server-only';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASIC_INTENTS,
  BotClient,
  allowIdentify,
  as,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  db,
  freePort,
  identify,
  install,
  startBotGateway,
  valkey,
  type Bot,
  type Frame,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * `INTERACTION_CREATE` (Klang 0.0.26, U4; docs/03, the bot gateway): someone uses a bot's
 * command through the API, and the bot gets it on its gateway, with Discord's shape and a `s` of
 * its own; another bot doesn't; with two sessions, only one gets it; a bot that drops and
 * resumes gets it in the replay; and an application with an interactions URL never gets it here
 * (U5 sends it by HTTP). The commands are written in the table directly (U2 builds the routes).
 */
let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let dice: Bot;
let other: Bot;
const commands = new Map<string, { id: string; version: string }>();

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

async function command(bot: Bot, name: string): Promise<void> {
  const id = generate();
  const version = generate();
  await db.insert(schema.applicationCommands).values({
    id,
    applicationId: BigInt(bot.id),
    type: 1,
    name,
    description: 'Roll a die',
    options: [
      { type: CommandOptionType.INTEGER, name: 'caras', description: 'Sides', required: true },
    ],
    version,
  });
  commands.set(`${bot.id}:${name}`, { id: id.toString(), version: version.toString() });
  await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: bot.id }));
}

async function use(bot: Bot, name: string, sides = 6): Promise<string> {
  const found = commands.get(`${bot.id}:${name}`);
  await valkey.del(`rl:interaction:${owner.id}`, `rl:global:${owner.id}`);
  const answer = await as(owner)('POST', '/api/v1/interactions', {
    kind: 'command',
    commandId: found?.id,
    commandVersion: found?.version,
    channelId: server.general,
    options: [{ name: 'caras', value: sides }],
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return String(answer.body['id']);
}

function interaction(id: string): (frame: Frame) => boolean {
  return (frame) =>
    frame.t === 'INTERACTION_CREATE' && (frame.d as { id: string }).id === compat(id);
}

async function ready(client: BotClient): Promise<string> {
  const frame = await client.waitFor((f) => f.t === 'READY', 'READY');
  await client.waitFor((f) => f.t === 'GUILD_CREATE', 'GUILD_CREATE');
  return (frame.d as { session_id: string }).session_id;
}

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  server = await createGuild(owner, 'Interactions');
  dice = await createBot(owner);
  other = await createBot(owner);
  await install(owner, dice, server.id);
  await install(owner, other, server.id);
  await command(dice, 'dado');
  await command(other, 'otro');
  await new Promise((resolve) => setTimeout(resolve, 150));
}, 60_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await closeHarness();
});

describe('INTERACTION_CREATE', () => {
  it('reaches the bot with Discord’s shape and its own s; the other bot doesn’t get it', async () => {
    const bot = await identify(port, dice, BASIC_INTENTS);
    const bystander = await identify(port, other, BASIC_INTENTS);
    await ready(bot);
    await ready(bystander);

    const id = await use(dice, 'dado', 6);
    const frame = await bot.waitFor(interaction(id), 'INTERACTION_CREATE');
    expect(frame.op).toBe(0);
    expect(frame.s).toBe(bot.seq);
    const d = frame.d as Record<string, unknown>;
    expect(d).toMatchObject({
      id: compat(id),
      application_id: dice.compatId,
      type: 2,
      version: 1,
      guild_id: compat(server.id),
      channel_id: compat(server.general),
      context: 0,
      data: {
        name: 'dado',
        type: 1,
        options: [{ name: 'caras', type: CommandOptionType.INTEGER, value: 6 }],
      },
    });
    expect(typeof d['token']).toBe('string');
    expect((d['member'] as { user: { id: string } }).user.id).toBe(compat(owner.id));
    expect(await bystander.arrives((f) => f.t === 'INTERACTION_CREATE')).toBe(false);
    bot.close();
    bystander.close();
  });

  it('with two sessions of the bot, only one gets it: the most recent', async () => {
    const older = await identify(port, dice, BASIC_INTENTS);
    await ready(older);
    await allowIdentify(dice);
    const newer = await identify(port, dice, BASIC_INTENTS);
    await ready(newer);
    // Both admitted (the order of sessions in Valkey).
    await new Promise((resolve) => setTimeout(resolve, 200));

    const id = await use(dice, 'dado', 4);
    await newer.waitFor(interaction(id), 'INTERACTION_CREATE on the newer session');
    expect(await older.arrives(interaction(id))).toBe(false);
    older.close();
    newer.close();
  });

  it('a bot that drops gets it when it resumes, numbered in its buffer', async () => {
    const first = await identify(port, dice, BASIC_INTENTS);
    const sessionId = await ready(first);
    const seq = first.seq;
    first.close(4000);
    await first.waitClose();

    const id = await use(dice, 'dado', 3);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = new BotClient(port);
    await second.waitFor((frame) => frame.op === 10, 'HELLO');
    second.send(6, { token: dice.token, session_id: sessionId, seq });
    const replayed = await second.waitFor(interaction(id), 'the interaction, replayed');
    expect(replayed.s).toBe(seq + 1);
    await second.waitFor((frame) => frame.t === 'RESUMED', 'RESUMED');
    second.close();
  });

  it('an application with an interactions URL doesn’t get it by its gateway', async () => {
    const bot = await identify(port, dice, BASIC_INTENTS);
    await ready(bot);
    await db
      .update(schema.applications)
      .set({ interactionsEndpointUrl: 'https://bot.example.com/interactions' })
      .where(eq(schema.applications.id, BigInt(dice.id)));
    await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: dice.id }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      const id = await use(dice, 'dado', 5);
      expect(await bot.arrives(interaction(id))).toBe(false);
    } finally {
      await db
        .update(schema.applications)
        .set({ interactionsEndpointUrl: null })
        .where(eq(schema.applications.id, BigInt(dice.id)));
      await valkey.publish(
        COMMANDS_INVALIDATION_CHANNEL,
        JSON.stringify({ applicationId: dice.id }),
      );
    }
    bot.close();
  });

  it('the time Klang adds, from the POST to the bot’s frame (logged; under 50 ms locally)', async () => {
    const bot = await identify(port, dice, BASIC_INTENTS);
    await ready(bot);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const found = commands.get(`${dice.id}:dado`);
    const times: number[] = [];
    for (let round = 0; round < 20; round++) {
      if (round % 9 === 0) await valkey.del(`rl:interaction:${owner.id}`, `rl:global:${owner.id}`);
      const before = bot.frames.length;
      const started = performance.now();
      const answer = await as(owner)('POST', '/api/v1/interactions', {
        kind: 'command',
        commandId: found?.id,
        commandVersion: found?.version,
        channelId: server.general,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(answer.status).toBe(201);
      const deadline = Date.now() + 2000;
      while (
        !bot.frames.slice(before).some((frame) => frame.t === 'INTERACTION_CREATE') &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)] ?? 0;
    const p95 = times[Math.floor(times.length * 0.95)] ?? 0;
    console.info(
      `POST /api/v1/interactions → INTERACTION_CREATE: median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`,
    );
    expect(median).toBeLessThan(50);
    bot.close();
  });
});
