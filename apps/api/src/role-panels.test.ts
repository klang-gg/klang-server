import { and, eq, inArray, schema } from '@klang/db';
import { ErrorCode, MAX_ROLE_PANELS, Permission } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';

/**
 * Role panels (docs/02, role panels, docs/04), against the real API (needs the stack
 * running). The first thing is that nobody escalates privileges: who publishes, which roles
 * fit, and that every press checks everything again (a role that becomes dangerous later, or
 * the panel's responsible member losing `MANAGE_ROLES`, no longer grant anything).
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
        username: `p${suffix}`,
        displayName: 'Dueña',
        email: `p${suffix}@ejemplo.com`,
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

interface Role {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly isEveryone: boolean;
}

interface Panel {
  readonly messageId: string;
  readonly channelId: string;
  readonly title: string;
  readonly mode: string;
  readonly managedBy: string | null;
  readonly options: { roleId: string; label: string | null; available: boolean }[];
}

interface Message {
  readonly id: string;
  readonly type: string;
  readonly deletedAt: string | null;
  readonly rolePanel?: {
    title: string;
    options: { roleId: string; available: boolean }[];
  } | null;
}

/** The servers these tests create: deleted at the end (and nothing else). */
const created: bigint[] = [];

const codeOf = (r: ApiResponse) => (r.body as { code?: number } | null)?.code;
const reasonOf = (r: ApiResponse) =>
  (r.body as { details?: { reason?: string } } | null)?.details?.reason;

/**
 * A server of Ana's with: the roles PC, PS and Xbox (with no management at all), `Peligroso`
 * (with `KICK_MEMBERS`) and, above all of them, `Mod` with `MANAGE_ROLES`, which Luis has. Eva
 * is a member with nothing. Roles are born above the previous one, so the creation order is
 * the hierarchy (bottom to top).
 */
async function setUp() {
  const ana = await createUser(true);
  const asAna = asUser(ana);
  const server = (await asAna('POST', '/api/v1/guilds', { name: 'Paneles' })).body as {
    id: string;
    systemChannelId: string;
  };
  created.push(BigInt(server.id));
  const general = server.systemChannelId;
  const createRole = async (name: string, permissions = '0') =>
    (await asAna('POST', `/api/v1/guilds/${server.id}/roles`, { name, permissions })).body as Role;
  // A new role is born at the bottom (docs/02, roles): they're created top to bottom so it
  // ends up Mod > Peligroso > Xbox > PS > PC.
  const mod = await createRole(
    'Mod',
    (Permission.MANAGE_ROLES | Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES).toString(),
  );
  const dangerous = await createRole('Peligroso', Permission.KICK_MEMBERS.toString());
  const xbox = await createRole('Xbox');
  const ps = await createRole('PS');
  const pc = await createRole('PC');

  const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
    code: string;
  };
  const luis = await createUser();
  const eva = await createUser();
  for (const who of [luis, eva]) {
    expect((await asUser(who)('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }
  expect(
    (await asAna('PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${mod.id}`)).status,
  ).toBe(204);

  // Someone's roles, in the database: what they really have, not what the response says.
  const rolesOf = async (userId: string) =>
    (
      await db
        .select({ roleId: schema.memberRoles.roleId })
        .from(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.guildId, BigInt(server.id)),
            eq(schema.memberRoles.userId, BigInt(userId)),
          ),
        )
        .limit(100)
    ).map((row) => row.roleId.toString());

  return {
    ana,
    asAna,
    luis,
    asLuis: asUser(luis),
    eva,
    asEva: asUser(eva),
    server,
    general,
    pc,
    ps,
    xbox,
    dangerous,
    mod,
    rolesOf,
  };
}

type Setup = Awaited<ReturnType<typeof setUp>>;

const publish = (m: Setup, as: Setup['asAna'], body: Record<string, unknown>) =>
  as('POST', `/api/v1/guilds/${m.server.id}/role-panels`, {
    channelId: m.general,
    title: 'Plataforma',
    ...body,
  });

const press = (m: Setup, as: Setup['asAna'], panel: string, roleId: string) =>
  as('POST', `/api/v1/channels/${m.general}/role-panels/${panel}/press`, { roleId });

describe('role panels', () => {
  let m: Setup;

  beforeAll(async () => {
    m = await setUp();
  }, 60_000);

  afterAll(async () => {
    if (created.length > 0)
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, created));
  });

  it('only someone with MANAGE_ROLES publishes it, and it shows up as a message in the channel', async () => {
    const noPermission = await publish(m, m.asEva, { options: [{ roleId: m.pc.id }] });
    expect(noPermission.status).toBe(403);

    const done = await publish(m, m.asLuis, {
      description: 'Elige **dónde** juegas',
      options: [{ roleId: m.pc.id }, { roleId: m.ps.id, label: 'PlayStation', emoji: '🎮' }],
    });
    expect(done.status).toBe(201);
    const panel = done.body as Panel;
    expect(panel.managedBy).toBe(m.luis.id);
    expect(panel.mode).toBe('multiple');
    expect(panel.options).toEqual([
      expect.objectContaining({ roleId: m.pc.id, label: null, available: true }),
      expect.objectContaining({ roleId: m.ps.id, label: 'PlayStation', available: true }),
    ]);

    const messages = (await m.asEva('GET', `/api/v1/channels/${m.general}/messages?limit=10`))
      .body as Message[];
    const message = messages.find((x) => x.id === panel.messageId);
    expect(message?.type).toBe('role_panel');
    expect(message?.rolePanel?.title).toBe('Plataforma');
    expect(message?.rolePanel?.options.map((o) => o.available)).toEqual([true, true]);
  }, 30_000);

  it('does not allow @everyone, a role at your level or above, nor one with something dangerous', async () => {
    const everyone = (
      (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/roles`)).body as Role[]
    ).find((r) => r.isEveryone);
    const withEveryone = await publish(m, m.asAna, { options: [{ roleId: everyone?.id }] });
    expect(withEveryone.status).toBe(403);
    expect(codeOf(withEveryone)).toBe(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL);
    expect(reasonOf(withEveryone)).toBe('everyone');

    // Luis is Mod: his own (at his level) no; the owner wouldn't put it either if it were dangerous.
    const ownRole = await publish(m, m.asLuis, { options: [{ roleId: m.mod.id }] });
    expect(codeOf(ownRole)).toBe(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL);
    expect(reasonOf(ownRole)).toBe('dangerous');

    const dangerous = await publish(m, m.asAna, { options: [{ roleId: m.dangerous.id }] });
    expect(dangerous.status).toBe(403);
    expect(reasonOf(dangerous)).toBe('dangerous');

    // A role with nothing in the server, above Luis: no. The first thing that fails is that
    // it sits above the roles that moderate (Peligroso kicks, Mod manages roles).
    const above = (await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, { name: 'Encima' }))
      .body as Role;
    // It's born at the bottom: Ana, the owner, moves it to the very top.
    expect(
      (
        await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}/roles`, {
          items: [{ id: above.id, position: 99 }],
        })
      ).status,
    ).toBe(204);
    const aboveLuis = await publish(m, m.asLuis, { options: [{ roleId: above.id }] });
    expect(codeOf(aboveLuis)).toBe(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL);
    expect(reasonOf(aboveLuis)).toBe('above_moderation');
    // Not even the owner puts it: whoever took it would be out of reach of those who moderate.
    const byOwner = await publish(m, m.asAna, { options: [{ roleId: above.id }] });
    expect(reasonOf(byOwner)).toBe('above_moderation');

    // A dangerous permission in a channel overwrite counts the same.
    const channel = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/channels`, {
        name: 'pc',
        type: 'text',
      })
    ).body as { id: string };
    expect(
      (
        await m.asAna('PUT', `/api/v1/channels/${channel.id}/permissions/${m.xbox.id}`, {
          targetType: 'role',
          allow: Permission.MANAGE_MESSAGES.toString(),
          deny: '0',
        })
      ).status,
    ).toBe(204);
    const withOverwrite = await publish(m, m.asAna, { options: [{ roleId: m.xbox.id }] });
    expect(reasonOf(withOverwrite)).toBe('dangerous');
    await m.asAna('DELETE', `/api/v1/channels/${channel.id}/permissions/${m.xbox.id}`);

    // What isn't from this server or doesn't exist, 404; what is malformed, 400.
    expect((await publish(m, m.asAna, { options: [{ roleId: '123456789' }] })).status).toBe(404);
    expect((await publish(m, m.asAna, { options: [] })).status).toBe(400);
  }, 30_000);

  it('"multiple" mode: each button adds or removes its own, and it stays in the audit log', async () => {
    const panel = (
      await publish(m, m.asLuis, { options: [{ roleId: m.pc.id }, { roleId: m.ps.id }] })
    ).body as Panel;

    const one = await press(m, m.asEva, panel.messageId, m.pc.id);
    expect(one.status).toBe(200);
    expect((one.body as { roleIds: string[] }).roleIds).toContain(m.pc.id);
    const two = await press(m, m.asEva, panel.messageId, m.ps.id);
    expect((two.body as { roleIds: string[] }).roleIds).toEqual(
      expect.arrayContaining([m.pc.id, m.ps.id]),
    );
    expect(await m.rolesOf(m.eva.id)).toEqual(expect.arrayContaining([m.pc.id, m.ps.id]));

    const remove = await press(m, m.asEva, panel.messageId, m.pc.id);
    expect((remove.body as { roleIds: string[] }).roleIds).not.toContain(m.pc.id);
    expect((remove.body as { roleIds: string[] }).roleIds).toContain(m.ps.id);

    const auditLog = (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/audit-logs`)).body as {
      action: string;
      actor: { id: string } | null;
      targetId: string | null;
      changes: { panel?: { after: string } } | null;
    }[];
    const fromPanel = auditLog.filter(
      (e) => e.action === 'member_role_update' && e.changes?.panel?.after === panel.messageId,
    );
    expect(fromPanel.length).toBeGreaterThanOrEqual(3);
    expect(fromPanel.every((e) => e.actor?.id === m.eva.id && e.targetId === m.eva.id)).toBe(true);
    expect(auditLog.some((e) => e.action === 'role_panel_create')).toBe(true);

    // A role that isn't in the panel can't be requested this way.
    expect((await press(m, m.asEva, panel.messageId, m.xbox.id)).status).toBe(404);
  }, 30_000);

  it('"single" mode: choosing one removes the panel’s others', async () => {
    const panel = (
      await publish(m, m.asAna, {
        title: 'Región',
        mode: 'single',
        options: [{ roleId: m.pc.id }, { roleId: m.ps.id }, { roleId: m.xbox.id }],
      })
    ).body as Panel;
    const luisa = await createUser();
    const invite = (await m.asAna('POST', `/api/v1/channels/${m.general}/invites`, {})).body as {
      code: string;
    };
    await asUser(luisa)('POST', `/api/v1/invites/${invite.code}`);
    const asLuisa = asUser(luisa);

    await press(m, asLuisa, panel.messageId, m.pc.id);
    const change = await press(m, asLuisa, panel.messageId, m.xbox.id);
    const roles = (change.body as { roleIds: string[] }).roleIds;
    expect(roles).toContain(m.xbox.id);
    expect(roles).not.toContain(m.pc.id);
    expect(roles).not.toContain(m.ps.id);
    // Pressing the one you have removes it.
    const removed = await press(m, asLuisa, panel.messageId, m.xbox.id);
    expect((removed.body as { roleIds: string[] }).roleIds).not.toContain(m.xbox.id);
  }, 30_000);

  it('a role that becomes dangerous later is no longer granted, and shows as disabled', async () => {
    const other = await setUp();
    const turned = other.xbox;
    const panel = (await publish(other, other.asAna, { options: [{ roleId: turned.id }] }))
      .body as Panel;
    expect(
      (
        await other.asAna('PATCH', `/api/v1/guilds/${other.server.id}/roles/${turned.id}`, {
          permissions: Permission.BAN_MEMBERS.toString(),
        })
      ).status,
    ).toBe(200);

    const attempt = await press(other, other.asEva, panel.messageId, turned.id);
    expect(attempt.status).toBe(403);
    expect(codeOf(attempt)).toBe(ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE);
    expect(reasonOf(attempt)).toBe('dangerous');
    expect(await other.rolesOf(other.eva.id)).not.toContain(turned.id);

    const messages = (
      await other.asEva('GET', `/api/v1/channels/${other.general}/messages?limit=20`)
    ).body as Message[];
    const inChannel = messages.find((x) => x.id === panel.messageId);
    expect(inChannel?.rolePanel?.options[0]?.available).toBe(false);
  }, 60_000);

  it('if whoever published it loses MANAGE_ROLES, the panel stops granting roles', async () => {
    const other = await setUp();
    const panel = (await publish(other, other.asLuis, { options: [{ roleId: other.pc.id }] }))
      .body as Panel;
    expect((await press(other, other.asEva, panel.messageId, other.pc.id)).status).toBe(200);

    expect(
      (
        await other.asAna(
          'DELETE',
          `/api/v1/guilds/${other.server.id}/members/${other.luis.id}/roles/${other.mod.id}`,
        )
      ).status,
    ).toBe(204);
    const attempt = await press(other, other.asEva, panel.messageId, other.pc.id);
    expect(codeOf(attempt)).toBe(ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE);
    expect(reasonOf(attempt)).toBe('manager_lacks_permission');
    // Not even to remove it: the button does nothing.
    expect(await other.rolesOf(other.eva.id)).toContain(other.pc.id);

    // If they leave the server, the same.
    await other.asAna(
      'PUT',
      `/api/v1/guilds/${other.server.id}/members/${other.luis.id}/roles/${other.mod.id}`,
    );
    expect((await press(other, other.asEva, panel.messageId, other.pc.id)).status).toBe(200);
    expect(
      (await other.asLuis('DELETE', `/api/v1/guilds/${other.server.id}/members/@me`)).status,
    ).toBe(204);
    const withoutHim = await press(other, other.asEva, panel.messageId, other.pc.id);
    expect(reasonOf(withoutHim)).toBe('no_manager');
  }, 60_000);

  it('whoever does not see the channel does not press it, and neither does a timed-out member', async () => {
    const privateChannel = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/channels`, {
        name: 'privado',
        type: 'text',
      })
    ).body as { id: string };
    const panel = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/role-panels`, {
        channelId: privateChannel.id,
        title: 'Oculto',
        options: [{ roleId: m.pc.id }],
      })
    ).body as Panel;
    const everyone = (
      (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/roles`)).body as Role[]
    ).find((r) => r.isEveryone);
    await m.asAna(
      'PUT',
      `/api/v1/channels/${privateChannel.id}/permissions/${everyone?.id ?? ''}`,
      {
        targetType: 'role',
        allow: '0',
        deny: Permission.VIEW_CHANNEL.toString(),
      },
    );
    const attempt = await m.asEva(
      'POST',
      `/api/v1/channels/${privateChannel.id}/role-panels/${panel.messageId}/press`,
      { roleId: m.pc.id },
    );
    expect(attempt.status).toBe(404);
    expect(codeOf(attempt)).toBe(ErrorCode.UNKNOWN_CHANNEL);

    // Through another channel's URL, the panel doesn't exist.
    const crossed = await press(m, m.asEva, panel.messageId, m.pc.id);
    expect(codeOf(crossed)).toBe(ErrorCode.UNKNOWN_ROLE_PANEL);

    const visible = (await publish(m, m.asAna, { options: [{ roleId: m.ps.id }] })).body as Panel;
    await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/members/${m.eva.id}/timeout`, {
      seconds: 60,
    });
    const timedOut = await press(m, m.asEva, visible.messageId, m.ps.id);
    expect(codeOf(timedOut)).toBe(ErrorCode.MEMBER_TIMED_OUT);
    await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/members/${m.eva.id}/timeout`);
  }, 30_000);

  it('editing and deleting: with MANAGE_ROLES and above its roles', async () => {
    const panel = (await publish(m, m.asAna, { options: [{ roleId: m.pc.id }] })).body as Panel;

    // Eva doesn't manage roles: neither edit nor delete.
    const body = { title: 'Plataformas', mode: 'single', options: [{ roleId: m.ps.id }] };
    expect(
      (await m.asEva('PATCH', `/api/v1/guilds/${m.server.id}/role-panels/${panel.messageId}`, body))
        .status,
    ).toBe(403);

    const edited = await m.asLuis(
      'PATCH',
      `/api/v1/guilds/${m.server.id}/role-panels/${panel.messageId}`,
      body,
    );
    expect(edited.status).toBe(200);
    const updated = edited.body as Panel;
    expect(updated.title).toBe('Plataformas');
    expect(updated.mode).toBe('single');
    expect(updated.managedBy).toBe(m.luis.id);
    expect(updated.options.map((o) => o.roleId)).toEqual([m.ps.id]);
    // The channel doesn't change when editing.
    expect(
      (
        await m.asLuis('PATCH', `/api/v1/guilds/${m.server.id}/role-panels/${panel.messageId}`, {
          ...body,
          channelId: m.general,
        })
      ).status,
    ).toBe(400);

    // A panel of Ana's with a role that later moves above Luis: Luis doesn't touch it.
    const ofAna = (await publish(m, m.asAna, { options: [{ roleId: m.xbox.id }] })).body as Panel;
    expect(
      (
        await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}/roles`, {
          items: [{ id: m.xbox.id, position: 20 }],
        })
      ).status,
    ).toBe(204);
    expect(
      (await m.asLuis('DELETE', `/api/v1/guilds/${m.server.id}/role-panels/${ofAna.messageId}`))
        .status,
    ).toBe(403);

    const list = (await m.asLuis('GET', `/api/v1/guilds/${m.server.id}/role-panels`))
      .body as Panel[];
    expect(list.some((p) => p.messageId === panel.messageId)).toBe(true);
    expect((await m.asEva('GET', `/api/v1/guilds/${m.server.id}/role-panels`)).status).toBe(403);

    expect(
      (await m.asLuis('DELETE', `/api/v1/guilds/${m.server.id}/role-panels/${panel.messageId}`))
        .status,
    ).toBe(204);
    const messages = (await m.asEva('GET', `/api/v1/channels/${m.general}/messages?limit=50`))
      .body as Message[];
    const tombstone = messages.find((x) => x.id === panel.messageId);
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone?.rolePanel ?? null).toBeNull();
    expect(codeOf(await press(m, m.asEva, panel.messageId, m.ps.id))).toBe(
      ErrorCode.UNKNOWN_ROLE_PANEL,
    );
    const after = (await m.asLuis('GET', `/api/v1/guilds/${m.server.id}/role-panels`))
      .body as Panel[];
    expect(after.some((p) => p.messageId === panel.messageId)).toBe(false);
  }, 30_000);

  it('deleting its message takes the panel with it', async () => {
    const panel = (await publish(m, m.asAna, { options: [{ roleId: m.pc.id }] })).body as Panel;
    expect(
      (await m.asAna('DELETE', `/api/v1/channels/${m.general}/messages/${panel.messageId}`)).status,
    ).toBe(204);
    expect(codeOf(await press(m, m.asEva, panel.messageId, m.pc.id))).toBe(
      ErrorCode.UNKNOWN_ROLE_PANEL,
    );
  }, 30_000);

  it('25 panels per server at most', async () => {
    const other = await setUp();
    for (let i = 0; i < MAX_ROLE_PANELS; i++) {
      const done = await publish(other, other.asAna, { options: [{ roleId: other.pc.id }] });
      expect(done.status).toBe(201);
    }
    const full = await publish(other, other.asAna, { options: [{ roleId: other.pc.id }] });
    expect(codeOf(full)).toBe(ErrorCode.ROLE_PANEL_LIMIT_REACHED);
    const list = (await other.asAna('GET', `/api/v1/guilds/${other.server.id}/role-panels`))
      .body as Panel[];
    expect(list).toHaveLength(MAX_ROLE_PANELS);
  }, 60_000);

  it('if the panel’s role moves above those that moderate, it stops being granted', async () => {
    const other = await setUp();
    const panel = (await publish(other, other.asLuis, { options: [{ roleId: other.xbox.id }] }))
      .body as Panel;
    expect((await press(other, other.asEva, panel.messageId, other.xbox.id)).status).toBe(200);
    // Xbox moves above Mod and Peligroso: whoever has it would be out of reach of those who
    // moderate, so the panel stops granting it (nor removes it).
    expect(
      (
        await other.asAna('PATCH', `/api/v1/guilds/${other.server.id}/roles`, {
          items: [
            { id: other.mod.id, position: 4 },
            { id: other.dangerous.id, position: 3 },
            { id: other.xbox.id, position: 5 },
          ],
        })
      ).status,
    ).toBe(204);
    const attempt = await press(other, other.asEva, panel.messageId, other.xbox.id);
    expect(codeOf(attempt)).toBe(ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE);
    expect(reasonOf(attempt)).toBe('above_moderation');
    expect(await other.rolesOf(other.eva.id)).toContain(other.xbox.id);
    // And the message says so: disabled, with its reason.
    const messages = (
      await other.asEva('GET', `/api/v1/channels/${other.general}/messages?limit=20`)
    ).body as {
      id: string;
      rolePanel?: { options: { available: boolean; reason?: string | null }[] } | null;
    }[];
    const option = messages.find((x) => x.id === panel.messageId)?.rolePanel?.options[0];
    expect(option?.available).toBe(false);
    expect(option?.reason).toBe('above_moderation');
  }, 60_000);

  it('a role that only moderates in one channel also sets a ceiling', async () => {
    const other = await setUp();
    // PS can move people in a channel: it moderates, so Xbox (above) no longer fits.
    expect(
      (
        await other.asAna('PUT', `/api/v1/channels/${other.general}/permissions/${other.ps.id}`, {
          targetType: 'role',
          allow: Permission.MOVE_MEMBERS.toString(),
          deny: '0',
        })
      ).status,
    ).toBe(204);
    const xbox = await publish(other, other.asLuis, { options: [{ roleId: other.xbox.id }] });
    expect(codeOf(xbox)).toBe(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL);
    expect(reasonOf(xbox)).toBe('above_moderation');
    // PC sits below all of them: yes.
    expect(
      (await publish(other, other.asLuis, { options: [{ roleId: other.pc.id }] })).status,
    ).toBe(201);
  }, 60_000);

  it('the (GDPR) export includes the panels you published or edited', async () => {
    const other = await setUp();
    const panel = (
      await publish(other, other.asAna, {
        title: 'Exportado',
        description: 'Texto **de Ana**',
        options: [{ roleId: other.pc.id }],
      })
    ).body as Panel;
    // Luis edits it: he becomes responsible for it.
    expect(
      (
        await other.asLuis(
          'PATCH',
          `/api/v1/guilds/${other.server.id}/role-panels/${panel.messageId}`,
          {
            title: 'Exportado y editado',
            description: 'Texto **de Ana**',
            options: [{ roleId: other.ps.id }],
          },
        )
      ).status,
    ).toBe(200);

    interface Exported {
      readonly messageId: string;
      readonly serverId: string;
      readonly title: string;
      readonly description: string;
      readonly publishedByYou: boolean;
      readonly lastEditedByYou: boolean;
    }
    const exportOf = async (as: Setup['asAna']) =>
      ((await as('GET', '/api/v1/users/@me/export')).body as { rolePanels: Exported[] }).rolePanels;

    const ofAna = await exportOf(other.asAna);
    expect(ofAna).toEqual([
      expect.objectContaining({
        messageId: panel.messageId,
        serverId: other.server.id,
        title: 'Exportado y editado',
        description: 'Texto **de Ana**',
        publishedByYou: true,
        lastEditedByYou: false,
      }),
    ]);
    expect(await exportOf(other.asLuis)).toEqual([
      expect.objectContaining({
        messageId: panel.messageId,
        publishedByYou: false,
        lastEditedByYou: true,
      }),
    ]);
    // Whoever only presses it, nothing.
    await press(other, other.asEva, panel.messageId, other.ps.id);
    expect(await exportOf(other.asEva)).toEqual([]);
  }, 60_000);

  it('a panel message is not edited nor pinned like a text one', async () => {
    const panel = (await publish(m, m.asAna, { options: [{ roleId: m.pc.id }] })).body as Panel;
    const edit = await m.asAna(
      'PATCH',
      `/api/v1/channels/${m.general}/messages/${panel.messageId}`,
      { content: 'otra cosa' },
    );
    expect(edit.status).toBeGreaterThanOrEqual(400);
    const pin = await m.asAna('PUT', `/api/v1/channels/${m.general}/pins/${panel.messageId}`);
    expect(pin.status).toBeGreaterThanOrEqual(400);
  }, 30_000);
});
