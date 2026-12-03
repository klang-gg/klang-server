import { and, eq, inArray, schema } from '@klang/db';
import {
  ErrorCode,
  MAX_OPEN_TICKETS_PER_SERVER,
  TICKET_PERMISSIONS,
  Permission,
  generate,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';

/**
 * Tickets (docs/02, tickets, docs/04), against the real API (needs the stack running):
 * publishing panels with and without permission and with the plan limit, opening (with answers
 * and with AutoMod), the limits, the number never repeated, who sees the channel and who can
 * claim, closing, reopening, deleting and adding or removing someone.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(registered = false): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `t${suffix}`,
        displayName: 'Dueña',
        email: `t${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok)
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

function asUser(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as unknown),
    };
  };
}

interface Message {
  readonly id: string;
  readonly type: string;
  readonly author: { id: string } | null;
  readonly ticketPanel?: {
    title: string;
    options: Record<string, unknown>[];
  } | null;
  readonly ticketEvent?: { action: string; userId?: string | null } | null;
  readonly mentionUserIds: string[];
  readonly ticket?: {
    number: number;
    label: string;
    status: string;
    openedBy: string | null;
    claimedBy: string | null;
    answers: { question: string; answer: string }[];
    supportRoleIds: string[];
  } | null;
}

interface Panel {
  readonly messageId: string;
  readonly options: { id: string; available: boolean; supportRoleIds: string[] }[];
}

/** The servers these tests create: deleted at the end (and nothing else). */
const created: bigint[] = [];

const codeOf = (r: ApiResponse) => (r.body as { code?: number } | null)?.code;

/**
 * A server of Ana's with a `Tickets` category and a `Soporte` role with no management
 * permission at all, which Bea has. Carlos, Dani, Eva and Fran are members with nothing.
 */
async function setUp() {
  const ana = await createUser(true);
  const asAna = asUser(ana);
  const server = (await asAna('POST', '/api/v1/guilds', { name: 'Tickets' })).body as {
    id: string;
    systemChannelId: string;
  };
  created.push(BigInt(server.id));
  const general = server.systemChannelId;
  const category = (
    await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
      type: 'category',
      name: 'Tickets',
    })
  ).body as { id: string };
  const support = (
    await asAna('POST', `/api/v1/guilds/${server.id}/roles`, {
      name: 'Soporte',
      permissions: '0',
    })
  ).body as { id: string };

  const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
    code: string;
  };
  const [bea, carlos, dani, eva, fran] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
    createUser(),
    createUser(),
  ]);
  for (const who of [bea, carlos, dani, eva, fran]) {
    expect((await asUser(who)('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }
  expect(
    (await asAna('PUT', `/api/v1/guilds/${server.id}/members/${bea.id}/roles/${support.id}`))
      .status,
  ).toBe(204);

  return {
    ana,
    asAna,
    bea,
    asBea: asUser(bea),
    carlos,
    asCarlos: asUser(carlos),
    dani,
    asDani: asUser(dani),
    eva,
    asEva: asUser(eva),
    fran,
    asFran: asUser(fran),
    server,
    general,
    category: category.id,
    support: support.id,
  };
}

type Setup = Awaited<ReturnType<typeof setUp>>;
type As = Setup['asAna'];

const supportOption = (m: Setup, partial: Record<string, unknown> = {}) => ({
  id: 'soporte',
  label: 'Soporte',
  emoji: '🎫',
  categoryId: m.category,
  supportRoleIds: [m.support],
  questions: [{ id: 'q1', label: '¿Qué ha pasado?', style: 'long', required: true }],
  maxOpenPerUser: 2,
  ...partial,
});

const publish = (m: Setup, as: As, body: Record<string, unknown> = {}) =>
  as('POST', `/api/v1/guilds/${m.server.id}/ticket-panels`, {
    channelId: m.general,
    title: 'Ayuda',
    description: 'Abre un ticket y te atendemos.',
    options: [supportOption(m)],
    ...body,
  });

const open = (
  m: Setup,
  as: As,
  panel: string,
  optionId = 'soporte',
  answers: { questionId: string; answer: string }[] = [
    { questionId: 'q1', answer: 'No puedo entrar en voz.' },
  ],
) => as('POST', `/api/v1/channels/${m.general}/ticket-panels/${panel}/open`, { optionId, answers });

const action = (as: As, channel: string, what: 'claim' | 'close' | 'reopen') =>
  as('POST', `/api/v1/channels/${channel}/ticket/${what}`);

const messagesOf = async (as: As, channel: string): Promise<Message[]> => {
  const r = await as('GET', `/api/v1/channels/${channel}/messages`);
  expect(r.status).toBe(200);
  return r.body as Message[];
};

const welcome = async (as: As, channel: string): Promise<Message> => {
  const messages = await messagesOf(as, channel);
  const opened = messages.find((message) => message.ticketEvent?.action === 'opened');
  if (!opened) throw new Error('The ticket has no welcome message.');
  return opened;
};

/** Whether someone sees the channel: 200 when reading it, or 404 "unknown channel". */
const sees = async (as: As, channel: string) =>
  (await as('GET', `/api/v1/channels/${channel}/messages`)).status === 200;

describe('tickets', () => {
  let m: Setup;
  let panel: string;

  beforeAll(async () => {
    m = await setUp();
  }, 60_000);

  afterAll(async () => {
    if (created.length > 0) {
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, created));
    }
  });

  describe('panels', () => {
    it('publishing requires MANAGE_GUILD', async () => {
      const noPermission = await publish(m, m.asCarlos);
      expect(noPermission.status).toBe(403);
      expect(codeOf(noPermission)).toBe(ErrorCode.MISSING_PERMISSIONS);
      // The support role doesn't grant managing the server.
      expect((await publish(m, m.asBea)).status).toBe(403);
    });

    it('with permission, it is published: the message carries the panel without support roles or category', async () => {
      const r = await publish(m, m.asAna);
      expect(r.status).toBe(201);
      const saved = r.body as Panel;
      panel = saved.messageId;
      expect(saved.options[0]).toMatchObject({
        id: 'soporte',
        available: true,
        supportRoleIds: [m.support],
      });

      const message = (await messagesOf(m.asCarlos, m.general)).find((x) => x.id === panel);
      expect(message?.type).toBe('ticket_panel');
      expect(message?.ticketPanel?.title).toBe('Ayuda');
      const option = message?.ticketPanel?.options[0];
      expect(option).toMatchObject({ id: 'soporte', label: 'Soporte', available: true });
      expect(option).not.toHaveProperty('supportRoleIds');
      expect(option).not.toHaveProperty('categoryId');
    });

    it('the category and the support roles must belong to the server', async () => {
      const other = await publish(m, m.asAna, {
        options: [supportOption(m, { categoryId: m.general })],
      });
      expect(other.status).toBe(404);
      expect(codeOf(other)).toBe(ErrorCode.UNKNOWN_CHANNEL);
      const role = await publish(m, m.asAna, {
        options: [supportOption(m, { supportRoleIds: [generate().toString()] })],
      });
      expect(role.status).toBe(404);
      expect(codeOf(role)).toBe(ErrorCode.UNKNOWN_ROLE);
    });

    it('the plan limit: 1 without a tier and 3 with Tier 1', async () => {
      const second = await publish(m, m.asAna, { title: 'Otro' });
      expect(second.status).toBe(403);
      expect(codeOf(second)).toBe(ErrorCode.PLAN_LIMIT_REACHED);
      expect((second.body as { details?: { max?: number } }).details?.max).toBe(1);

      await db
        .update(schema.guilds)
        .set({ tier: 1 })
        .where(eq(schema.guilds.id, BigInt(m.server.id)));
      const extras: string[] = [];
      for (const title of ['Dos', 'Tres']) {
        const r = await publish(m, m.asAna, { title });
        expect(r.status).toBe(201);
        extras.push((r.body as Panel).messageId);
      }
      const fourth = await publish(m, m.asAna, { title: 'Cuatro' });
      expect(codeOf(fourth)).toBe(ErrorCode.PLAN_LIMIT_REACHED);
      expect((fourth.body as { details?: { max?: number } }).details?.max).toBe(3);

      // Dropping a tier deletes nothing: they stay there, but another one isn't published.
      await db
        .update(schema.guilds)
        .set({ tier: 0 })
        .where(eq(schema.guilds.id, BigInt(m.server.id)));
      const list = await m.asAna('GET', `/api/v1/guilds/${m.server.id}/ticket-panels`);
      expect((list.body as Panel[]).length).toBe(3);
      for (const id of extras) {
        expect(
          (await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/ticket-panels/${id}`)).status,
        ).toBe(204);
      }
      expect(
        ((await m.asAna('GET', `/api/v1/guilds/${m.server.id}/ticket-panels`)).body as Panel[]).map(
          (p) => p.messageId,
        ),
      ).toEqual([panel]);
    });

    it('editing and listing require MANAGE_GUILD', async () => {
      expect((await m.asBea('GET', `/api/v1/guilds/${m.server.id}/ticket-panels`)).status).toBe(
        403,
      );
      expect(
        (
          await m.asCarlos('PATCH', `/api/v1/guilds/${m.server.id}/ticket-panels/${panel}`, {
            title: 'Mío',
            options: [supportOption(m)],
          })
        ).status,
      ).toBe(403);
    });
  });

  describe('opening', () => {
    it('required questions must be answered', async () => {
      const without = await open(m, m.asEva, panel, 'soporte', []);
      expect(without.status).toBe(400);
      expect(codeOf(without)).toBe(ErrorCode.INVALID_BODY);
      const other = await open(m, m.asEva, panel, 'no-existe');
      expect(codeOf(other)).toBe(ErrorCode.UNKNOWN_TICKET_PANEL);
    });

    it('if AutoMod blocks the answers, it is not opened', async () => {
      const rule = (
        await m.asAna('POST', `/api/v1/guilds/${m.server.id}/automod/rules`, {
          name: 'Palabrotas',
          type: 'keyword',
          config: { keywords: ['cachibache'] },
          actions: [{ type: 'block' }],
        })
      ).body as { id: string };
      try {
        const r = await open(m, m.asEva, panel, 'soporte', [
          { questionId: 'q1', answer: 'Me han llamado cachibache.' },
        ]);
        expect(r.status).toBe(403);
        expect(codeOf(r)).toBe(ErrorCode.AUTOMOD_BLOCKED);
        const tickets = await db
          .select({ id: schema.tickets.id })
          .from(schema.tickets)
          .where(eq(schema.tickets.guildId, BigInt(m.server.id)))
          .limit(10);
        expect(tickets).toEqual([]);
      } finally {
        await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/automod/rules/${rule.id}`);
      }
    });

    it('it opens: its channel, its overwrites and its welcome with the answers', async () => {
      const r = await open(m, m.asCarlos, panel);
      expect(r.status).toBe(201);
      const { channelId, number } = r.body as { channelId: string; number: number };
      expect(number).toBe(1);

      const [channel] = await db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, BigInt(channelId)))
        .limit(1);
      expect(channel).toMatchObject({ name: 'ticket-0001', type: 'text' });
      expect(channel?.parentId?.toString()).toBe(m.category);

      const overwrites = await db
        .select()
        .from(schema.channelOverwrites)
        .where(eq(schema.channelOverwrites.channelId, BigInt(channelId)))
        .limit(10);
      const of = (id: string) => overwrites.find((o) => o.targetId.toString() === id);
      expect(of(m.carlos.id)).toMatchObject({ targetType: 'member', allow: TICKET_PERMISSIONS });
      expect(of(m.support)).toMatchObject({ targetType: 'role', allow: TICKET_PERMISSIONS });
      const everyone = overwrites.find((o) => o.deny === Permission.VIEW_CHANNEL);
      expect(everyone?.targetType).toBe('role');
      expect(overwrites).toHaveLength(3);

      const hello = await welcome(m.asCarlos, channelId);
      expect(hello.author?.id).toBe(m.carlos.id);
      expect(hello.ticket).toEqual({
        number: 1,
        label: 'Soporte',
        status: 'open',
        openedBy: m.carlos.id,
        claimedBy: null,
        answers: [{ question: '¿Qué ha pasado?', answer: 'No puedo entrar en voz.' }],
        supportRoleIds: [m.support],
      });
      // The welcome message carries the ticket id.
      const [ticket] = await db
        .select({ id: schema.tickets.id })
        .from(schema.tickets)
        .where(eq(schema.tickets.channelId, BigInt(channelId)))
        .limit(1);
      expect(ticket?.id.toString()).toBe(hello.id);
    });

    it('whoever opened it, the staff and the owner see it; nobody else', async () => {
      const channel = await ticketChannel(m, 1);
      expect(await sees(m.asCarlos, channel)).toBe(true);
      expect(await sees(m.asBea, channel)).toBe(true);
      expect(await sees(m.asAna, channel)).toBe(true);
      expect(await sees(m.asDani, channel)).toBe(false);
    });

    it('the limit per person and option (maxOpenPerUser)', async () => {
      expect((await open(m, m.asCarlos, panel)).status).toBe(201);
      const third = await open(m, m.asCarlos, panel);
      expect(third.status).toBe(403);
      expect(codeOf(third)).toBe(ErrorCode.TICKET_USER_LIMIT_REACHED);
      expect((third.body as { details?: { max?: number } }).details?.max).toBe(2);
    });

    it('simultaneous openings do not share a number', async () => {
      const responses = await Promise.all(
        [m.asDani, m.asEva, m.asFran, m.asBea].map((as) => open(m, as, panel)),
      );
      for (const r of responses) expect(r.status).toBe(201);
      const numbers = responses.map((r) => (r.body as { number: number }).number);
      expect(new Set(numbers).size).toBe(4);
      expect([...numbers].sort((a, b) => a - b)).toEqual([3, 4, 5, 6]);
      const channels = await db
        .select({ name: schema.channels.name })
        .from(schema.channels)
        .where(eq(schema.channels.parentId, BigInt(m.category)))
        .limit(20);
      expect(new Set(channels.map((c) => c.name)).size).toBe(channels.length);
    });

    it('the newest one, at the top of its category: the rest move down one, without ties', async () => {
      // Not Eva: her opening limit is kept for the limit test.
      for (const as of [m.asDani, m.asFran, m.asBea]) {
        expect((await open(m, as, panel)).status).toBe(201);
      }
      const channels = await db
        .select({ name: schema.channels.name, position: schema.channels.position })
        .from(schema.channels)
        .where(eq(schema.channels.parentId, BigInt(m.category)))
        .orderBy(schema.channels.position)
        .limit(20);
      // The three from now (7, 8 and 9), from last to first, at the very top; and none tie.
      expect(channels.slice(0, 3)).toEqual([
        { name: 'ticket-0009', position: 0 },
        { name: 'ticket-0008', position: 1 },
        { name: 'ticket-0007', position: 2 },
      ]);
      expect(channels).toHaveLength(9);
      expect(new Set(channels.map((c) => c.position)).size).toBe(channels.length);
      // And that's how whoever opens it sees it in their view of the server.
      const view = (await m.asBea('GET', `/api/v1/guilds/${m.server.id}`)).body as {
        channels: { name: string; position: number }[];
      };
      expect(view.channels.find((c) => c.name === 'ticket-0009')?.position).toBe(0);
    });

    it('the server limit: 50 open', async () => {
      // The open ones are filled with rows of our own (from throwaway channels) up to the limit.
      const guildId = BigInt(m.server.id);
      const openTickets = await db
        .select({ id: schema.tickets.id })
        .from(schema.tickets)
        .where(and(eq(schema.tickets.guildId, guildId), eq(schema.tickets.status, 'open')))
        .limit(MAX_OPEN_TICKETS_PER_SERVER);
      const missing = MAX_OPEN_TICKETS_PER_SERVER - openTickets.length;
      const filler = Array.from({ length: missing }, () => ({
        channel: generate(),
        ticket: generate(),
      }));
      await db.insert(schema.channels).values(
        filler.map(({ channel }, i) => ({
          id: channel,
          guildId,
          type: 'text' as const,
          name: `relleno-${String(i)}`,
          position: 100 + i,
        })),
      );
      await db.insert(schema.tickets).values(
        filler.map(({ channel, ticket }, i) => ({
          id: ticket,
          guildId,
          channelId: channel,
          optionId: 'relleno',
          label: 'Relleno',
          number: 1000 + i,
          openedBy: BigInt(m.ana.id),
        })),
      );
      try {
        const full = await open(m, m.asEva, panel);
        expect(full.status).toBe(403);
        expect(codeOf(full)).toBe(ErrorCode.TICKET_LIMIT_REACHED);
      } finally {
        await db.delete(schema.channels).where(
          inArray(
            schema.channels.id,
            filler.map(({ channel }) => channel),
          ),
        );
      }
    });
  });

  describe('in the ticket', () => {
    let channel: string;

    beforeAll(async () => {
      channel = await ticketChannel(m, 1);
    });

    it('a channel that is not a ticket', async () => {
      const r = await action(m.asAna, m.general, 'claim');
      expect(r.status).toBe(404);
      expect(codeOf(r)).toBe(ErrorCode.UNKNOWN_TICKET);
    });

    it('an outsider can do nothing (nor knows it exists)', async () => {
      for (const what of ['claim', 'close', 'reopen'] as const) {
        const r = await action(m.asDani, channel, what);
        expect(r.status).toBe(404);
        expect(codeOf(r)).toBe(ErrorCode.UNKNOWN_CHANNEL);
      }
      expect((await m.asDani('DELETE', `/api/v1/channels/${channel}/ticket`)).status).toBe(404);
      expect(
        (await m.asDani('PUT', `/api/v1/channels/${channel}/ticket/members/${m.dani.id}`)).status,
      ).toBe(404);
    });

    it('whoever opened it does not claim, add or delete', async () => {
      expect((await action(m.asCarlos, channel, 'claim')).status).toBe(403);
      expect(
        (await m.asCarlos('PUT', `/api/v1/channels/${channel}/ticket/members/${m.dani.id}`)).status,
      ).toBe(403);
      expect((await m.asCarlos('DELETE', `/api/v1/channels/${channel}/ticket`)).status).toBe(403);
    });

    it('the staff claims it: the welcome says who is handling it and there is a line', async () => {
      expect((await action(m.asBea, channel, 'claim')).status).toBe(204);
      const hello = await welcome(m.asCarlos, channel);
      expect(hello.ticket?.claimedBy).toBe(m.bea.id);
      const lines = (await messagesOf(m.asCarlos, channel)).filter(
        (x) => x.ticketEvent?.action === 'claimed',
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]?.author?.id).toBe(m.bea.id);
      // Claiming what you already handle does nothing.
      expect((await action(m.asBea, channel, 'claim')).status).toBe(204);
      expect(
        (await messagesOf(m.asCarlos, channel)).filter((x) => x.ticketEvent?.action === 'claimed'),
      ).toHaveLength(1);
    });

    describe('transferring it to someone else', () => {
      const transfer = (as: As, toWhom: string) =>
        as('POST', `/api/v1/channels/${channel}/ticket/transfer`, { userId: toWhom });
      const reasonOf = (r: ApiResponse) =>
        (r.body as { details?: { reason?: string } } | null)?.details?.reason;

      beforeAll(async () => {
        // Eva joins the staff: the support role.
        expect(
          (
            await m.asAna(
              'PUT',
              `/api/v1/guilds/${m.server.id}/members/${m.eva.id}/roles/${m.support}`,
            )
          ).status,
        ).toBe(204);
      });

      it('Bea transfers it to Eva: Eva handles it, with her line, her mention and her audit log entry', async () => {
        const r = await transfer(m.asBea, m.eva.id);
        expect(r.status).toBe(204);
        expect((await welcome(m.asCarlos, channel)).ticket?.claimedBy).toBe(m.eva.id);
        const [row] = await db
          .select({ claimedBy: schema.tickets.claimedBy })
          .from(schema.tickets)
          .where(eq(schema.tickets.channelId, BigInt(channel)))
          .limit(1);
        expect(row?.claimedBy?.toString()).toBe(m.eva.id);

        const line = (await messagesOf(m.asCarlos, channel)).find(
          (x) => x.ticketEvent?.action === 'transferred',
        );
        expect(line?.author?.id).toBe(m.bea.id);
        expect(line?.ticketEvent).toEqual({ action: 'transferred', userId: m.eva.id });
        // The line mentions her: it's the only one in a ticket that notifies.
        expect(line?.mentionUserIds).toEqual([m.eva.id]);

        // It counts as a mention for her and the notification reaches her (in the background: we wait).
        await expect
          .poll(async () => {
            const [state] = await db
              .select({ mentionCount: schema.readStates.mentionCount })
              .from(schema.readStates)
              .where(
                and(
                  eq(schema.readStates.userId, BigInt(m.eva.id)),
                  eq(schema.readStates.channelId, BigInt(channel)),
                ),
              )
              .limit(1);
            return state?.mentionCount ?? 0;
          })
          .toBe(1);
        await expect
          .poll(async () => {
            const notifications = await db
              .select({ type: schema.notifications.type })
              .from(schema.notifications)
              .where(
                and(
                  eq(schema.notifications.userId, BigInt(m.eva.id)),
                  eq(schema.notifications.channelId, BigInt(channel)),
                ),
              )
              .limit(5);
            return notifications.map((a) => a.type);
          })
          .toEqual(['mention']);
        // Whoever sees the channel and isn't handed anything gets no mention.
        const [ofCarlos] = await db
          .select({ mentionCount: schema.readStates.mentionCount })
          .from(schema.readStates)
          .where(
            and(
              eq(schema.readStates.userId, BigInt(m.carlos.id)),
              eq(schema.readStates.channelId, BigInt(channel)),
            ),
          )
          .limit(1);
        expect(ofCarlos?.mentionCount ?? 0).toBe(0);

        const auditLog = await db
          .select({ actorId: schema.auditLogs.actorId, changes: schema.auditLogs.changes })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.guildId, BigInt(m.server.id)),
              eq(schema.auditLogs.action, 'ticket_transfer'),
            ),
          )
          .limit(5);
        expect(auditLog).toHaveLength(1);
        expect(auditLog[0]?.actorId?.toString()).toBe(m.bea.id);
        expect(auditLog[0]?.changes).toMatchObject({
          ticket: { after: { number: 1, userId: m.eva.id } },
        });
      });

      it('the channel carries its ticket in the view; whoever does not see it, not even the channel', async () => {
        const viewOf = async (as: As) =>
          (
            (await as('GET', `/api/v1/guilds/${m.server.id}`)).body as {
              channels: { id: string; ticket?: unknown }[];
            }
          ).channels;
        const ofBea = await viewOf(m.asBea);
        expect(ofBea.find((c) => c.id === channel)?.ticket).toMatchObject({
          number: 1,
          status: 'open',
          claimedBy: m.eva.id,
          openedBy: m.carlos.id,
        });
        // A channel that is not a ticket doesn't carry it.
        expect(ofBea.find((c) => c.id === m.general)).not.toHaveProperty('ticket');
        expect((await viewOf(m.asDani)).some((c) => c.id === channel)).toBe(false);
      });

      it('to whoever already handles it, to someone outside the staff or the server: 4051', async () => {
        const already = await transfer(m.asBea, m.eva.id);
        expect(already.status).toBe(400);
        expect(codeOf(already)).toBe(ErrorCode.TICKET_TRANSFER_NOT_ALLOWED);
        expect(reasonOf(already)).toBe('already_handling');

        // Dani is in the server, but not in the staff; Carlos opened it and sees it, not him either.
        for (const [who, reason] of [
          [m.dani.id, 'not_on_team'],
          [m.carlos.id, 'not_on_team'],
          [m.bea.id, 'self'],
        ] as const) {
          const r = await transfer(m.asBea, who);
          expect(r.status).toBe(400);
          expect(codeOf(r)).toBe(ErrorCode.TICKET_TRANSFER_NOT_ALLOWED);
          expect(reasonOf(r)).toBe(reason);
        }
        const outsider = await createUser();
        const r = await transfer(m.asBea, outsider.id);
        expect(codeOf(r)).toBe(ErrorCode.TICKET_TRANSFER_NOT_ALLOWED);
        expect(reasonOf(r)).toBe('not_member');
        // None of that changed who handles it nor left another line.
        expect((await welcome(m.asCarlos, channel)).ticket?.claimedBy).toBe(m.eva.id);
        expect(
          (await messagesOf(m.asCarlos, channel)).filter(
            (x) => x.ticketEvent?.action === 'transferred',
          ),
        ).toHaveLength(1);
      });

      it('without being staff it is not transferred (and whoever does not see it, does not know it exists)', async () => {
        const byCarlos = await transfer(m.asCarlos, m.bea.id);
        expect(byCarlos.status).toBe(403);
        expect(codeOf(byCarlos)).toBe(ErrorCode.MISSING_PERMISSIONS);
        const byDani = await transfer(m.asDani, m.bea.id);
        expect(byDani.status).toBe(404);
        expect(codeOf(byDani)).toBe(ErrorCode.UNKNOWN_CHANNEL);
      });

      it('Eva, who handles it, gives it back to Bea', async () => {
        expect((await transfer(m.asEva, m.bea.id)).status).toBe(204);
        expect((await welcome(m.asCarlos, channel)).ticket?.claimedBy).toBe(m.bea.id);
      });
    });

    it('the welcome is not deleted through the messages route', async () => {
      const hello = await welcome(m.asCarlos, channel);
      expect(
        (await m.asCarlos('DELETE', `/api/v1/channels/${channel}/messages/${hello.id}`)).status,
      ).toBe(403);
    });

    it('the staff adds and removes people; whoever opened it is not removed', async () => {
      expect(
        (await m.asBea('PUT', `/api/v1/channels/${channel}/ticket/members/${m.dani.id}`)).status,
      ).toBe(204);
      expect(await sees(m.asDani, channel)).toBe(true);
      // Someone added does nothing but talk.
      expect((await action(m.asDani, channel, 'claim')).status).toBe(403);
      expect((await action(m.asDani, channel, 'close')).status).toBe(403);
      expect((await m.asDani('DELETE', `/api/v1/channels/${channel}/ticket`)).status).toBe(403);

      expect(
        (await m.asBea('DELETE', `/api/v1/channels/${channel}/ticket/members/${m.dani.id}`)).status,
      ).toBe(204);
      expect(await sees(m.asDani, channel)).toBe(false);
      const withoutOpener = await m.asBea(
        'DELETE',
        `/api/v1/channels/${channel}/ticket/members/${m.carlos.id}`,
      );
      expect(withoutOpener.status).toBe(400);
      // Someone not in the server is not added.
      const outsider = await createUser();
      expect(
        (await m.asBea('PUT', `/api/v1/channels/${channel}/ticket/members/${outsider.id}`)).status,
      ).toBe(404);

      const actions = (await messagesOf(m.asCarlos, channel))
        .map((x) => x.ticketEvent)
        .filter((e) => e?.action === 'added' || e?.action === 'removed');
      expect(actions).toEqual([
        { action: 'removed', userId: m.dani.id },
        { action: 'added', userId: m.dani.id },
      ]);
    });

    it('whoever opened it closes it and stops seeing it (and so do those added); the staff does not', async () => {
      await m.asBea('PUT', `/api/v1/channels/${channel}/ticket/members/${m.dani.id}`);
      expect(await sees(m.asDani, channel)).toBe(true);

      expect((await action(m.asCarlos, channel, 'close')).status).toBe(204);
      expect(await sees(m.asCarlos, channel)).toBe(false);
      expect(await sees(m.asDani, channel)).toBe(false);
      expect(await sees(m.asBea, channel)).toBe(true);
      const hello = await welcome(m.asBea, channel);
      expect(hello.ticket?.status).toBe('closed');
      // Closed, it is neither claimed, nor transferred, nor closed again.
      expect((await action(m.asBea, channel, 'claim')).status).toBe(400);
      const transferred = await m.asBea('POST', `/api/v1/channels/${channel}/ticket/transfer`, {
        userId: m.eva.id,
      });
      expect(transferred.status).toBe(400);
      expect(codeOf(transferred)).toBe(ErrorCode.INVALID_BODY);
      expect((await action(m.asBea, channel, 'close')).status).toBe(400);
      // Closed, it still carries its ticket in the staff's view, now closed.
      const view = (await m.asBea('GET', `/api/v1/guilds/${m.server.id}`)).body as {
        channels: { id: string; ticket?: { status: string } }[];
      };
      expect(view.channels.find((c) => c.id === channel)?.ticket?.status).toBe('closed');
      // Whoever opened it no longer sees it: they can't reopen it.
      expect((await action(m.asCarlos, channel, 'reopen')).status).toBe(404);
    });

    it('the staff reopens it: whoever opened it sees it again; those added do not', async () => {
      expect((await action(m.asBea, channel, 'reopen')).status).toBe(204);
      expect(await sees(m.asCarlos, channel)).toBe(true);
      expect(await sees(m.asDani, channel)).toBe(false);
      expect((await welcome(m.asCarlos, channel)).ticket?.status).toBe('open');
      expect((await action(m.asBea, channel, 'reopen')).status).toBe(400);
    });

    it('without the panel, the staff leaves the channel overwrites', async () => {
      const other = await ticketChannel(m, 2);
      expect(
        (await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/ticket-panels/${panel}`)).status,
      ).toBe(204);
      expect((await welcome(m.asBea, other)).ticket?.supportRoleIds).toEqual([m.support]);
      expect((await action(m.asBea, other, 'close')).status).toBe(204);
    });

    it('a support role without MANAGE_CHANNELS deletes the ticket: the channel and its row', async () => {
      expect((await m.asBea('DELETE', `/api/v1/channels/${channel}/ticket`)).status).toBe(204);
      const [remaining] = await db
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.id, BigInt(channel)))
        .limit(1);
      expect(remaining).toBeUndefined();
      const [ticket] = await db
        .select({ id: schema.tickets.id })
        .from(schema.tickets)
        .where(eq(schema.tickets.channelId, BigInt(channel)))
        .limit(1);
      expect(ticket).toBeUndefined();
      // And the audit log records it.
      const auditLog = await db
        .select({ action: schema.auditLogs.action })
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.guildId, BigInt(m.server.id)))
        .limit(200);
      const actions = new Set(auditLog.map((r) => r.action));
      for (const action of [
        'ticket_panel_create',
        'ticket_panel_delete',
        'ticket_open',
        'ticket_claim',
        'ticket_close',
        'ticket_reopen',
        'ticket_delete',
        'ticket_member_add',
        'ticket_member_remove',
        'ticket_transfer',
      ] as const) {
        expect(actions.has(action)).toBe(true);
      }
    });
  });

  describe('when whoever opened it leaves the server', () => {
    let s: Setup;
    let panelOfS: string;

    beforeAll(async () => {
      s = await setUp();
      const r = await publish(s, s.asAna);
      expect(r.status).toBe(201);
      panelOfS = (r.body as Panel).messageId;
    }, 60_000);

    const openAs = async (as: As): Promise<string> => {
      const r = await open(s, as, panelOfS);
      expect(r.status).toBe(201);
      return (r.body as { channelId: string }).channelId;
    };
    const stateOf = async (channel: string) => {
      const [row] = await db
        .select({ status: schema.tickets.status, closedBy: schema.tickets.closedBy })
        .from(schema.tickets)
        .where(eq(schema.tickets.channelId, BigInt(channel)))
        .limit(1);
      return { status: row?.status, closedBy: row?.closedBy?.toString() ?? null };
    };
    const openInServer = async () =>
      (
        await db
          .select({ id: schema.tickets.id })
          .from(schema.tickets)
          .where(
            and(eq(schema.tickets.guildId, BigInt(s.server.id)), eq(schema.tickets.status, 'open')),
          )
          .limit(MAX_OPEN_TICKETS_PER_SERVER)
      ).length;
    const closuresOnLeave = async (who: string) =>
      (
        await db
          .select({ changes: schema.auditLogs.changes })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.guildId, BigInt(s.server.id)),
              eq(schema.auditLogs.action, 'ticket_close'),
              eq(schema.auditLogs.actorId, BigInt(who)),
            ),
          )
          .limit(20)
      ).filter(
        (row) =>
          (row.changes as { ticket?: { after?: { reason?: string } } } | null)?.ticket?.after
            ?.reason === 'opener_left',
      );
    const leaveLine = async (channel: string) =>
      (await messagesOf(s.asBea, channel)).filter((x) => x.ticketEvent?.action === 'opener_left');
    const rejoin = async (as: As) => {
      const invite = (await s.asAna('POST', `/api/v1/channels/${s.general}/invites`, {})).body as {
        code: string;
      };
      expect((await as('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    };

    let first: string;
    let second: string;
    let ofDani: string;

    it('on leaving, their open tickets are closed (not others), with their line and their audit log entry', async () => {
      first = await openAs(s.asCarlos);
      second = await openAs(s.asCarlos);
      ofDani = await openAs(s.asDani);
      // Eva, added to the first one: when it closes, she stops seeing it, as when closing it by hand.
      expect(
        (await s.asBea('PUT', `/api/v1/channels/${first}/ticket/members/${s.eva.id}`)).status,
      ).toBe(204);
      expect(await sees(s.asEva, first)).toBe(true);
      expect(await openInServer()).toBe(3);

      expect((await s.asCarlos('DELETE', `/api/v1/guilds/${s.server.id}/members/@me`)).status).toBe(
        204,
      );

      for (const channel of [first, second]) {
        expect(await stateOf(channel)).toEqual({ status: 'closed', closedBy: s.carlos.id });
        // The staff still sees it, closed, with the line that says why.
        expect(await sees(s.asBea, channel)).toBe(true);
        expect((await welcome(s.asBea, channel)).ticket?.status).toBe('closed');
        const lines = await leaveLine(channel);
        expect(lines).toHaveLength(1);
        expect(lines[0]?.author?.id).toBe(s.carlos.id);
        expect(lines[0]?.ticketEvent).toEqual({ action: 'opener_left', userId: s.carlos.id });
      }
      expect(await sees(s.asEva, first)).toBe(false);
      const overwrites = await db
        .select({ targetType: schema.channelOverwrites.targetType })
        .from(schema.channelOverwrites)
        .where(eq(schema.channelOverwrites.channelId, BigInt(first)))
        .limit(10);
      expect(overwrites.every((o) => o.targetType === 'role')).toBe(true);
      // Dani's is still open, and in the staff's view Carlos's shows as closed.
      expect((await stateOf(ofDani)).status).toBe('open');
      expect(await openInServer()).toBe(1);
      const view = (await s.asBea('GET', `/api/v1/guilds/${s.server.id}`)).body as {
        channels: { id: string; ticket?: { status: string } }[];
      };
      expect(view.channels.find((c) => c.id === first)?.ticket?.status).toBe('closed');

      const auditLog = await closuresOnLeave(s.carlos.id);
      const closures = auditLog.map((r) => {
        const ticket = (
          r.changes as {
            ticket?: { before?: unknown; after?: Record<string, unknown> };
          } | null
        )?.ticket;
        return {
          before: ticket?.before,
          number: ticket?.after?.['number'],
          userId: ticket?.after?.['userId'],
          reason: ticket?.after?.['reason'],
        };
      });
      expect(closures).toEqual(
        expect.arrayContaining(
          [1, 2].map((number) => ({
            before: null,
            number,
            userId: s.carlos.id,
            reason: 'opener_left',
          })),
        ),
      );
      expect(auditLog).toHaveLength(2);
    });

    it('reopening with them gone: 4052, and nothing changes', async () => {
      const r = await action(s.asBea, first, 'reopen');
      expect(r.status).toBe(400);
      expect(codeOf(r)).toBe(ErrorCode.TICKET_OPENER_LEFT);
      expect((r.body as { details?: { userId?: string } }).details?.userId).toBe(s.carlos.id);
      expect((await stateOf(first)).status).toBe('closed');
      expect(
        (await messagesOf(s.asBea, first)).filter((x) => x.ticketEvent?.action === 'reopened'),
      ).toHaveLength(0);
    });

    it('on rejoining, the closed ones do not count towards their limit and reopen normally', async () => {
      await rejoin(s.asCarlos);
      // Their limit is 2 open of that option: the two closed on leaving no longer count.
      await openAs(s.asCarlos);
      await openAs(s.asCarlos);
      expect(codeOf(await open(s, s.asCarlos, panelOfS))).toBe(ErrorCode.TICKET_USER_LIMIT_REACHED);

      expect((await action(s.asBea, first, 'reopen')).status).toBe(204);
      expect(await sees(s.asCarlos, first)).toBe(true);
      expect((await welcome(s.asCarlos, first)).ticket?.status).toBe('open');
      // Those added, not: they are added again, as when reopening one closed by hand.
      expect(await sees(s.asEva, first)).toBe(false);
    });

    it('on kicking them, the same', async () => {
      expect(
        (await s.asAna('DELETE', `/api/v1/guilds/${s.server.id}/members/${s.dani.id}`)).status,
      ).toBe(204);
      expect(await stateOf(ofDani)).toEqual({ status: 'closed', closedBy: s.dani.id });
      expect(await leaveLine(ofDani)).toHaveLength(1);
      expect(await closuresOnLeave(s.dani.id)).toHaveLength(1);
      expect(codeOf(await action(s.asBea, ofDani, 'reopen'))).toBe(ErrorCode.TICKET_OPENER_LEFT);
    });

    it('on banning them, the same (and they cannot come back: it is not reopened)', async () => {
      const ofFran = await openAs(s.asFran);
      expect(
        (await s.asAna('PUT', `/api/v1/guilds/${s.server.id}/bans/${s.fran.id}`, {})).status,
      ).toBe(204);
      expect(await stateOf(ofFran)).toEqual({ status: 'closed', closedBy: s.fran.id });
      expect(await leaveLine(ofFran)).toHaveLength(1);
      expect(await closuresOnLeave(s.fran.id)).toHaveLength(1);
      expect(codeOf(await action(s.asBea, ofFran, 'reopen'))).toBe(ErrorCode.TICKET_OPENER_LEFT);
      // Carlos's, who is still in, have not been touched.
      expect((await stateOf(first)).status).toBe('open');
    });
  });

  describe('a timed-out member and their ticket', () => {
    let s: Setup;
    let panelOfS: string;
    let theirs: string;
    let ofCarlos: string;

    const timeout = (who: string, seconds: number | null) =>
      seconds === null
        ? s.asAna('DELETE', `/api/v1/guilds/${s.server.id}/members/${who}/timeout`)
        : s.asAna('PUT', `/api/v1/guilds/${s.server.id}/members/${who}/timeout`, {
            seconds,
          });
    const write = (as: As, channel: string, text = 'Quiero apelar el aislamiento.') =>
      as('POST', `/api/v1/channels/${channel}/messages`, { content: text });
    const react = (as: As, channel: string, message: string) =>
      as(
        'PUT',
        `/api/v1/channels/${channel}/messages/${message}/reactions/${encodeURIComponent('👍')}/@me`,
      );
    const attach = (as: As, channel: string) =>
      as('POST', `/api/v1/channels/${channel}/attachments`, {
        filename: 'captura.png',
        contentType: 'image/png',
        sizeBytes: 1024,
      });

    beforeAll(async () => {
      s = await setUp();
      const r = await publish(s, s.asAna);
      expect(r.status).toBe(201);
      panelOfS = (r.body as Panel).messageId;
      const byC = await open(s, s.asCarlos, panelOfS);
      expect(byC.status).toBe(201);
      ofCarlos = (byC.body as { channelId: string }).channelId;
      // Eva, added to Carlos's: she sees it, but it isn't hers.
      expect(
        (await s.asBea('PUT', `/api/v1/channels/${ofCarlos}/ticket/members/${s.eva.id}`)).status,
      ).toBe(204);
      expect((await timeout(s.eva.id, 600)).status).toBe(200);
    }, 60_000);

    afterAll(async () => {
      await timeout(s.eva.id, null);
      await timeout(s.bea.id, null);
    });

    it('opens a ticket from the panel', async () => {
      const r = await open(s, s.asEva, panelOfS);
      expect(r.status).toBe(201);
      theirs = (r.body as { channelId: string }).channelId;
      expect(await sees(s.asEva, theirs)).toBe(true);
    });

    it('in their own they write, attach and react; their view says so', async () => {
      const sent = await write(s.asEva, theirs);
      expect(sent.status).toBe(201);
      const message = (sent.body as { id: string }).id;
      expect((await react(s.asEva, theirs, message)).status).toBe(204);
      expect((await attach(s.asEva, theirs)).status).toBeLessThan(300);
      expect((await s.asEva('POST', `/api/v1/channels/${theirs}/typing`)).status).toBe(204);

      const view = (await s.asEva('GET', `/api/v1/guilds/${s.server.id}`)).body as {
        permissions: string;
        channels: { id: string; permissions: string }[];
      };
      expect(view.permissions).toBe(Permission.VIEW_CHANNEL.toString());
      expect(view.channels.find((c) => c.id === theirs)?.permissions).toBe(
        TICKET_PERMISSIONS.toString(),
      );
      expect(view.channels.find((c) => c.id === s.general)?.permissions).toBe(
        Permission.VIEW_CHANNEL.toString(),
      );
    });

    it('in #general and in someone else’s ticket where she was added, she only reads', async () => {
      for (const channel of [s.general, ofCarlos]) {
        expect(await sees(s.asEva, channel)).toBe(true);
        const r = await write(s.asEva, channel);
        expect(r.status).toBe(403);
        expect(codeOf(r)).toBe(ErrorCode.MEMBER_TIMED_OUT);
        expect(codeOf(await attach(s.asEva, channel))).toBe(ErrorCode.MEMBER_TIMED_OUT);
      }
      const byC = (await write(s.asCarlos, ofCarlos, 'Hola')).body as { id: string };
      expect(codeOf(await react(s.asEva, ofCarlos, byC.id))).toBe(ErrorCode.MEMBER_TIMED_OUT);
      // Nor does she close someone else's.
      expect(codeOf(await action(s.asEva, ofCarlos, 'close'))).toBe(ErrorCode.MEMBER_TIMED_OUT);
    });

    it('staff and timed out: does nothing staff-related while it lasts', async () => {
      expect((await timeout(s.bea.id, 600)).status).toBe(200);
      try {
        for (const what of ['claim', 'close'] as const) {
          expect(codeOf(await action(s.asBea, ofCarlos, what))).toBe(ErrorCode.MEMBER_TIMED_OUT);
        }
        expect(codeOf(await write(s.asBea, ofCarlos))).toBe(ErrorCode.MEMBER_TIMED_OUT);
        expect(
          codeOf(await s.asBea('PUT', `/api/v1/channels/${ofCarlos}/ticket/members/${s.dani.id}`)),
        ).toBe(ErrorCode.MEMBER_TIMED_OUT);
      } finally {
        await timeout(s.bea.id, null);
      }
      // Without the timeout, she can again.
      expect((await action(s.asBea, ofCarlos, 'claim')).status).toBe(204);
    });

    it('closes their own; closed, she no longer sees it nor writes in it', async () => {
      expect((await action(s.asEva, theirs, 'close')).status).toBe(204);
      expect(await sees(s.asEva, theirs)).toBe(false);
      expect((await write(s.asEva, theirs)).status).toBe(404);
    });
  });
});

/** The channel of the ticket with that number in the setup's server. */
async function ticketChannel(m: Setup, number: number): Promise<string> {
  const [ticket] = await db
    .select({ channelId: schema.tickets.channelId })
    .from(schema.tickets)
    .where(and(eq(schema.tickets.guildId, BigInt(m.server.id)), eq(schema.tickets.number, number)))
    .limit(1);
  if (!ticket) throw new Error(`There is no ticket ${String(number)}.`);
  return ticket.channelId.toString();
}
