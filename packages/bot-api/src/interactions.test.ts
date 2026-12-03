import { CommandOptionType, CommandType, Permission, toCompatId } from '@klang/shared';
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  InteractionContextType,
  InteractionType,
  type APIChatInputApplicationCommandGuildInteraction,
  type APIMessage,
  type APIMessageComponentGuildInteraction,
  type APIModalSubmitGuildInteraction,
  type APIChatInputApplicationCommandDMInteraction,
  type APIUserApplicationCommandGuildInteraction,
} from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import {
  ApiInteractionType,
  toApiComponentInteraction,
  toApiInteraction,
  toApiInteractionChannel,
  toApiModalSubmitInteraction,
  type GuildInteractionSource,
  type DmInteractionSource,
} from './interactions.js';
import { resolvedDiscordBits } from './permissions.js';
import {
  ANA_ID,
  BOB_ID,
  BOT_ID,
  CATEGORY_ID,
  CHANNEL_ID,
  CONTEXT,
  EVERYONE_ID,
  GUILD_ID,
  MOD_ROLE_ID,
  THREAD_ID,
  ana,
  bob,
  everyoneRole,
  idAt,
  member,
  modRole,
  thread,
} from './testing/fixtures.js';

const c = (id: string): string => toCompatId(BigInt(id)).toString();

const INTERACTION_ID = idAt(50);
const COMMAND_ID = idAt(51);
const VIEW_WRITE = Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES;

function guildSource(overrides: Partial<GuildInteractionSource> = {}): GuildInteractionSource {
  return {
    place: 'guild',
    id: INTERACTION_ID,
    applicationId: BOT_ID,
    type: 2,
    token: 'the-token',
    command: { id: COMMAND_ID, type: CommandType.CHAT_INPUT, name: 'dado', guildId: null },
    options: [{ name: 'caras', type: CommandOptionType.INTEGER, value: 6 }],
    targetId: null,
    resolved: {},
    user: ana,
    appPermissions: VIEW_WRITE,
    locale: 'es-ES',
    attachmentSizeLimit: 25 * 1024 * 1024,
    context: CONTEXT,
    channel: {
      id: CHANNEL_ID,
      guildId: GUILD_ID,
      type: 'text',
      name: 'general',
      parentId: CATEGORY_ID,
      topic: 'Hello',
      position: 0,
      lastMessageId: null,
      permissions: VIEW_WRITE | Permission.USE_APPLICATION_COMMANDS,
    },
    member: { ...member(ana, [MOD_ROLE_ID]), permissions: VIEW_WRITE },
    ...overrides,
  };
}

describe('toApiInteraction', () => {
  it('a slash command in a server: Discord’s fields, compatible ids, the member with its permissions', () => {
    const out = toApiInteraction(guildSource()) as APIChatInputApplicationCommandGuildInteraction;
    expect(out.id).toBe(c(INTERACTION_ID));
    expect(out.application_id).toBe(c(BOT_ID));
    expect(out.type).toBe(InteractionType.ApplicationCommand);
    expect(ApiInteractionType.APPLICATION_COMMAND).toBe(InteractionType.ApplicationCommand);
    expect(out.token).toBe('the-token');
    expect(out.version).toBe(1);
    expect(out.guild_id).toBe(c(GUILD_ID));
    expect(out.guild).toEqual({ id: c(GUILD_ID), locale: 'en-US', features: [] });
    expect(out.guild_locale).toBe('en-US');
    expect(out.locale).toBe('es-ES');
    expect(out.context).toBe(InteractionContextType.Guild);
    expect(out.authorizing_integration_owners).toEqual({ '0': c(GUILD_ID) });
    expect(out.entitlements).toEqual([]);
    expect(out.attachment_size_limit).toBe(25 * 1024 * 1024);
    expect(out.app_permissions).toBe(resolvedDiscordBits(VIEW_WRITE).toString());
    expect(out.data).toEqual({
      id: c(COMMAND_ID),
      name: 'dado',
      type: ApplicationCommandType.ChatInput,
      options: [{ name: 'caras', type: ApplicationCommandOptionType.Integer, value: 6 }],
    });
    expect(out.member.user.id).toBe(c(ANA_ID));
    expect(out.member.roles).toEqual([c(MOD_ROLE_ID)]);
    expect(out.member.permissions).toBe(resolvedDiscordBits(VIEW_WRITE).toString());
    expect(out.channel).toMatchObject({
      id: c(CHANNEL_ID),
      type: ChannelType.GuildText,
      guild_id: c(GUILD_ID),
      parent_id: c(CATEGORY_ID),
      name: 'general',
      topic: 'Hello',
    });
    expect(out).toHaveProperty('channel_id', c(CHANNEL_ID));
    expect('user' in out).toBe(false);
    expect('resolved' in out.data).toBe(false);
  });

  it('a server’s own command carries its guild_id in data', () => {
    const out = toApiInteraction(
      guildSource({
        command: { id: COMMAND_ID, type: CommandType.CHAT_INPUT, name: 'dado', guildId: GUILD_ID },
      }),
    ) as APIChatInputApplicationCommandGuildInteraction;
    expect(out.data.guild_id).toBe(c(GUILD_ID));
  });

  it('references go out compatible, @everyone as the guild, and resolved is keyed the same way', () => {
    const out = toApiInteraction(
      guildSource({
        options: [
          {
            name: 'ajustes',
            type: CommandOptionType.SUB_COMMAND,
            options: [
              { name: 'quien', type: CommandOptionType.USER, value: BOB_ID },
              { name: 'rol', type: CommandOptionType.ROLE, value: EVERYONE_ID },
              { name: 'algo', type: CommandOptionType.MENTIONABLE, value: MOD_ROLE_ID },
              { name: 'donde', type: CommandOptionType.CHANNEL, value: THREAD_ID },
            ],
          },
        ],
        resolved: {
          users: [bob],
          members: [{ ...member(bob), permissions: Permission.VIEW_CHANNEL }],
          roles: [everyoneRole, modRole],
          channels: [
            {
              id: THREAD_ID,
              guildId: GUILD_ID,
              type: 'thread',
              name: 'A thread',
              parentId: CHANNEL_ID,
              permissions: Permission.VIEW_CHANNEL,
              thread,
            },
          ],
        },
      }),
    ) as APIChatInputApplicationCommandGuildInteraction;
    const sub = out.data.options?.[0] as { options: { name: string; value: string }[] };
    expect(sub.options.map((o) => o.value)).toEqual([
      c(BOB_ID),
      c(GUILD_ID),
      c(MOD_ROLE_ID),
      c(THREAD_ID),
    ]);
    const resolved = out.data.resolved;
    expect(Object.keys(resolved?.users ?? {})).toEqual([c(BOB_ID)]);
    expect(resolved?.members?.[c(BOB_ID)]?.permissions).toBe(
      resolvedDiscordBits(Permission.VIEW_CHANNEL).toString(),
    );
    expect(resolved?.members?.[c(BOB_ID)]).not.toHaveProperty('user');
    expect(Object.keys(resolved?.roles ?? {}).sort()).toEqual([c(GUILD_ID), c(MOD_ROLE_ID)].sort());
    const channel = resolved?.channels?.[c(THREAD_ID)];
    expect(channel).toMatchObject({
      id: c(THREAD_ID),
      type: ChannelType.PublicThread,
      parent_id: c(CHANNEL_ID),
      name: 'A thread',
    });
    expect(channel).toHaveProperty('thread_metadata');
  });

  it('a mentionable that is a person stays a person', () => {
    const out = toApiInteraction(
      guildSource({
        options: [{ name: 'algo', type: CommandOptionType.MENTIONABLE, value: BOB_ID }],
        resolved: { users: [bob] },
      }),
    ) as APIChatInputApplicationCommandGuildInteraction;
    expect((out.data.options?.[0] as { value: string }).value).toBe(c(BOB_ID));
  });

  it('autocomplete: type 4, the focused option keeps its partial text', () => {
    const out = toApiInteraction(
      guildSource({
        type: 4,
        options: [{ name: 'quien', type: CommandOptionType.STRING, value: 'an', focused: true }],
      }),
    );
    expect(out.type).toBe(InteractionType.ApplicationCommandAutocomplete);
    expect((out.data as { options?: unknown }).options).toEqual([
      { name: 'quien', type: ApplicationCommandOptionType.String, value: 'an', focused: true },
    ]);
  });

  it('a user command: target_id and the person in resolved', () => {
    const out = toApiInteraction(
      guildSource({
        command: { id: COMMAND_ID, type: CommandType.USER, name: 'Saludar', guildId: null },
        options: [],
        targetId: BOB_ID,
        resolved: { users: [bob], members: [{ ...member(bob), permissions: 0n }] },
      }),
    ) as APIUserApplicationCommandGuildInteraction;
    expect(out.data.type).toBe(ApplicationCommandType.User);
    expect(out.data.target_id).toBe(c(BOB_ID));
    expect(out.data.resolved.users[c(BOB_ID)]?.username).toBe('bob');
    expect('options' in out.data).toBe(false);
  });

  it('in the DM with the bot: user, no member nor guild, context 1', () => {
    const { context: _c, channel: _ch, member: _m, place: _p, ...rest } = guildSource();
    const source: DmInteractionSource = { ...rest, place: 'bot_dm', channelId: CHANNEL_ID };
    const out = toApiInteraction(source) as APIChatInputApplicationCommandDMInteraction;
    expect(out.user.id).toBe(c(ANA_ID));
    expect(out).not.toHaveProperty('member');
    expect(out).not.toHaveProperty('guild_id');
    expect(out).not.toHaveProperty('guild_locale');
    expect(out.context).toBe(InteractionContextType.BotDM);
    expect(out.channel).toMatchObject({ id: c(CHANNEL_ID), type: ChannelType.DM });
  });

  it('a voice channel as the place: no topic, with its last message and slowmode', () => {
    const channel = toApiInteractionChannel({
      id: CHANNEL_ID,
      guildId: GUILD_ID,
      type: 'voice',
      name: 'Voz',
      parentId: null,
      permissions: 0n,
    });
    expect(channel).toMatchObject({ type: ChannelType.GuildVoice, parent_id: null });
    expect(channel).not.toHaveProperty('topic');
    expect(channel).toHaveProperty('last_message_id', null);
    expect(channel.permissions).toBe('0');
  });
});

describe('toApiComponentInteraction and toApiModalSubmitInteraction (0.0.27, U3)', () => {
  const {
    command: _command,
    options: _options,
    targetId: _target,
    type: _type,
    resolved: _resolved,
    ...envelope
  } = guildSource();
  const apiMessage = { id: c(idAt(60)), channel_id: c(CHANNEL_ID) } as unknown as APIMessage;

  it('a button: custom_id, component_type and the message, around the same envelope', () => {
    const out = toApiComponentInteraction({
      ...envelope,
      message: apiMessage,
      customId: 'give',
      componentType: 2,
      resolved: {},
    }) as APIMessageComponentGuildInteraction;
    expect(out.type).toBe(InteractionType.MessageComponent);
    expect(out.data).toEqual({ custom_id: 'give', component_type: 2 });
    expect(out.message).toBe(apiMessage);
    expect(out.token).toBe('the-token');
    expect(out.member.user.id).toBe(c(ANA_ID));
    expect(out.channel.id).toBe(c(CHANNEL_ID));
    expect(out.guild_id).toBe(c(GUILD_ID));
  });

  it('an entity select: compatible ids in values and resolved, @everyone as the guild', () => {
    const out = toApiComponentInteraction({
      ...envelope,
      message: apiMessage,
      customId: 'who',
      componentType: 7,
      values: [BOB_ID, EVERYONE_ID],
      resolved: { users: [bob], roles: [everyoneRole] },
    }) as APIMessageComponentGuildInteraction;
    const data = out.data as unknown as {
      values: string[];
      resolved: { users: object; roles: object };
    };
    expect(data.values).toEqual([c(BOB_ID), c(GUILD_ID)]);
    expect(Object.keys(data.resolved.users)).toEqual([c(BOB_ID)]);
    expect(Object.keys(data.resolved.roles)).toEqual([c(GUILD_ID)]);
  });

  it('a text select’s values go as they are', () => {
    const out = toApiComponentInteraction({
      ...envelope,
      message: apiMessage,
      customId: 'colour',
      componentType: 3,
      values: ['red'],
      resolved: {},
    });
    expect((out.data as unknown as { values: string[] }).values).toEqual(['red']);
  });

  it('a modal sent: custom_id, its components and the message when a component opened it', () => {
    const components = [
      { type: 18, id: 1, component: { type: 4, id: 2, custom_id: 'a', value: 'x' } },
    ];
    const out = toApiModalSubmitInteraction({
      ...envelope,
      customId: 'form',
      components,
      resolved: {},
      message: apiMessage,
    }) as APIModalSubmitGuildInteraction;
    expect(out.type).toBe(InteractionType.ModalSubmit);
    expect(out.data).toEqual({ custom_id: 'form', components });
    expect(out.message).toBe(apiMessage);
    const without = toApiModalSubmitInteraction({
      ...envelope,
      customId: 'form',
      components,
      resolved: {},
    });
    expect(without).not.toHaveProperty('message');
  });
});
