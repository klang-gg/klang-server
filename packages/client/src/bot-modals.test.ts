import type { InteractionModalPayload } from '@klang/protocol';
import {
  ErrorCode,
  checkModalSubmission,
  modalSchema,
  type Modal,
  type ModalComponent,
} from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('./api.js', () => ({
  api: { post: (path: string, body: unknown) => post(path, body) },
  ApiRequestError: class extends Error {
    readonly code: number;
    readonly details: unknown;
    constructor(code: number, details: unknown, message: string) {
      super(message);
      this.code = code;
      this.details = details;
    }
  },
}));

const { ApiRequestError } = (await import('./api.js')) as unknown as {
  ApiRequestError: new (code: number, details: unknown, message: string) => Error;
};
const { addPending, startComponentClick, useInteractions } = await import('./interactions.js');
const {
  closeModal,
  fieldProblem,
  initialModalValues,
  modalProblems,
  modalSubmitFields,
  onInteractionModal,
  registerModalHost,
  serverFieldProblem,
  showsCounter,
  submitModal,
  useBotModal,
} = await import('./bot-modals.js');

const APP = { id: '9', name: 'Formas', iconUrl: null };
let nonces = 0;
const nonce = (): string => `modal-${String(++nonces)}`;
const CHANNEL = '500';

/** A modal as the bot sends it, read with the shared schema (the API stores it so). */
function modal(components: unknown[]): Modal {
  return modalSchema.parse({ customId: 'form', title: 'Tu opinión', components });
}

const FORM = modal([
  { type: 10, content: 'Cuéntanos **qué tal**.' },
  {
    type: 18,
    label: 'Nombre',
    component: { type: 4, customId: 'name', style: 1, minLength: 2, maxLength: 20 },
  },
  {
    type: 18,
    label: 'Opinión',
    description: 'Lo que quieras',
    component: { type: 4, customId: 'opinion', style: 2, required: false, value: 'Bien' },
  },
  {
    type: 18,
    label: 'Color',
    component: {
      type: 3,
      customId: 'colour',
      minValues: 1,
      maxValues: 2,
      options: [
        { label: 'Rojo', value: 'red', default: true },
        { label: 'Verde', value: 'green' },
        { label: 'Azul', value: 'blue' },
      ],
    },
  },
  {
    type: 18,
    label: 'Quién',
    component: { type: 5, customId: 'who', required: false },
  },
]);

function payload(nonce: string | null, components = FORM.components): InteractionModalPayload {
  return {
    id: '800',
    nonce,
    channelId: CHANNEL,
    applicationId: APP.id,
    customId: 'form',
    title: 'Tu opinión',
    components,
  };
}

beforeEach(() => {
  post.mockReset();
  useInteractions.setState({
    pending: {},
    clicks: {},
    ephemeral: {},
    rows: {},
    autocomplete: null,
  });
  useBotModal.setState({ open: null, shown: false, hosts: {} });
});

describe('opening a modal', () => {
  it('only in the tab whose command it answers', () => {
    onInteractionModal(payload('someone-elses'));
    expect(useBotModal.getState().open).toBeNull();
    onInteractionModal(payload(null));
    expect(useBotModal.getState().open).toBeNull();

    addPending({ nonce: 'n1', channelId: CHANNEL, application: APP, command: 'opinion' });
    onInteractionModal(payload('n1'));
    const state = useBotModal.getState();
    expect(state.shown).toBe(true);
    expect(state.open?.origin).toEqual({
      kind: 'command',
      application: APP,
      command: 'opinion',
      contextMenu: false,
    });
  });

  it('or whose component it answers, with the message pressed', () => {
    startComponentClick({
      nonce: 'n2',
      messageId: '700',
      channelId: CHANNEL,
      customId: 'open',
      application: APP,
    });
    onInteractionModal(payload('n2'));
    expect(useBotModal.getState().open?.origin).toEqual({
      kind: 'component',
      application: APP,
      messageId: '700',
      customId: 'open',
    });
  });

  it('closing keeps it for the animation, and only closes that one', () => {
    addPending({ nonce: 'n1', channelId: CHANNEL, application: APP, command: 'opinion' });
    onInteractionModal(payload('n1'));
    closeModal('another');
    expect(useBotModal.getState().shown).toBe(true);
    closeModal('800');
    expect(useBotModal.getState().shown).toBe(false);
    expect(useBotModal.getState().open?.modal.id).toBe('800');
  });

  it('the first conversation of a channel hosts it', () => {
    const first = registerModalHost(CHANNEL, 'a');
    const second = registerModalHost(CHANNEL, 'b');
    expect(useBotModal.getState().hosts[CHANNEL]).toEqual(['a', 'b']);
    first();
    expect(useBotModal.getState().hosts[CHANNEL]).toEqual(['b']);
    second();
    expect(useBotModal.getState().hosts[CHANNEL]).toBeUndefined();
  });
});

describe('the fields', () => {
  it('start with the prefilled text and the default choices', () => {
    expect(initialModalValues(FORM.components)).toEqual({
      name: '',
      opinion: 'Bien',
      colour: ['red'],
      who: [],
    });
  });

  it('every mistake at once, with the number it needs', () => {
    expect(modalProblems(FORM.components, { name: 'A', opinion: '', colour: [], who: [] })).toEqual(
      {
        name: { code: 'too_short', limit: 2 },
        colour: { code: 'missing_required' },
      },
    );
    expect(
      modalProblems(FORM.components, {
        name: '',
        opinion: '',
        colour: ['red', 'green', 'blue'],
        who: [],
      }),
    ).toEqual({
      name: { code: 'missing_required' },
      colour: { code: 'too_many', limit: 2 },
    });
    expect(
      modalProblems(FORM.components, { name: 'Ana', opinion: '', colour: ['red'], who: ['1'] }),
    ).toEqual({});
  });

  it('a text over its limit, a value that isn’t an option, an optional select', () => {
    const [, name, , colour, who] = FORM.components as ModalComponent[];
    if (name?.type !== 18 || colour?.type !== 18 || who?.type !== 18) throw new Error('form');
    expect(fieldProblem(name.component, 'x'.repeat(21))).toEqual({ code: 'too_long', limit: 20 });
    expect(fieldProblem(colour.component, ['pink'])).toEqual({ code: 'not_an_option' });
    expect(fieldProblem(who.component, [])).toBeNull();
    expect(fieldProblem(who.component, ['1', '2'])).toEqual({ code: 'too_many', limit: 1 });
  });

  it('agree with the server’s check on what can be sent', () => {
    const cases = [
      { name: 'Ana', opinion: '', colour: ['red'], who: [] },
      { name: 'A', opinion: '', colour: ['red'], who: [] },
      { name: '', opinion: 'x', colour: ['red'], who: [] },
      { name: 'Ana', opinion: '', colour: [], who: [] },
      { name: 'Ana', opinion: '', colour: ['red', 'green', 'blue'], who: [] },
      { name: 'Ana', opinion: '', colour: ['pink'], who: [] },
      { name: 'Ana', opinion: '', colour: ['red'], who: ['1', '2'] },
      { name: 'x'.repeat(21), opinion: '', colour: ['red'], who: [] },
    ];
    for (const values of cases) {
      const client = modalProblems(FORM.components, values);
      const server = checkModalSubmission(
        FORM.components,
        modalSubmitFields(FORM.components, values),
      );
      expect(Object.keys(client).length === 0, JSON.stringify(values)).toBe(server.ok);
      if (!server.ok) expect(client[server.problem.customId]?.code).toBe(server.problem.code);
    }
  });

  it('go in order, every one, empty if left so', () => {
    expect(
      modalSubmitFields(FORM.components, { name: 'Ana', opinion: '', colour: ['red'], who: [] }),
    ).toEqual([
      { customId: 'name', value: 'Ana' },
      { customId: 'opinion', value: '' },
      { customId: 'colour', values: ['red'] },
      { customId: 'who', values: [] },
    ]);
  });

  it('the counter shows near the limit', () => {
    expect(showsCounter(79, 100)).toBe(false);
    expect(showsCounter(80, 100)).toBe(true);
    expect(showsCounter(4000, 4000)).toBe(true);
  });

  it('the field a 2113 points at', () => {
    expect(serverFieldProblem({ problem: { code: 'unknown_reference', customId: 'who' } })).toEqual(
      { code: 'unknown_reference', customId: 'who' },
    );
    expect(serverFieldProblem({ problem: { code: 'nonsense', customId: 'who' } })).toBeNull();
    expect(serverFieldProblem(null)).toBeNull();
  });
});

describe('sending it', () => {
  const values = { name: 'Ana', opinion: '', colour: ['red'], who: [] };

  function openFromCommand() {
    addPending({ nonce: 'n1', channelId: CHANNEL, application: APP, command: 'opinion' });
    onInteractionModal(payload('n1'));
    // The modal's own interaction ended (`INTERACTION_SUCCESS` comes after it).
    useInteractions.setState({ pending: {}, rows: {} });
    const open = useBotModal.getState().open;
    if (open === null) throw new Error('not open');
    return open;
  }

  it('from a command: the command’s row waits, with the id of the new interaction', async () => {
    const open = openFromCommand();
    post.mockResolvedValueOnce({ id: '900' });
    const result = submitModal(open, values, nonce());
    // The row is there before the answer: the bot's reply can come first.
    const rows = Object.values(useInteractions.getState().pending);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: 'opinion', phase: 'sending', id: null });
    expect(await result).toEqual({ ok: true });
    expect(post).toHaveBeenCalledWith('/api/v1/interactions', {
      kind: 'modal_submit',
      interactionId: '800',
      fields: modalSubmitFields(open.modal.components, values),
      nonce: rows[0]?.nonce,
    });
    expect(Object.values(useInteractions.getState().pending)[0]?.id).toBe('900');
  });

  it('from a component: that message’s controls wait', async () => {
    startComponentClick({
      nonce: 'n2',
      messageId: '700',
      channelId: CHANNEL,
      customId: 'open',
      application: APP,
    });
    onInteractionModal(payload('n2'));
    useInteractions.setState({ clicks: {} });
    const open = useBotModal.getState().open;
    if (open === null) throw new Error('not open');
    post.mockResolvedValueOnce({ id: '901' });
    const result = submitModal(open, values, nonce());
    expect(useInteractions.getState().clicks['700']).toMatchObject({
      customId: 'open',
      phase: 'sending',
    });
    await result;
    expect(useInteractions.getState().clicks['700']?.id).toBe('901');
  });

  it('a field the server refuses (2113): the row goes and the field is named', async () => {
    const open = openFromCommand();
    post.mockRejectedValueOnce(
      new ApiRequestError(
        ErrorCode.INVALID_MODAL_FIELDS,
        { problem: { code: 'too_many', customId: 'colour' } },
        'invalid',
      ),
    );
    expect(await submitModal(open, values, nonce())).toEqual({
      ok: false,
      kind: 'field',
      customId: 'colour',
      problem: { code: 'too_many', limit: 2 },
    });
    expect(useInteractions.getState().pending).toEqual({});
  });

  it('expired or already sent (5084): gone', async () => {
    const open = openFromCommand();
    post.mockRejectedValueOnce(new ApiRequestError(ErrorCode.UNKNOWN_MODAL, undefined, 'gone'));
    expect(await submitModal(open, values, nonce())).toEqual({ ok: false, kind: 'gone' });
    expect(useInteractions.getState().pending).toEqual({});
  });

  it('anything else: its message, and the modal stays', async () => {
    const open = openFromCommand();
    post.mockRejectedValueOnce(new ApiRequestError(ErrorCode.RATE_LIMITED, undefined, 'Slow down'));
    expect(await submitModal(open, values, nonce())).toEqual({
      ok: false,
      kind: 'other',
      message: 'Slow down',
    });
    post.mockRejectedValueOnce(new TypeError('network'));
    expect(await submitModal(open, values, nonce())).toEqual({
      ok: false,
      kind: 'other',
      message: null,
    });
  });
});
