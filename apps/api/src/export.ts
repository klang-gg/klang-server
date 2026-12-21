/**
 * Exporting a user's data (GDPR, phase 9; docs/02, GDPR).
 *
 * It goes out **streamed**: a generator that writes the JSON as it reads, in batches by
 * cursor, so neither the API nor Postgres ever holds more than one batch in memory, whether
 * the user has ten messages or a million. Every query carries `LIMIT` and goes through
 * the indexes of migration 0012 (or the ones already there).
 *
 * Files don't go inside: they go as URLs, which is how they're served (docs/01).
 *
 * The JSON's keys and fixed values (`format`, `profile`, `type`…) are the file's format, in
 * English like all technical data (version 2 since Klang 0.0.20; version 1 had them in
 * Spanish). What's read, the explanation, goes in the account's language (or its request's),
 * and otherwise in English.
 */
import { and, asc, desc, eq, gt, inArray, or, schema, sql } from '@klang/db';
import {
  RECENT_GAMES_STORED,
  MAX_FAVORITE_GIFS,
  MAX_SAVED_MESSAGES,
  MAX_PERSONAL_DASHBOARDS,
  MAX_INSTALLED_THEMES,
  STAT_SERIES,
  accountLanguage,
  readNotificationLevel,
  type Language,
} from '@klang/shared';

/** Own themes: Pro's cap, with margin in case one sneaked in when created at the same time. */
const MAX_OWN_THEMES_EXPORTED = 100;

/** Personal dashboards: the per-server cap times the hundred servers that fit. */
const MAX_DASHBOARDS_EXPORTED = MAX_PERSONAL_DASHBOARDS * 100;

/** Each stats series' name, in the file (`SERIE` from @klang/shared). */
const SERIES_NAME = new Map<number, string>(
  Object.entries(STAT_SERIES).map(([name, number]) => [number, name]),
);

import { applicationsForExport } from './applications.js';
import { billingCustomerForExport, subscriptionsForExport } from './billing.js';
import { betaRequestsForExport } from './bot-beta-requests.js';
import { db } from './db.js';
import { visibleReason, visibleReasonCode } from './decisions.js';
import { createdAtOf } from './serializers.js';
import { publicUrlFor } from './storage.js';
import { webhooksCreatedBy } from './webhooks.js';

/** Rows per query. Enough for the trip to pay off; few enough for memory. */
const BATCH = 500;

const EXPLANATION: Record<Language, string> = {
  es:
    'Copia de los datos que Klang guarda sobre tu cuenta, generada a petición tuya. ' +
    'Los ids son snowflakes: de cada uno sale la fecha en que se creó. Los ficheros que ' +
    'subiste van por URL. Lo que otras personas escribieron no se incluye: es suyo.',
  en:
    'A copy of the data Klang keeps about your account, generated at your request. ' +
    'IDs are snowflakes: each one contains the date it was created. The files you ' +
    'uploaded are included as URLs. What other people wrote isn’t included: it’s theirs.',
  'pt-BR':
    'Uma cópia dos dados que o Klang guarda sobre a sua conta, gerada a seu pedido. ' +
    'Os IDs são snowflakes: de cada um sai a data em que foi criado. Os arquivos que ' +
    'você enviou vão por URL. O que outras pessoas escreveram não está incluído: é delas.',
  fr:
    'Une copie des données que Klang conserve sur votre compte, générée à votre demande. ' +
    'Les identifiants sont des snowflakes : chacun contient sa date de création. Les ' +
    'fichiers que vous avez envoyés figurent sous forme d’URL. Ce que d’autres personnes ' +
    'ont écrit n’est pas inclus : cela leur appartient.',
  de:
    'Eine Kopie der Daten, die Klang über dein Konto speichert, auf deinen Wunsch erstellt. ' +
    'Die IDs sind Snowflakes: Aus jeder geht hervor, wann sie erstellt wurde. Deine ' +
    'hochgeladenen Dateien sind als URL enthalten. Was andere geschrieben haben, ist nicht ' +
    'dabei: Das gehört ihnen.',
  it:
    'Una copia dei dati che Klang conserva sul tuo account, generata su tua richiesta. ' +
    'Gli ID sono snowflake: da ognuno si ricava la data in cui è stato creato. I file che ' +
    'hai caricato sono inclusi come URL. Ciò che hanno scritto altre persone non è incluso: ' +
    'è loro.',
  ru:
    'Копия данных, которые Klang хранит о вашем аккаунте, созданная по вашему запросу. ' +
    'Идентификаторы — это snowflake: из каждого можно узнать дату создания. Загруженные ' +
    'вами файлы указаны ссылками. То, что написали другие люди, не включено: это их данные.',
  ja:
    'Klang があなたのアカウントについて保存しているデータのコピーです。あなたの依頼で作成されました。' +
    'ID は snowflake で、それぞれから作成日時がわかります。アップロードしたファイルは URL で含まれます。' +
    'ほかの人が書いたものは含まれません。その人のものだからです。',
  tr:
    'Klang’in hesabın hakkında sakladığı verilerin, isteğin üzerine oluşturulan bir kopyası. ' +
    'Kimlikler snowflake’tir: her birinden oluşturulduğu tarih çıkar. Yüklediğin dosyalar ' +
    'URL olarak yer alır. Başkalarının yazdıkları dahil değildir: onlar onlarındır.',
  pl:
    'Kopia danych, które Klang przechowuje o Twoim koncie, utworzona na Twoją prośbę. ' +
    'Identyfikatory to snowflake: z każdego wynika data utworzenia. Przesłane przez Ciebie ' +
    'pliki są podane jako adresy URL. To, co napisali inni, nie jest dołączone: należy do nich.',
};

/** JSON with bigints as text, like across the whole API (docs/02). */
function json(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/**
 * Walks a table by cursor and yields batches. `page` receives the last cursor (or `null`
 * the first time) and returns the following rows, ordered by it.
 */
async function* inBatches<T>(
  page: (after: T | null) => Promise<T[]>,
): AsyncGenerator<T[], void, undefined> {
  let last: T | null = null;
  for (;;) {
    const rows = await page(last);
    if (rows.length > 0) yield rows;
    if (rows.length < BATCH) return;
    last = rows.at(-1) ?? null;
  }
}

/** Writes `"key":[...]` with the elements arriving in batches. */
async function* list<T>(
  key: string,
  batches: AsyncGenerator<T[], void, undefined>,
  convert: (row: T) => unknown,
): AsyncGenerator<string, void, undefined> {
  yield `,${json(key)}:[`;
  let first = true;
  for await (const batch of batches) {
    const chunks: string[] = [];
    for (const row of batch) {
      chunks.push((first ? '' : ',') + json(await convert(row)));
      first = false;
    }
    yield chunks.join('');
  }
  yield ']';
}

/**
 * The whole JSON, in chunks. The caller sends it as is through the response.
 * Returns nothing if the user doesn't exist (it was already checked before calling).
 */
export async function* exportUserData(
  userId: bigint,
  acceptLanguage: string | null,
): AsyncGenerator<string, void, undefined> {
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) return;

  const [settings] = await db
    .select()
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);

  yield '{';
  yield `"format":"klang-export","version":2,"generatedAt":${json(new Date())}`;
  yield `,"explanation":${json(EXPLANATION[accountLanguage(settings?.locale, acceptLanguage)])}`;

  yield `,"profile":${json({
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    // An anonymous account's placeholder email isn't data of theirs.
    email: user.isAnonymous ? null : user.email,
    emailVerified: user.emailVerified,
    anonymousAccount: user.isAnonymous,
    avatarUrl: user.avatarUrl,
    bannerUrl: user.bannerUrl,
    accentColor: user.accentColor,
    bio: user.bio,
    // Klang 0.0.28 (docs/02, "Exportar y borrar").
    pronouns: user.pronouns,
    profileColors: user.profileColors,
    profileLinks: user.profileLinks,
    customStatus:
      user.customStatusText === null && user.customStatusEmoji === null
        ? null
        : {
            text: user.customStatusText,
            emoji: user.customStatusEmoji,
            expiresAt: user.customStatusExpiresAt,
          },
    chosenStatus: user.status,
    twoFactorEnabled: user.twoFactorEnabled,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  })}`;

  yield `,"settings":${json(settings ? { ...settings, userId: undefined } : null)}`;

  // The open sessions: where and with what they signed in. Few per user.
  const sessions = await db
    .select({
      createdAt: schema.sessions.createdAt,
      expiresAt: schema.sessions.expiresAt,
      ip: schema.sessions.ipAddress,
      userAgent: schema.sessions.userAgent,
    })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId))
    .orderBy(asc(schema.sessions.id))
    .limit(BATCH);
  yield `,"sessions":${json(sessions)}`;

  // The phones that get notifications (docs/02, `push_devices`), one per session. Without the
  // token: it says nothing to whoever reads it, and would let whoever has the keys send to it.
  const pushDevices = await db
    .select({
      id: schema.pushDevices.id,
      platform: schema.pushDevices.platform,
      locale: schema.pushDevices.locale,
      lastUsedAt: schema.pushDevices.lastUsedAt,
    })
    .from(schema.pushDevices)
    .where(eq(schema.pushDevices.userId, userId))
    .orderBy(asc(schema.pushDevices.id))
    .limit(BATCH);
  yield `,"pushDevices":${json(
    pushDevices.map(({ id, ...device }) => ({
      ...device,
      registeredAt: createdAtOf(id),
    })),
  )}`;

  yield* list(
    'relationships',
    inBatches((after: { targetId: bigint } | null) =>
      db
        .select({
          targetId: schema.relationships.targetId,
          type: schema.relationships.type,
          since: schema.relationships.createdAt,
          username: schema.users.username,
          displayName: schema.users.displayName,
        })
        .from(schema.relationships)
        .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
        .where(
          and(
            eq(schema.relationships.userId, userId),
            after === null ? undefined : gt(schema.relationships.targetId, after.targetId),
          ),
        )
        .orderBy(asc(schema.relationships.targetId))
        .limit(BATCH),
    ),
    (row) => ({
      user: { id: row.targetId, username: row.username, displayName: row.displayName },
      type: row.type,
      since: row.since,
    }),
  );

  // Where they are: servers, groups and DMs, with their nickname and roles.
  yield* list(
    'memberships',
    inBatches((after: { guildId: bigint } | null) =>
      db
        .select({
          guildId: schema.guildMembers.guildId,
          type: schema.guilds.type,
          name: schema.guilds.name,
          ownerId: schema.guilds.ownerId,
          nickname: schema.guildMembers.nickname,
          avatarUrl: schema.guildMembers.avatarUrl,
          bannerUrl: schema.guildMembers.bannerUrl,
          bio: schema.guildMembers.bio,
          since: schema.guildMembers.joinedAt,
          closedAt: schema.guildMembers.closedAt,
          mutedUntil: schema.guildMembers.mutedUntil,
          pinnedAt: schema.guildMembers.pinnedAt,
          notificationLevel: schema.guildMembers.notificationLevel,
          allowDms: schema.guildMembers.allowDms,
          requestSince: schema.guildMembers.requestSince,
        })
        .from(schema.guildMembers)
        .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
        .where(
          and(
            eq(schema.guildMembers.userId, userId),
            after === null ? undefined : gt(schema.guildMembers.guildId, after.guildId),
          ),
        )
        .orderBy(asc(schema.guildMembers.guildId))
        .limit(BATCH),
    ),
    async (row) => {
      const memberRoles =
        row.type === 'server'
          ? await db
              .select({ name: schema.roles.name })
              .from(schema.memberRoles)
              .innerJoin(schema.roles, eq(schema.roles.id, schema.memberRoles.roleId))
              .where(
                and(
                  eq(schema.memberRoles.guildId, row.guildId),
                  eq(schema.memberRoles.userId, userId),
                ),
              )
              .limit(250)
          : [];
      return {
        id: row.guildId,
        type: row.type === 'server' ? 'server' : row.type === 'group' ? 'group' : 'dm',
        name: row.name,
        isOwner: row.ownerId === userId,
        nickname: row.nickname,
        // Their profile in that server (P3, 0.0.28): the URLs of their own images and their bio.
        avatarUrl: row.avatarUrl,
        bannerUrl: row.bannerUrl,
        bio: row.bio,
        since: row.since,
        roles: memberRoles.map((r) => r.name),
        // Whether they have the DM closed in their list (docs/02, closing a DM). In English, like the new bits.
        closedAt: row.closedAt,
        // Until when they have it muted (docs/02, muting); 9999-12-31, endless.
        mutedUntil: row.mutedUntil,
        // Since when they have it pinned at the top of their list (docs/02, pinned conversations).
        pinnedAt: row.pinnedAt,
        // Their notification level, only in a server (docs/02, notification level; 0.0.24).
        notificationLevel:
          row.type === 'server' ? readNotificationLevel(row.notificationLevel) : null,
        // Klang 0.0.28: whether they allow DMs from its members, only in a server (R3), and since
        // when a DM is in their message requests, only in a DM (R2; docs/02).
        allowDms: row.type === 'server' ? row.allowDms : null,
        requestSince: row.type === 'dm' ? row.requestSince : null,
      };
    },
  );

  // Their messages, also the deleted ones not yet purged. The channel's name is looked up
  // once per batch, not once per message.
  const channelNames = new Map<bigint, string | null>();
  yield* list(
    'messages',
    inBatches(async (after: { id: bigint } | null) => {
      const rows = await db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.authorId, userId),
            after === null ? undefined : gt(schema.messages.id, after.id),
          ),
        )
        .orderBy(asc(schema.messages.authorId), asc(schema.messages.id))
        .limit(BATCH);
      const newIds = [...new Set(rows.map((f) => f.channelId))].filter(
        (id) => !channelNames.has(id),
      );
      if (newIds.length > 0) {
        const names = await db
          .select({ id: schema.channels.id, name: schema.channels.name })
          .from(schema.channels)
          .where(inArray(schema.channels.id, newIds))
          .limit(newIds.length);
        for (const id of newIds) channelNames.set(id, names.find((n) => n.id === id)?.name ?? null);
      }
      return rows;
    }),
    (m) => ({
      id: m.id,
      conversation: m.guildId,
      channel: { id: m.channelId, name: channelNames.get(m.channelId) ?? null },
      type: m.type,
      // A deleted one says nothing, as the API serves it (messages.ts): a tombstone from before
      // 0.0.22 kept its text in the row, and the export used to ship it (docs/09, the second
      // 0.0.22 review).
      content: m.deletedAt === null ? m.content : '',
      replyTo: m.replyToId,
      editedAt: m.editedAt,
      deletedAt: m.deletedAt,
      // The sticker it carried (docs/02, server stickers). In English, like the new bits.
      stickerId: m.deletedAt === null ? m.stickerId : null,
    }),
  );

  yield* list(
    'reactions',
    inBatches((after: { messageId: bigint; emoji: string } | null) =>
      db
        .select({
          messageId: schema.reactions.messageId,
          emoji: schema.reactions.emoji,
          addedAt: schema.reactions.createdAt,
        })
        .from(schema.reactions)
        .where(
          and(
            eq(schema.reactions.userId, userId),
            // The cursor is (message, emoji): the same message can have several of theirs.
            after === null
              ? undefined
              : or(
                  gt(schema.reactions.messageId, after.messageId),
                  and(
                    eq(schema.reactions.messageId, after.messageId),
                    gt(schema.reactions.emoji, after.emoji),
                  ),
                ),
          ),
        )
        .orderBy(asc(schema.reactions.messageId), asc(schema.reactions.emoji))
        .limit(BATCH),
    ),
    (r) => r,
  );

  // Their poll votes (docs/02, polls). In English, like the export's new bits: it's
  // technical data.
  yield* list(
    'pollVotes',
    inBatches((after: { messageId: bigint; answerId: number } | null) =>
      db
        .select({
          messageId: schema.pollVotes.messageId,
          answerId: schema.pollVotes.answerId,
          votedAt: schema.pollVotes.createdAt,
        })
        .from(schema.pollVotes)
        .where(
          and(
            // By `poll_votes_user_id_idx (user_id, message_id)`.
            eq(schema.pollVotes.userId, userId),
            after === null
              ? undefined
              : or(
                  gt(schema.pollVotes.messageId, after.messageId),
                  and(
                    eq(schema.pollVotes.messageId, after.messageId),
                    gt(schema.pollVotes.answerId, after.answerId),
                  ),
                ),
          ),
        )
        .orderBy(asc(schema.pollVotes.messageId), asc(schema.pollVotes.answerId))
        .limit(BATCH),
    ),
    (v) => v,
  );

  // The role panels they published or are responsible for (whoever edited it last;
  // docs/02, role panels): their title and description are their text. In English,
  // like the votes. By cursor over the message: the ones they published come from their
  // `role_panel` messages (`messages_author_id_id_idx`), and the ones they're responsible
  // for, from `role_panels_managed_by_idx`.
  const authorship = new Map<bigint, bigint | null>();
  yield* list(
    'rolePanels',
    inBatches(async (after: { messageId: bigint } | null) => {
      const rp = schema.rolePanels;
      const m = schema.messages;
      const rows = await db
        .select()
        .from(rp)
        .where(
          and(
            or(
              eq(rp.managedBy, userId),
              inArray(
                rp.messageId,
                db
                  .select({ id: m.id })
                  .from(m)
                  .where(and(eq(m.authorId, userId), eq(m.type, 'role_panel'))),
              ),
            ),
            after === null ? undefined : gt(rp.messageId, after.messageId),
          ),
        )
        .orderBy(asc(rp.messageId))
        .limit(BATCH);
      // Who published it, one query per batch (by the PK of `messages`).
      const ids = rows.map((f) => f.messageId);
      if (ids.length > 0) {
        const messages = await db
          .select({ id: m.id, authorId: m.authorId })
          .from(m)
          .where(inArray(m.id, ids))
          .limit(ids.length);
        for (const message of messages) authorship.set(message.id, message.authorId);
      }
      return rows;
    }),
    (p) => ({
      messageId: p.messageId,
      serverId: p.guildId,
      channelId: p.channelId,
      title: p.title,
      description: p.description,
      mode: p.mode,
      publishedByYou: authorship.get(p.messageId) === userId,
      lastEditedByYou: p.managedBy === userId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    }),
  );

  // The ticket panels they published or are responsible for (docs/02, tickets), like the
  // role ones: by `ticket_panels_managed_by_idx` and by their `ticket_panel` messages.
  const ticketAuthorship = new Map<bigint, bigint | null>();
  yield* list(
    'ticketPanels',
    inBatches(async (after: { messageId: bigint } | null) => {
      const tp = schema.ticketPanels;
      const m = schema.messages;
      const rows = await db
        .select()
        .from(tp)
        .where(
          and(
            or(
              eq(tp.managedBy, userId),
              inArray(
                tp.messageId,
                db
                  .select({ id: m.id })
                  .from(m)
                  .where(and(eq(m.authorId, userId), eq(m.type, 'ticket_panel'))),
              ),
            ),
            after === null ? undefined : gt(tp.messageId, after.messageId),
          ),
        )
        .orderBy(asc(tp.messageId))
        .limit(BATCH);
      const ids = rows.map((f) => f.messageId);
      if (ids.length > 0) {
        const messages = await db
          .select({ id: m.id, authorId: m.authorId })
          .from(m)
          .where(inArray(m.id, ids))
          .limit(ids.length);
        for (const message of messages) ticketAuthorship.set(message.id, message.authorId);
      }
      return rows;
    }),
    (p) => ({
      messageId: p.messageId,
      serverId: p.guildId,
      channelId: p.channelId,
      title: p.title,
      description: p.description,
      options: p.options,
      publishedByYou: ticketAuthorship.get(p.messageId) === userId,
      lastEditedByYou: p.managedBy === userId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    }),
  );

  // The tickets they opened, with their answers (their text), by `tickets_opened_by_idx`.
  // The messages of their channels come out with the other messages.
  yield* list(
    'tickets',
    inBatches((after: { id: bigint } | null) =>
      db
        .select()
        .from(schema.tickets)
        .where(
          and(
            eq(schema.tickets.openedBy, userId),
            after === null ? undefined : gt(schema.tickets.id, after.id),
          ),
        )
        .orderBy(asc(schema.tickets.id))
        .limit(BATCH),
    ),
    (t) => ({
      id: t.id,
      serverId: t.guildId,
      channelId: t.channelId,
      number: t.number,
      type: t.label,
      status: t.status,
      answers: t.answers,
      createdAt: t.createdAt,
      closedAt: t.closedAt,
    }),
  );

  yield* list(
    'attachments',
    inBatches((after: { id: bigint } | null) =>
      db
        .select()
        .from(schema.attachments)
        .where(
          and(
            eq(schema.attachments.uploaderId, userId),
            after === null ? undefined : gt(schema.attachments.id, after.id),
          ),
        )
        .orderBy(asc(schema.attachments.uploaderId), asc(schema.attachments.id))
        .limit(BATCH),
    ),
    (a) => ({
      id: a.id,
      message: a.messageId,
      name: a.filename,
      type: a.contentType,
      bytes: a.sizeBytes,
      url: publicUrlFor(a.r2Key),
      uploadedAt: a.createdAt,
    }),
  );

  yield* list(
    'reportsMade',
    inBatches((after: { id: bigint } | null) =>
      db
        .select({
          id: schema.reports.id,
          what: schema.reports.targetType,
          reason: schema.reports.reason,
          comment: schema.reports.comment,
          status: schema.reports.status,
          resolvedAt: schema.reports.resolvedAt,
          createdAt: schema.reports.createdAt,
        })
        .from(schema.reports)
        .where(
          and(
            eq(schema.reports.reporterId, userId),
            after === null ? undefined : gt(schema.reports.id, after.id),
          ),
        )
        .orderBy(asc(schema.reports.id))
        .limit(BATCH),
    ),
    (r) => r,
  );

  yield* list(
    'sanctions',
    inBatches((after: { id: bigint } | null) =>
      db
        .select({
          id: schema.platformSanctions.id,
          type: schema.platformSanctions.type,
          reason: schema.platformSanctions.reason,
          until: schema.platformSanctions.expiresAt,
          liftedAt: schema.platformSanctions.revokedAt,
          acknowledgedAt: schema.platformSanctions.acknowledgedAt,
          addedAt: schema.platformSanctions.createdAt,
          // From 0.0.22 (docs/02, the decision): the code, the treatment, the limits and the
          // notice they received. Never the internal notes nor the authority's (docs/02, GDPR);
          // in a restricted case, neither the code nor the note, as in the notice (docs/18).
          reasonCode: schema.platformSanctions.reasonCode,
          treatment: schema.platformSanctions.treatment,
          limits: schema.platformSanctions.limits,
          notice: schema.platformSanctions.notice,
        })
        .from(schema.platformSanctions)
        .where(
          and(
            eq(schema.platformSanctions.userId, userId),
            after === null ? undefined : gt(schema.platformSanctions.id, after.id),
          ),
        )
        .orderBy(asc(schema.platformSanctions.id))
        .limit(BATCH),
    ),
    (s) => ({ ...s, reason: visibleReason(s), reasonCode: visibleReasonCode(s) }),
  );

  yield* list(
    'notifications',
    inBatches((after: { id: bigint } | null) =>
      db
        .select({
          id: schema.notifications.id,
          type: schema.notifications.type,
          from: schema.notifications.actorId,
          conversation: schema.notifications.guildId,
          channel: schema.notifications.channelId,
          message: schema.notifications.messageId,
          data: schema.notifications.data,
          readAt: schema.notifications.readAt,
        })
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, userId),
            after === null ? undefined : gt(schema.notifications.id, after.id),
          ),
        )
        .orderBy(asc(schema.notifications.userId), asc(schema.notifications.id))
        .limit(BATCH),
    ),
    (n) => n,
  );

  // The ones they added in Settings › Games (a hundred at most).
  yield* list(
    'games',
    inBatches((after: { id: bigint } | null) =>
      db
        .select({
          id: schema.userGames.id,
          name: schema.userGames.name,
          executable: schema.userGames.executable,
          fromCatalog: schema.userGames.gameId,
          addedAt: schema.userGames.createdAt,
        })
        .from(schema.userGames)
        .where(
          and(
            eq(schema.userGames.userId, userId),
            after === null ? undefined : gt(schema.userGames.id, after.id),
          ),
        )
        .orderBy(asc(schema.userGames.id))
        .limit(BATCH),
    ),
    (j) => j,
  );
  // What they've played: what and when, never how long (20 rows at most, by its index).
  const recentGames = await db
    .select({
      name: schema.userRecentGames.name,
      fromCatalog: schema.userRecentGames.gameId,
      lastPlayedAt: schema.userRecentGames.lastPlayedAt,
    })
    .from(schema.userRecentGames)
    .where(eq(schema.userRecentGames.userId, userId))
    .orderBy(desc(schema.userRecentGames.lastPlayedAt))
    .limit(RECENT_GAMES_STORED);
  yield `,"recentGames":${json(recentGames)}`;

  // Their part in the servers' stats (docs/02, stats): by server, series, day and
  // channel (or game), by cursor and by the partial per-user index.
  const sd = schema.statsDaily;
  yield* list(
    'stats',
    inBatches(
      (
        after: {
          guildId: bigint;
          day: string;
          series: number;
          targetId: bigint;
          value: number;
        } | null,
      ) =>
        db
          .select({
            guildId: sd.guildId,
            day: sd.day,
            series: sd.series,
            targetId: sd.targetId,
            value: sd.value,
          })
          .from(sd)
          .where(
            and(
              eq(sd.userId, userId),
              // Raw SQL justified: Drizzle doesn't compare tuples, and the cursor is the whole
              // key (server, day, series, channel) so no rows are skipped or repeated.
              after === null
                ? undefined
                : sql`(${sd.guildId}, ${sd.day}, ${sd.series}, ${sd.targetId}) > (${after.guildId}, ${after.day}, ${after.series}, ${after.targetId})`,
            ),
          )
          .orderBy(asc(sd.guildId), asc(sd.day), asc(sd.series), asc(sd.targetId))
          .limit(BATCH),
    ),
    (row) => ({
      server: row.guildId,
      day: row.day,
      series: SERIES_NAME.get(row.series) ?? row.series,
      channelOrGame: row.targetId === 0n ? null : row.targetId,
      value: row.value,
    }),
  );
  // Their personal dashboards (shared ones belong to the server), with their per-server cap.
  const dashboards = await db
    .select({
      server: schema.statsDashboards.guildId,
      name: schema.statsDashboards.name,
      widgets: schema.statsDashboards.widgets,
      range: schema.statsDashboards.range,
      createdAt: schema.statsDashboards.createdAt,
      editedAt: schema.statsDashboards.updatedAt,
    })
    .from(schema.statsDashboards)
    .where(eq(schema.statsDashboards.ownerId, userId))
    .orderBy(asc(schema.statsDashboards.guildId), asc(schema.statsDashboards.position))
    .limit(MAX_DASHBOARDS_EXPORTED);
  yield `,"statsDashboards":${json(dashboards)}`;
  // The saved GIFs: 500 at most, in one go (index `(user_id, created_at)`).
  const savedGifs = await db
    .select({
      id: schema.gifFavorites.gifId,
      title: schema.gifFavorites.title,
      url: schema.gifFavorites.url,
      savedAt: schema.gifFavorites.createdAt,
    })
    .from(schema.gifFavorites)
    .where(eq(schema.gifFavorites.userId, userId))
    .orderBy(desc(schema.gifFavorites.createdAt))
    .limit(MAX_FAVORITE_GIFS);
  yield `,"favoriteGifs":${json(savedGifs)}`;
  // The saved messages (docs/02, `saved_messages`): which and when, not their content (it
  // belongs to whoever wrote them). 500 at most, in one go (index `(user_id, id DESC)`). In
  // English, like the export's new bits: it's technical data.
  const savedMessages = await db
    .select({
      id: schema.savedMessages.id,
      messageId: schema.savedMessages.messageId,
      channelId: schema.savedMessages.channelId,
    })
    .from(schema.savedMessages)
    .where(eq(schema.savedMessages.userId, userId))
    .orderBy(desc(schema.savedMessages.id))
    .limit(MAX_SAVED_MESSAGES);
  yield `,"savedMessages":${json(
    savedMessages.map((row) => ({
      messageId: row.messageId,
      channelId: row.channelId,
      savedAt: createdAtOf(row.id),
    })),
  )}`;

  // The personal notes they wrote about other users (docs/02, `user_notes`): they have no
  // cap, so by cursor over the PK (`owner_id`, `target_id`). In English, like the export's
  // new bits: it's technical data.
  yield* list(
    'notes',
    inBatches((after: { userId: bigint } | null) =>
      db
        .select({
          userId: schema.userNotes.targetId,
          note: schema.userNotes.note,
          updatedAt: schema.userNotes.updatedAt,
        })
        .from(schema.userNotes)
        .where(
          and(
            eq(schema.userNotes.ownerId, userId),
            after === null ? undefined : gt(schema.userNotes.targetId, after.userId),
          ),
        )
        .orderBy(asc(schema.userNotes.ownerId), asc(schema.userNotes.targetId))
        .limit(BATCH),
    ),
    (n) => n,
  );

  // Their themes (the data as is, which is theirs) and the ones they installed (only which:
  // those ones' data belongs to whoever made them). Capped, by their indexes.
  const themes = await db
    .select({
      id: schema.themes.id,
      name: schema.themes.name,
      data: schema.themes.data,
      publishedAt: schema.themes.publishedAt,
      createdAt: schema.themes.createdAt,
      editedAt: schema.themes.updatedAt,
    })
    .from(schema.themes)
    .where(eq(schema.themes.ownerId, userId))
    .orderBy(desc(schema.themes.id))
    .limit(MAX_OWN_THEMES_EXPORTED);
  yield `,"themes":${json(themes)}`;
  const installedThemes = await db
    .select({ id: schema.themeInstalls.themeId, installedAt: schema.themeInstalls.installedAt })
    .from(schema.themeInstalls)
    .where(eq(schema.themeInstalls.userId, userId))
    .limit(MAX_INSTALLED_THEMES);
  yield `,"installedThemes":${json(installedThemes)}`;

  // Whether their app was seen modified (docs/02, modified clients): the signals of
  // the last time, the first and the last, or null. One row at most, by the PK. In English.
  const [modifiedClient] = await db
    .select({
      signals: schema.modifiedClients.signals,
      firstSeenAt: schema.modifiedClients.firstSeenAt,
      lastSeenAt: schema.modifiedClients.lastSeenAt,
    })
    .from(schema.modifiedClients)
    .where(eq(schema.modifiedClients.userId, userId))
    .limit(1);
  yield `,"modifiedClient":${json(modifiedClient ?? null)}`;

  // The signup blocks that came from their sanctions (docs/02, signup_blocks): from which
  // IPs and devices accounts couldn't be created, and until when. A few: their IPs and
  // devices, which are deleted a week after expiring. In English, like the new bits.
  const signupBlocks = await db
    .select({
      kind: schema.signupBlocks.kind,
      value: schema.signupBlocks.value,
      createdAt: schema.signupBlocks.createdAt,
      expiresAt: schema.signupBlocks.expiresAt,
      liftedAt: schema.signupBlocks.liftedAt,
    })
    .from(schema.signupBlocks)
    .where(eq(schema.signupBlocks.userId, userId))
    .orderBy(asc(schema.signupBlocks.id))
    .limit(BATCH);
  yield `,"signupBlocks":${json(signupBlocks)}`;

  // Whether this account was flagged when it was created, because it came from the IP of someone
  // sanctioned (0.0.26, docs/02, `signup_flags`): when, and when the staff reviewed it. Never which
  // IP, block or sanction: those are someone else's.
  const [signupFlag] = await db
    .select({ createdAt: schema.signupFlags.createdAt, clearedAt: schema.signupFlags.clearedAt })
    .from(schema.signupFlags)
    .where(eq(schema.signupFlags.userId, userId))
    .limit(1);
  yield `,"signupReview":${json(signupFlag ?? null)}`;

  // The incoming webhooks they created (docs/02, incoming webhooks): name, server and
  // channel. Never the token (nor the URL): it's the integration's, and whoever has it publishes.
  const webhooks = await webhooksCreatedBy(userId);
  yield `,"webhooks":${json(
    webhooks.map((webhook) => ({
      id: webhook.id,
      name: webhook.name,
      server: { id: webhook.guildId, name: webhook.guildName },
      channel: { id: webhook.channelId, name: webhook.channelName },
      createdAt: webhook.createdAt,
    })),
  )}`;

  // Their applications and bots, and their place in the bots' beta (0.0.25, docs/02 "Bots y
  // aplicaciones"): name, description, intents, how many servers, the dates, and which developer
  // terms they accepted and when. Never the token (only its hash is stored, and it's the bot's
  // key) nor the staff's note. In English, like the export's new bits.
  const bots = await applicationsForExport(userId);
  yield `,"botDeveloper":${json(bots.developer)},"applications":${json(bots.applications)}`;
  // Their requests to join the bots beta (U15): what they wrote, the link, how it ended, the
  // dates and the reason. Never who from the staff decided.
  yield `,"botBetaRequests":${json(await betaRequestsForExport(userId))}`;

  // Plan, status and dates, without payment data: the provider keeps that (Stripe since 0.0.29;
  // Polar before). And their Stripe customer's id (docs/02, `billing_customers`).
  yield `,"subscriptions":${JSON.stringify(await subscriptionsForExport(userId))}`;
  yield `,"billingCustomer":${JSON.stringify(await billingCustomerForExport(userId))}`;

  yield '}';
}
