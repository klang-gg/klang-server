import { MessageFlag } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { compatId } from './ids.js';
import {
  callbackTypesFor,
  localizeChoices,
  parseInteractionCallback,
  toApiCallbackResponse,
} from './interaction-responses.js';
import { toApiMessage, toApiMessageEvent } from './messages.js';
import { ana, BOT_ID, botUser, GUILD_ID, message, MESSAGE_ID } from './testing/fixtures.js';
import { toApiUser } from './users.js';

const INTERACTION_ID = '251291084997754880';

function parsed(body: unknown, type: 2 | 3 | 4 | 5 = 2, fromComponent = false) {
  const result = parseInteractionCallback(body, type, { fromComponent });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

function refused(body: unknown, type: 2 | 3 | 4 | 5 = 2, fromComponent = false) {
  const result = parseInteractionCallback(body, type, { fromComponent });
  if (result.ok) throw new Error('accepted');
  return result.error;
}

describe('the callback (Klang 0.0.26, U6)', () => {
  it('a command takes 4, 5 and 9; a component, also 6 and 7; an autocomplete, 8; a modal, 4 and 5', () => {
    expect(callbackTypesFor(2)).toEqual([4, 5, 9]);
    expect(callbackTypesFor(3)).toEqual([4, 5, 6, 7, 9]);
    expect(callbackTypesFor(4)).toEqual([8]);
    expect(callbackTypesFor(5)).toEqual([4, 5]);
    // A modal a component opened can update the component's message; never another modal.
    expect(callbackTypesFor(5, { fromComponent: true })).toEqual([4, 5, 6, 7]);
  });

  it('4: a message in Klang’s terms, with EPHEMERAL apart and only SUPPRESS_EMBEDS as a flag', () => {
    const callback = parsed({
      type: 4,
      data: {
        content: 'hola <@1575091986314309632>',
        flags: 64 | 4 | 4096,
        tts: true,
        components: [],
        embeds: [{ title: 'Tirada', color: 0xff0000 }],
        allowed_mentions: { parse: [] },
      },
    });
    expect(callback.type).toBe(4);
    if (callback.type !== 4) return;
    expect(callback.message.ephemeral).toBe(true);
    expect(callback.message.flags).toBe(MessageFlag.SUPPRESS_EMBEDS);
    // The ids in the text, to the internal ones (as a bot's message).
    expect(callback.message.content).not.toContain('1575091986314309632');
    expect(callback.message.embeds[0]?.title).toBe('Tirada');
    expect(callback.message.allowedMentions).toEqual({ parse: [] });
  });

  it('5: "thinking…", ephemeral with flags 64; data is optional', () => {
    expect(parsed({ type: 5 })).toEqual({ type: 5, ephemeral: false });
    expect(parsed({ type: 5, data: { flags: 64 } })).toEqual({ type: 5, ephemeral: true });
    expect(parsed({ type: 5, data: null })).toEqual({ type: 5, ephemeral: false });
  });

  it('8: up to 25 suggestions, with their translations (unknown locales dropped)', () => {
    const callback = parsed(
      {
        type: 8,
        data: {
          choices: [
            {
              name: 'Red',
              name_localizations: { 'es-ES': 'Rojo', xx: 'no', fr: null },
              value: 'r',
            },
            { name: 'Two', value: 2 },
          ],
        },
      },
      4,
    );
    expect(callback).toEqual({
      type: 8,
      choices: [
        { name: 'Red', nameLocalizations: { 'es-ES': 'Rojo' }, value: 'r' },
        { name: 'Two', nameLocalizations: null, value: 2 },
      ],
    });
  });

  it('a type that doesn’t fit the interaction, or a wrong field: Discord’s 50035', () => {
    for (const type of [1, 6, 7, 8, 10, 12]) {
      expect(refused({ type, data: {} })).toMatchObject({
        status: 400,
        body: {
          code: 50035,
          errors: {
            type: {
              _errors: [{ code: 'BASE_TYPE_CHOICES', message: 'Value must be one of {4, 5, 9}.' }],
            },
          },
        },
      });
    }
    expect(refused({ type: 4, data: { content: 'x' } }, 4).body.errors).toMatchObject({
      type: { _errors: [{ message: 'Value must be one of {8}.' }] },
    });
    expect(refused({}).body.errors).toMatchObject({
      type: { _errors: [{ code: 'BASE_TYPE_REQUIRED' }] },
    });
    expect(refused({ type: 4 }).body.errors).toMatchObject({ data: {} });
    expect(refused({ type: 4, data: { content: 'a'.repeat(4001) } }).body.errors).toMatchObject({
      data: { content: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH' }] } },
    });
    const many = Array.from({ length: 26 }, (_, i) => ({ name: `n${String(i)}`, value: i }));
    expect(refused({ type: 8, data: { choices: many } }, 4).body.code).toBe(50035);
    expect(refused({ type: 8, data: { choices: [{ name: '', value: 1 }] } }, 4).body.code).toBe(
      50035,
    );
  });

  it('the suggestions in the person’s language, or the plain name', () => {
    const choices = [
      { name: 'Red', nameLocalizations: { 'es-419': 'Rojo' }, value: 'r' },
      { name: 'Blue', nameLocalizations: null, value: 'b' },
    ];
    expect(localizeChoices(choices, 'es')).toEqual([
      { name: 'Rojo', value: 'r' },
      { name: 'Blue', value: 'b' },
    ]);
    expect(localizeChoices(choices, 'en')[0]?.name).toBe('Red');
    expect(localizeChoices(choices, undefined)[0]?.name).toBe('Red');
  });

  it('?with_response=true: the interaction, and the message it created', () => {
    const created = toApiMessage(message());
    expect(
      toApiCallbackResponse({
        id: INTERACTION_ID,
        interactionType: 2,
        callbackType: 4,
        message: created,
        ephemeral: false,
      }),
    ).toEqual({
      interaction: {
        id: compatId(INTERACTION_ID),
        type: 2,
        response_message_id: created.id,
        response_message_loading: false,
        response_message_ephemeral: false,
      },
      resource: { type: 4, message: created },
    });
    expect(
      toApiCallbackResponse({
        id: INTERACTION_ID,
        interactionType: 2,
        callbackType: 5,
        message: null,
        ephemeral: true,
      }),
    ).toEqual({
      interaction: {
        id: compatId(INTERACTION_ID),
        type: 2,
        response_message_loading: true,
        response_message_ephemeral: true,
      },
      resource: { type: 5 },
    });
    expect(
      toApiCallbackResponse({
        id: INTERACTION_ID,
        interactionType: 4,
        callbackType: 8,
        message: null,
        ephemeral: false,
      }),
    ).toEqual({ interaction: { id: compatId(INTERACTION_ID), type: 4 }, resource: { type: 8 } });
  });
});

describe('a bot’s answer as bots read it', () => {
  const answer = (extra = {}) =>
    message({
      author: botUser,
      type: 'chat_input_command',
      applicationId: BOT_ID,
      interactionMetadata: { id: INTERACTION_ID, type: 2, userId: ana.id, name: 'dado', user: ana },
      ...extra,
    });

  it('type 20, application_id, webhook_id and both interaction fields with the user', () => {
    const value = toApiMessage(answer());
    expect(value).toMatchObject({
      type: 20,
      application_id: compatId(BOT_ID),
      webhook_id: compatId(BOT_ID),
      interaction_metadata: {
        id: compatId(INTERACTION_ID),
        type: 2,
        user: toApiUser(ana),
        authorizing_integration_owners: { '0': compatId(GUILD_ID) },
      },
      interaction: { id: compatId(INTERACTION_ID), type: 2, name: 'dado', user: toApiUser(ana) },
    });
    expect(value.interaction_metadata).not.toHaveProperty('target_message_id');
  });

  it('a message command: 23 and the target’s id; in the DM with the bot, the owner "0"', () => {
    const value = toApiMessage(
      answer({
        type: 'context_menu_command',
        interactionMetadata: {
          id: INTERACTION_ID,
          type: 2,
          userId: ana.id,
          name: 'Citar',
          targetMessageId: MESSAGE_ID,
          user: ana,
        },
      }),
      { private: true },
    );
    expect(value.type).toBe(23);
    expect(value.interaction_metadata).toMatchObject({
      target_message_id: compatId(MESSAGE_ID),
      authorizing_integration_owners: { '0': '0' },
    });
  });

  it('without the user (a deleted account), only application_id: never a made-up user', () => {
    const value = toApiMessage(
      answer({
        interactionMetadata: { id: INTERACTION_ID, type: 2, userId: ana.id, name: 'dado' },
      }),
    );
    expect(value.application_id).toBe(compatId(BOT_ID));
    expect(value).not.toHaveProperty('interaction_metadata');
    expect(value).not.toHaveProperty('interaction');
  });

  it('the bot gateway’s MESSAGE_CREATE carries them too', () => {
    const event = toApiMessageEvent(answer(), { channelType: 'text' });
    expect(event).toMatchObject({ type: 20, interaction: { name: 'dado' } });
  });

  it('an ephemeral answer keeps EPHEMERAL (64)', () => {
    expect(toApiMessage(answer({ flags: MessageFlag.EPHEMERAL })).flags).toBe(64);
  });
});

describe('the callbacks of components and modals (Klang 0.0.27, U3)', () => {
  it('6: a component’s "got it", with or without data', () => {
    expect(parsed({ type: 6 }, 3)).toEqual({ type: 6 });
    expect(parsed({ type: 6, data: {} }, 5, true)).toEqual({ type: 6 });
  });

  it('7: the component’s message edited, what isn’t sent staying', () => {
    const callback = parsed(
      {
        type: 7,
        data: {
          content: 'Picked',
          components: [
            { type: 1, components: [{ type: 2, style: 1, label: 'Again', custom_id: 'again' }] },
          ],
        },
      },
      3,
    );
    expect(callback.type).toBe(7);
    if (callback.type !== 7) return;
    expect(callback.edit.content).toBe('Picked');
    expect(callback.edit.embeds).toBeNull();
    expect(callback.edit.components?.[0]).toMatchObject({
      type: 1,
      components: [{ type: 2, customId: 'again' }],
    });
    expect(parsed({ type: 7 }, 3)).toEqual({
      type: 7,
      edit: { content: null, embeds: null, allowedMentions: null, flags: null, components: null },
    });
    // The components' errors point at the bot's fields.
    expect(
      refused(
        { type: 7, data: { components: [{ type: 1, components: [{ type: 2, style: 1 }] }] } },
        3,
      ).body.errors,
    ).toMatchObject({ data: { components: { 0: { components: { 0: {} } } } } });
  });

  it('9: a modal, checked and in Klang’s terms, the older form turned into a label', () => {
    const callback = parsed({
      type: 9,
      data: {
        custom_id: 'feedback',
        title: 'Feedback',
        components: [
          {
            type: 1,
            components: [{ type: 4, custom_id: 'text', style: 2, label: 'What do you think?' }],
          },
        ],
      },
    });
    expect(callback).toMatchObject({
      type: 9,
      modal: {
        customId: 'feedback',
        title: 'Feedback',
        components: [
          {
            type: 18,
            label: 'What do you think?',
            fromActionRow: true,
            component: { type: 4, customId: 'text' },
          },
        ],
      },
    });
    expect(refused({ type: 9, data: { custom_id: 'x', title: 'x' } }).body.errors).toMatchObject({
      data: { components: {} },
    });
  });

  it('a component takes 6, 7 and 9; a modal sent never opens another', () => {
    expect(refused({ type: 9, data: {} }, 5).body.errors).toMatchObject({
      type: { _errors: [{ message: 'Value must be one of {4, 5}.' }] },
    });
    expect(refused({ type: 7, data: {} }, 5).body.code).toBe(50035);
    expect(parsed({ type: 7, data: { content: 'x' } }, 5, true).type).toBe(7);
    expect(refused({ type: 8, data: { choices: [] } }, 3).body.code).toBe(50035);
  });

  it('?with_response=true for a 7 (the updated message) and a 9 (nothing)', () => {
    const updated = toApiMessage(message());
    expect(
      toApiCallbackResponse({
        id: INTERACTION_ID,
        interactionType: 3,
        callbackType: 7,
        message: updated,
        ephemeral: false,
      }),
    ).toMatchObject({
      interaction: { type: 3, response_message_id: updated.id },
      resource: { type: 7, message: updated },
    });
    expect(
      toApiCallbackResponse({
        id: INTERACTION_ID,
        interactionType: 2,
        callbackType: 9,
        message: null,
        ephemeral: false,
      }),
    ).toEqual({ interaction: { id: compatId(INTERACTION_ID), type: 2 }, resource: { type: 9 } });
  });

  it('a component’s answer: interaction_metadata of type 3 with the message it was used on', () => {
    const value = toApiMessage(
      message({
        author: botUser,
        type: 'default',
        applicationId: BOT_ID,
        interactionMetadata: {
          id: INTERACTION_ID,
          type: 3,
          userId: ana.id,
          name: 'give',
          interactedMessageId: MESSAGE_ID,
          user: ana,
        },
      }),
    );
    expect(value.type).toBe(0);
    expect(value.interaction_metadata).toMatchObject({
      type: 3,
      interacted_message_id: compatId(MESSAGE_ID),
    });
  });
});
