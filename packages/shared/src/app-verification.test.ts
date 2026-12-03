import { describe, expect, it } from 'vitest';

import {
  botGuildCapRefusal,
  intentReviewRequestSchema,
  isWholeVerificationRequest,
  mergeIntentReview,
  rejectVerificationSchema,
  verificationMissing,
  verificationRequestBodySchema,
  verificationRequestSchema,
} from './app-verification.js';
import {
  ApplicationFlag,
  flagsAfterVerification,
  intentsOfFlags,
  verificationFlagMasks,
} from './applications.js';
import { createReportSchema } from './platform-moderation.js';
describe('verificationMissing (Q3)', () => {
  it('asks for a confirmed email, 2FA and a description, in that order', () => {
    expect(
      verificationMissing({ ownerEmailVerified: true, ownerTwoFactor: true, description: 'A bot' }),
    ).toEqual([]);
    expect(
      verificationMissing({ ownerEmailVerified: false, ownerTwoFactor: false, description: '  ' }),
    ).toEqual(['email_verified', 'two_factor', 'description']);
  });
});

describe('verificationRequestSchema', () => {
  const request = {
    privacyPolicyUrl: 'https://bot.example/privacy',
    termsOfServiceUrl: 'https://bot.example/terms',
    intents: { messageContent: 'It reads commands written with a prefix, like !roll.' },
  };

  it('takes the two https pages and a reason for each privileged intent', () => {
    expect(verificationRequestSchema.parse(request)).toEqual(request);
    expect(verificationRequestSchema.parse({ ...request, intents: {} }).intents).toEqual({});
  });

  it('refuses http, a too short reason and anything else', () => {
    expect(
      verificationRequestSchema.safeParse({ ...request, privacyPolicyUrl: 'http://bot.example/p' })
        .success,
    ).toBe(false);
    expect(
      verificationRequestSchema.safeParse({ ...request, intents: { guildMembers: 'yes' } }).success,
    ).toBe(false);
    expect(
      verificationRequestSchema.safeParse({ ...request, intents: { presences: 'a'.repeat(30) } })
        .success,
    ).toBe(false);
    expect(verificationRequestSchema.safeParse({ ...request, passport: 'x' }).success).toBe(false);
  });
});

describe('botGuildCapRefusal (D.10)', () => {
  it('lets an unverified bot into 100 servers and asks for the verification for the 101st', () => {
    expect(botGuildCapRefusal({ guildCount: 99, guildLimit: 100, verified: false })).toBeNull();
    expect(botGuildCapRefusal({ guildCount: 100, guildLimit: 100, verified: false })).toEqual({
      reason: 'verification',
      max: 100,
    });
  });

  it('asks for the verification even if the staff raised its limit by hand', () => {
    expect(botGuildCapRefusal({ guildCount: 100, guildLimit: 2500, verified: false })).toEqual({
      reason: 'verification',
      max: 100,
    });
  });

  it('a verified bot keeps its own limit, with the limit’s refusal', () => {
    expect(botGuildCapRefusal({ guildCount: 100, guildLimit: 2500, verified: true })).toBeNull();
    expect(botGuildCapRefusal({ guildCount: 2500, guildLimit: 2500, verified: true })).toEqual({
      reason: 'limit',
      max: 2500,
    });
    expect(botGuildCapRefusal({ guildCount: 100, guildLimit: 100, verified: true })).toEqual({
      reason: 'limit',
      max: 100,
    });
  });

  it('a limit below 100 is the limit, verified or not', () => {
    expect(botGuildCapRefusal({ guildCount: 10, guildLimit: 10, verified: false })).toEqual({
      reason: 'limit',
      max: 10,
    });
  });
});

describe('rejectVerificationSchema', () => {
  it('takes a reason of the list and an optional note, empty as none', () => {
    expect(rejectVerificationSchema.parse({ reason: 'privacy_policy' })).toEqual({
      reason: 'privacy_policy',
      note: null,
    });
    expect(rejectVerificationSchema.parse({ reason: 'rules', note: '  ' }).note).toBeNull();
    expect(rejectVerificationSchema.parse({ reason: 'rules', note: ' Read §2 ' }).note).toBe(
      'Read §2',
    );
  });

  it('refuses a reason outside the list and a too long note', () => {
    expect(rejectVerificationSchema.safeParse({ reason: 'spam' }).success).toBe(false);
    expect(
      rejectVerificationSchema.safeParse({ reason: 'rules', note: 'a'.repeat(1001) }).success,
    ).toBe(false);
  });
});

describe('flagsAfterVerification', () => {
  const urls = {
    privacyPolicyUrl: 'https://bot.example/privacy',
    termsOfServiceUrl: 'https://bot.example/terms',
  };

  it('gives the reviewed bit to each explained intent, on, instead of the limited one', () => {
    const limited = ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED;
    const next = flagsAfterVerification(limited, {
      ...urls,
      intents: { messageContent: 'It reads commands written with a prefix.' },
    });
    expect(next).toBe(ApplicationFlag.GATEWAY_MESSAGE_CONTENT);
    const both = flagsAfterVerification(0, {
      ...urls,
      intents: {
        guildMembers: 'A welcome message for each newcomer.',
        messageContent: 'x'.repeat(20),
      },
    });
    expect(intentsOfFlags(both)).toEqual({ guildMembers: true, messageContent: true });
  });

  it('leaves what the request doesn’t explain as it was', () => {
    const limited = ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED;
    expect(flagsAfterVerification(limited, { ...urls, intents: {} })).toBe(limited);
  });
});

describe('the review of the intents of a verified bot (0.0.30)', () => {
  const previous = {
    privacyPolicyUrl: 'https://bot.example/privacy',
    termsOfServiceUrl: 'https://bot.example/terms',
    intents: { messageContent: 'It reads commands written with a prefix.' },
  };
  const members = 'A welcome message for each newcomer, with their name.';

  it('takes only the intents, at least one, each with a real reason', () => {
    expect(intentReviewRequestSchema.parse({ intents: { guildMembers: members } })).toEqual({
      intents: { guildMembers: members },
    });
    expect(intentReviewRequestSchema.safeParse({ intents: {} }).success).toBe(false);
    expect(intentReviewRequestSchema.safeParse({ intents: { guildMembers: 'yes' } }).success).toBe(
      false,
    );
    expect(
      intentReviewRequestSchema.safeParse({ intents: { guildMembers: members }, passport: 'x' })
        .success,
    ).toBe(false);
  });

  it('the body is a whole request or only the intents', () => {
    const whole = verificationRequestBodySchema.parse(previous);
    expect(isWholeVerificationRequest(whole)).toBe(true);
    const only = verificationRequestBodySchema.parse({ intents: { guildMembers: members } });
    expect(isWholeVerificationRequest(only)).toBe(false);
    expect(verificationRequestBodySchema.safeParse({ privacyPolicyUrl: 'x' }).success).toBe(false);
  });

  it('merges: the old pages and reasons, the new reasons over them', () => {
    expect(mergeIntentReview(previous, { intents: { guildMembers: members } })).toEqual({
      ...previous,
      intents: { messageContent: previous.intents.messageContent, guildMembers: members },
    });
    const newPages = {
      ...previous,
      privacyPolicyUrl: 'https://bot.example/privacy-2',
      intents: {},
    };
    expect(mergeIntentReview(previous, newPages)).toEqual({
      ...previous,
      privacyPolicyUrl: 'https://bot.example/privacy-2',
    });
  });

  it('approving changes the flags by two masks over whatever the row holds', () => {
    const masks = verificationFlagMasks({ ...previous, intents: { guildMembers: members } });
    expect(masks).toEqual({
      clear: ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED,
      set: ApplicationFlag.GATEWAY_GUILD_MEMBERS,
    });
    expect(verificationFlagMasks({ ...previous, intents: {} })).toEqual({ clear: 0, set: 0 });
  });
});

describe('reporting an application (0.0.28)', () => {
  it('takes the application’s id', () => {
    const report = createReportSchema.parse({
      targetType: 'application',
      applicationId: '123',
      reason: 'spam',
    });
    expect(report).toMatchObject({ targetType: 'application', applicationId: '123' });
  });
});
