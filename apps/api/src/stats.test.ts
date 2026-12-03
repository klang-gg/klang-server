import { and, eq, schema } from '@klang/db';
import {
  ErrorCode,
  Permission,
  STAT_SERIES,
  templateWidgets,
  type WidgetQuery,
  type Dashboard,
  type ServerDashboards,
  type StatsResponse,
  type WidgetResult,
  type VoiceState,
  type Widget,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { flush } from './stats/flush.js';
import { flushWithLock, lastFlushMark } from './stats/jobs.js';
import { DIRTY_KEY, dayKey, dayField } from './stats/keys.js';
import { onlineSums, voiceSums } from './stats/sampling.js';
import { valkey } from './valkey.js';

/**
 * Server stats against the real API (the one in the `.env`): who sees what (permission,
 * shared and personal dashboards), that what happens is counted and flushed correctly
 * (idempotent, in UTC), the queries (channels you can't see, privacy, filters) and the
 * gateway notice.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
}

async function createUser(name: string): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `s${suffix}`,
      displayName: name,
      email: `s${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in emojis.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        'content-type': 'application/json',
        'accept-language': 'es-ES',
        cookie: user.cookie,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** A widget to query, with no title or position. */
function widgetQuery(extra: Partial<WidgetQuery> & Pick<WidgetQuery, 'metric'>): WidgetQuery {
  return {
    id: `w${Math.random().toString(36).slice(2, 10)}`,
    type: 'number',
    groupBy: 'none',
    breakdown: null,
    filters: {},
    limit: 10,
    range: null,
    ...extra,
  };
}

async function deleteKeys(pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    cursor = next;
    if (keys.length > 0) await valkey.del(...keys);
  } while (cursor !== '0');
}

describe('server stats', () => {
  let owner: User;
  let ana: User;
  let luis: User;
  let outsider: User;
  let asOwner: ReturnType<typeof actingAs>;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asOutsider: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  let hidden: string;
  let analystRole: string;
  let managerRole: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; event: string; data: unknown }[] = [];

  /** Queries as someone, without the one-minute cache (each test counts new things). */
  async function query(
    who: ReturnType<typeof actingAs>,
    widgets: WidgetQuery[],
    extra: { range?: unknown; compare?: boolean; tz?: string } = {},
  ) {
    await deleteKeys(`stats:q:v1:${server}:*`);
    return who<StatsResponse & WithError>('POST', `/api/v1/guilds/${server}/stats/query`, {
      widgets,
      range: extra.range ?? { preset: '7d' },
      compare: extra.compare ?? false,
      tz: extra.tz ?? 'Europe/Madrid',
    });
  }

  async function result(
    who: ReturnType<typeof actingAs>,
    widget: WidgetQuery,
    extra?: { range?: unknown; compare?: boolean; tz?: string },
  ): Promise<WidgetResult> {
    const r = await query(who, [widget], extra);
    expect(r.status).toBe(200);
    const row = r.body.results[widget.id];
    if (!row) throw new Error('no result');
    return row.result;
  }

  /** Flushes until the number of messages reaches the expected one (counting doesn't wait). */
  async function waitForMessages(
    who: ReturnType<typeof actingAs>,
    expected: number,
  ): Promise<void> {
    await expect
      .poll(
        async () => {
          await flush();
          const r = await result(who, widgetQuery({ metric: 'messages' }));
          return r.kind === 'number' ? r.value : -1;
        },
        { timeout: 10_000, interval: 300 },
      )
      .toBe(expected);
  }

  async function write(who: ReturnType<typeof actingAs>, channel: string, text: string) {
    const r = await who<{ id: string }>('POST', `/api/v1/channels/${channel}/messages`, {
      content: text,
    });
    expect(r.status).toBe(201);
    return r.body.id;
  }

  beforeAll(async () => {
    await deleteKeys('rl:*');
    [owner, ana, luis, outsider] = await Promise.all([
      createUser('Dueño'),
      createUser('Ana'),
      createUser('Luis'),
      createUser('Fuera'),
    ]);
    asOwner = actingAs(owner);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asOutsider = actingAs(outsider);

    const created = await asOwner<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Con estadísticas' });
    server = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const everyone = created.body.roles.find((r) => r.isEveryone)?.id ?? '';

    const invite = await asOwner<{ code: string }>(
      'POST',
      `/api/v1/channels/${general}/invites`,
      {},
    );
    for (const who of [asAna, asLuis]) {
      expect((await who('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    }

    // Ana sees the stats (without managing the server); a "manager" only manages.
    const analyst = await asOwner<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
      name: 'Analista',
      permissions: Permission.VIEW_GUILD_INSIGHTS.toString(),
    });
    analystRole = analyst.body.id;
    const manager = await asOwner<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
      name: 'Gestor',
      permissions: Permission.MANAGE_GUILD.toString(),
    });
    managerRole = manager.body.id;
    expect(
      (await asOwner('PUT', `/api/v1/guilds/${server}/members/${ana.id}/roles/${analystRole}`))
        .status,
    ).toBe(204);

    // A channel @everyone can't see: what's inside doesn't count for Ana.
    const channel = await asOwner<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
      type: 'text',
      name: 'privado',
    });
    hidden = channel.body.id;
    expect(
      (
        await asOwner('PUT', `/api/v1/channels/${hidden}/permissions/${everyone}`, {
          targetType: 'role',
          allow: '0',
          deny: Permission.VIEW_CHANNEL.toString(),
        })
      ).status,
    ).toBe(204);

    await listener.subscribe(`guild:${server}`, `user:${ana.id}`, `user:${owner.id}`);
    listener.on('message', (valkeyChannel: string, message: string) => {
      const { event, data } = JSON.parse(message) as { event: string; data: unknown };
      events.push({ channel: valkeyChannel, event, data });
    });
  }, 60_000);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('who sees what', () => {
    it('the owner opens them and the server gets its first shared "Overview", in their language', async () => {
      const r = await asOwner<ServerDashboards>('GET', `/api/v1/guilds/${server}/stats/dashboards`);
      expect(r.status).toBe(200);
      expect(r.body.canManageShared).toBe(true);
      expect(r.body.shared.map((p) => p.name)).toEqual(['Resumen']);
      expect(r.body.shared[0]?.ownerId).toBeNull();
      expect(r.body.shared[0]?.widgets.length).toBe(templateWidgets('overview').length);
      expect(r.body.mine).toEqual([]);
      // Opening them again doesn't create another.
      const again = await asOwner<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(again.body.shared).toHaveLength(1);
    });

    it('without VIEW_GUILD_INSIGHTS nothing is seen; with only MANAGE_GUILD, neither', async () => {
      const withNothing = await asLuis('GET', `/api/v1/guilds/${server}/stats/dashboards`);
      expect(withNothing.status).toBe(403);
      expect(withNothing.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      expect(
        (
          await asLuis('POST', `/api/v1/guilds/${server}/stats/query`, {
            widgets: [widgetQuery({ metric: 'messages' })],
            range: { preset: '7d' },
            compare: false,
            tz: 'UTC',
          })
        ).status,
      ).toBe(403);

      await asOwner('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${managerRole}`);
      expect((await asLuis('GET', `/api/v1/guilds/${server}/stats/dashboards`)).status).toBe(403);
      await asOwner('DELETE', `/api/v1/guilds/${server}/members/${luis.id}/roles/${managerRole}`);
    });

    it('someone not in the server doesn’t even know it exists', async () => {
      const r = await asOutsider('GET', `/api/v1/guilds/${server}/stats/dashboards`);
      expect(r.status).toBe(404);
    });

    it('with the permission you make your own dashboards, but the shared ones aren’t touched', async () => {
      const list = await asAna<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(list.status).toBe(200);
      expect(list.body.canManageShared).toBe(false);
      const overview = list.body.shared[0];
      if (!overview) throw new Error('no overview');

      const mine = await asAna<Dashboard & WithError>(
        'POST',
        `/api/v1/guilds/${server}/stats/dashboards`,
        {
          shared: false,
          name: 'Lo mío',
          widgets: templateWidgets('voice'),
          range: { preset: '30d' },
          compare: true,
        },
      );
      expect(mine.status).toBe(201);
      expect(mine.body.ownerId).toBe(ana.id);

      const shared = await asAna('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
        shared: true,
        name: 'De todos',
        widgets: [],
        range: { preset: '30d' },
        compare: true,
      });
      expect(shared.status).toBe(403);
      expect(
        (
          await asAna('PATCH', `/api/v1/guilds/${server}/stats/dashboards/${overview.id}`, {
            name: 'Mío',
          })
        ).status,
      ).toBe(403);
      expect(
        (await asAna('DELETE', `/api/v1/guilds/${server}/stats/dashboards/${overview.id}`)).status,
      ).toBe(403);
      expect(
        (
          await asAna('PUT', `/api/v1/guilds/${server}/stats/dashboards/order`, {
            shared: true,
            ids: [overview.id],
          })
        ).status,
      ).toBe(403);
    });

    it('someone else’s personal dashboard doesn’t exist for anyone, not even the server owner', async () => {
      const anaList = await asAna<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      const hers = anaList.body.mine[0];
      if (!hers) throw new Error('no dashboard of Ana’s');

      const ownerList = await asOwner<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(ownerList.body.mine.map((p) => p.id)).not.toContain(hers.id);
      expect(ownerList.body.shared.map((p) => p.id)).not.toContain(hers.id);
      const touch = await asOwner('PATCH', `/api/v1/guilds/${server}/stats/dashboards/${hers.id}`, {
        name: 'Mío',
      });
      expect(touch.status).toBe(404);
      expect(touch.body.code).toBe(ErrorCode.UNKNOWN_DASHBOARD);
      expect(
        (await asOwner('DELETE', `/api/v1/guilds/${server}/stats/dashboards/${hers.id}`)).status,
      ).toBe(404);

      // She does edit it: it's validated whole and the notice reaches her other sessions.
      const edited = await asAna<Dashboard>(
        'PATCH',
        `/api/v1/guilds/${server}/stats/dashboards/${hers.id}`,
        {
          name: 'Voz',
          compare: false,
        },
      );
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ name: 'Voz', compare: false });
      await expect
        .poll(() =>
          events.some(
            (e) => e.channel === `user:${ana.id}` && e.event === 'STATS_DASHBOARDS_UPDATE',
          ),
        )
        .toBe(true);
    });

    it('the owner creates, orders and deletes shared ones; whoever sees stats sees them, and the notice arrives', async () => {
      const fresh = await asOwner<Dashboard>('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
        shared: true,
        name: 'Crecimiento',
        widgets: templateWidgets('growth'),
        range: { preset: '90d' },
        compare: true,
      });
      expect(fresh.status).toBe(201);
      await expect
        .poll(() =>
          events.some(
            (e) =>
              e.channel === `guild:${server}` &&
              e.event === 'STATS_DASHBOARDS_UPDATE' &&
              (e.data as { shared: boolean }).shared,
          ),
        )
        .toBe(true);

      const anaList = await asAna<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(anaList.body.shared.map((p) => p.name)).toEqual(['Resumen', 'Crecimiento']);

      const overview = anaList.body.shared[0]?.id ?? '';
      expect(
        (
          await asOwner('PUT', `/api/v1/guilds/${server}/stats/dashboards/order`, {
            shared: true,
            ids: [fresh.body.id, overview],
          })
        ).status,
      ).toBe(204);
      const ordered = await asAna<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(ordered.body.shared.map((p) => p.name)).toEqual(['Crecimiento', 'Resumen']);

      expect(
        (await asOwner('DELETE', `/api/v1/guilds/${server}/stats/dashboards/${fresh.body.id}`))
          .status,
      ).toBe(204);
      const after = await asAna<ServerDashboards>(
        'GET',
        `/api/v1/guilds/${server}/stats/dashboards`,
      );
      expect(after.body.shared.map((p) => p.name)).toEqual(['Resumen']);
    });

    it('what doesn’t match the schema isn’t saved', async () => {
      const [first] = templateWidgets('overview');
      if (!first) throw new Error('empty template');
      const bad: Widget = { ...first, type: 'heatmap' };
      const r = await asAna('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
        shared: false,
        name: 'Malo',
        widgets: [bad],
        range: { preset: '7d' },
        compare: false,
      });
      expect(r.status).toBe(400);
      const noName = await asAna('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
        shared: false,
        name: '',
        widgets: [],
        range: { preset: '7d' },
        compare: false,
      });
      expect(noName.status).toBe(400);
    });

    it('twenty personal dashboards at most', async () => {
      const already = (await asLuis('GET', `/api/v1/guilds/${server}/stats/dashboards`)).status;
      expect(already).toBe(403);
      // Ana already has one: nineteen more reach the cap, and the next one doesn't fit.
      for (let i = 0; i < 19; i += 1) {
        const r = await asAna('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
          shared: false,
          name: `Panel ${String(i)}`,
          widgets: [],
          range: { preset: '7d' },
          compare: false,
        });
        expect(r.status).toBe(201);
      }
      const extra = await asAna('POST', `/api/v1/guilds/${server}/stats/dashboards`, {
        shared: false,
        name: 'Uno más',
        widgets: [],
        range: { preset: '7d' },
        compare: false,
      });
      expect(extra.status).toBe(400);
      expect(extra.body.code).toBe(ErrorCode.DASHBOARD_LIMIT_REACHED);
    });
  });

  describe('counting and flushing', () => {
    it('messages are counted per channel and per author, and each one sees their channels’', async () => {
      await write(asOwner, general, 'hola');
      await write(asOwner, general, 'qué tal');
      await write(asAna, general, 'bien');
      await write(asOwner, hidden, 'secreto');

      // The owner sees everything: four; Ana doesn't see the private one: three.
      await waitForMessages(asOwner, 4);
      expect(await result(asAna, widgetQuery({ metric: 'messages' }))).toMatchObject({
        kind: 'number',
        value: 3,
      });

      const byChannel = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'ranking', groupBy: 'channel' }),
      );
      expect(byChannel.kind).toBe('categories');
      if (byChannel.kind !== 'categories') return;
      expect(byChannel.items.map((i) => [i.name, i.value])).toEqual([
        ['general', 3],
        ['privado', 1],
      ]);
      const anaByChannel = await result(
        asAna,
        widgetQuery({ metric: 'messages', type: 'ranking', groupBy: 'channel' }),
      );
      expect(anaByChannel.kind === 'categories' && anaByChannel.items.map((i) => i.name)).toEqual([
        'general',
      ]);

      // Filtering by a channel you can't see is seeing nothing.
      expect(
        await result(asAna, widgetQuery({ metric: 'messages', filters: { channelIds: [hidden] } })),
      ).toMatchObject({ kind: 'number', value: 0 });
    });

    it('the people ranking carries names, and the previous period is compared', async () => {
      const ranking = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'ranking', groupBy: 'member' }),
      );
      if (ranking.kind !== 'categories') throw new Error(ranking.kind);
      expect(ranking.items.map((i) => [i.id, i.name, i.value])).toEqual([
        [owner.id, 'Dueño', 3],
        [ana.id, 'Ana', 1],
      ]);
      expect(await result(asOwner, widgetQuery({ metric: 'messages' }), { compare: true })).toEqual(
        {
          kind: 'number',
          value: 4,
          previous: 0,
        },
      );
      const active = await result(asOwner, widgetQuery({ metric: 'active_writers' }));
      expect(active).toMatchObject({ kind: 'number', value: 2 });
    });

    it('turning off "Show me in server insights" removes the name, not the number', async () => {
      expect(
        (await asAna('PATCH', '/api/v1/users/@me/settings', { showInServerStats: false })).status,
      ).toBe(200);
      const ranking = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'ranking', groupBy: 'member' }),
      );
      if (ranking.kind !== 'categories') throw new Error(ranking.kind);
      expect(ranking.items.map((i) => i.id)).toEqual([owner.id]);
      // She counts in the totals, under "others".
      expect(ranking.others).toBe(1);
      expect(ranking.total).toBe(4);
      // Not even filtering by her is she seen.
      expect(
        await result(asOwner, widgetQuery({ metric: 'messages', filters: { userIds: [ana.id] } })),
      ).toMatchObject({ kind: 'number', value: 0 });
      // And she still counts among those who write.
      expect(await result(asOwner, widgetQuery({ metric: 'active_writers' }))).toMatchObject({
        value: 2,
      });
      expect(
        (await asAna('PATCH', '/api/v1/users/@me/settings', { showInServerStats: true })).status,
      ).toBe(200);
      const again = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'ranking', groupBy: 'member' }),
      );
      expect(again.kind === 'categories' && again.items.map((i) => i.id)).toEqual([
        owner.id,
        ana.id,
      ]);
    });

    it('the role filter counts whoever has the role now', async () => {
      expect(
        await result(
          asOwner,
          widgetQuery({ metric: 'messages', filters: { roleId: analystRole } }),
        ),
      ).toMatchObject({ kind: 'number', value: 1 });
    });

    it('reactions, joins and leaves, kicks and the member total', async () => {
      const id = await write(asAna, general, 'reaccionad');
      expect(
        (
          await asOwner(
            'PUT',
            `/api/v1/channels/${general}/messages/${id}/reactions/${encodeURIComponent('👍')}/@me`,
          )
        ).status,
      ).toBe(204);
      await waitForMessages(asOwner, 5);
      await expect
        .poll(
          async () => {
            await flush();
            const r = await result(asOwner, widgetQuery({ metric: 'reactions' }));
            return r.kind === 'number' ? r.value : -1;
          },
          { timeout: 10_000 },
        )
        .toBe(1);

      // Joins: the owner (on creating it), Ana and Luis.
      expect(await result(asOwner, widgetQuery({ metric: 'member_joins' }))).toMatchObject({
        value: 3,
      });
      const whoInvites = await result(
        asOwner,
        widgetQuery({ metric: 'invite_uses', type: 'ranking', groupBy: 'member' }),
      );
      expect(
        whoInvites.kind === 'categories' && whoInvites.items.map((i) => [i.id, i.value]),
      ).toEqual([[owner.id, 2]]);

      // Luis leaves: one leave; the member total drops from 3 to 2 today.
      expect((await asLuis('DELETE', `/api/v1/guilds/${server}/members/@me`)).status).toBe(204);
      await expect
        .poll(
          async () => {
            await flush();
            const r = await result(asOwner, widgetQuery({ metric: 'member_leaves' }));
            return r.kind === 'number' ? r.value : -1;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
      expect(await result(asOwner, widgetQuery({ metric: 'member_total' }))).toMatchObject({
        value: 2,
      });
      expect(await result(asOwner, widgetQuery({ metric: 'member_net' }))).toMatchObject({
        value: 2,
      });
      const series = await result(
        asOwner,
        widgetQuery({ metric: 'member_total', type: 'line', groupBy: 'day' }),
      );
      if (series.kind !== 'series') throw new Error(series.kind);
      expect(series.buckets).toHaveLength(7);
      expect(series.values.at(-1)).toBe(2);
      // Before today the server didn't exist: zero.
      expect(series.values.at(-2)).toBe(0);
    });

    it('the flush is idempotent: the same bucket twice leaves the same, and it never goes down', async () => {
      const key = dayKey(server, Date.now());
      const field = dayField(
        STAT_SERIES.messagesWithAttachments,
        BigInt(general),
        BigInt(owner.id),
      );
      await valkey.hset(key, field, '7');
      await valkey.sadd(DIRTY_KEY, key);
      await flush();
      await valkey.sadd(DIRTY_KEY, key);
      await flush();
      const read = async () =>
        (
          await db
            .select({ v: schema.statsDaily.value })
            .from(schema.statsDaily)
            .where(
              and(
                eq(schema.statsDaily.guildId, BigInt(server)),
                eq(schema.statsDaily.series, STAT_SERIES.messagesWithAttachments),
                eq(schema.statsDaily.userId, BigInt(owner.id)),
              ),
            )
            .limit(1)
        )[0]?.v;
      expect(await read()).toBe(7);
      // If Valkey were emptied and started over, Postgres keeps what it had.
      await valkey.hset(key, field, '2');
      await valkey.sadd(DIRTY_KEY, key);
      await flush();
      expect(await read()).toBe(7);
      await valkey.hset(key, field, '9');
      await valkey.sadd(DIRTY_KEY, key);
      await flush();
      expect(await read()).toBe(9);
    });

    it('a flush by either version invalidates the cached queries: a 0.0.21 API marks the same key', async () => {
      await flushWithLock();
      const before = await lastFlushMark();
      expect(before).toBe(await valkey.get('stats:flush:last'));
      // What a 0.0.21 API's flush writes while 0.0.22 deploys.
      await valkey.set('stats:flush:last', String(Date.now() + 1000));
      expect(await lastFlushMark()).not.toBe(before);
    });

    it('the heatmap goes in the viewer’s time zone', async () => {
      const inMadrid = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'heatmap', groupBy: 'weekday_hour' }),
        { tz: 'Europe/Madrid' },
      );
      const inTokyo = await result(
        asOwner,
        widgetQuery({ metric: 'messages', type: 'heatmap', groupBy: 'weekday_hour' }),
        { tz: 'Asia/Tokyo' },
      );
      if (inMadrid.kind !== 'heatmap' || inTokyo.kind !== 'heatmap') {
        throw new Error('not a heatmap');
      }
      expect(inMadrid.cells).toHaveLength(168);
      const sum = (cells: number[]) => cells.reduce((a, b) => a + b, 0);
      expect(sum(inMadrid.cells)).toBe(5);
      expect(sum(inTokyo.cells)).toBe(5);
      // The same hours, in another spot of the week (Tokyo is 7 hours ahead).
      expect(inMadrid.cells.findIndex((v) => v > 0)).not.toBe(
        inTokyo.cells.findIndex((v) => v > 0),
      );
    });

    it('a time zone that doesn’t exist is a 400, not a 500', async () => {
      const r = await query(asOwner, [widgetQuery({ metric: 'messages' })], {
        tz: 'Mars/Olympus',
      });
      expect(r.status).toBe(400);
    });

    it('the lists: latest joins and most used invites', async () => {
      const joins = await result(
        asOwner,
        widgetQuery({ metric: 'recent_joins', type: 'list', limit: 5 }),
      );
      if (joins.kind !== 'joins') throw new Error(joins.kind);
      expect(joins.items.map((i) => i.user.id)).toEqual([ana.id, owner.id]);
      const invites = await result(
        asOwner,
        widgetQuery({ metric: 'top_invites', type: 'list', limit: 5 }),
      );
      if (invites.kind !== 'invites') throw new Error(invites.kind);
      expect(invites.items[0]).toMatchObject({ uses: 2, inviter: { id: owner.id } });
    });
  });

  describe('sampling', () => {
    it('voice adds a minute per person and channel, and the peak of people at once', () => {
      const state = (channelId: string, userId: string) =>
        ({ guildId: '1', channelId, userId }) as VoiceState;
      const sums = voiceSums([state('10', '1'), state('10', '2'), state('11', '3')]);
      const daily = sums.filter((s) => s.bucket === 'd');
      expect(
        daily.filter((s) => s.field.startsWith(`${String(STAT_SERIES.voiceSeconds)}:`)),
      ).toEqual([
        { bucket: 'd', field: '4:10:1', value: 60, mode: '+' },
        { bucket: 'd', field: '4:10:2', value: 60, mode: '+' },
        { bucket: 'd', field: '4:11:3', value: 60, mode: '+' },
      ]);
      expect(daily.filter((s) => s.field.startsWith(`${String(STAT_SERIES.voicePeak)}:`))).toEqual([
        { bucket: 'd', field: '10:0:0', value: 3, mode: 'M' },
        { bucket: 'd', field: '10:10:0', value: 2, mode: 'M' },
        { bucket: 'd', field: '10:11:0', value: 1, mode: 'M' },
      ]);
    });

    it('online counts whoever isn’t invisible, and games only from those who allow it', () => {
      const game = JSON.stringify({
        name: 'Juego',
        gameId: '77',
        startedAt: new Date().toISOString(),
      });
      const custom = JSON.stringify({
        name: 'Mío',
        gameId: null,
        startedAt: new Date().toISOString(),
      });
      const sums = onlineSums(
        [
          { userId: 1n, gamesCount: true },
          { userId: 2n, gamesCount: false },
          { userId: 3n, gamesCount: true },
          { userId: 4n, gamesCount: true },
          { userId: 5n, gamesCount: true },
        ],
        [
          ['online', game],
          ['dnd', game],
          ['invisible', game],
          [null, null],
          ['idle', custom],
        ],
      );
      expect(sums).toContainEqual({ bucket: 'd', field: '11:0:0', value: 3, mode: 'M' });
      // Only 1: 2 doesn't allow it, 3 is invisible and 5 plays a custom one.
      expect(sums).toContainEqual({ bucket: 'd', field: '12:77:0', value: 10, mode: '+' });
    });
  });

  describe('export and delete', () => {
    it('the export carries their part of the stats and their personal dashboards', async () => {
      const r = await fetch(`${API}/api/v1/users/@me/export`, {
        headers: { ...WEB, cookie: ana.cookie },
      });
      expect(r.status).toBe(200);
      const data = (await r.json()) as {
        stats: { server: string; series: string; value: number }[];
        statsDashboards: { name: string }[];
      };
      expect(data.stats.some((f) => f.server === server && f.series === 'messages')).toBe(true);
      expect(data.statsDashboards.map((p) => p.name)).toContain('Voz');
    });

    it('deleting the server takes its stats with it', async () => {
      const g = BigInt(server);
      expect(
        (await asOwner('DELETE', `/api/v1/guilds/${server}`, { name: 'Con estadísticas' })).status,
      ).toBeLessThan(300);
      const remaining = await db
        .select({ v: schema.statsDaily.value })
        .from(schema.statsDaily)
        .where(eq(schema.statsDaily.guildId, g))
        .limit(1);
      expect(remaining).toEqual([]);
      const dashboards = await db
        .select({ id: schema.statsDashboards.id })
        .from(schema.statsDashboards)
        .where(eq(schema.statsDashboards.guildId, g))
        .limit(1);
      expect(dashboards).toEqual([]);
    });
  });
});
