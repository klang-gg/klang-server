/**
 * That no language is left half-done (docs/00, languages).
 *
 * English is the source (since 0.0.21; Spanish before) and also the fallback: its keys are the
 * ones that exist, and a key is a plural if it's a plural in English. Each of the other nine
 * has to have the same ones, with the plural forms **its** grammar asks for (those of
 * `Intl.PluralRules`: Russian and Polish, `few` and `many`; Japanese, only `other`), the same
 * variables and the same `<Trans>` tags as English. And nothing empty, no straight quotes,
 * and no letters only Spanish has in a text that isn't Spanish.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { LANGUAGES, SOURCE_LANGUAGE, DEFAULT_LANGUAGE, type Language } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { NAMESPACES } from './namespaces.js';

const FOLDER = join(import.meta.dirname, 'locales');
const SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
const PLURAL = new RegExp(`_(${SUFFIXES.join('|')})$`);

type Flat = Map<string, string>;

const fileName = (ns: string) => ns.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function flatten(value: unknown, prefix: string, out: Flat): void {
  if (typeof value === 'string') {
    out.set(prefix, value);
    return;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  throw new Error(`${prefix}: only strings and objects are allowed`);
}

function read(language: Language, ns: string): Flat {
  const data: unknown = JSON.parse(
    readFileSync(join(FOLDER, language, `${fileName(ns)}.json`), 'utf8'),
  );
  const flat: Flat = new Map();
  flatten(data, '', flat);
  return flat;
}

/** The keys grouped: a plural's base gathers all its forms. */
function group(flat: Flat): Map<string, { forms: Set<string>; texts: string[] }> {
  const groups = new Map<string, { forms: Set<string>; texts: string[] }>();
  for (const [key, text] of flat) {
    const form = PLURAL.exec(key)?.[1];
    const base = form ? key.slice(0, -form.length - 1) : key;
    const entry = groups.get(base) ?? { forms: new Set(), texts: [] };
    if (form) entry.forms.add(form);
    entry.texts.push(text);
    groups.set(base, entry);
  }
  return groups;
}

/** Variables (`{{name}}`, `{{n, number}}`), nesting (`$t(…)`) and tags (`<strong>`). */
function pieces(texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const [, variable] of text.matchAll(/\{\{\s*([^,}\s]+)[^}]*\}\}/g)) {
      if (variable !== 'count') found.add(`{{${variable ?? ''}}}`);
    }
    for (const [nested] of text.matchAll(/\$t\([^)]*\)/g)) found.add(nested);
    for (const [, tag] of text.matchAll(/<\/?([a-zA-Z0-9]+)\s*\/?>/g)) {
      found.add(`<${tag ?? ''}>`);
    }
  }
  return [...found].sort();
}

type Groups = ReturnType<typeof group>;

const BASE = new Map<string, Groups>(
  NAMESPACES.map((ns) => [ns, group(read(SOURCE_LANGUAGE, ns))]),
);
const baseOf = (ns: string): Groups => BASE.get(ns) ?? (new Map() as Groups);

describe('the translations', () => {
  it('texts are written in English, which is also the fallback', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect(SOURCE_LANGUAGE).toBe('en');
  });

  it('each language has a folder with every namespace', () => {
    expect(readdirSync(FOLDER).sort()).toEqual([...LANGUAGES].sort());
    for (const language of LANGUAGES) {
      const files = readdirSync(join(FOLDER, language)).filter((f) => f.endsWith('.json'));
      expect(files.sort(), language).toEqual(NAMESPACES.map((z) => `${fileName(z)}.json`).sort());
    }
  });

  // `<Trans>` parses the text as HTML: a void element (`<link>`, `<img>`…) closes right away and
  // leaves its content outside, so the link comes out empty with the words next to it.
  it('no tag is named after an HTML void element', () => {
    const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
    for (const language of LANGUAGES) {
      for (const ns of NAMESPACES) {
        const tags = pieces([...read(language, ns).values()])
          .filter((p) => p.startsWith('<'))
          .map((p) => p.slice(1, -1));
        expect(
          tags.filter((tag) => VOID.test(tag)),
          `${language}/${ns}`,
        ).toEqual([]);
      }
    }
  });

  for (const language of LANGUAGES) {
    describe(language, () => {
      const categories = new Set(new Intl.PluralRules(language).resolvedOptions().pluralCategories);

      for (const ns of NAMESPACES) {
        it(`${ns}: the same keys, with its grammar's plurals`, () => {
          const base = baseOf(ns);
          const own = group(read(language, ns));
          expect([...own.keys()].sort()).toEqual([...base.keys()].sort());

          for (const [key, entry] of own) {
            const isPlural = (base.get(key)?.forms.size ?? 0) > 0;
            if (!isPlural) {
              expect(entry.forms.size, `${ns}:${key} is not a plural`).toBe(0);
              continue;
            }
            // `_zero` is optional: i18next uses it with 0 in any language, if it's there.
            const forms = [...entry.forms].filter((f) => f !== 'zero').sort();
            expect(forms, `${ns}:${key}`).toEqual([...categories].sort());
          }
        });

        it(`${ns}: the same variables and tags`, () => {
          const base = baseOf(ns);
          for (const [key, entry] of group(read(language, ns))) {
            const original = base.get(key);
            if (!original) continue;
            expect(pieces(entry.texts), `${ns}:${key}`).toEqual(pieces(original.texts));
          }
        });

        it(`${ns}: no empty texts and no straight quotes`, () => {
          for (const [key, text] of read(language, ns)) {
            expect(text.trim(), `${ns}:${key}`).not.toBe('');
            // Typographic quotes, each language's own: `«»`, `“”`, `„“`, `「」`.
            expect(text, `${ns}:${key}`).not.toMatch(/"/);
          }
        });

        if (language !== 'es') {
          it(`${ns}: nothing left in Spanish`, () => {
            for (const [key, text] of read(language, ns)) {
              expect(text, `${ns}:${key}`).not.toMatch(/[ñ¿¡]/i);
            }
          });
        }
      }
    });
  }
});
