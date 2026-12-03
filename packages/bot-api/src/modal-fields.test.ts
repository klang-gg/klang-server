/**
 * The modal fields of Klang 0.0.28 (U7) at the edge of `/api/v10`: a bot opens them in Discord's
 * shape (snake_case) and gets back, in a `MODAL_SUBMIT`, what Discord sends: a radio group's
 * `value` (`?string`), a checkbox's `value` (boolean), a checkbox group's `values`, and a file
 * upload's `values` with the files in `resolved.attachments`.
 */
import { CommandType, Permission, toCompatId, type SubmittedModalField } from '@klang/shared';
import type { APIAttachment, APIModalSubmitGuildInteraction } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import { modalFromApi, toApiModalSubmitComponents } from './components.js';
import { toApiModalSubmitInteraction, type GuildInteractionSource } from './interactions.js';
import {
  ANA_ID,
  BOT_ID,
  CHANNEL_ID,
  CONTEXT,
  GUILD_ID,
  ana,
  idAt,
  member,
} from './testing/fixtures.js';

const c = (id: string): string => toCompatId(BigInt(id)).toString();

const API_MODAL = {
  custom_id: 'bug_report',
  title: 'Report a bug',
  components: [
    {
      type: 18,
      label: 'Screenshots',
      component: {
        type: 19,
        custom_id: 'shots',
        min_values: 1,
        max_values: 3,
        file_types: ['image', '.PDF'],
      },
    },
    {
      type: 18,
      label: 'Where',
      component: {
        type: 21,
        custom_id: 'where',
        required: false,
        options: [
          { value: 'web', label: 'Web', description: 'In the browser' },
          { value: 'desktop', label: 'Desktop', default: true },
        ],
      },
    },
    {
      type: 18,
      label: 'What broke',
      component: {
        type: 22,
        custom_id: 'what',
        min_values: 0,
        required: false,
        options: [
          { value: 'chat', label: 'Chat' },
          { value: 'voice', label: 'Voice' },
        ],
      },
    },
    { type: 18, label: 'Contact me', component: { type: 23, custom_id: 'contact', default: true } },
  ],
};

describe('modalFromApi with the fields of 0.0.28', () => {
  it('reads them in Klang’s form, with their ids', () => {
    const result = modalFromApi(API_MODAL);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.modal.components).toEqual([
      {
        type: 18,
        id: 1,
        label: 'Screenshots',
        component: {
          type: 19,
          id: 2,
          customId: 'shots',
          minValues: 1,
          maxValues: 3,
          fileTypes: ['image', '.pdf'],
        },
      },
      {
        type: 18,
        id: 3,
        label: 'Where',
        component: {
          type: 21,
          id: 4,
          customId: 'where',
          required: false,
          options: [
            { value: 'web', label: 'Web', description: 'In the browser' },
            { value: 'desktop', label: 'Desktop', default: true },
          ],
        },
      },
      {
        type: 18,
        id: 5,
        label: 'What broke',
        component: {
          type: 22,
          id: 6,
          customId: 'what',
          minValues: 0,
          required: false,
          options: [
            { value: 'chat', label: 'Chat' },
            { value: 'voice', label: 'Voice' },
          ],
        },
      },
      {
        type: 18,
        id: 7,
        label: 'Contact me',
        component: { type: 23, id: 8, customId: 'contact', default: true },
      },
    ]);
  });

  it('Discord’s limits, with the bot’s paths', () => {
    const result = modalFromApi({
      custom_id: 'x',
      title: 'X',
      components: [
        {
          type: 18,
          label: 'Files',
          component: { type: 19, custom_id: 'f', max_values: 11, file_types: ['pdf'] },
        },
        {
          type: 18,
          label: 'One',
          component: { type: 21, custom_id: 'r', options: [{ value: 'a', label: 'A' }] },
        },
      ],
    });
    expect(result.ok ? [] : result.issues.map((issue) => issue.path.join('.'))).toEqual([
      'data.components.0.component.max_values',
      'data.components.0.component.file_types.0',
      'data.components.1.component.options',
    ]);
  });
});

describe('what the bot gets back', () => {
  const FILE = idAt(70);
  const result = modalFromApi(API_MODAL);
  if (!result.ok) throw new Error('modal');
  const fields: SubmittedModalField[] = [
    { customId: 'shots', componentType: 19, values: [FILE] },
    { customId: 'where', componentType: 21, value: null },
    { customId: 'what', componentType: 22, values: ['voice', 'chat'] },
    { customId: 'contact', componentType: 23, value: true },
  ];
  const components = toApiModalSubmitComponents(result.modal.components, fields, {
    context: CONTEXT,
  });

  it('each one as Discord sends it', () => {
    expect(components).toEqual([
      { type: 18, id: 1, component: { type: 19, id: 2, custom_id: 'shots', values: [c(FILE)] } },
      { type: 18, id: 3, component: { type: 21, id: 4, custom_id: 'where', value: null } },
      {
        type: 18,
        id: 5,
        component: { type: 22, id: 6, custom_id: 'what', values: ['voice', 'chat'] },
      },
      { type: 18, id: 7, component: { type: 23, id: 8, custom_id: 'contact', value: true } },
    ]);
  });

  it('a field not sent: an empty radio group, an unticked box, no files', () => {
    expect(toApiModalSubmitComponents(result.modal.components, [])).toEqual([
      { type: 18, id: 1, component: { type: 19, id: 2, custom_id: 'shots', values: [] } },
      { type: 18, id: 3, component: { type: 21, id: 4, custom_id: 'where', value: null } },
      { type: 18, id: 5, component: { type: 22, id: 6, custom_id: 'what', values: [] } },
      { type: 18, id: 7, component: { type: 23, id: 8, custom_id: 'contact', value: false } },
    ]);
  });

  it('the files in resolved.attachments, by their compatible id', () => {
    const attachment: APIAttachment = {
      id: c(FILE),
      filename: 'bug.png',
      size: 1234,
      url: 'https://cdn.example/adjuntos/1/2-x',
      proxy_url: 'https://cdn.example/adjuntos/1/2-x',
      content_type: 'image/png',
      ephemeral: true,
    };
    const source: GuildInteractionSource = {
      place: 'guild',
      id: idAt(50),
      applicationId: BOT_ID,
      type: 2,
      token: 'the-token',
      command: { id: idAt(51), type: CommandType.CHAT_INPUT, name: 'bug', guildId: null },
      options: [],
      targetId: null,
      resolved: {},
      user: ana,
      appPermissions: Permission.VIEW_CHANNEL,
      locale: 'en-US',
      attachmentSizeLimit: 25 * 1024 * 1024,
      context: CONTEXT,
      channel: {
        id: CHANNEL_ID,
        guildId: GUILD_ID,
        type: 'text',
        name: 'general',
        parentId: null,
        topic: null,
        position: 0,
        lastMessageId: null,
        permissions: Permission.VIEW_CHANNEL,
      },
      member: { ...member(ana, []), permissions: Permission.VIEW_CHANNEL },
    };
    const {
      command: _command,
      options: _options,
      targetId: _target,
      type: _type,
      ...envelope
    } = source;
    const out = toApiModalSubmitInteraction({
      ...envelope,
      customId: 'bug_report',
      components,
      resolved: { attachments: [attachment] },
    }) as APIModalSubmitGuildInteraction;
    expect(out.data.resolved?.attachments).toEqual({ [c(FILE)]: attachment });
    expect(out.member.user.id).toBe(c(ANA_ID));
  });
});
