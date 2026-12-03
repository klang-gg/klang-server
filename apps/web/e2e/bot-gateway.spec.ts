import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { request as apiRequest, type APIRequestContext } from '@playwright/test';

import { sql } from './utils/staff.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, createUser, openDm, signIn } from './utils/users.js';

/**
 * The bot gateway (Klang 0.0.25, docs/03, "El gateway de bots") as a person sees it: a bot that
 * connects gets what the person writes to it and answers through `/api/v10`, the acceptance's
 * "ping, pong" in small. It starts its own bot gateway from `apps/bot-gateway/dist` (build it
 * first) against the stack's database and Valkey (`E2E_DB`, `E2E_VALKEY_DB`).
 */
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const ENTRY = `${ROOT}apps/bot-gateway/dist/index.js`;
const PASSWORD = 'a-long-enough-password';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

async function startBotGateway(port: number): Promise<ChildProcess> {
  const database = process.env['E2E_DB'];
  const valkeyDb = process.env['E2E_VALKEY_DB'];
  const child = spawn(process.execPath, [`--env-file-if-exists=${ROOT}.env`, ENTRY], {
    env: {
      ...process.env,
      BOT_GATEWAY_PORT: String(port),
      BOT_GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      LOG_LEVEL: 'warn',
      ...(database === undefined
        ? {}
        : { DATABASE_URL: `postgres://klang:klang@localhost:5432/${database}` }),
      ...(valkeyDb === undefined ? {} : { VALKEY_URL: `redis://localhost:6379/${valkeyDb}` }),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(`http://localhost:${String(port)}/health`)).ok) return child;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error('The bot gateway did not start (is apps/bot-gateway built?).');
}

/** A registered person on the developers' beta, with the terms accepted. */
async function developer(context: APIRequestContext) {
  const person = await createUser(context, 'Dev');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await context.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: person.cookie },
    data: {
      username: `dev${suffix}`,
      displayName: 'Dev',
      email: `dev${suffix}@example.com`,
      password: PASSWORD,
    },
  });
  sql(`insert into bot_developers (user_id) values (${person.id}) on conflict do nothing`);
  const status = (await (
    await context.get(`${API}/api/v1/users/@me/developer`, { headers: { cookie: person.cookie } })
  ).json()) as { termsVersion: string };
  await context.put(`${API}/api/v1/users/@me/developer/terms`, {
    headers: { ...ORIGIN, cookie: person.cookie },
    data: { version: status.termsVersion },
  });
  return person;
}

interface Frame {
  op: number;
  t?: string | null;
  d?: unknown;
}

test('ping, pong: a bot on the bot gateway gets the DM and answers it', async ({ browser }) => {
  test.setTimeout(90_000);
  const port = await freePort();
  const gateway = await startBotGateway(port);
  const ctx = await apiRequest.newContext();
  const frames: Frame[] = [];
  let socket: WebSocket | null = null;

  try {
    const ana = await developer(ctx);
    const as = (method: 'post' | 'patch', path: string, data: unknown) =>
      ctx[method](`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data });

    const botName = `Lumen ${Math.random().toString(36).slice(2, 6)}`;
    const created = (await (
      await as('post', '/api/v1/applications', { name: botName })
    ).json()) as {
      application: { id: string; compatId: string };
      token: string;
    };
    const server = (await (await as('post', '/api/v1/guilds', { name: 'Bots' })).json()) as {
      id: string;
    };
    const installed = await as('post', '/api/v1/oauth2/authorize', {
      clientId: created.application.compatId,
      guildId: server.id,
      permissions: String((1n << 10n) | (1n << 11n)),
      scope: 'bot',
    });
    expect(installed.ok()).toBe(true);
    const { channelId } = await openDm(ctx, ana, [created.application.id]);

    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/messages/${channelId}`);

    await test.step('the bot connects through the bot gateway', async () => {
      socket = new WebSocket(`ws://localhost:${String(port)}/?v=10&encoding=json`);
      socket.addEventListener('message', (event) => {
        frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
      });
      await expect.poll(() => frames.some((frame) => frame.op === 10)).toBe(true);
      socket.send(
        JSON.stringify({
          op: 2,
          d: {
            // Without MESSAGE_CONTENT: a DM with the bot carries its content anyway.
            token: created.token,
            intents: (1 << 0) | (1 << 9) | (1 << 12),
            properties: { os: 'linux', browser: 'e2e', device: 'e2e' },
          },
        }),
      );
      await expect.poll(() => frames.some((frame) => frame.t === 'READY')).toBe(true);
    });

    await test.step('Ana writes "ping" and the bot answers "pong", which she sees', async () => {
      const composer = page.getByRole('textbox', { name: 'Escribe un mensaje' });
      await composer.fill('ping');
      await composer.press('Enter');
      await expect
        .poll(() =>
          frames.some(
            (frame) =>
              frame.t === 'MESSAGE_CREATE' && (frame.d as { content?: string }).content === 'ping',
          ),
        )
        .toBe(true);
      const ping = frames.find(
        (frame) =>
          frame.t === 'MESSAGE_CREATE' && (frame.d as { content?: string }).content === 'ping',
      )?.d as { id: string; channel_id: string; guild_id?: string };
      expect(ping.guild_id).toBeUndefined();

      // What a library does: the REST with the channel the event gave (its compatible id).
      const reply = await ctx.post(`${API}/api/v10/channels/${ping.channel_id}/messages`, {
        headers: { authorization: `Bot ${created.token}`, 'content-type': 'application/json' },
        data: { content: 'pong', message_reference: { message_id: ping.id } },
      });
      expect(reply.status()).toBe(200);
      await expect(page.getByText('pong', { exact: true })).toBeVisible();
    });
  } finally {
    (socket as WebSocket | null)?.close();
    gateway.kill();
    await ctx.dispose();
  }
});
