import { createReportSchema } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  personReportTarget,
  reportBlockTarget,
  reportBody,
  reportTargetId,
  type ReportTarget,
} from './reports.js';

const ANA = { id: '2', displayName: 'Ana' };
const message: ReportTarget = { targetType: 'message', messageId: '10', author: ANA };
const server: ReportTarget = { targetType: 'guild', guildId: '20', name: 'Plaza' };

describe('reporting', () => {
  it('a person is a person; a bot, its application (same id)', () => {
    expect(personReportTarget({ ...ANA, bot: false })).toEqual({
      targetType: 'user',
      userId: '2',
      displayName: 'Ana',
    });
    expect(personReportTarget({ id: '3', displayName: 'Bot', bot: true })).toEqual({
      targetType: 'application',
      applicationId: '3',
      displayName: 'Bot',
    });
  });

  it('who can be blocked with it: the author, the person or the bot; nobody for a server', () => {
    expect(reportBlockTarget(message)).toEqual(ANA);
    expect(reportBlockTarget({ ...message, author: null })).toBeNull();
    expect(reportBlockTarget(personReportTarget(ANA))).toEqual(ANA);
    expect(reportBlockTarget(personReportTarget({ ...ANA, bot: true }))).toEqual(ANA);
    expect(reportBlockTarget(server)).toBeNull();
  });

  it('each target has its id', () => {
    expect(reportTargetId(message)).toBe('10');
    expect(reportTargetId(server)).toBe('20');
    expect(reportTargetId(personReportTarget(ANA))).toBe('2');
  });

  it('the body is what the API takes, the comment trimmed', () => {
    const report = { reason: 'spam', comment: '  scam links  ', block: false } as const;
    const targets = [
      message,
      server,
      personReportTarget(ANA),
      personReportTarget({ ...ANA, bot: true }),
    ];
    for (const target of targets) {
      const body = reportBody(target, report);
      expect(createReportSchema.parse(body)).toEqual(body);
      expect(body.comment).toBe('scam links');
    }
    expect(reportBody(server, { ...report, block: true })).toEqual({
      targetType: 'guild',
      guildId: '20',
      reason: 'spam',
      comment: 'scam links',
      block: true,
    });
  });
});
