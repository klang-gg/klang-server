import { describe, expect, it } from 'vitest';

import {
  DECISION_TYPES_FOR,
  REASON_CATALOG,
  REASON_CODES,
  decisionProblems,
  offeredReasons,
  reasonAllows,
  reasonEntry,
  relationshipsQuerySchema,
  removeMessagesSchema,
} from './platform-decisions.js';

describe('the ids and cursors of the panel', () => {
  const tooBig = '9'.repeat(20);

  it('a relationships cursor whose id does not fit in a bigint is invalid', () => {
    const parse = (before: string) =>
      relationshipsQuerySchema.safeParse({ type: 'friend', before }).success;
    expect(parse('1730000000000_123')).toBe(true);
    expect(parse('1730000000000_9223372036854775807')).toBe(true);
    expect(parse('1730000000000_9223372036854775808')).toBe(false);
    expect(parse(`1_${tooBig}`)).toBe(false);
  });

  it('a message id that does not fit in a bigint is invalid', () => {
    const body = { reasonCode: 'spam', internalNote: 'Checked the context.', statement: '' };
    expect(removeMessagesSchema.safeParse({ ...body, messageIds: ['1'] }).success).toBe(true);
    expect(removeMessagesSchema.safeParse({ ...body, messageIds: [tooBig] }).success).toBe(false);
  });
});

describe('the reason catalog (docs/18)', () => {
  it('has 29 codes: 3 restricted, 6 protected and 20 standard', () => {
    expect(REASON_CODES).toHaveLength(29);
    const by = (treatment: string) =>
      REASON_CODES.filter((code) => reasonEntry(code).treatment === treatment).length;
    expect([by('restricted'), by('protected'), by('standard')]).toEqual([3, 6, 20]);
  });

  it('never allows a warning nor a limit in the restricted ones', () => {
    for (const code of REASON_CODES.filter((c) => reasonEntry(c).treatment === 'restricted')) {
      expect(reasonAllows(code, 'warning'), code).toBe(false);
      expect(reasonAllows(code, 'feature_limit'), code).toBe(false);
    }
  });

  it('underage only allows the ban', () => {
    expect(REASON_CATALOG.underage.allows).toEqual(['ban']);
  });

  it('a code that allows a limit says which ones, and only those', () => {
    for (const code of REASON_CODES) {
      const entry = reasonEntry(code);
      expect(reasonAllows(code, 'feature_limit'), code).toBe((entry.limits?.length ?? 0) > 0);
    }
  });

  it('there is no "other" code, and the four without a rule are not offered yet', () => {
    expect(REASON_CODES).not.toContain('other');
    expect(REASON_CODES.length - offeredReasons().length).toBe(4);
  });

  it('a server only gets what can be decided about a server', () => {
    expect(DECISION_TYPES_FOR.server).toEqual(['content_removal', 'guild_suspension']);
  });

  it('an application (0.0.25) gets its suspension and, from U20, removing its bot’s content; a person never gets the suspension', () => {
    expect(DECISION_TYPES_FOR.application).toEqual(['application_suspension', 'content_removal']);
    expect(DECISION_TYPES_FOR.user).not.toContain('application_suspension');
    expect(
      decisionProblems({
        type: 'application_suspension',
        reasonCode: 'spam',
        target: 'user',
        statement: '',
      }),
    ).toHaveProperty('type');
    expect(
      decisionProblems({
        type: 'application_suspension',
        reasonCode: 'spam',
        target: 'application',
        statement: '',
      }),
    ).toEqual({});
  });

  it('suspends an application for what a bot can do, not for a person’s own rules', () => {
    const allowing = REASON_CODES.filter((code) => reasonAllows(code, 'application_suspension'));
    expect(allowing).toHaveLength(25);
    for (const code of ['underage', 'payment_abuse', 'report_abuse', 'covert_recording'] as const) {
      expect(reasonAllows(code, 'application_suspension'), code).toBe(false);
    }
    // Every code that can suspend a person or a server can suspend an application, except those.
    for (const code of REASON_CODES) {
      if (['payment_abuse', 'report_abuse', 'covert_recording'].includes(code)) continue;
      const suspends = reasonAllows(code, 'suspension') || reasonAllows(code, 'guild_suspension');
      expect(reasonAllows(code, 'application_suspension'), code).toBe(suspends);
    }
  });

  it('a restricted application suspension asks for the same confirmations', () => {
    const problems = decisionProblems({
      type: 'application_suspension',
      reasonCode: 'child_sexual_content',
      target: 'application',
      statement: 'A note',
    });
    expect(Object.keys(problems).sort()).toEqual([
      'authorityNotice',
      'evidenceConfirmed',
      'statement',
    ]);
  });
});
