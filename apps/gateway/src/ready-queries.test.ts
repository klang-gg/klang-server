import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  and,
  asc,
  createDatabase,
  desc,
  eq,
  followedThreadsOf,
  inArray,
  isNull,
  loadMemberRecords,
  loadServers,
  memberRecordKey,
  ne,
  schema,
  serverIdsOf,
  serverViewFor,
  sql,
  type Database,
} from '@klang/db';
import { GatewayEvent, Opcode } from '@klang/protocol';
import { Permission } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * The `READY` in one round trip (Klang 0.0.27, docs/01, "Medir el READY"): the servers and the
 * conversations ask for what's inside them with subqueries (`ServerScope`, the conversations'
 * subquery) instead of reading the list first. Here, that the payload is the same one the old
 * way gives: for a fixture account, the `READY` of a real gateway against what the queries of
 * 0.0.26 return, run here one after another as they were (by the ids read first).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
const PORT = await getTestPort('GATEWAY_TEST_PORT_READY_QUERIES');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
}

interface Person {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

function startGateway(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(port),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const died = new Promise<never>((_, reject) => {
    child.once('exit', (code, signal) => {
      reject(new Error(`The gateway on port ${String(port)} exited (${String(code ?? signal)}).`));
    });
  });
  died.catch(() => undefined);
  return Promise.race([waitForHealth(port), died]).then(() => child);
}

async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(`http://localhost:${String(port)}/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The gateway on port ${String(port)} did not start.`);
}

async function call(
  person: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: person.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${String(response.status)} ${text}`);
  return (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
}

async function person(registered: boolean): Promise<Person> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const anonymous = { cookie, id: '', username: '' };
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    await call(anonymous, 'POST', '/api/v1/users/@me/claim', {
      username: `r${suffix}`,
      displayName: 'Probador',
      email: `r${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    });
  }
  const me = await call(anonymous, 'GET', '/api/v1/users/@me');
  return { cookie, id: String(me['id']), username: String(me['username']) };
}

async function becomeFriends(a: Person, b: Person): Promise<void> {
  await call(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  await call(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, { type: 'friend' });
}

async function readyOf(who: Person): Promise<Record<string, unknown>> {
  const socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);
  const frames: Frame[] = [];
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
  });
  const waitFor = async (predicate: (frame: Frame) => boolean): Promise<Frame> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The frame did not arrive.');
  };
  await waitFor((frame) => frame.op === Opcode.HELLO);
  const { token } = (await call(who, 'POST', '/api/v1/gateway/ticket', {})) as { token: string };
  socket.send(JSON.stringify({ op: Opcode.IDENTIFY, d: { token } }));
  const ready = await waitFor((frame) => frame.t === GatewayEvent.READY);
  socket.close();
  return ready.d as Record<string, unknown>;
}

/** The servers as 0.0.26 read them: the ids first, then everything by those ids. */
async function serversAsBefore(db: Database, userId: bigint): Promise<unknown[]> {
  const ids = await serverIdsOf(db, userId);
  const [data, members, followed] = await Promise.all([
    loadServers(db, ids),
    loadMemberRecords(db, ids, [userId]),
    followedThreadsOf(db, userId, ids),
  ]);
  // The overwrites and the tickets by the ids of the channels already read, as they were.
  const channelIds = [...data.values()].flatMap((server) => server.channels.map((c) => c.id));
  const overwrites = await db
    .select()
    .from(schema.channelOverwrites)
    .where(inArray(schema.channelOverwrites.channelId, channelIds))
    .limit(10_000);
  for (const server of data.values()) {
    for (const channel of server.channels) {
      const key = channel.id.toString();
      const expected = overwrites.filter((row) => row.channelId === channel.id);
      const byTarget = (x: { targetId: bigint }, y: { targetId: bigint }) =>
        x.targetId < y.targetId ? -1 : x.targetId > y.targetId ? 1 : 0;
      expect([...(server.overwriteRows?.get(key) ?? [])].sort(byTarget)).toEqual(
        [...expected].sort(byTarget),
      );
    }
  }
  return ids.flatMap((id) => {
    const serverData = data.get(id.toString());
    const member = members.get(memberRecordKey(id, userId));
    if (!serverData || !member) return [];
    const view = serverViewFor(serverData, userId, member, followed.get(id.toString()) ?? []);
    return view ? [view] : [];
  });
}

/** The conversations as 0.0.26 read them: the list, then channels and members, then users. */
async function conversationsAsBefore(db: Database, userId: bigint) {
  const rows = await db
    .select({ guild: schema.guilds, pinnedAt: schema.guildMembers.pinnedAt })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .leftJoin(
      schema.channels,
      and(eq(schema.channels.guildId, schema.guilds.id), ne(schema.channels.type, 'thread')),
    )
    .where(
      and(
        eq(schema.guildMembers.userId, userId),
        inArray(schema.guilds.type, ['dm', 'group']),
        isNull(schema.guildMembers.closedAt),
      ),
    )
    .orderBy(
      sql`${schema.guildMembers.pinnedAt} desc nulls last`,
      desc(sql`coalesce(${schema.channels.lastMessageId}, ${schema.channels.id})`),
    )
    .limit(200);
  const guildIds = rows.map((row) => row.guild.id);
  const [channels, memberships] = await Promise.all([
    db
      .select()
      .from(schema.channels)
      .where(and(inArray(schema.channels.guildId, guildIds), ne(schema.channels.type, 'thread')))
      .limit(400),
    db
      .select()
      .from(schema.guildMembers)
      .where(inArray(schema.guildMembers.guildId, guildIds))
      .orderBy(asc(schema.guildMembers.joinedAt), asc(schema.guildMembers.userId))
      .limit(2000),
  ]);
  return rows.map(({ guild }) => {
    const channel = channels.find((row) => row.guildId === guild.id);
    return {
      guildId: guild.id.toString(),
      channelId: channel?.id.toString() ?? null,
      type: guild.type,
      name: guild.name,
      ownerId: guild.ownerId?.toString() ?? null,
      recipients: memberships
        .filter((row) => row.guildId === guild.id && row.userId !== userId)
        .map((row) => row.userId.toString()),
      lastMessageId: channel?.lastMessageId?.toString() ?? null,
    };
  });
}

let gateway: ChildProcess | null = null;
const { db, sql: client } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

beforeAll(async () => {
  gateway = await startGateway(PORT);
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await client.end();
});

describe('the READY in one round trip (Klang 0.0.27)', () => {
  it('brings the same servers and conversations as the queries one after another', async () => {
    const [ana, luis, eva] = await Promise.all([person(true), person(true), person(false)]);
    await becomeFriends(ana, luis);
    await becomeFriends(ana, eva);

    // Two servers of Ana's (with a thread she follows) and one of Luis's where she has a role
    // that opens a private channel and doesn't open another.
    const own: { id: string; channels: { id: string; type: string }[] }[] = [];
    for (const name of ['Uno', 'Dos']) {
      own.push((await call(ana, 'POST', '/api/v1/guilds', { name })) as (typeof own)[number]);
    }
    const general = own[0]?.channels.find((c) => c.type === 'text')?.id ?? '';
    await call(ana, 'POST', `/api/v1/channels/${general}/threads`, { name: 'Hilo' });

    const other = (await call(luis, 'POST', '/api/v1/guilds', { name: 'Tres' })) as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const everyone = other.roles.find((role) => role.isEveryone)?.id ?? '';
    const role = (await call(luis, 'POST', `/api/v1/guilds/${other.id}/roles`, {
      name: 'Equipo',
    })) as { id: string };
    const hidden = Permission.VIEW_CHANNEL.toString();
    for (const name of ['equipo', 'secreto']) {
      const channel = (await call(luis, 'POST', `/api/v1/guilds/${other.id}/channels`, {
        type: 'text',
        name,
      })) as { id: string };
      await call(luis, 'PUT', `/api/v1/channels/${channel.id}/permissions/${everyone}`, {
        targetType: 'role',
        allow: '0',
        deny: hidden,
      });
      if (name === 'equipo') {
        await call(luis, 'PUT', `/api/v1/channels/${channel.id}/permissions/${role.id}`, {
          targetType: 'role',
          allow: hidden,
          deny: '0',
        });
      }
    }
    const firstText = other.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = (await call(luis, 'POST', `/api/v1/channels/${firstText}/invites`, {})) as {
      code: string;
    };
    await call(ana, 'POST', `/api/v1/invites/${invite.code}`);
    await call(luis, 'PUT', `/api/v1/guilds/${other.id}/members/${ana.id}/roles/${role.id}`);

    // A DM with a message, a quiet one and a group.
    const dm = (await call(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    })) as { channelId: string };
    await call(luis, 'POST', `/api/v1/channels/${dm.channelId}/messages`, { content: 'hola' });
    await call(ana, 'POST', '/api/v1/users/@me/channels', { recipientIds: [eva.id] });
    await call(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, eva.id],
      name: 'Los tres',
    });

    const ready = await readyOf(ana);
    const userId = BigInt(ana.id);

    const guilds = ready['guilds'] as { id: string; channels: { name: string }[] }[];
    expect(guilds).toHaveLength(3);
    const third = guilds.find((guild) => guild.id === other.id);
    expect(third?.channels.map((channel) => channel.name)).toContain('equipo');
    expect(third?.channels.map((channel) => channel.name)).not.toContain('secreto');
    expect(guilds).toEqual(JSON.parse(JSON.stringify(await serversAsBefore(db, userId))));

    const privateChannels = ready['privateChannels'] as {
      guildId: string;
      channelId: string | null;
      type: string;
      name: string | null;
      ownerId: string | null;
      recipients: { id: string }[];
      lastMessageId: string | null;
    }[];
    expect(privateChannels).toHaveLength(3);
    expect(
      privateChannels.map((conversation) => ({
        guildId: conversation.guildId,
        channelId: conversation.channelId,
        type: conversation.type,
        name: conversation.name,
        ownerId: conversation.ownerId,
        recipients: conversation.recipients.map((recipient) => recipient.id),
        lastMessageId: conversation.lastMessageId,
      })),
    ).toEqual(await conversationsAsBefore(db, userId));
  }, 60_000);

  it('the servers scope gives what the list of ids gives', async () => {
    const ana = await person(true);
    for (const name of ['Alfa', 'Beta']) await call(ana, 'POST', '/api/v1/guilds', { name });
    const userId = BigInt(ana.id);
    const ids = await serverIdsOf(db, userId);
    expect(ids).toHaveLength(2);
    const scope = { memberOf: userId };

    const [byScope, byIds] = await Promise.all([loadServers(db, scope), loadServers(db, ids)]);
    expect([...byScope.keys()].sort()).toEqual(ids.map(String).sort());
    expect(byScope).toEqual(byIds);
    expect(await loadMemberRecords(db, scope, [userId])).toEqual(
      await loadMemberRecords(db, ids, [userId]),
    );
    expect(await followedThreadsOf(db, userId, scope)).toEqual(
      await followedThreadsOf(db, userId, ids),
    );
  }, 60_000);
});
