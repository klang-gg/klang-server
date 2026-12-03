import { describe, expect, it } from 'vitest';

import {
  MODAL_LIMITS,
  modalSchema,
  modalSubmitFieldSchema,
  normalizeLegacyModalComponent,
} from './modals.js';

const input = (customId: string, extra: Record<string, unknown> = {}) => ({
  type: 4,
  customId,
  style: 1,
  ...extra,
});
const label = (component: unknown, extra: Record<string, unknown> = {}) => ({
  type: 18,
  label: 'Your name',
  component,
  ...extra,
});
const modal = (components: unknown[], extra: Record<string, unknown> = {}) => ({
  customId: 'form',
  title: 'Sign up',
  components,
  ...extra,
});

function problems(value: unknown): string[] {
  const result = modalSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('a modal', () => {
  it('custom ID 1-100, title 1-45, 1-5 components', () => {
    expect(problems(modal([label(input('name'))]))).toEqual([]);
    expect(problems(modal([label(input('name'))], { title: '' }))).toHaveLength(1);
    expect(
      problems(modal([label(input('name'))], { title: 'x'.repeat(MODAL_LIMITS.titleLength + 1) })),
    ).toHaveLength(1);
    expect(problems(modal([label(input('name'))], { customId: 'x'.repeat(101) }))).toHaveLength(1);
    expect(problems(modal([]))).toHaveLength(1);
    const six = [1, 2, 3, 4, 5, 6].map((n) => label(input(`f${String(n)}`)));
    expect(problems(modal(six.slice(0, 5)))).toEqual([]);
    expect(problems(modal(six))).toHaveLength(1);
  });

  it('a label: 1-45 characters, a description up to 100, around a text input or a select', () => {
    expect(problems(modal([label(input('a'), { label: 'x'.repeat(46) })]))).toHaveLength(1);
    expect(problems(modal([label(input('a'), { description: 'x'.repeat(101) })]))).toHaveLength(1);
    expect(
      problems(
        modal([
          label({ type: 3, customId: 's', options: [{ label: 'A', value: 'a' }] }),
          label({ type: 5, customId: 'u' }),
          label({ type: 6, customId: 'r' }),
          label({ type: 7, customId: 'm' }),
          label({ type: 8, customId: 'c', channelTypes: [0] }),
        ]),
      ),
    ).toEqual([]);
    expect(problems(modal([label({ type: 2, style: 1, label: 'x', customId: 'b' })]))).toEqual([
      'Component type 2 can’t go in a label.',
    ]);
  });

  it('text displays go in too, with the 4000 characters in all', () => {
    expect(problems(modal([{ type: 10, content: 'Read this' }, label(input('a'))]))).toEqual([]);
    expect(
      problems(
        modal([
          { type: 10, content: 'x'.repeat(3000) },
          { type: 10, content: 'x'.repeat(1001) },
        ]),
      ),
    ).toEqual(['Text displays can have up to 4000 characters in all.']);
  });

  it('what doesn’t go in a modal is refused, saying so', () => {
    expect(problems(modal([{ type: 17, components: [] }]))).toEqual([
      'Component type 17 can’t go in a modal.',
    ]);
  });

  it('a text input: style 1 or 2, lengths 0-4000, min ≤ max, the value within max', () => {
    expect(problems(modal([label(input('a', { style: 3 }))]))).toEqual([
      'A text input style is 1 (short) or 2 (paragraph).',
    ]);
    expect(problems(modal([label(input('a', { minLength: 0, maxLength: 4000 }))]))).toEqual([]);
    expect(problems(modal([label(input('a', { maxLength: 4001 }))]))).toHaveLength(1);
    expect(problems(modal([label(input('a', { maxLength: 0 }))]))).toHaveLength(1);
    expect(problems(modal([label(input('a', { minLength: 10, maxLength: 5 }))]))).toEqual([
      'min_length can’t be greater than max_length.',
    ]);
    expect(problems(modal([label(input('a', { value: 'abcdef', maxLength: 5 }))]))).toEqual([
      'The value is longer than max_length.',
    ]);
    expect(problems(modal([label(input('a', { placeholder: 'x'.repeat(101) }))]))).toHaveLength(1);
  });

  it('selects in a modal: never disabled, and required ones need min_values ≥ 1', () => {
    expect(problems(modal([label({ type: 5, customId: 'u', disabled: true })]))).toEqual([
      'A modal can’t have disabled components.',
    ]);
    expect(problems(modal([label({ type: 5, customId: 'u', minValues: 0 })]))).toEqual([
      'A required select needs min_values of at least 1.',
    ]);
    expect(
      problems(modal([label({ type: 5, customId: 'u', minValues: 0, required: false })])),
    ).toEqual([]);
  });

  it('custom IDs unique across the modal', () => {
    expect(problems(modal([label(input('a')), label(input('a'))]))).toEqual([
      'Custom IDs must be unique.',
    ]);
  });
});

describe('Discord’s older form', () => {
  it('an action row with a text input and its label becomes a label', () => {
    const legacy = { type: 1, id: 7, components: [input('name', { label: 'Name' })] };
    expect(normalizeLegacyModalComponent(legacy)).toEqual({
      type: 18,
      id: 7,
      label: 'Name',
      component: input('name'),
      fromActionRow: true,
    });
    const parsed = modalSchema.parse(modal([legacy]));
    expect(parsed.components[0]).toMatchObject({ type: 18, label: 'Name', fromActionRow: true });
  });

  it('without its label, or with something else inside, it’s refused', () => {
    expect(problems(modal([{ type: 1, components: [input('name')] }]))).toHaveLength(1);
    expect(
      problems(modal([{ type: 1, components: [input('a', { label: 'A' }), input('b')] }])),
    ).toEqual(['An action row in a modal holds exactly one text input, with its label.']);
    expect(normalizeLegacyModalComponent('nope')).toBe('nope');
  });
});

describe('what the web sends back', () => {
  it('a text or the chosen values, by custom ID', () => {
    expect(modalSubmitFieldSchema.safeParse({ customId: 'a', value: 'Ana' }).success).toBe(true);
    expect(modalSubmitFieldSchema.safeParse({ customId: 'a', values: ['1', '2'] }).success).toBe(
      true,
    );
    expect(
      modalSubmitFieldSchema.safeParse({ customId: 'a', value: 'x'.repeat(4001) }).success,
    ).toBe(false);
    expect(modalSubmitFieldSchema.safeParse({ customId: 'a' }).success).toBe(false);
    expect(
      modalSubmitFieldSchema.safeParse({ customId: 'a', values: Array(26).fill('x') }).success,
    ).toBe(false);
  });
});
