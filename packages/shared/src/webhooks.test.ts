import { describe, expect, it } from 'vitest';

import {
  createWebhookSchema,
  isValidWebhookName,
  updateWebhookSchema,
  webhookExecuteQuerySchema,
  webhookExecuteSchema,
  webhookNameProblem,
  webhookNameSkeleton,
} from './webhooks.js';

describe('the webhook name', () => {
  it('takes ordinary names', () => {
    for (const name of [
      'GitHub',
      'CI bot',
      'Deploys 🚀',
      'Minecraft server',
      'Back Language',
      'a',
    ]) {
      expect(webhookNameProblem(name), name).toBeNull();
    }
  });

  it('goes from 1 to 80 characters, trimmed', () => {
    expect(webhookNameProblem('')).toBe('empty');
    expect(webhookNameProblem('   ')).toBe('empty');
    expect(webhookNameProblem('x'.repeat(80))).toBeNull();
    expect(webhookNameProblem(`  ${'x'.repeat(80)}  `)).toBeNull();
    expect(webhookNameProblem('x'.repeat(81))).toBe('too_long');
  });

  it('cannot be everyone or here, in any casing', () => {
    for (const name of ['everyone', 'Everyone', 'HERE', ' here ']) {
      expect(webhookNameProblem(name), name).toBe('reserved');
    }
    // Containing them is fine: it's being exactly that which would look like a mention.
    expect(webhookNameProblem('everyone here')).toBeNull();
  });

  it('cannot contain klang, in any casing', () => {
    for (const name of ['Klang', 'KLANG', 'klang', 'Klang Team', 'the klang staff', 'notklang']) {
      expect(webhookNameProblem(name), name).toBe('impersonation');
    }
  });

  it('cannot contain klang with look-alike letters, marks or invisible characters', () => {
    const disguised = [
      'Кlang', // Cyrillic capital Ka
      'кlang', // Cyrillic small ka
      'klаng', // Cyrillic a
      'KIang', // capital i instead of l
      'K1ang',
      'k|ang',
      'kl@ng',
      'klanɡ', // Latin small script g
      'ｋｌａｎｇ', // full width
      '𝐤𝐥𝐚𝐧𝐠', // mathematical bold
      'klāng',
      'k̲l̲a̲n̲g̲',
      'k​lang', // zero width space
      'kl­ang', // soft hyphen
      'KLΑNG', // Greek capital alpha
    ];
    for (const name of disguised) {
      expect(webhookNameProblem(name), name).toBe('impersonation');
      expect(isValidWebhookName(name)).toBe(false);
    }
  });

  it('the skeleton folds what looks alike', () => {
    expect(webhookNameSkeleton('Кlаng')).toBe('klang');
    expect(webhookNameSkeleton('ＫＬＡＮＧ')).toBe('klang');
    expect(webhookNameSkeleton('GitHub')).toBe('github');
  });

  it('the schemas apply the same rule', () => {
    expect(createWebhookSchema.safeParse({ name: 'GitHub' }).success).toBe(true);
    expect(createWebhookSchema.safeParse({ name: 'Klang' }).success).toBe(false);
    expect(createWebhookSchema.safeParse({ name: '' }).success).toBe(false);
    expect(updateWebhookSchema.safeParse({ name: 'here' }).success).toBe(false);
  });
});

describe('updating a webhook', () => {
  it('needs something to change', () => {
    expect(updateWebhookSchema.safeParse({}).success).toBe(false);
    expect(updateWebhookSchema.safeParse({ canMentionEveryone: false }).success).toBe(true);
    expect(updateWebhookSchema.safeParse({ avatar: null }).success).toBe(true);
    expect(updateWebhookSchema.safeParse({ channelId: '123' }).success).toBe(true);
  });

  it('only removes the avatar: setting one goes through the upload', () => {
    expect(updateWebhookSchema.safeParse({ avatar: 'https://x.test/a.png' }).success).toBe(false);
  });
});

describe('the execute body (Discord’s)', () => {
  it('takes Discord’s fields and ignores the ones Klang does not use', () => {
    const body = webhookExecuteSchema.parse({
      content: 'Build passed',
      username: 'CI',
      avatar_url: 'https://example.com/ci.png',
      tts: false,
      components: [{ type: 1, components: [] }],
      attachments: [],
      poll: { question: { text: 'x' } },
      flags: 4,
      allowed_mentions: { parse: ['users'] },
      embeds: [{ title: 'Build #12', color: 0x00ff00 }],
    });
    expect(body.content).toBe('Build passed');
    expect(body.embeds).toHaveLength(1);
    expect('tts' in body).toBe(false);
    expect('components' in body).toBe(false);
  });

  it('caps content at 4000, like any Klang message', () => {
    expect(webhookExecuteSchema.safeParse({ content: 'x'.repeat(4000) }).success).toBe(true);
    expect(webhookExecuteSchema.safeParse({ content: 'x'.repeat(4001) }).success).toBe(false);
  });

  it('takes null where Discord’s libraries send null', () => {
    const body = webhookExecuteSchema.parse({ content: 'x', username: null, embeds: null });
    expect(body.username).toBeNull();
  });

  it('reads wait as Discord does', () => {
    expect(webhookExecuteQuerySchema.parse({ wait: 'true' }).wait).toBe(true);
    expect(webhookExecuteQuerySchema.parse({ wait: '1' }).wait).toBe(true);
    expect(webhookExecuteQuerySchema.parse({ wait: 'false' }).wait).toBe(false);
    expect(webhookExecuteQuerySchema.parse({}).wait).toBe(false);
    expect(webhookExecuteQuerySchema.safeParse({ wait: 'yes' }).success).toBe(false);
  });

  it('reads thread_id as a snowflake, as Discord does', () => {
    expect(webhookExecuteQuerySchema.parse({ thread_id: '1304817203949158400' }).thread_id).toBe(
      '1304817203949158400',
    );
    expect(webhookExecuteQuerySchema.parse({}).thread_id).toBeUndefined();
    for (const bad of ['abc', '', '-1', '99999999999999999999']) {
      expect(webhookExecuteQuerySchema.safeParse({ thread_id: bad }).success, bad).toBe(false);
    }
  });

  it('allowed_mentions: at most 100 users and roles, and only Discord’s kinds', () => {
    const ids = Array.from({ length: 101 }, (_, i) => String(i + 1));
    expect(webhookExecuteSchema.safeParse({ allowed_mentions: { users: ids } }).success).toBe(
      false,
    );
    expect(
      webhookExecuteSchema.safeParse({ allowed_mentions: { parse: ['channels'] } }).success,
    ).toBe(false);
  });
});
