/**
 * Reporting a message, a person, a bot or a server to the Klang team (phase 6, docs/07): what's
 * reported, who could be blocked with it and what goes to `POST /api/v1/reports`. Pure: each app
 * has its form (the web's dialog, the phone's sheet). The API checks it all again (docs/09).
 */
import type { CreateReport, PublicUser, ReportReason } from '@klang/shared';

/** What's being reported, with the name of who or what for the form's texts. */
export type ReportTarget =
  | {
      readonly targetType: 'message';
      readonly messageId: string;
      readonly author: { readonly id: string; readonly displayName: string } | null;
    }
  | { readonly targetType: 'user'; readonly userId: string; readonly displayName: string }
  | { readonly targetType: 'guild'; readonly guildId: string; readonly name: string }
  /** A bot's application (Klang 0.0.28): its id is its bot's user id. */
  | {
      readonly targetType: 'application';
      readonly applicationId: string;
      readonly displayName: string;
    };

/** A person, or a bot: a bot is reported as its application, which the staff sees with its owner. */
export function personReportTarget(
  user: Pick<PublicUser, 'id' | 'displayName' | 'bot'>,
): ReportTarget {
  return user.bot === true
    ? { targetType: 'application', applicationId: user.id, displayName: user.displayName }
    : { targetType: 'user', userId: user.id, displayName: user.displayName };
}

/** Who could be blocked when reporting: the message's author or the person (a bot, its bot). */
export function reportBlockTarget(
  target: ReportTarget,
): { readonly id: string; readonly displayName: string } | null {
  switch (target.targetType) {
    case 'message':
      return target.author;
    case 'user':
      return { id: target.userId, displayName: target.displayName };
    case 'application':
      return { id: target.applicationId, displayName: target.displayName };
    case 'guild':
      return null;
  }
}

/** What's reported, as an id: the form starts over for each new one. */
export function reportTargetId(target: ReportTarget): string {
  switch (target.targetType) {
    case 'message':
      return target.messageId;
    case 'user':
      return target.userId;
    case 'application':
      return target.applicationId;
    case 'guild':
      return target.guildId;
  }
}

/** The request's body. */
export function reportBody(
  target: ReportTarget,
  report: { readonly reason: ReportReason; readonly comment: string; readonly block: boolean },
): CreateReport {
  const base = { reason: report.reason, comment: report.comment.trim(), block: report.block };
  switch (target.targetType) {
    case 'message':
      return { targetType: 'message', messageId: target.messageId, ...base };
    case 'user':
      return { targetType: 'user', userId: target.userId, ...base };
    case 'application':
      return { targetType: 'application', applicationId: target.applicationId, ...base };
    case 'guild':
      return { targetType: 'guild', guildId: target.guildId, ...base };
  }
}
