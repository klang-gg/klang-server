import { describe, expect, it } from 'vitest';

import { getEntitlements } from './entitlements.js';
import {
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  type GuildContext,
  type MemberContext,
} from './permissions.js';
import {
  MAX_TICKET_TYPES,
  TICKET_PERMISSIONS,
  openTicketSchema,
  ticketButtons,
  createTicketPanelSchema,
  updateTicketPanelSchema,
  isTicketTeamMember,
  ticketTypeUnavailableReason,
  transferRefusalReason,
  ticketChannelName,
  canActOnTicket,
  ticketSupportRoles,
  validateTicketAnswers,
  type TicketAction,
  type TransferTargetInfo,
  type TicketQuestion,
} from './tickets.js';

type AnswersFailure = Partial<Extract<ReturnType<typeof validateTicketAnswers>, { ok: false }>>;
type ActionInput = Parameters<typeof canActOnTicket>[0];
type Who = Partial<ActionInput>;
type TargetInfo = TransferTargetInfo | null;
type ButtonsInput = Parameters<typeof ticketButtons>[0];

const EVERYONE = { id: '1', permissions: DEFAULT_EVERYONE_PERMISSIONS, position: 0 };
const SERVER: GuildContext = { type: 'server', ownerId: '900', everyoneRole: EVERYONE };

function person(
  userId: string,
  permissions: bigint,
  timedOutUntil: number | null = null,
): MemberContext {
  return {
    userId,
    roles: [{ id: `r${userId}`, permissions, position: 5 }],
    timedOutUntil,
  };
}

const ticketType = (partial: Record<string, unknown> = {}) => ({
  id: 'soporte',
  label: 'Soporte',
  ...partial,
});

describe('validating a panel', () => {
  const base = { channelId: '10', title: 'Ayuda', options: [ticketType()] };

  it('fills in what is missing with its defaults', () => {
    const parsed = createTicketPanelSchema.parse(base);
    expect(parsed.description).toBe('');
    expect(parsed.options[0]).toEqual({
      id: 'soporte',
      label: 'Soporte',
      supportRoleIds: [],
      questions: [],
      maxOpenPerUser: 1,
    });
  });

  it('1 to 5 types, without repeating an id', () => {
    expect(createTicketPanelSchema.safeParse({ ...base, options: [] }).success).toBe(false);
    const six = Array.from({ length: MAX_TICKET_TYPES + 1 }, (_, i) =>
      ticketType({ id: `t${String(i)}` }),
    );
    expect(createTicketPanelSchema.safeParse({ ...base, options: six }).success).toBe(false);
    expect(
      createTicketPanelSchema.safeParse({ ...base, options: [ticketType(), ticketType()] }).success,
    ).toBe(false);
  });

  it('a type id is short, lowercase letters, digits or dashes', () => {
    for (const id of ['', 'Soporte', 'con espacio', 'a'.repeat(17), 'ñ']) {
      expect(
        createTicketPanelSchema.safeParse({ ...base, options: [ticketType({ id })] }).success,
      ).toBe(false);
    }
    expect(
      createTicketPanelSchema.safeParse({ ...base, options: [ticketType({ id: 'apel-2' })] })
        .success,
    ).toBe(true);
  });

  it('a one-line title and labels with their length', () => {
    expect(createTicketPanelSchema.safeParse({ ...base, title: 'a\nb' }).success).toBe(false);
    expect(createTicketPanelSchema.safeParse({ ...base, title: 'a'.repeat(101) }).success).toBe(
      false,
    );
    expect(
      createTicketPanelSchema.safeParse({
        ...base,
        options: [ticketType({ label: 'a'.repeat(81) })],
      }).success,
    ).toBe(false);
  });

  it('0-10 support roles without repeats, and maxOpenPerUser from 1 to 5', () => {
    const roles = Array.from({ length: 11 }, (_, i) => String(100 + i));
    expect(
      createTicketPanelSchema.safeParse({
        ...base,
        options: [ticketType({ supportRoleIds: roles })],
      }).success,
    ).toBe(false);
    expect(
      createTicketPanelSchema.safeParse({
        ...base,
        options: [ticketType({ supportRoleIds: ['5', '5'] })],
      }).success,
    ).toBe(false);
    for (const maxOpenPerUser of [0, 6, 1.5]) {
      expect(
        createTicketPanelSchema.safeParse({ ...base, options: [ticketType({ maxOpenPerUser })] })
          .success,
      ).toBe(false);
    }
  });

  it('0-5 questions, with a 45 label and without repeating an id', () => {
    const question = (id: string, partial: Record<string, unknown> = {}) => ({
      id,
      label: '¿Qué pasa?',
      ...partial,
    });
    const parsed = createTicketPanelSchema.parse({
      ...base,
      options: [ticketType({ questions: [question('q1')] })],
    });
    expect(parsed.options[0]?.questions[0]).toEqual({
      id: 'q1',
      label: '¿Qué pasa?',
      placeholder: '',
      style: 'short',
      required: true,
    });
    const six = Array.from({ length: 6 }, (_, i) => question(`q${String(i)}`));
    expect(
      createTicketPanelSchema.safeParse({ ...base, options: [ticketType({ questions: six })] })
        .success,
    ).toBe(false);
    expect(
      createTicketPanelSchema.safeParse({
        ...base,
        options: [ticketType({ questions: [question('q1'), question('q1')] })],
      }).success,
    ).toBe(false);
    expect(
      createTicketPanelSchema.safeParse({
        ...base,
        options: [ticketType({ questions: [question('q1', { label: 'a'.repeat(46) })] })],
      }).success,
    ).toBe(false);
  });

  it('closed objects: nothing outside the contract, and editing carries no channel', () => {
    expect(createTicketPanelSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(
      createTicketPanelSchema.safeParse({ ...base, options: [ticketType({ raro: true })] }).success,
    ).toBe(false);
    expect(updateTicketPanelSchema.safeParse(base).success).toBe(false);
    const { channelId: _channel, ...withoutChannel } = base;
    expect(updateTicketPanelSchema.safeParse(withoutChannel).success).toBe(true);
  });

  it('opening: the type and up to five answers of 1000 at most', () => {
    expect(openTicketSchema.parse({ optionId: 'soporte' }).answers).toEqual([]);
    expect(
      openTicketSchema.safeParse({
        optionId: 'soporte',
        answers: [{ questionId: 'q1', answer: 'a'.repeat(1001) }],
      }).success,
    ).toBe(false);
  });
});

describe('validating the answers', () => {
  const questions: TicketQuestion[] = [
    { id: 'q1', label: 'Usuario', placeholder: '', style: 'short', required: true },
    { id: 'q2', label: 'Qué ha pasado', placeholder: '', style: 'long', required: true },
    { id: 'q3', label: 'Algo más', placeholder: '', style: 'short', required: false },
  ];

  it('stores the copied question and the answer, in the questions order', () => {
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q2', answer: '  Me han\nbaneado  ' },
        { questionId: 'q1', answer: 'bea' },
      ]),
    ).toEqual({
      ok: true,
      answers: [
        { question: 'Usuario', answer: 'bea' },
        { question: 'Qué ha pasado', answer: 'Me han\nbaneado' },
      ],
    });
  });

  it('no questions, no answers', () => {
    expect(validateTicketAnswers([], [])).toEqual({ ok: true, answers: [] });
  });

  it('a required one left unanswered (or only spaces) is not valid', () => {
    expect(validateTicketAnswers(questions, [{ questionId: 'q1', answer: 'bea' }])).toMatchObject({
      ok: false,
      questionId: 'q2',
      reason: 'missing',
    } satisfies AnswersFailure);
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q1', answer: '   ' },
        { questionId: 'q2', answer: 'x' },
      ]),
    ).toMatchObject({ ok: false, questionId: 'q1', reason: 'missing' } satisfies AnswersFailure);
  });

  it('a short one is one line and 200 at most; a long one, 1000', () => {
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q1', answer: 'a\nb' },
        { questionId: 'q2', answer: 'x' },
      ]),
    ).toMatchObject({ ok: false, reason: 'multiple_lines' } satisfies AnswersFailure);
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q1', answer: 'a'.repeat(201) },
        { questionId: 'q2', answer: 'x' },
      ]),
    ).toMatchObject({ ok: false, reason: 'too_long' } satisfies AnswersFailure);
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q1', answer: 'a'.repeat(200) },
        { questionId: 'q2', answer: 'b'.repeat(1000) },
      ]).ok,
    ).toBe(true);
  });

  it('an answer to a question that does not exist, or repeated, is not valid', () => {
    expect(validateTicketAnswers(questions, [{ questionId: 'q9', answer: 'x' }])).toMatchObject({
      ok: false,
      questionId: 'q9',
      reason: 'unknown',
    } satisfies AnswersFailure);
    expect(
      validateTicketAnswers(questions, [
        { questionId: 'q1', answer: 'x' },
        { questionId: 'q1', answer: 'y' },
      ]),
    ).toMatchObject({ ok: false, reason: 'repeated' } satisfies AnswersFailure);
  });
});

describe('why a ticket type cannot open', () => {
  it('with the category deleted, it does not open', () => {
    expect(
      ticketTypeUnavailableReason({
        categoryExists: false,
        responsible: person('2', Permission.MANAGE_GUILD),
        guild: SERVER,
      }),
    ).toBe('category_deleted');
  });

  it('without the responsible person inside, it does not open', () => {
    expect(
      ticketTypeUnavailableReason({ categoryExists: true, responsible: null, guild: SERVER }),
    ).toBe('no_manager');
  });

  it('the responsible person needs MANAGE_GUILD (the owner always, and timed out does not count)', () => {
    expect(
      ticketTypeUnavailableReason({
        categoryExists: true,
        responsible: person('2', Permission.MANAGE_GUILD),
        guild: SERVER,
      }),
    ).toBeNull();
    expect(
      ticketTypeUnavailableReason({
        categoryExists: true,
        responsible: person('2', Permission.MANAGE_ROLES),
        guild: SERVER,
      }),
    ).toBe('manager_lacks_permission');
    expect(
      ticketTypeUnavailableReason({
        categoryExists: true,
        responsible: person('900', 0n),
        guild: SERVER,
      }),
    ).toBeNull();
    expect(
      ticketTypeUnavailableReason({
        categoryExists: true,
        responsible: person('2', Permission.MANAGE_GUILD, Date.now() + 60_000),
        guild: SERVER,
      }),
    ).toBe('manager_lacks_permission');
  });
});

describe('the ticket team', () => {
  it('support roles come from the type; without it, from the role overwrites that see the channel', () => {
    expect(
      ticketSupportRoles({
        type: { supportRoleIds: ['5', '1'] },
        roleOverwrites: [{ targetId: '7', allow: Permission.VIEW_CHANNEL }],
        everyoneRoleId: '1',
      }),
    ).toEqual(['5']);
    expect(
      ticketSupportRoles({
        type: undefined,
        roleOverwrites: [
          { targetId: '7', allow: TICKET_PERMISSIONS },
          { targetId: '8', allow: Permission.SEND_MESSAGES },
          { targetId: '1', allow: Permission.VIEW_CHANNEL },
        ],
        everyoneRoleId: '1',
      }),
    ).toEqual(['7']);
  });

  it('whoever has a support role or MANAGE_CHANNELS in the channel is on the team', () => {
    expect(
      isTicketTeamMember({ channelPermissions: 0n, ownRoles: ['5'], supportRoles: ['5'] }),
    ).toBe(true);
    expect(
      isTicketTeamMember({
        channelPermissions: Permission.MANAGE_CHANNELS | Permission.VIEW_CHANNEL,
        ownRoles: [],
        supportRoles: ['5'],
      }),
    ).toBe(true);
    expect(
      isTicketTeamMember({
        channelPermissions: Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES,
        ownRoles: ['6'],
        supportRoles: ['5'],
      }),
    ).toBe(false);
  });
});

describe('who can do what on a ticket', () => {
  const all: TicketAction[] = ['claim', 'transfer', 'close', 'reopen', 'delete', 'add', 'remove'];
  const decide = (action: TicketAction, who: Who, status: 'open' | 'closed' = 'open') =>
    canActOnTicket({ action, status, timedOut: false, ...who } as ActionInput);

  it('the team does everything, each thing in its status', () => {
    const team: Who = { isTeam: true, isOpener: false };
    for (const action of ['claim', 'transfer', 'close', 'delete', 'add', 'remove'] as const) {
      expect(decide(action, team)).toBe('yes');
    }
    expect(decide('reopen', team)).toBe('status');
    expect(decide('reopen', team, 'closed')).toBe('yes');
    expect(decide('delete', team, 'closed')).toBe('yes');
    for (const action of ['claim', 'transfer', 'close', 'add', 'remove'] as const) {
      expect(decide(action, team, 'closed')).toBe('status');
    }
  });

  it('the opener only closes it (handing it over, only if also on the team)', () => {
    const opener: Who = { isTeam: false, isOpener: true };
    expect(decide('close', opener)).toBe('yes');
    for (const action of ['claim', 'transfer', 'reopen', 'delete', 'add', 'remove'] as const) {
      expect(decide(action, opener)).toBe('no');
      expect(decide(action, opener, 'closed')).toBe('no');
    }
    expect(decide('transfer', { isTeam: true, isOpener: true })).toBe('yes');
  });

  it('an outsider can do nothing', () => {
    for (const action of all) {
      expect(decide(action, { isTeam: false, isOpener: false })).toBe('no');
      expect(decide(action, { isTeam: false, isOpener: false }, 'closed')).toBe('no');
    }
  });

  it('timed out and the opener: only closing their own, open (to appeal and finish)', () => {
    const timedOutOpener: Who = { isTeam: false, isOpener: true, timedOut: true };
    expect(decide('close', timedOutOpener)).toBe('yes');
    expect(decide('close', timedOutOpener, 'closed')).toBe('status');
    for (const action of ['claim', 'transfer', 'reopen', 'delete', 'add', 'remove'] as const) {
      expect(decide(action, timedOutOpener)).toBe('no');
      expect(decide(action, timedOutOpener, 'closed')).toBe('no');
    }
  });

  it('timed out and on the team: nothing of the team while it lasts (if also the opener, only closing)', () => {
    const timedOutTeam: Who = { isTeam: true, isOpener: false, timedOut: true };
    for (const action of all) {
      expect(decide(action, timedOutTeam)).toBe('no');
      expect(decide(action, timedOutTeam, 'closed')).toBe('no');
    }
    const both: Who = { isTeam: true, isOpener: true, timedOut: true };
    expect(decide('close', both)).toBe('yes');
    for (const action of ['claim', 'transfer', 'reopen', 'delete', 'add', 'remove'] as const) {
      expect(decide(action, both)).toBe('no');
    }
  });

  it('timed out and an outsider (someone added): nothing', () => {
    for (const action of all) {
      expect(decide(action, { isTeam: false, isOpener: false, timedOut: true })).toBe('no');
    }
  });
});

describe('who a ticket can be handed to', () => {
  const onTeam: NonNullable<TargetInfo> = { isTeam: true, seesChannel: true, timedOut: false };
  const transfer = (
    target: string,
    targetInfo: TargetInfo = onTeam,
    handledBy: string | null = '2',
  ) => transferRefusalReason({ self: '1', target, handledBy, targetInfo });

  it('to a team member who sees the channel, yes, whether someone handles it or nobody', () => {
    expect(transfer('3')).toBeNull();
    expect(transfer('3', onTeam, null)).toBeNull();
    // Whoever handles it now can also hand it to someone else (`yo` hands it over, here 1).
    expect(
      transferRefusalReason({ self: '2', target: '3', handledBy: '2', targetInfo: onTeam }),
    ).toBe(null);
  });

  it('to whoever already handles it, or to you, no', () => {
    expect(transfer('2')).toBe('already_handling');
    expect(transfer('1', onTeam, null)).toBe('self');
    // If you already handle it, that's what is said.
    expect(transfer('1', onTeam, '1')).toBe('already_handling');
  });

  it('to someone outside the server, or not on the team, no', () => {
    expect(transfer('3', null)).toBe('not_member');
    expect(transfer('3', { ...onTeam, isTeam: false })).toBe('not_on_team');
    // On the team through a role the panel added later: they don't see the channel.
    expect(transfer('3', { ...onTeam, seesChannel: false })).toBe('not_on_team');
  });

  it('to someone timed out, no: they could not handle it', () => {
    expect(transfer('3', { ...onTeam, timedOut: true })).toBe('timed_out');
  });
});

describe('the ticket buttons', () => {
  it('the current ones, by status and who you are', () => {
    const base = {
      timedOut: false,
      handledByMe: false,
    } satisfies Partial<ButtonsInput>;
    expect(ticketButtons({ ...base, status: 'open', isTeam: true, isOpener: false })).toEqual([
      'claim',
      'close',
      'delete',
    ]);
    expect(
      ticketButtons({
        ...base,
        status: 'open',
        isTeam: true,
        isOpener: false,
        handledByMe: true,
      }),
    ).toEqual(['close', 'delete']);
    expect(ticketButtons({ ...base, status: 'closed', isTeam: true, isOpener: false })).toEqual([
      'reopen',
      'delete',
    ]);
    expect(ticketButtons({ ...base, status: 'open', isTeam: false, isOpener: true })).toEqual([
      'close',
    ]);
    expect(ticketButtons({ ...base, status: 'open', isTeam: false, isOpener: false })).toEqual([]);
  });

  it('timed out: the opener sees "Close ticket"; the timed-out team, nothing', () => {
    const timedOut = {
      timedOut: true,
      handledByMe: false,
    } satisfies Partial<ButtonsInput>;
    expect(ticketButtons({ ...timedOut, status: 'open', isTeam: false, isOpener: true })).toEqual([
      'close',
    ]);
    expect(ticketButtons({ ...timedOut, status: 'open', isTeam: true, isOpener: false })).toEqual(
      [],
    );
    expect(ticketButtons({ ...timedOut, status: 'closed', isTeam: true, isOpener: false })).toEqual(
      [],
    );
  });
});

describe('details', () => {
  it('the channel name has four digits, or more', () => {
    expect(ticketChannelName(1)).toBe('ticket-0001');
    expect(ticketChannelName(42)).toBe('ticket-0042');
    expect(ticketChannelName(12345)).toBe('ticket-12345');
  });

  it('panels per tier: 1, 3 and 10', () => {
    expect(getEntitlements({ tier: 0 }).maxTicketPanels).toBe(1);
    expect(getEntitlements({ tier: 1 }).maxTicketPanels).toBe(3);
    expect(getEntitlements({ tier: 2 }).maxTicketPanels).toBe(10);
  });

  it('in the ticket channel you see, write, attach and react; nothing else', () => {
    expect(TICKET_PERMISSIONS).toBe(
      Permission.VIEW_CHANNEL |
        Permission.SEND_MESSAGES |
        Permission.ATTACH_FILES |
        Permission.ADD_REACTIONS,
    );
  });
});
