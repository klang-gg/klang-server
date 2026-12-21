import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GatewayEvent,
  Opcode,
  guildPresencePath,
  mostVisiblePresence,
  presencePathKey,
  withLivePresence,
  withPathPresence,
  withoutPresencePath,
  FRIEND_PRESENCE_PATH,
  SEED_PRESENCE_PATH,
  type PathPresence,
  type PresencePaths,
} from '@klang/protocol';
import {
  isPresenceVisibleOnPath,
  isPresenceVisibleTo,
  type PresenceAudience,
  type PresencePathKind,
  type PresenceStatus,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * "Who can see your status" (Klang 0.0.28, R6; docs/03, who sees your status), against a real
 * gateway (`dist`), the API and Valkey. Sam is the one whose status is seen; around Sam, one
 * person of each kind:
 *
 * - Fran, a friend in Sam's server; Nico, in the server and not a friend;
 * - Dani, only a DM with Sam; Gala, only a group with Sam (Zoe made it: she's friends with both);
 * - Olga, only a friend.
 *
 * Sam and Fran and Nico have two sessions each, and each of them resumes along the way. For each
 * setting, nobody sees in the `READY`, in a members page or in a `PRESENCE_UPDATE` what the
 * setting hides them: each client keeps one presence per path and shows the most visible
 * (`@klang/protocol`), as the web does, and what it shows must be `isPresenceVisibleTo`. Each
 * path, what `isPresenceVisibleOnPath` says. Sam's own tabs see Sam's chosen status. Changing the
 * setting announces again; so do becoming and stopping being friends, and a block.
 *
 * Needs the infrastructure and the API running, like friends.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_PRESENCE_AUDIENCE');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

interface Presence {
  userId: string;
  status: PresenceStatus;
  guildIds: string[];
  activity: { name: string } | null;
  customStatus?: unknown;
}

interface Person {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

let gateway: ChildProcess | null = null;

async function start(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(PORT),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(PORT)}`,
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      if ((await fetch(`http://localhost:${String(PORT)}/health`)).ok) return child;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The gateway did not start.');
}

async function call(
  person: Person | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, ...(person ? { cookie: person.cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
}

async function anonymous(): Promise<Person> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

async function registered(): Promise<Person> {
  const person = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await call(person, 'POST', '/api/v1/users/@me/claim', {
    username: `r6${suffix}`,
    displayName: 'Sam',
    email: `r6${suffix}@example.com`,
    password: 'a-long-enough-password',
  });
  return { ...person, username: `r6${suffix}` };
}

async function ticket(person: Person): Promise<string> {
  return String((await call(person, 'POST', '/api/v1/gateway/ticket', {}))['token']);
}

class Client {
  readonly frames: Frame[] = [];
  private readonly socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);

  constructor() {
    this.socket.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }

  lastSeq(): number {
    return Math.max(0, ...this.frames.flatMap((frame) => (frame.s === undefined ? [] : [frame.s])));
  }

  async waitFor(predicate: (frame: Frame) => boolean, what: string, from = 0): Promise<Frame> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const found = this.frames.slice(from).find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not arrive. Received: ${JSON.stringify(this.frames.slice(from))}`);
  }
}

async function connect(person: Person): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token: await ticket(person) } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

/**
 * Drops a connection and resumes its session on a new one, which gets what it missed. The
 * network drops, not the socket: the gateway still has the old connection (as after a closed
 * laptop, before the sweep), so the session keeps buffering and the RESUME closes the old one.
 * A socket closed before the RESUME tears the session down and gets INVALID_SESSION (resume.test.ts).
 */
async function resume(
  person: Person,
  old: Client,
  meanwhile: () => Promise<void>,
): Promise<Client> {
  const ready = old.frames.find((frame) => frame.t === GatewayEvent.READY);
  const sessionId = (ready?.d as { sessionId: string }).sessionId;
  const seq = old.lastSeq();
  // What the client got before the drop; whatever reaches the old socket from here is lost.
  const processed = [...old.frames];
  await meanwhile();
  const fresh = new Client();
  await fresh.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  // What arrived before is still this session's: the RESUME continues from there.
  fresh.frames.unshift(...processed);
  const from = fresh.frames.length;
  fresh.send({ op: Opcode.RESUME, d: { token: await ticket(person), sessionId, seq } });
  await fresh.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED', from - 1);
  return fresh;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const isAbout = (userId: string) => (frame: Frame) =>
  frame.t === GatewayEvent.PRESENCE_UPDATE && (frame.d as Presence).userId === userId;

/**
 * What a client shows of `userId`, as the web computes it (docs/03): the `READY` as the seed, each
 * members page as a snapshot of its guild's path, each `PRESENCE_UPDATE` as a live change of its
 * path, and the friend path dropped by a `RELATIONSHIP_REMOVE`.
 */
function shownBy(client: Client, userId: string): PathPresence | null {
  let paths: PresencePaths = {};
  for (const frame of client.frames) {
    if (frame.t === GatewayEvent.READY) {
      const ready = frame.d as {
        relationships: { user: { id: string; status: PresenceStatus } }[];
        privateChannels: { recipients: { id: string; status: PresenceStatus }[] }[];
        activities?: { userId: string; name: string }[];
      };
      const person = [
        ...ready.relationships.map((relationship) => relationship.user),
        ...ready.privateChannels.flatMap((channel) => channel.recipients),
      ].find((user) => user.id === userId);
      const game = ready.activities?.find((activity) => activity.userId === userId);
      paths = person
        ? {
            [SEED_PRESENCE_PATH]: {
              status: person.status,
              activity: game ? ({ name: game.name } as never) : null,
              customStatus: null,
            },
          }
        : {};
    } else if (frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK) {
      const page = frame.d as {
        guildId: string;
        members: { user: { id: string; status: PresenceStatus } }[];
        activities?: { userId: string; name: string }[];
      };
      const member = page.members.find((entry) => entry.user.id === userId);
      if (!member) continue;
      const game = page.activities?.find((activity) => activity.userId === userId);
      paths = withPathPresence(paths, guildPresencePath(page.guildId), {
        status: member.user.status,
        activity: game ? ({ name: game.name } as never) : null,
        customStatus: null,
      });
    } else if (isAbout(userId)(frame)) {
      const presence = frame.d as Presence;
      paths = withLivePresence(paths, presencePathKey(presence.guildIds), {
        status: presence.status,
        activity: presence.activity as never,
        customStatus: null,
      });
    } else if (
      frame.t === GatewayEvent.RELATIONSHIP_REMOVE &&
      (frame.d as { userId: string }).userId === userId
    ) {
      paths = withoutPresencePath(paths, FRIEND_PRESENCE_PATH);
    }
  }
  return mostVisiblePresence(paths);
}

// The cast: who's who, set up in `beforeAll`.
let sam: Person;
let fran: Person;
let nico: Person;
let dani: Person;
let gala: Person;
let olga: Person;
let zoe: Person;
let serverId = '';
let dmId = '';
let groupId = '';

interface Viewer {
  readonly name: string;
  person: () => Person;
  /** Their two sessions (or one), the ones checked. */
  clients: Client[];
  friends: boolean;
  /** The paths Sam's presence reaches them by. */
  paths: () => { key: string; kind: PresencePathKind }[];
}

const server = (): { key: string; kind: PresencePathKind } => ({
  key: guildPresencePath(serverId),
  kind: 'server',
});
const friendPath = { key: FRIEND_PRESENCE_PATH, kind: 'friend' as const };

const viewers: Viewer[] = [
  {
    name: 'Fran',
    person: () => fran,
    clients: [],
    friends: true,
    paths: () => [server(), friendPath],
  },
  { name: 'Nico', person: () => nico, clients: [], friends: false, paths: () => [server()] },
  {
    name: 'Dani',
    person: () => dani,
    clients: [],
    friends: false,
    paths: () => [{ key: guildPresencePath(dmId), kind: 'dm' }],
  },
  {
    name: 'Gala',
    person: () => gala,
    clients: [],
    friends: false,
    paths: () => [{ key: guildPresencePath(groupId), kind: 'group' }],
  },
  { name: 'Olga', person: () => olga, clients: [], friends: true, paths: () => [friendPath] },
  {
    name: 'Zoe',
    person: () => zoe,
    clients: [],
    friends: true,
    paths: () => [{ key: guildPresencePath(groupId), kind: 'group' }, friendPath],
  },
];

const sharesServer = (viewer: Viewer) => viewer.paths().some((path) => path.kind === 'server');
const sees = (audience: PresenceAudience, viewer: Viewer) =>
  isPresenceVisibleTo(audience, {
    self: false,
    friends: viewer.friends,
    sharesServer: sharesServer(viewer),
  });

let samTabs: Client[] = [];
/** Sam's status right now, as Sam chose it. */
let current: PresenceStatus = 'online';

async function setAudience(audience: PresenceAudience): Promise<void> {
  await call(sam, 'PATCH', '/api/v1/users/@me/settings', { presenceAudience: audience });
}

async function becomeFriends(a: Person, b: Person): Promise<void> {
  await call(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  await call(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, { type: 'friend' });
}

/**
 * Waits until each of `client`'s paths has brought Sam's presence after `from`, and checks
 * that each one carried what its kind may see: the real `status` and the game, or offline with
 * nothing.
 */
async function checkPaths(
  viewer: Viewer,
  client: Client,
  from: number,
  audience: PresenceAudience,
  status: PresenceStatus,
): Promise<void> {
  for (const path of viewer.paths()) {
    const frame = await client.waitFor(
      (candidate) =>
        isAbout(sam.id)(candidate) &&
        presencePathKey((candidate.d as Presence).guildIds) === path.key,
      `Sam on ${viewer.name}'s ${path.kind} path`,
      from,
    );
    const presence = frame.d as Presence;
    if (isPresenceVisibleOnPath(audience, path.kind)) {
      expect(presence.status).toBe(status);
      expect(presence.activity?.name).toBe('Hades');
    } else {
      expect(presence).toMatchObject({ status: 'offline', activity: null, customStatus: null });
    }
  }
}

/** What the viewer's client shows of Sam is what the setting lets them see, and no more. */
function checkShown(
  viewer: Viewer,
  client: Client,
  audience: PresenceAudience,
  status: PresenceStatus,
): void {
  const shown = shownBy(client, sam.id);
  if (sees(audience, viewer)) {
    expect(shown?.status, `${viewer.name} sees Sam`).toBe(status);
    expect(shown?.activity?.name).toBe('Hades');
  } else {
    expect(shown?.status ?? 'offline', `${viewer.name} doesn't see Sam`).toBe('offline');
    expect(shown?.activity ?? null).toBeNull();
  }
}

/** Nobody ever got anything about Sam that their setting at that moment hid from them. */
function noLeaks(viewer: Viewer, client: Client, from: number, audience: PresenceAudience): void {
  const kinds = new Map(viewer.paths().map((path) => [path.key, path.kind]));
  for (const frame of client.frames.slice(from).filter(isAbout(sam.id))) {
    const presence = frame.d as Presence;
    const kind = kinds.get(presencePathKey(presence.guildIds));
    expect(kind, `${viewer.name} got Sam by a path they're not on`).toBeDefined();
    if (kind !== undefined && !isPresenceVisibleOnPath(audience, kind)) {
      expect(presence).toMatchObject({ status: 'offline', activity: null, customStatus: null });
    }
  }
}

beforeAll(async () => {
  gateway = await start();
  [sam, fran, nico, dani, gala, olga, zoe] = await Promise.all([
    registered(),
    anonymous(),
    anonymous(),
    anonymous(),
    anonymous(),
    anonymous(),
    anonymous(),
  ]);
  const created = await call(sam, 'POST', '/api/v1/guilds', { name: 'R6' });
  serverId = String(created['id']);
  const text = (created['channels'] as { id: string }[])[0]?.id ?? '';
  const code = String((await call(sam, 'POST', `/api/v1/channels/${text}/invites`, {}))['code']);
  await call(fran, 'POST', `/api/v1/invites/${code}`);
  await call(nico, 'POST', `/api/v1/invites/${code}`);
  await becomeFriends(sam, fran);
  await becomeFriends(sam, olga);
  await becomeFriends(zoe, sam);
  await becomeFriends(zoe, gala);
  dmId = String(
    (await call(sam, 'POST', '/api/v1/users/@me/channels', { recipientIds: [dani.id] }))['guildId'],
  );
  groupId = String(
    (await call(zoe, 'POST', '/api/v1/users/@me/channels', { recipientIds: [sam.id, gala.id] }))[
      'guildId'
    ],
  );

  samTabs = [await connect(sam), await connect(sam)];
  for (const viewer of viewers) {
    const sessions = viewer.name === 'Fran' || viewer.name === 'Nico' ? 2 : 1;
    for (let i = 0; i < sessions; i++) viewer.clients.push(await connect(viewer.person()));
  }
  // Sam plays something: what a hidden path must not carry.
  samTabs[0]?.send({
    op: Opcode.PRESENCE_UPDATE,
    d: { activity: { name: 'Hades', gameId: null, startedAt: Date.now() - 60_000 } },
  });
  for (const viewer of viewers) {
    for (const client of viewer.clients) {
      await client.waitFor(
        (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).activity?.name === 'Hades',
        `Sam's game for ${viewer.name}`,
      );
    }
  }
}, 60_000);

afterAll(() => {
  for (const client of [...samTabs, ...viewers.flatMap((viewer) => viewer.clients)]) client.close();
  gateway?.kill('SIGKILL');
});

describe('who can see your status', () => {
  // `everyone` last, so it's checked coming back from the others too.
  for (const [index, audience] of (['friends', 'mutual_servers', 'everyone'] as const).entries()) {
    const status: PresenceStatus = (['dnd', 'idle', 'online'] as const)[index] ?? 'online';

    it(`"${audience}": each path, each viewer, the READY, the members pages and a RESUME`, async () => {
      const marks = () =>
        viewers.map((viewer) => viewer.clients.map((client) => client.frames.length));
      const checkAll = async (
        from: number[][],
        expected: PresenceStatus,
        shownToo: boolean,
      ): Promise<void> => {
        for (const [v, viewer] of viewers.entries()) {
          for (const [c, client] of viewer.clients.entries()) {
            const mark = from[v]?.[c] ?? 0;
            await checkPaths(viewer, client, mark, audience, expected);
            if (shownToo) checkShown(viewer, client, audience, expected);
            noLeaks(viewer, client, mark, audience);
          }
        }
      };

      // Sam's second tab drops, and the setting changes meanwhile: the first tab announces Sam
      // again, to every path.
      const samSecond = samTabs[1];
      let from = marks();
      const resumedSam = samSecond
        ? resume(sam, samSecond, async () => {
            await setAudience(audience);
            await checkAll(from, current, true);
            from = marks();
          })
        : Promise.reject(new Error('no second tab'));
      const samResumed = await resumedSam;
      samTabs[1] = samResumed;
      // The RESUME reads the setting again (it missed the USER_SETTINGS_UPDATE): what it announces
      // follows it.
      await checkAll(from, current, true);

      // Sam changes status from the resumed tab: the other tab sees the chosen one, with all of
      // Sam's guilds; each path, what it may see.
      from = marks();
      const ownFrom = samTabs[0]?.frames.length ?? 0;
      samResumed.send({ op: Opcode.PRESENCE_UPDATE, d: { status } });
      const own = await samTabs[0]?.waitFor(
        (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).status === status,
        "Sam's chosen status in Sam's other tab",
        ownFrom,
      );
      expect((own?.d as Presence).guildIds.sort()).toEqual([serverId, dmId, groupId].sort());
      expect((own?.d as Presence).activity?.name).toBe('Hades');
      await checkAll(from, status, true);
      current = status;

      // A RESUME on the other side: Fran's and Nico's second sessions drop and resume, and what
      // reaches them afterwards keeps to the setting.
      for (const viewer of viewers.filter((entry) => entry.clients.length === 2)) {
        const second = viewer.clients[1];
        if (second) viewer.clients[1] = await resume(viewer.person(), second, () => sleep(100));
      }
      from = marks();
      samTabs[0]?.send({ op: Opcode.PRESENCE_UPDATE, d: { status } });
      await checkAll(from, status, true);

      // A new READY for each: already computed for them.
      for (const viewer of viewers) {
        const fresh = await connect(viewer.person());
        const ready = fresh.frames.find((frame) => frame.t === GatewayEvent.READY)?.d as {
          relationships: { user: { id: string; status: string } }[];
          privateChannels: { recipients: { id: string; status: string }[] }[];
          activities: { userId: string }[];
        };
        const copies = [
          ...ready.relationships.map((relationship) => relationship.user),
          ...ready.privateChannels.flatMap((channel) => channel.recipients),
        ].filter((user) => user.id === sam.id);
        const visible = sees(audience, viewer);
        for (const copy of copies) expect(copy.status).toBe(visible ? status : 'offline');
        expect(ready.activities.some((activity) => activity.userId === sam.id)).toBe(
          visible && copies.length > 0,
        );
        // Nico shares only the server: Sam isn't in his READY (the members page says it).
        expect(copies.length > 0).toBe(viewer.name !== 'Nico');
        fresh.close();
      }

      // The members page: a snapshot of the server's path, for whoever asks.
      const visibleOnServer = isPresenceVisibleOnPath(audience, 'server');
      for (const viewer of viewers.filter(sharesServer)) {
        const client = viewer.clients[0];
        if (!client) continue;
        const from = client.frames.length;
        client.send({
          op: Opcode.REQUEST_MEMBERS,
          d: { guildId: serverId, nonce: `r6-${audience}` },
        });
        const page = (
          await client.waitFor(
            (frame) =>
              frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK &&
              (frame.d as { nonce: string | null }).nonce === `r6-${audience}`,
            'the members page',
            from,
          )
        ).d as {
          members: { user: { id: string; status: string } }[];
          activities: { userId: string }[];
        };
        const copy = page.members.find((member) => member.user.id === sam.id);
        expect(copy?.user.status).toBe(visibleOnServer ? status : 'offline');
        expect(page.activities.some((activity) => activity.userId === sam.id)).toBe(
          visibleOnServer,
        );
        // And still what the setting lets them see (a friend keeps the friend path).
        checkShown(viewer, client, audience, status);
      }

      // Sam always sees Sam: the READY of a new tab carries the chosen status.
      const samFresh = await connect(sam);
      const samReady = samFresh.frames.find((frame) => frame.t === GatewayEvent.READY)?.d as {
        user: { status: string };
      };
      expect(samReady.user.status).toBe(status);
      samFresh.close();
    }, 60_000);
  }
});

describe('becoming and stopping being friends announces again', () => {
  const viewerNamed = (name: string): Viewer => {
    const found = viewers.find((viewer) => viewer.name === name);
    if (!found) throw new Error(`No viewer named ${name}.`);
    return found;
  };
  const olgaViewer = (): Viewer => viewerNamed('Olga');
  const franViewer = (): Viewer => viewerNamed('Fran');

  it('"only friends": unfriended, Olga stops seeing Sam; friends again, she sees Sam again', async () => {
    const olgaClient = olgaViewer().clients[0];
    if (!olgaClient) throw new Error('no client');
    let from = olgaClient.frames.length;
    await setAudience('friends');
    await olgaClient.waitFor(
      (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).status === current,
      'Sam for Olga',
      from,
    );
    expect(shownBy(olgaClient, sam.id)?.status).toBe(current);

    from = olgaClient.frames.length;
    await call(olga, 'DELETE', `/api/v1/users/@me/relationships/${sam.id}`);
    await olgaClient.waitFor(
      (frame) => frame.t === GatewayEvent.RELATIONSHIP_REMOVE,
      'the RELATIONSHIP_REMOVE',
      from,
    );
    expect(shownBy(olgaClient, sam.id)?.status ?? 'offline').toBe('offline');
    // And what Sam does next doesn't reach her.
    from = olgaClient.frames.length;
    samTabs[0]?.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'dnd' } });
    await sleep(500);
    expect(olgaClient.frames.slice(from).some(isAbout(sam.id))).toBe(false);

    from = olgaClient.frames.length;
    await becomeFriends(olga, sam);
    const back = await olgaClient.waitFor(
      isAbout(sam.id),
      "Sam's presence on becoming friends",
      from,
    );
    expect(back.d).toMatchObject({ status: 'dnd', guildIds: [] });
    expect((back.d as Presence).activity?.name).toBe('Hades');
    expect(shownBy(olgaClient, sam.id)?.status).toBe('dnd');
  });

  it('"only servers": Fran, in Sam\'s server, still sees Sam unfriended, and on becoming friends', async () => {
    const franClient = franViewer().clients[0];
    if (!franClient) throw new Error('no client');
    let from = franClient.frames.length;
    await setAudience('mutual_servers');
    await checkPaths(franViewer(), franClient, from, 'mutual_servers', 'dnd');

    from = franClient.frames.length;
    await call(sam, 'DELETE', `/api/v1/users/@me/relationships/${fran.id}`);
    await franClient.waitFor(
      (frame) => frame.t === GatewayEvent.RELATIONSHIP_REMOVE,
      'the RELATIONSHIP_REMOVE',
      from,
    );
    // The friend path went offline and then away; the server's says it.
    const shown = shownBy(franClient, sam.id);
    expect(shown?.status).toBe('dnd');
    expect(shown?.activity?.name).toBe('Hades');

    from = franClient.frames.length;
    await becomeFriends(fran, sam);
    // Computed for Fran: a friend who shares a server sees Sam, so the friend path says it.
    const back = await franClient.waitFor(
      (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).guildIds.length === 0,
      "Sam's presence on becoming friends",
      from,
    );
    expect(back.d).toMatchObject({ status: 'dnd' });
    expect(shownBy(franClient, sam.id)?.status).toBe('dnd');
  });

  it('"only friends": a block ends the friendship, and the blocked one stops seeing Sam', async () => {
    const olgaClient = olgaViewer().clients[0];
    if (!olgaClient) throw new Error('no client');
    let from = olgaClient.frames.length;
    await setAudience('friends');
    await olgaClient.waitFor(
      (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).status === 'dnd',
      'Sam for Olga',
      from,
    );
    expect(shownBy(olgaClient, sam.id)?.status).toBe('dnd');

    from = olgaClient.frames.length;
    await call(sam, 'PUT', `/api/v1/users/@me/relationships/${olga.id}`, { type: 'blocked' });
    await olgaClient.waitFor(
      (frame) => isAbout(sam.id)(frame) && (frame.d as Presence).status === 'offline',
      'Sam offline for Olga',
      from,
    );
    expect(shownBy(olgaClient, sam.id)?.status).toBe('offline');
    from = olgaClient.frames.length;
    samTabs[0]?.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'online' } });
    await sleep(500);
    expect(olgaClient.frames.slice(from).some(isAbout(sam.id))).toBe(false);
  });
});
