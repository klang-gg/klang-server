import { describe, expect, it } from 'vitest';

import { SENT_DRAFTS_KEPT, SentDrafts } from './sent-drafts.js';

describe('what a failed send gives back to the composer', () => {
  it('the text as it was typed, with its mentions, not the IDs', () => {
    const drafts = new SentDrafts();
    const mentions = new Map([
      ['#🐛bug-reports', '<#2350037306>'],
      ['@Ana', '<@1>'],
    ]);
    drafts.remember('<@1> mira <#2350037306> <:gato:4>', {
      text: '@Ana mira #🐛bug-reports :gato:',
      mentions,
    });
    const back = drafts.recall('<@1> mira <#2350037306> <:gato:4>');
    expect(back.text).toBe('@Ana mira #🐛bug-reports :gato:');
    expect([...back.mentions]).toEqual([...mentions]);
  });

  it('its own copy of the mentions: the composer clears its map after sending', () => {
    const drafts = new SentDrafts();
    const mentions = new Map([['@Ana', '<@1>']]);
    drafts.remember('<@1>', { text: '@Ana', mentions });
    mentions.clear();
    expect(drafts.recall('<@1>').mentions.get('@Ana')).toBe('<@1>');
  });

  it('something it never sent (or already gave back) comes back as it is', () => {
    const drafts = new SentDrafts();
    drafts.remember('<@1>', { text: '@Ana', mentions: new Map([['@Ana', '<@1>']]) });
    expect(drafts.recall('<@1>').text).toBe('@Ana');
    expect(drafts.recall('<@1>')).toEqual({ text: '<@1>', mentions: new Map() });
    expect(drafts.recall('hola')).toEqual({ text: 'hola', mentions: new Map() });
  });

  it('several in a row: each one finds its own, and only the last ones are kept', () => {
    const drafts = new SentDrafts();
    for (let i = 0; i <= SENT_DRAFTS_KEPT; i++) {
      drafts.remember(`<#${String(i)}>`, { text: `#c${String(i)}`, mentions: new Map() });
    }
    expect(drafts.recall('<#0>').text).toBe('<#0>');
    expect(drafts.recall('<#1>').text).toBe('#c1');
    expect(drafts.recall(`<#${String(SENT_DRAFTS_KEPT)}>`).text).toBe(
      `#c${String(SENT_DRAFTS_KEPT)}`,
    );
  });
});
