/**
 * @klang/bot-api: the layer between Klang and the bots written for Discord's API (Klang 0.0.25;
 * docs/12, 12.1, and docs/03, "El gateway de bots").
 *
 * **Pure**: no network, no database, no environment. It can depend on `@klang/shared` and, only
 * as types, on `discord-api-types` (MIT): every import from it is `import type`, so nothing of
 * it reaches the runtime, and `/api/v10` and `apps/bot-gateway` use the same code. It never
 * imports `apps/`, `@klang/db` nor the server-only parts of `@klang/shared` (eslint stops it), so
 * the web can use it too (the install link's permission bits).
 *
 * What's here (docs/12, 12.8):
 * - `ids`: the ids inside text (mentions, channels, emojis) and in payloads; the offset itself
 *   lives in `@klang/shared` (snowflake.ts);
 * - `permissions`: `toDiscordBits`, `fromDiscordBits`, the `compat_*` columns and the flattened
 *   overwrites;
 * - `types`: channel and message types, and the flags;
 * - `users`, `guilds`, `messages`, `events`: the converters to Discord's shapes;
 * - `components` (0.0.27): a message's components and a modal, in and out;
 * - `schemas`: what comes in through `/api/v10`;
 * - `moderation` (0.0.25) and `management` (0.0.26): moderating a server, and managing its
 *   channels, roles, invites and threads, and reading its audit log;
 * - `commands` (0.0.26): the application commands a bot registers, validated, and back out;
 * - `interactions` (0.0.26): the interaction a bot gets when someone uses a command;
 * - `interaction-responses` (0.0.26): the bot's answer to it (the callback) and back out;
 * - `gateway` and `intents`: the bot gateway's frames, the intents and their filter;
 * - `pins` (0.0.27): a channel's pinned messages, Discord's paginated list;
 * - `expressions` (0.0.27): a server's emojis and stickers, in and out;
 * - `polls` (0.0.27): a bot's poll, who voted and the vote events;
 * - `automod` (0.0.27): AutoMod rules both ways, what doesn't fit, and the events;
 * - `errors`: Klang's errors as Discord's;
 * - `cdn` (0.0.27): the images' hashes and the compatible CDN's paths (also `@klang/bot-api/cdn`,
 *   for its Worker).
 *
 * Its package name doesn't say "discord" (docs/12, 1.4). The two permission functions do,
 * because docs/04 and docs/12 name them that way: they translate to and from Discord's numbers.
 */
export * from './version.js';
export * from './ids.js';
export * from './cdn.js';
export * from './permissions.js';
export * from './types.js';
export * from './users.js';
export * from './guilds.js';
export * from './messages.js';
export * from './components.js';
export * from './events.js';
export * from './intents.js';
export * from './gateway.js';
export * from './schemas.js';
export * from './moderation.js';
export * from './management.js';
export * from './audit-log.js';
export * from './commands.js';
export * from './interactions.js';
export * from './interaction-responses.js';
export * from './pins.js';
export * from './expressions.js';
export * from './polls.js';
export * from './automod.js';
export * from './webhooks.js';
export * from './errors.js';
