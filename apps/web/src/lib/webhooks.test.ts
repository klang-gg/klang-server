import type { Message } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { richEmbedSummary, sameSender, senderName } from './webhooks.js';

type Sender = Pick<Message, 'author' | 'webhook' | 'richEmbeds'>;

const person = (id: string): Sender =>
  ({ author: { id, displayName: `Person ${id}` }, webhook: undefined }) as unknown as Sender;
const hook = (id: string, name = 'CI', avatarUrl: string | null = null): Sender => ({
  author: null,
  webhook: { id, name, avatarUrl },
});

describe('webhook messages in the web', () => {
  it('a webhook’s name, never "Deleted user"', () => {
    expect(senderName(hook('1', 'GitHub'), 'Deleted user')).toBe('GitHub');
    expect(senderName({ author: null }, 'Deleted user')).toBe('Deleted user');
    expect(senderName(person('2'), 'x', () => 'Nick')).toBe('Nick');
    expect(senderName(person('2'), 'x')).toBe('Person 2');
  });

  it('groups the same webhook with the same face, and never with a person', () => {
    expect(sameSender(hook('1'), hook('1'))).toBe(true);
    expect(sameSender(hook('1'), hook('1', 'Release bot'))).toBe(false);
    expect(sameSender(hook('1'), hook('1', 'CI', 'https://x.example/a.png'))).toBe(false);
    expect(sameSender(hook('1'), hook('2'))).toBe(false);
    expect(sameSender(hook('1'), person('1'))).toBe(false);
    expect(sameSender(hook('1'), { author: null })).toBe(false);
    expect(sameSender(person('3'), person('3'))).toBe(true);
  });

  it('a message of embeds only is summed up by its first embed', () => {
    expect(richEmbedSummary({ richEmbeds: [{ title: 'Deploy done' }] })).toBe('Deploy done');
    expect(richEmbedSummary({ richEmbeds: [{ description: 'line 1\nline 2' }] })).toBe('line 1');
    expect(richEmbedSummary({ richEmbeds: [{ image: { url: 'https://x' } }] })).toBeNull();
    expect(richEmbedSummary({})).toBeNull();
  });
});
