/**
 * The modal fields of Klang 0.0.28 (U7) in the web: a radio group, a checkbox group, a checkbox and
 * a file upload. What the form starts with, its mistakes (the same as the server's), what it sends,
 * and what a file input lets the person pick.
 */
import { checkModalSubmission, modalSchema, type ModalComponent } from '@klang/shared';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./api.js', () => ({
  api: { post: vi.fn() },
  ApiRequestError: class extends Error {},
}));

const {
  fieldProblem,
  fileAccept,
  initialModalValues,
  isRequired,
  modalProblems,
  modalSubmitFields,
  problemWithLimit,
  serverFieldProblem,
  valueBounds,
} = await import('./bot-modals.js');

const FILE_A = '200000000000000001';
const FILE_B = '200000000000000002';

const FORM: ModalComponent[] = modalSchema.parse({
  customId: 'bug',
  title: 'Un fallo',
  components: [
    {
      type: 18,
      label: 'Capturas',
      component: { type: 19, customId: 'shots', maxValues: 2, fileTypes: ['image', '.pdf'] },
    },
    {
      type: 18,
      label: 'Dónde',
      component: {
        type: 21,
        customId: 'where',
        options: [
          { label: 'Web', value: 'web' },
          { label: 'Escritorio', value: 'desktop', default: true },
        ],
      },
    },
    {
      type: 18,
      label: 'Qué falló',
      component: {
        type: 22,
        customId: 'what',
        minValues: 1,
        maxValues: 2,
        options: [
          { label: 'Chat', value: 'chat', default: true },
          { label: 'Voz', value: 'voice' },
          { label: 'Vídeo', value: 'video' },
        ],
      },
    },
    { type: 18, label: 'Avísame', component: { type: 23, customId: 'contact', default: true } },
    {
      type: 18,
      label: 'Tamaño',
      component: {
        type: 21,
        customId: 'size',
        required: false,
        options: [
          { label: 'S', value: 's' },
          { label: 'L', value: 'l' },
        ],
      },
    },
  ],
}).components;

const fields = FORM.flatMap((component) => (component.type === 18 ? [component.component] : []));
const [shots, where, what, contact, size] = fields;
if (
  shots?.type !== 19 ||
  where?.type !== 21 ||
  what?.type !== 22 ||
  contact?.type !== 23 ||
  size?.type !== 21
) {
  throw new Error('form');
}

describe('the fields of 0.0.28 in the web', () => {
  it('start with the bot’s defaults, and no files', () => {
    expect(initialModalValues(FORM)).toEqual({
      shots: [],
      where: 'desktop',
      what: ['chat'],
      contact: true,
      size: '',
    });
  });

  it('a checkbox is never required; the rest are by default', () => {
    expect(isRequired(contact)).toBe(false);
    expect(isRequired(where)).toBe(true);
    expect(isRequired(size)).toBe(false);
    expect(isRequired(shots)).toBe(true);
  });

  it('their bounds: a checkbox group’s max is its options by default, a file upload’s one', () => {
    expect(valueBounds(what)).toEqual({ min: 1, max: 2 });
    expect(valueBounds(shots)).toEqual({ min: 1, max: 2 });
    const [loose] = modalSchema.parse({
      customId: 'x',
      title: 'x',
      components: [
        {
          type: 18,
          label: 'x',
          component: {
            type: 22,
            customId: 'g',
            required: false,
            minValues: 0,
            options: [
              { label: 'A', value: 'a' },
              { label: 'B', value: 'b' },
            ],
          },
        },
      ],
    }).components;
    if (loose?.type !== 18 || loose.component.type !== 22) throw new Error('loose');
    expect(valueBounds(loose.component)).toEqual({ min: 0, max: 2 });
  });

  it('every mistake, with the number it needs', () => {
    expect(
      modalProblems(FORM, { shots: [], where: '', what: [], contact: false, size: '' }),
    ).toEqual({
      shots: { code: 'missing_required' },
      where: { code: 'missing_required' },
      what: { code: 'missing_required' },
    });
    expect(fieldProblem(shots, [FILE_A, FILE_B, '200000000000000003'])).toEqual({
      code: 'too_many',
      limit: 2,
    });
    expect(fieldProblem(what, ['chat', 'voice', 'video'])).toEqual({ code: 'too_many', limit: 2 });
    expect(fieldProblem(what, ['sun'])).toEqual({ code: 'not_an_option' });
    expect(fieldProblem(where, 'mobile')).toEqual({ code: 'not_an_option' });
    expect(fieldProblem(contact, false)).toBeNull();
    expect(problemWithLimit(shots, 'too_few')).toEqual({ code: 'too_few', limit: 1 });
    expect(problemWithLimit(where, 'not_an_option')).toEqual({ code: 'not_an_option' });
  });

  it('send what the server takes: an option or null, a boolean, values', () => {
    expect(
      modalSubmitFields(FORM, {
        shots: [FILE_A],
        where: 'web',
        what: ['voice'],
        contact: false,
        size: '',
      }),
    ).toEqual([
      { customId: 'shots', values: [FILE_A] },
      { customId: 'where', value: 'web' },
      { customId: 'what', values: ['voice'] },
      { customId: 'contact', value: false },
      { customId: 'size', value: null },
    ]);
  });

  it('agree with the server’s check', () => {
    const base = { shots: [FILE_A], where: 'web', what: ['chat'], contact: true, size: '' };
    const cases = [
      base,
      { ...base, shots: [] },
      { ...base, shots: [FILE_A, FILE_B, '200000000000000003'] },
      { ...base, where: '' },
      { ...base, where: 'mobile' },
      { ...base, what: [] },
      { ...base, what: ['chat', 'voice', 'video'] },
      { ...base, what: ['sun'] },
      { ...base, size: 'l' },
      { ...base, contact: false },
    ];
    for (const values of cases) {
      const client = modalProblems(FORM, values);
      const server = checkModalSubmission(FORM, modalSubmitFields(FORM, values));
      expect(Object.keys(client).length === 0, JSON.stringify(values)).toBe(server.ok);
      if (!server.ok) expect(client[server.problem.customId]?.code).toBe(server.problem.code);
    }
  });

  it('a file input takes the extensions of its types, or anything', () => {
    expect(fileAccept(['image', '.pdf'])?.split(',')).toEqual([
      '.png',
      '.gif',
      '.jpg',
      '.jpeg',
      '.jfif',
      '.webp',
      '.avif',
      '.pdf',
    ]);
    expect(fileAccept(undefined)).toBeUndefined();
  });

  it('the server’s file problems point at their field', () => {
    for (const code of ['unknown_file', 'file_too_large', 'file_type']) {
      expect(serverFieldProblem({ problem: { code, customId: 'shots' } })).toEqual({
        code,
        customId: 'shots',
      });
    }
  });
});
