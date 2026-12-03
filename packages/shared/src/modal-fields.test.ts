/**
 * The modal fields of Klang 0.0.28 (U7): file upload (19), radio group (21), checkbox group (22)
 * and checkbox (23), with Discord's limits, and what a person sends for them.
 */
import { describe, expect, it } from 'vitest';

import { checkModalSubmission } from './component-interactions.js';
import {
  allowedExtensions,
  FILE_TYPE_GROUPS,
  fileExtension,
  fileMatchesTypes,
  modalSchema,
  modalSubmitFieldSchema,
  type ModalComponent,
} from './modals.js';

const label = (component: unknown, extra: Record<string, unknown> = {}) => ({
  type: 18,
  label: 'A field',
  component,
  ...extra,
});
const modal = (components: unknown[]) => ({ customId: 'form', title: 'Survey', components });

function problems(value: unknown): string[] {
  const result = modalSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

const options = (n: number) =>
  Array.from({ length: n }, (_, index) => ({
    label: `O${String(index)}`,
    value: `o${String(index)}`,
  }));

describe('the schemas', () => {
  it('they go inside a label, and only there', () => {
    expect(
      problems(
        modal([
          label({ type: 19, customId: 'f' }),
          label({ type: 21, customId: 'r', options: options(2) }),
          label({ type: 22, customId: 'g', options: options(1) }),
          label({ type: 23, customId: 'c', default: true }),
        ]),
      ),
    ).toEqual([]);
    expect(problems(modal([{ type: 21, customId: 'r', options: options(2) }]))).toEqual([
      'Radio groups only go in modals, inside a label.',
    ]);
  });

  it('a radio group: 2-10 options, unique values, one default at most', () => {
    expect(problems(modal([label({ type: 21, customId: 'r', options: options(1) })]))).toHaveLength(
      1,
    );
    expect(
      problems(modal([label({ type: 21, customId: 'r', options: options(11) })])),
    ).toHaveLength(1);
    expect(
      problems(
        modal([
          label({
            type: 21,
            customId: 'r',
            options: [
              { label: 'A', value: 'a', default: true },
              { label: 'B', value: 'b', default: true },
            ],
          }),
        ]),
      ),
    ).toEqual(['A radio group can have only one default option.']);
    expect(
      problems(
        modal([
          label({
            type: 21,
            customId: 'r',
            options: [
              { label: 'A', value: 'a' },
              { label: 'B', value: 'a' },
            ],
          }),
        ]),
      ),
    ).toEqual(['Option values must be unique.']);
    expect(
      problems(
        modal([
          label({
            type: 21,
            customId: 'r',
            options: [
              { label: 'x'.repeat(101), value: 'a' },
              { label: 'B', value: 'b' },
            ],
          }),
        ]),
      ),
    ).toHaveLength(1);
  });

  it('a checkbox group: 1-10 options, min ≤ max, required against min 0', () => {
    expect(
      problems(modal([label({ type: 22, customId: 'g', options: options(11) })])),
    ).toHaveLength(1);
    expect(
      problems(
        modal([
          label({ type: 22, customId: 'g', options: options(3), minValues: 3, maxValues: 2 }),
        ]),
      ),
    ).toEqual(['min_values can’t be greater than max_values.']);
    expect(
      problems(modal([label({ type: 22, customId: 'g', options: options(2), minValues: 3 })])),
    ).toContain('min_values can’t be greater than the number of options.');
    expect(
      problems(modal([label({ type: 22, customId: 'g', options: options(2), minValues: 0 })])),
    ).toEqual(['A required field needs min_values of at least 1.']);
    expect(
      problems(
        modal([
          label({ type: 22, customId: 'g', options: options(2), minValues: 0, required: false }),
        ]),
      ),
    ).toEqual([]);
    expect(
      problems(
        modal([
          label({
            type: 22,
            customId: 'g',
            maxValues: 1,
            options: [
              { label: 'A', value: 'a', default: true },
              { label: 'B', value: 'b', default: true },
            ],
          }),
        ]),
      ),
    ).toEqual(['More default options than max_values.']);
  });

  it('a file upload: 0-10 files, min ≤ max, its file types', () => {
    expect(problems(modal([label({ type: 19, customId: 'f', maxValues: 11 })]))).toHaveLength(1);
    expect(problems(modal([label({ type: 19, customId: 'f', minValues: 2 })]))).toEqual([
      'min_values can’t be greater than max_values.',
    ]);
    expect(problems(modal([label({ type: 19, customId: 'f', minValues: 0 })]))).toEqual([
      'A required field needs min_values of at least 1.',
    ]);
    expect(
      problems(modal([label({ type: 19, customId: 'f', fileTypes: ['image', '.PDF', '.tar'] })])),
    ).toEqual([]);
    expect(problems(modal([label({ type: 19, customId: 'f', fileTypes: ['pdf'] })]))).toEqual([
      'A file type is image, video, audio or a dot-prefixed extension such as .pdf.',
    ]);
    expect(
      problems(modal([label({ type: 19, customId: 'f', fileTypes: ['.pdf', '.PDF'] })])),
    ).toEqual(['File types must be unique.']);
    expect(
      problems(modal([label({ type: 19, customId: 'f', fileTypes: Array(11).fill('image') })])),
    ).toHaveLength(1);
    const parsed = modalSchema.parse(
      modal([label({ type: 19, customId: 'f', fileTypes: ['.PDF'] })]),
    );
    const upload = parsed.components[0];
    expect(
      upload?.type === 18 && upload.component.type === 19 ? upload.component.fileTypes : null,
    ).toEqual(['.pdf']);
  });

  it('a checkbox has no `required` (Discord’s rule): it’s dropped', () => {
    const parsed = modalSchema.parse(modal([label({ type: 23, customId: 'c', required: true })]));
    const box = parsed.components[0];
    expect(box?.type === 18 && 'required' in box.component).toBe(false);
  });

  it('what a person sends: a string, null, a boolean, or values', () => {
    expect(modalSubmitFieldSchema.safeParse({ customId: 'r', value: null }).success).toBe(true);
    expect(modalSubmitFieldSchema.safeParse({ customId: 'c', value: false }).success).toBe(true);
    expect(modalSubmitFieldSchema.safeParse({ customId: 'c', value: 1 }).success).toBe(false);
  });
});

describe('file types (by the extension, as Discord filters them)', () => {
  it('a group lets its extensions through; an extension, itself; none, everything', () => {
    expect(fileMatchesTypes('Bug.PNG', ['image'])).toBe(true);
    expect(fileMatchesTypes('bug.png', ['video', '.pdf'])).toBe(false);
    expect(fileMatchesTypes('report.pdf', ['video', '.pdf'])).toBe(true);
    expect(fileMatchesTypes('clip.mov', ['video'])).toBe(true);
    expect(fileMatchesTypes('song.flac', ['audio'])).toBe(true);
    expect(fileMatchesTypes('anything', undefined)).toBe(true);
    expect(fileMatchesTypes('anything', [])).toBe(true);
    expect(fileMatchesTypes('noextension', ['image'])).toBe(false);
    expect(fileMatchesTypes('.png', ['image'])).toBe(false);
  });

  it('the extension, lowercase and with its dot', () => {
    expect(fileExtension('a.tar.GZ')).toBe('.gz');
    expect(fileExtension('a.')).toBe('');
    expect(allowedExtensions(['audio', '.PDF'])).toEqual(
      new Set([...FILE_TYPE_GROUPS.audio, '.pdf']),
    );
  });
});

describe('checkModalSubmission with them', () => {
  const FILE_A = '200000000000000001';
  const FILE_B = '200000000000000002';
  const survey: ModalComponent[] = modalSchema.parse(
    modal([
      label({
        type: 21,
        customId: 'class',
        options: [
          { label: 'Warrior', value: 'warrior' },
          { label: 'Bard', value: 'bard' },
        ],
      }),
      label({
        type: 22,
        customId: 'days',
        minValues: 1,
        maxValues: 2,
        options: [
          { label: 'Monday', value: 'mon' },
          { label: 'Tuesday', value: 'tue' },
          { label: 'Friday', value: 'fri' },
        ],
      }),
      label({ type: 23, customId: 'agree' }),
      label({ type: 19, customId: 'shots', maxValues: 2, fileTypes: ['image'] }),
      label({
        type: 21,
        customId: 'size',
        required: false,
        options: [
          { label: 'S', value: 's' },
          { label: 'L', value: 'l' },
        ],
      }),
    ]),
  ).components;
  const valid = [
    { customId: 'class', value: 'bard' },
    { customId: 'days', values: ['tue', 'mon'] },
    { customId: 'agree', value: true },
    { customId: 'shots', values: [FILE_A, FILE_B] },
  ];
  const check = (fields: unknown[]) =>
    checkModalSubmission(survey, fields as Parameters<typeof checkModalSubmission>[1]);
  const replace = (customId: string, field: unknown) => [
    ...valid.filter((item) => item.customId !== customId),
    ...(field === undefined ? [] : [field]),
  ];

  it('each one as Discord sends it, and the files for the API to check', () => {
    const result = check(valid);
    expect(result.ok && result.fields).toEqual([
      { customId: 'class', componentType: 21, value: 'bard' },
      { customId: 'days', componentType: 22, values: ['tue', 'mon'] },
      { customId: 'agree', componentType: 23, value: true },
      { customId: 'shots', componentType: 19, values: [FILE_A, FILE_B] },
      { customId: 'size', componentType: 21, value: null },
    ]);
    expect(result.ok && result.files.get('shots')?.ids).toEqual([FILE_A, FILE_B]);
    expect(result.ok && result.references.size).toBe(0);
  });

  it('a checkbox not sent is unticked; an optional radio group, empty', () => {
    const result = check(replace('agree', undefined));
    expect(result.ok && result.fields[2]).toEqual({
      customId: 'agree',
      componentType: 23,
      value: false,
    });
    expect(check(replace('size', { customId: 'size', value: null })).ok).toBe(true);
  });

  it('a radio group: one of its options, required by default', () => {
    expect(check(replace('class', { customId: 'class', value: 'wizard' }))).toMatchObject({
      problem: { code: 'not_an_option', customId: 'class' },
    });
    expect(check(replace('class', { customId: 'class', value: null }))).toMatchObject({
      problem: { code: 'missing_required', customId: 'class' },
    });
    expect(check(replace('class', undefined))).toMatchObject({
      problem: { code: 'missing_required', customId: 'class' },
    });
    expect(check(replace('class', { customId: 'class', values: ['bard'] }))).toMatchObject({
      problem: { code: 'wrong_type', customId: 'class' },
    });
    expect(check(replace('class', { customId: 'class', value: true }))).toMatchObject({
      problem: { code: 'wrong_type', customId: 'class' },
    });
  });

  it('a checkbox group: its options, unique, between its bounds', () => {
    expect(check(replace('days', { customId: 'days', values: ['sun'] }))).toMatchObject({
      problem: { code: 'not_an_option', customId: 'days' },
    });
    expect(
      check(replace('days', { customId: 'days', values: ['mon', 'tue', 'fri'] })),
    ).toMatchObject({ problem: { code: 'too_many', customId: 'days' } });
    expect(check(replace('days', { customId: 'days', values: ['mon', 'mon'] }))).toMatchObject({
      problem: { code: 'duplicate_value', customId: 'days' },
    });
    expect(check(replace('days', { customId: 'days', values: [] }))).toMatchObject({
      problem: { code: 'missing_required', customId: 'days' },
    });
  });

  it('a checkbox: a boolean, nothing else', () => {
    expect(check(replace('agree', { customId: 'agree', value: 'yes' }))).toMatchObject({
      problem: { code: 'wrong_type', customId: 'agree' },
    });
    expect(check(replace('agree', { customId: 'agree', values: ['x'] }))).toMatchObject({
      problem: { code: 'wrong_type', customId: 'agree' },
    });
  });

  it('a file upload: ids, unique, between its bounds, required by default', () => {
    expect(
      check(
        replace('shots', { customId: 'shots', values: [FILE_A, FILE_B, '200000000000000003'] }),
      ),
    ).toMatchObject({ problem: { code: 'too_many', customId: 'shots' } });
    expect(check(replace('shots', { customId: 'shots', values: [FILE_A, FILE_A] }))).toMatchObject({
      problem: { code: 'duplicate_value', customId: 'shots' },
    });
    expect(check(replace('shots', { customId: 'shots', values: ['../x'] }))).toMatchObject({
      problem: { code: 'unknown_file', customId: 'shots' },
    });
    expect(check(replace('shots', { customId: 'shots', values: [] }))).toMatchObject({
      problem: { code: 'missing_required', customId: 'shots' },
    });
    expect(check(replace('shots', { customId: 'shots', value: FILE_A }))).toMatchObject({
      problem: { code: 'wrong_type', customId: 'shots' },
    });
  });
});
