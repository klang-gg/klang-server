import { compat } from './utils/bots.js';
import { developer, installBot } from './utils/commands.js';
import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser } from './utils/users.js';

/**
 * A reported bot message made only of components (Klang 0.0.27, U3; docs/02, "Componentes de
 * mensajes"): a v2 message has no `content`, so the report keeps its components and the staff
 * panel shows what it said (the text displays, as Markdown) and what else it showed (a button's
 * label), instead of "(deleted or empty)".
 */
test('the staff panel shows what a reported v2 message said', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const owner = await developer(ctx, 'Dueña');
  const guild = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: owner.cookie },
      data: { name: 'Componentes' },
    })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = guild.channels.find((channel) => channel.type === 'text')?.id ?? '';
  const bot = await installBot(ctx, owner, guild.id, 'Avisos');

  const sent = await ctx.post(`${API}/api/v10/channels/${compat(general)}/messages`, {
    headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
    data: {
      flags: 1 << 15,
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: '**Gana un premio** aquí mismo' },
            {
              type: 1,
              components: [{ type: 2, style: 1, label: 'Reclamar premio', custom_id: 'claim' }],
            },
          ],
        },
      ],
    },
  });
  expect(sent.ok()).toBe(true);
  const message = (await sent.json()) as { id: string };
  const messageId = sql(
    `SELECT id FROM messages WHERE channel_id = ${general} ORDER BY id DESC LIMIT 1`,
  );
  expect(compat(messageId)).toBe(message.id);

  const reporterCtx = await apiRequest.newContext();
  const reporter = await createUser(reporterCtx, 'Reportadora');
  const invite = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: { ...ORIGIN, cookie: owner.cookie },
      data: {},
    })
  ).json()) as { code: string };
  await reporterCtx.post(`${API}/api/v1/invites/${invite.code}`, {
    headers: { ...ORIGIN, cookie: reporter.cookie },
  });
  const reported = await reporterCtx.post(`${API}/api/v1/reports`, {
    headers: { ...ORIGIN, cookie: reporter.cookie },
    data: { targetType: 'message', messageId, reason: 'spam' },
  });
  expect(reported.ok()).toBe(true);
  const reportId = sql(
    `SELECT id FROM reports WHERE message_id = ${messageId} ORDER BY id DESC LIMIT 1`,
  );

  const moderator = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, moderator);
  await panel.goto(`${ADMIN_PANEL}/reports/${reportId}`);

  const evidence = panel.locator('li').filter({ hasText: 'Botones, menús y texto del bot' });
  await expect(evidence).toBeVisible();
  // The text display as it reads (Markdown), and the button's label underneath.
  await expect(evidence.getByText('Gana un premio', { exact: true })).toBeVisible();
  await expect(evidence.getByText('Reclamar premio')).toBeVisible();
  await expect(evidence.getByText('(borrado o vacío)')).toHaveCount(0);

  await reporterCtx.dispose();
  await ctx.dispose();
});
