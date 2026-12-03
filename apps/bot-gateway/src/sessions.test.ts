import type { ChildProcess } from 'node:child_process';

import { toCompatId } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASIC_INTENTS,
  BotClient,
  MESSAGE_CONTENT,
  allowIdentify,
  as,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  freePort,
  identify,
  install,
  resetToken,
  startBotGateway,
  valkey,
  type Bot,
  type Frame,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * Sessions (docs/03, the bot gateway): `RESUME` with what happened while the bot was away, the
 * compression (`zlib-stream` and `zstd-stream`, decompressed here as a library does), and the
 * token's revocation closing with `4004`.
 */
let port = 0;
let metricsPort = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let bot: Bot;

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

beforeAll(async () => {
  port = await freePort();
  metricsPort = await freePort();
  gateway = await startBotGateway(port, {
    BOT_GATEWAY_METRICS_PORT: String(metricsPort),
    BOT_GATEWAY_METRICS_HOST: '127.0.0.1',
  });
  owner = await createDeveloper();
  server = await createGuild(owner, 'Sessions');
  bot = await createBot(owner, { messageContent: true });
  await install(owner, bot, server.id);
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await closeHarness();
});

async function post(content: string): Promise<string> {
  const sent = await as(owner)('POST', `/api/v1/channels/${server.general}/messages`, { content });
  return String(sent.body['id']);
}

function messageWith(id: string): (frame: Frame) => boolean {
  return (frame) => frame.t === 'MESSAGE_CREATE' && (frame.d as { id: string }).id === compat(id);
}

describe('resume', () => {
  it('a bot that drops and resumes gets what happened meanwhile, then RESUMED', async () => {
    const first = await identify(port, bot, BASIC_INTENTS | MESSAGE_CONTENT);
    const ready = await first.waitFor((frame) => frame.t === 'READY', 'READY');
    await first.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    const before = await post('before the cut');
    await first.waitFor(messageWith(before), 'before');
    const seq = first.seq;
    const sessionId = (ready.d as { session_id: string }).session_id;
    first.close(4000);
    await first.waitClose();

    const missed = await post('while away');
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = new BotClient(port);
    await second.waitFor((frame) => frame.op === 10, 'HELLO');
    second.send(6, { token: bot.token, session_id: sessionId, seq });
    const replayed = await second.waitFor(messageWith(missed), 'the missed message');
    expect(replayed.s).toBe(seq + 1);
    const resumed = await second.waitFor((frame) => frame.t === 'RESUMED', 'RESUMED');
    expect(resumed.s).toBe(seq + 2);
    // An object, never `null`: discord.py sets a key on it and crashes on `null`.
    expect(resumed.d).toEqual({});
    // Nothing from before the cut again.
    expect(second.frames.some(messageWith(before))).toBe(false);

    // And it goes on numbering live.
    const after = await post('after resuming');
    const live = await second.waitFor(messageWith(after), 'live');
    expect(live.s).toBe(seq + 3);
    second.close();
  });

  /**
   * How long the READY (and its GUILD_CREATEs) and the RESUME take, by phase (Klang 0.0.26,
   * docs/01, "Medir el READY"): the histograms in `/metrics`, one per phase plus the totals.
   */
  it('measures the READY and the RESUME by phase in /metrics', async () => {
    const countOf = (text: string, metric: string, phase: string): number => {
      const line = text
        .split('\n')
        .find((row) => row.startsWith(`${metric}_count{phase="${phase}"} `));
      return line === undefined ? 0 : Number(line.split(' ')[1]);
    };
    const metrics = async (): Promise<string> =>
      (await fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`)).text();
    /** The timing is recorded once the last GUILD_CREATE is mirrored: a moment after it arrives. */
    const counted = async (metric: string, phase: string, atLeast: number): Promise<number> => {
      let count = 0;
      for (let attempt = 0; attempt < 40; attempt++) {
        count = countOf(await metrics(), metric, phase);
        if (count >= atLeast) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return count;
    };
    const before = await metrics();

    const first = await identify(port, bot, BASIC_INTENTS);
    const ready = await first.waitFor((frame) => frame.t === 'READY', 'READY');
    await first.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    const readyBefore = countOf(before, 'dc_bot_gateway_ready_seconds', 'total');
    expect(await counted('dc_bot_gateway_ready_seconds', 'total', readyBefore + 1)).toBe(
      readyBefore + 1,
    );
    const afterReady = await metrics();
    for (const phase of [
      'auth',
      'limits',
      'subscribe',
      'queries',
      'members',
      'session',
      'write',
      'ready',
      'guild_creates',
    ]) {
      expect(countOf(afterReady, 'dc_bot_gateway_ready_seconds', phase), phase).toBe(
        countOf(before, 'dc_bot_gateway_ready_seconds', phase) + 1,
      );
    }

    const seq = first.seq;
    first.close(4000);
    await first.waitClose();
    const second = new BotClient(port);
    await second.waitFor((frame) => frame.op === 10, 'HELLO');
    second.send(6, {
      token: bot.token,
      session_id: (ready.d as { session_id: string }).session_id,
      seq,
    });
    await second.waitFor((frame) => frame.t === 'RESUMED', 'RESUMED');
    const resumeBefore = countOf(before, 'dc_bot_gateway_resume_seconds', 'total');
    expect(await counted('dc_bot_gateway_resume_seconds', 'total', resumeBefore + 1)).toBe(
      resumeBefore + 1,
    );
    const afterResume = await metrics();
    for (const phase of ['auth', 'limits', 'owner', 'buffer', 'replay', 'write']) {
      expect(countOf(afterResume, 'dc_bot_gateway_resume_seconds', phase), phase).toBe(
        countOf(before, 'dc_bot_gateway_resume_seconds', phase) + 1,
      );
    }
    second.close();
  });

  it('an unknown session, or someone else’s, is INVALID_SESSION false, and it can identify', async () => {
    const other = await createBot(owner);
    await install(owner, other, server.id);
    const victim = await identify(port, bot, BASIC_INTENTS);
    const ready = await victim.waitFor((frame) => frame.t === 'READY', 'READY');
    const sessionId = (ready.d as { session_id: string }).session_id;

    const thief = new BotClient(port);
    await thief.waitFor((frame) => frame.op === 10, 'HELLO');
    thief.send(6, { token: other.token, session_id: sessionId, seq: 0 });
    const invalid = await thief.waitFor((frame) => frame.op === 9, 'INVALID_SESSION');
    expect(invalid.d).toBe(false);
    // The same connection may identify now.
    thief.send(2, { token: other.token, intents: BASIC_INTENTS, properties: {} });
    await thief.waitFor((frame) => frame.t === 'READY', 'READY after INVALID_SESSION');
    thief.close();
    victim.close();
  });

  it('a RESUME without a session (discord.py after a refused IDENTIFY) is INVALID_SESSION false, not 4002', async () => {
    // discord.py resumes after any close it may reconnect from, also when its IDENTIFY was
    // refused before it had a session: `session_id` and `seq` null. With 4002 it would try that
    // forever; with op 9 false it identifies again.
    const client = new BotClient(port);
    await client.waitFor((frame) => frame.op === 10, 'HELLO');
    client.send(6, { token: bot.token, session_id: null, seq: null });
    const invalid = await client.waitFor((frame) => frame.op === 9, 'INVALID_SESSION');
    expect(invalid.d).toBe(false);
    await allowIdentify(bot);
    client.send(2, { token: bot.token, intents: BASIC_INTENTS, properties: {} });
    await client.waitFor((frame) => frame.t === 'READY', 'READY after INVALID_SESSION');
    client.close();
  });
});

describe('resuming in a loop (docs/09, the 0.0.25 review)', () => {
  /** `RESUMES` in limits.ts: 20 a minute per application. */
  const RESUMES_PER_MINUTE = 20;

  async function resumeOn(target: Bot, sessionId: string, seq: number): Promise<BotClient> {
    const client = new BotClient(port);
    await client.waitFor((frame) => frame.op === 10, 'HELLO');
    client.send(6, { token: target.token, session_id: sessionId, seq });
    await client.waitFor((frame) => frame.t === 'RESUMED' || frame.op === 9, 'RESUMED or op 9');
    return client;
  }

  it('a RESUME doesn’t announce the presence again, and a new connection doesn’t refill op 3', async () => {
    const looping = await createBot(owner);
    await install(owner, looping, server.id);
    const listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    const statuses: string[] = [];
    listener.on('message', (_channel: string, raw: string) => {
      const event = JSON.parse(raw) as {
        event: string;
        data: { userId?: string; status?: string };
      };
      if (event.event === 'PRESENCE_UPDATE' && event.data.userId === looping.id) {
        statuses.push(event.data.status ?? '');
      }
    });
    await listener.subscribe(`guild:${server.id}`);
    try {
      const first = await identify(port, looping, BASIC_INTENTS);
      const ready = await first.waitFor((frame) => frame.t === 'READY', 'READY');
      await first.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
      const sessionId = (ready.d as { session_id: string }).session_id;
      const seq = first.seq;
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The IDENTIFY's: online.
      expect(statuses).toEqual(['online']);

      // Five resumes, each on a new connection that tries six presence changes.
      for (let round = 0; round < 5; round++) {
        const client = await resumeOn(looping, sessionId, seq);
        expect(client.frames.some((frame) => frame.op === 9)).toBe(false);
        for (const status of ['idle', 'dnd', 'idle', 'dnd', 'idle', 'dnd']) {
          client.send(3, { since: null, activities: [], status, afk: false });
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      // No presence for the resumes themselves, and op 3's 5 every 20 s for the whole session.
      expect(statuses).toHaveLength(1 + 5);
    } finally {
      await listener.quit();
    }
  });

  it(`past ${String(RESUMES_PER_MINUTE)} RESUMEs a minute, INVALID_SESSION false: it has to identify`, async () => {
    const looping = await createBot(owner);
    await install(owner, looping, server.id);
    const first = await identify(port, looping, BASIC_INTENTS);
    const ready = await first.waitFor((frame) => frame.t === 'READY', 'READY');
    await first.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    const sessionId = (ready.d as { session_id: string }).session_id;
    const seq = first.seq;
    await valkey.del(`rl:bot-resume:${looping.id}`);

    for (let round = 0; round < RESUMES_PER_MINUTE; round++) {
      const client = await resumeOn(looping, sessionId, seq);
      expect(
        client.frames.some((frame) => frame.op === 9),
        `resume ${String(round + 1)}`,
      ).toBe(false);
    }
    const over = await resumeOn(looping, sessionId, seq);
    const invalid = await over.waitFor((frame) => frame.op === 9, 'INVALID_SESSION');
    expect(invalid.d).toBe(false);
    expect(over.dispatches('RESUMED')).toHaveLength(0);
    over.close();
  });
});

describe('the intents on RESUME', () => {
  it('a privileged intent switched off in the portal closes the resume with 4014', async () => {
    const fickle = await createBot(owner, { messageContent: true });
    await install(owner, fickle, server.id);
    const client = await identify(port, fickle, BASIC_INTENTS | MESSAGE_CONTENT);
    const ready = await client.waitFor((frame) => frame.t === 'READY', 'READY');
    const seq = client.seq;
    client.close(4000);
    await client.waitClose();
    const patched = await as(owner)('PATCH', `/api/v1/applications/${fickle.id}`, {
      intents: { messageContent: false },
    });
    expect(patched.status).toBe(200);

    const again = new BotClient(port);
    await again.waitFor((frame) => frame.op === 10, 'HELLO');
    again.send(6, {
      token: fickle.token,
      session_id: (ready.d as { session_id: string }).session_id,
      seq,
    });
    expect(await again.waitClose()).toBe(4014);
  });
});

describe('sessions per application', () => {
  it('two at once; the third closes the oldest with 4009', async () => {
    const busy = await createBot(owner);
    await install(owner, busy, server.id);
    const clients = [];
    for (let index = 0; index < 3; index++) {
      const client = await identify(port, busy, BASIC_INTENTS);
      await client.waitFor((frame) => frame.t === 'READY', `READY ${String(index + 1)}`);
      clients.push(client);
    }
    expect(await clients[0]?.waitClose()).toBe(4009);
    expect(clients[1]?.closeCode).toBeNull();
    expect(clients[2]?.closeCode).toBeNull();
    for (const client of clients) client.close();
  });
});

describe('the switch', () => {
  it('with BOTS_ENABLED off, every IDENTIFY closes with 4004', async () => {
    const offPort = await freePort();
    const off = await startBotGateway(offPort, { BOTS_ENABLED: 'false' });
    try {
      const client = await identify(offPort, bot, BASIC_INTENTS);
      expect(await client.waitClose()).toBe(4004);
    } finally {
      off.kill('SIGKILL');
    }
  });
});

describe('transport compression', () => {
  for (const kind of ['zlib-stream', 'zstd-stream'] as const) {
    it(`${kind}: one context per connection, decompressed message by message`, async () => {
      const client = await identify(
        port,
        bot,
        BASIC_INTENTS | MESSAGE_CONTENT,
        {},
        `?v=10&encoding=json&compress=${kind}`,
      );
      await client.waitFor((frame) => frame.t === 'READY', 'READY');
      await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
      const id = await post(`compressed with ${kind}`);
      const message = await client.waitFor(messageWith(id), 'MESSAGE_CREATE');
      expect((message.d as { content: string }).content).toBe(`compressed with ${kind}`);
      client.send(1, client.seq);
      await client.waitFor((frame) => frame.op === 11, 'HEARTBEAT_ACK');

      const raw = client.decoder?.raw ?? [];
      // HELLO, READY, GUILD_CREATE, MESSAGE_CREATE and the ACK at least, all binary.
      expect(raw.length).toBeGreaterThanOrEqual(5);
      if (kind === 'zlib-stream') {
        // Every message ends in Discord's suffix: libraries wait for it.
        for (const chunk of raw) expect(chunk.subarray(-4).toString('hex')).toBe('0000ffff');
      } else {
        // The zstd frame's magic number, only at the start of the first message.
        expect(raw[0]?.subarray(0, 4).toString('hex')).toBe('28b52ffd');
      }
      client.close();
    });
  }
});

describe('revoking the token', () => {
  it('resetting it closes the live connections with 4004, and the old one no longer enters', async () => {
    const victim = await createBot(owner);
    await install(owner, victim, server.id);
    const client = await identify(port, victim, BASIC_INTENTS);
    await client.waitFor((frame) => frame.t === 'READY', 'READY');
    const oldToken = victim.token;
    victim.token = await resetToken(owner, victim);
    expect(await client.waitClose()).toBe(4004);

    const stale = await identify(port, { ...victim, token: oldToken }, BASIC_INTENTS);
    expect(await stale.waitClose()).toBe(4004);
    const fresh = await identify(port, victim, BASIC_INTENTS);
    await fresh.waitFor((frame) => frame.t === 'READY', 'READY with the new token');
    fresh.close();
  });

  it('a session closed by revocation can’t be resumed', async () => {
    const victim = await createBot(owner);
    await install(owner, victim, server.id);
    const client = await identify(port, victim, BASIC_INTENTS);
    const ready = await client.waitFor((frame) => frame.t === 'READY', 'READY');
    victim.token = await resetToken(owner, victim);
    expect(await client.waitClose()).toBe(4004);

    const again = new BotClient(port);
    await again.waitFor((frame) => frame.op === 10, 'HELLO');
    again.send(6, {
      token: victim.token,
      session_id: (ready.d as { session_id: string }).session_id,
      seq: 1,
    });
    const invalid = await again.waitFor((frame) => frame.op === 9, 'INVALID_SESSION');
    expect(invalid.d).toBe(false);
    again.close();
  });
});
