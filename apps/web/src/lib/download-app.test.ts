import { describe, expect, it } from 'vitest';

import { downloadsUrl, landingPageUrl } from './download-app.js';

describe('downloadsUrl', () => {
  it('English goes at the root, as on the landing', () => {
    expect(downloadsUrl('en')).toBe('https://klang.gg/download/');
  });

  it('the others carry their lowercase code in front', () => {
    expect(downloadsUrl('es')).toBe('https://klang.gg/es/download/');
    expect(downloadsUrl('pt-BR')).toBe('https://klang.gg/pt-br/download/');
  });

  it('a language the landing does not have goes to the English one', () => {
    expect(downloadsUrl('ko')).toBe('https://klang.gg/download/');
  });
});

describe('landingPageUrl', () => {
  it("any landing page, in the app's language", () => {
    expect(landingPageUrl('en', 'overture')).toBe('https://klang.gg/overture/');
    expect(landingPageUrl('de', 'overture')).toBe('https://klang.gg/de/overture/');
    expect(landingPageUrl('pt-BR', 'overture')).toBe('https://klang.gg/pt-br/overture/');
  });
});
