import { LANGUAGES } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { EMAIL_LOGO, composeEmail, type EmailKind } from './emails.js';

const TYPES: EmailKind[] = ['verify-email', 'reset-password'];

describe('composing an email', () => {
  it('each email, in each language, carries its subject and the link', () => {
    const url = 'https://klang.example/verificar?token=abc';
    for (const type of TYPES) {
      for (const language of LANGUAGES) {
        const email = composeEmail(type, language, url);
        expect(email.subject.trim(), `${type} ${language}`).not.toBe('');
        expect(email.text, `${type} ${language}`).toContain(url);
        expect(email.text, `${type} ${language}`).not.toContain('{url}');
      }
    }
  });

  it('the HTML carries the same: language, the link as a button and written out, and only the logo', () => {
    const url =
      'https://api.klang.gg/api/auth/reset-password/abc?callbackURL=https%3A%2F%2Fapp.klang.gg&x=1';
    for (const type of TYPES) {
      for (const language of LANGUAGES) {
        const { html } = composeEmail(type, language, url);
        expect(html, `${type} ${language}`).toContain(`<html lang="${language}">`);
        // The link, twice (button and written out), with the `&` escaped.
        expect(html.split(`href="${url.replace('&', '&amp;')}"`)).toHaveLength(3);
        expect(html).not.toMatch(/<script|\{url\}/i);
        // One image, the K, from the landing and with its size (without it, Outlook stretches it).
        const images = [...html.matchAll(/<img [^>]*>/g)].map(([img]) => img);
        expect(images).toHaveLength(1);
        expect(images[0]).toContain(`src="${EMAIL_LOGO}"`);
        expect(images[0]).toMatch(/width="\d+" height="\d+"/);
        // No link or image that isn't https.
        for (const [, target] of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
          expect(target).toMatch(/^https:\/\//);
        }
      }
    }
  });

  it('the HTML escapes what it is given', () => {
    const { html } = composeEmail('verify-email', 'es', 'https://x.test/"><script>1</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });

  it('those in other languages are not the Spanish one copied', () => {
    for (const type of TYPES) {
      const base = composeEmail(type, 'es', '').subject;
      for (const language of LANGUAGES.filter((i) => i !== 'es')) {
        expect(composeEmail(type, language, '').subject, `${type} ${language}`).not.toBe(base);
      }
    }
  });
});
