import { describe, expect, it } from 'vitest';

import {
  checkComponentUse,
  checkModalSubmission,
  messagePlainText,
} from './component-interactions.js';
import { messageComponentsSchema, type MessageComponent } from './components.js';
import { modalSchema, type ModalComponent } from './modals.js';

/**
 * What a person sends when pressing a bot's component or sending its modal, against what the bot
 * stored (Klang 0.0.27, U3; docs/04, "Componentes de bots"). Permission logic has mandatory
 * tests. Each forged case of docs/07 ("Pruebas") that is decided here.
 */

const PERSON = '100000000000000001';
const ROLE = '100000000000000002';
const CHANNEL = '100000000000000003';

function components(raw: unknown[]): MessageComponent[] {
  return messageComponentsSchema.parse(raw);
}

const message = components([
  {
    type: 1,
    components: [
      { type: 2, style: 1, label: 'Give', customId: 'give' },
      { type: 2, style: 4, label: 'Off', customId: 'off', disabled: true },
      { type: 2, style: 5, label: 'Docs', url: 'https://example.com' },
    ],
  },
  {
    type: 1,
    components: [
      {
        type: 3,
        customId: 'colour',
        minValues: 1,
        maxValues: 2,
        options: [
          { label: 'Red', value: 'red' },
          { label: 'Blue', value: 'blue' },
          { label: 'Green', value: 'green' },
        ],
      },
    ],
  },
  { type: 1, components: [{ type: 5, customId: 'who' }] },
  { type: 1, components: [{ type: 7, customId: 'mention', maxValues: 3 }] },
  { type: 1, components: [{ type: 8, customId: 'where', channelTypes: [0], minValues: 0 }] },
]);

describe('checkComponentUse', () => {
  it('a button: the component, no values', () => {
    const check = checkComponentUse(message, { customId: 'give', componentType: 2 });
    expect(check).toMatchObject({ ok: true, values: undefined });
  });

  it('a custom ID that isn’t in the message (forged) is unknown', () => {
    expect(checkComponentUse(message, { customId: 'admin', componentType: 2 })).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });

  it('a disabled component is unknown, like one that isn’t there', () => {
    expect(checkComponentUse(message, { customId: 'off', componentType: 2 })).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });

  it('a type that isn’t the stored one is refused', () => {
    expect(checkComponentUse(message, { customId: 'give', componentType: 3, values: [] })).toEqual({
      ok: false,
      reason: 'invalid',
      problem: { code: 'wrong_type' },
    });
  });

  it('a button with values, or a select without them, is refused', () => {
    expect(
      checkComponentUse(message, { customId: 'give', componentType: 2, values: ['x'] }),
    ).toMatchObject({ problem: { code: 'values_mismatch' } });
    expect(checkComponentUse(message, { customId: 'colour', componentType: 3 })).toMatchObject({
      problem: { code: 'values_mismatch' },
    });
  });

  it('a text select: its options, between min and max, unique', () => {
    const ok = checkComponentUse(message, {
      customId: 'colour',
      componentType: 3,
      values: ['red', 'blue'],
    });
    expect(ok).toMatchObject({ ok: true, values: ['red', 'blue'] });
    const problem = (values: string[]) =>
      checkComponentUse(message, { customId: 'colour', componentType: 3, values });
    expect(problem(['purple'])).toMatchObject({ problem: { code: 'not_an_option' } });
    expect(problem([])).toMatchObject({ problem: { code: 'too_few' } });
    expect(problem(['red', 'blue', 'green'])).toMatchObject({ problem: { code: 'too_many' } });
    expect(problem(['red', 'red'])).toMatchObject({ problem: { code: 'duplicate_value' } });
  });

  it('an entity select: ids as references of its kind, for the API to check', () => {
    const who = checkComponentUse(message, {
      customId: 'who',
      componentType: 5,
      values: [PERSON],
    });
    expect(who).toMatchObject({ ok: true, references: { users: [PERSON] } });
    const mention = checkComponentUse(message, {
      customId: 'mention',
      componentType: 7,
      values: [PERSON, ROLE],
    });
    expect(mention).toMatchObject({ ok: true, references: { mentionables: [PERSON, ROLE] } });
    const where = checkComponentUse(message, {
      customId: 'where',
      componentType: 8,
      values: [CHANNEL],
    });
    expect(where).toMatchObject({ ok: true, references: { channels: [CHANNEL] } });
  });

  it('an entity select: max 1 by default, min 0 when the bot said so, ids only', () => {
    const problem = (customId: string, type: number, values: string[]) =>
      checkComponentUse(message, { customId, componentType: type, values });
    expect(problem('who', 5, [PERSON, ROLE])).toMatchObject({ problem: { code: 'too_many' } });
    expect(problem('where', 8, [])).toMatchObject({ ok: true, values: [] });
    expect(problem('who', 5, ['not-an-id'])).toMatchObject({
      problem: { code: 'unknown_reference' },
    });
  });

  it('a link button is never pressed through Klang', () => {
    expect(checkComponentUse(message, { customId: 'Docs', componentType: 2 })).toMatchObject({
      ok: false,
      reason: 'unknown',
    });
  });
});

function modal(raw: unknown[]): ModalComponent[] {
  return modalSchema.parse({ customId: 'form', title: 'Form', components: raw }).components;
}

const form = modal([
  {
    type: 18,
    label: 'Name',
    component: { type: 4, customId: 'name', style: 1, minLength: 2, maxLength: 10 },
  },
  {
    type: 18,
    label: 'About',
    component: { type: 4, customId: 'about', style: 2, required: false },
  },
  {
    type: 18,
    label: 'Colour',
    component: {
      type: 3,
      customId: 'colour',
      options: [
        { label: 'Red', value: 'red' },
        { label: 'Blue', value: 'blue' },
      ],
    },
  },
  {
    type: 18,
    label: 'Who',
    component: { type: 5, customId: 'who', required: false, maxValues: 2 },
  },
  { type: 10, content: 'Thanks!' },
]);

describe('checkModalSubmission', () => {
  const valid = [
    { customId: 'name', value: 'Ana' },
    { customId: 'colour', values: ['red'] },
  ];

  it('the fields in the modal’s order, the optional ones not sent going empty', () => {
    const check = checkModalSubmission(form, valid);
    expect(check).toEqual({
      ok: true,
      fields: [
        { customId: 'name', componentType: 4, value: 'Ana' },
        { customId: 'about', componentType: 4, value: '' },
        { customId: 'colour', componentType: 3, values: ['red'] },
        { customId: 'who', componentType: 5, values: [] },
      ],
      references: new Map(),
      files: new Map(),
    });
  });

  it('a person chosen is a reference, for the API to check', () => {
    const check = checkModalSubmission(form, [...valid, { customId: 'who', values: [PERSON] }]);
    expect(check.ok && check.references.get('who')).toEqual({ type: 5, ids: [PERSON] });
  });

  const problem = (fields: unknown[]) =>
    checkModalSubmission(form, fields as Parameters<typeof checkModalSubmission>[1]);

  it('a field the modal doesn’t have (forged), or the same one twice', () => {
    expect(problem([...valid, { customId: 'admin', value: 'x' }])).toEqual({
      ok: false,
      problem: { code: 'unknown_field', customId: 'admin' },
    });
    expect(problem([...valid, { customId: 'name', value: 'Luis' }])).toMatchObject({
      problem: { code: 'duplicate_field', customId: 'name' },
    });
  });

  it('a required one missing or empty', () => {
    expect(problem([{ customId: 'colour', values: ['red'] }])).toMatchObject({
      problem: { code: 'missing_required', customId: 'name' },
    });
    expect(
      problem([
        { customId: 'name', value: 'Ana' },
        { customId: 'colour', values: [] },
      ]),
    ).toMatchObject({
      problem: { code: 'missing_required', customId: 'colour' },
    });
  });

  it('the text input’s lengths', () => {
    expect(problem([{ customId: 'name', value: 'A' }, valid[1]])).toMatchObject({
      problem: { code: 'too_short', customId: 'name' },
    });
    expect(problem([{ customId: 'name', value: 'A'.repeat(11) }, valid[1]])).toMatchObject({
      problem: { code: 'too_long', customId: 'name' },
    });
  });

  it('text for a select, or values for a text input', () => {
    expect(problem([{ customId: 'name', values: ['x'] }, valid[1]])).toMatchObject({
      problem: { code: 'wrong_type', customId: 'name' },
    });
    expect(problem([valid[0], { customId: 'colour', value: 'red' }])).toMatchObject({
      problem: { code: 'wrong_type', customId: 'colour' },
    });
  });

  it('a select’s values: its options and its maximum', () => {
    expect(problem([valid[0], { customId: 'colour', values: ['purple'] }])).toMatchObject({
      problem: { code: 'not_an_option', customId: 'colour' },
    });
    expect(problem([valid[0], { customId: 'colour', values: ['red', 'blue'] }])).toMatchObject({
      problem: { code: 'too_many', customId: 'colour' },
    });
    expect(problem([...valid, { customId: 'who', values: [PERSON, ROLE, CHANNEL] }])).toMatchObject(
      { problem: { code: 'too_many', customId: 'who' } },
    );
  });
});

describe('messagePlainText', () => {
  it('the text, or a v2 message’s text displays', () => {
    const v2 = components([
      { type: 10, content: 'Hello' },
      { type: 17, components: [{ type: 10, content: '<@1> there' }] },
    ]);
    expect(messagePlainText('Hi', v2)).toBe('Hi');
    expect(messagePlainText('', v2)).toBe('Hello\n<@1> there');
    expect(messagePlainText('', null)).toBe('');
  });
});
