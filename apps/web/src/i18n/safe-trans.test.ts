import i18next from 'i18next';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';

import { SafeTrans } from './safe-trans.js';

// The app's own settings (i18n/index.ts): values unescaped for `t()`, no loose HTML nodes.
const i18n = i18next.createInstance();

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    resources: {
      en: {
        test: {
          landed: '<name>{{name}}</name> just landed!',
          terms: 'Read <anchor>the terms</anchor>, {{name}}',
          typing: '<strong>{{names}}</strong> is typing',
        },
      },
    },
    defaultNS: 'test',
    interpolation: { escapeValue: false },
    react: { useSuspense: false, transSupportBasicHtmlNodes: false },
  });
});

/** Renders a sentence the way the app does, with a name someone chose. */
function render(i18nKey: string, values: Record<string, string>): string {
  // The keys of this test aren't in the app's typed resources: the props go untyped.
  const Component = SafeTrans as unknown as (props: Record<string, unknown>) => null;
  return renderToStaticMarkup(
    createElement(Component, {
      i18n,
      i18nKey,
      values,
      components: {
        name: createElement('button', { type: 'button', className: 'name' }),
        anchor: createElement('a', { href: '/legal/terms' }),
        strong: createElement('strong', { className: 'font-semibold' }),
      },
    }),
  );
}

describe('SafeTrans', () => {
  it('paints a name with a style attribute as text instead of crashing', () => {
    expect(render('landed', { name: '<name style="">x</name>' })).toBe(
      '<button type="button" class="name">&lt;name style=&quot;&quot;&gt;x&lt;/name&gt;</button> just landed!',
    );
  });

  it('does not let a name replace a link', () => {
    const html = render('terms', { name: '<anchor href="https://evil.example">x</anchor>' });
    expect(html).not.toContain('evil.example"');
    expect(html).toContain('<a href="/legal/terms">the terms</a>');
    expect(html).toContain('&lt;anchor href=&quot;https://evil.example&quot;&gt;x&lt;/anchor&gt;');
  });

  it('does not turn a name into another component nor add classes', () => {
    const html = render('typing', { names: '<strong class="hidden" style="">a</strong>' });
    expect(html).toBe(
      '<strong class="font-semibold">&lt;strong class=&quot;hidden&quot; style=&quot;&quot;&gt;a&lt;/strong&gt;</strong> is typing',
    );
  });

  it('shows ampersands, quotes and slashes as written, not as entities', () => {
    expect(render('landed', { name: 'Tom & "Jerry" <3 a/b' })).toBe(
      '<button type="button" class="name">Tom &amp; &quot;Jerry&quot; &lt;3 a/b</button> just landed!',
    );
  });

  it('keeps numbered tags in a name as text', () => {
    expect(render('landed', { name: '<0>hi</0><script>alert(1)</script>' })).toBe(
      '<button type="button" class="name">&lt;0&gt;hi&lt;/0&gt;&lt;script&gt;alert(1)&lt;/script&gt;</button> just landed!',
    );
  });
});
