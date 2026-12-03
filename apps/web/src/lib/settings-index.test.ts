import { describe, expect, it } from 'vitest';

import settingsJson from '../i18n/locales/es/settings.json';

import {
  searchSettings,
  visibleSettingsSections,
  type SettingsSearchResult,
  type SettingsSearchTexts,
} from './settings-index.js';

/** The search box's texts in Spanish, read from the `settings` namespace JSON. */
const inSpanish: SettingsSearchTexts = (key) => {
  let level: unknown = settingsJson;
  for (const part of key.split('.')) {
    level =
      level && typeof level === 'object' ? (level as Record<string, unknown>)[part] : undefined;
  }
  if (typeof level !== 'string') throw new Error(`Missing «${key}» in es/settings.json`);
  return level;
};

/** A result (or part of it), typed so that renaming its fields follows here too. */
const result = (expected: Partial<SettingsSearchResult>) => expected;

const onWeb: Parameters<typeof searchSettings>[1] = { desktop: false, texts: inSpanish };
const onDesktop: Parameters<typeof searchSettings>[1] = { desktop: true, texts: inSpanish };
const first = (query: string, where = onWeb) => searchSettings(query, where)[0];

describe('searchSettings', () => {
  it('finds by what is inside, not only by the section name', () => {
    expect(first('contraseña')).toEqual(
      result({ section: 'security', setting: 'password', title: 'Contraseña' }),
    );
    expect(first('tema')?.section).toBe('appearance');
    expect(first('teclado')).toMatchObject(result({ section: 'voice', setting: 'noise' }));
    // Krisp no longer exists (docs/05): it leads to nothing.
    expect(first('krisp')).toBeUndefined();
    expect(first('ruido')).toMatchObject(result({ section: 'voice', setting: 'noise' }));
    expect(first('borrar')).toMatchObject(
      result({ section: 'privacy', setting: 'delete-account' }),
    );
    expect(first('2fa')).toMatchObject(result({ section: 'security', setting: 'two-factor' }));
    expect(first('biografía')).toMatchObject(result({ section: 'profile', setting: 'bio' }));
    expect(first('juegos')).toEqual(result({ section: 'games', setting: null, title: 'Juegos' }));
    expect(first('mostrar juego')).toMatchObject(
      result({ section: 'privacy', setting: 'show-game' }),
    );
    expect(first('añadir programa')).toMatchObject(
      result({ section: 'games', setting: 'custom-games' }),
    );
  });

  it('without accents or capitals, and half-written', () => {
    expect(first('CONTRASENA')?.setting).toBe('password');
    expect(first('contra')?.setting).toBe('password');
    expect(first('suscripcion')).toMatchObject(result({ section: 'subscription', setting: null }));
  });

  it('a section name gives the section, without listing everything it has', () => {
    expect(searchSettings('voz', onWeb)).toEqual([
      result({ section: 'voice', setting: null, title: 'Voz' }),
    ]);
  });

  it('first the section, then what matches by its name, then the rest', () => {
    const titles = searchSettings('cuenta', onWeb).map((r) => r.title);
    expect(titles).toEqual(['Cuenta', 'Borrar tu cuenta']);
  });

  it('each word has to match, with the setting or with its section', () => {
    expect(searchSettings('voz eco', onWeb)).toEqual([
      result({ section: 'voice', setting: 'echo', title: 'Cancelación de eco' }),
    ]);
    expect(searchSettings('contraseña tema', onWeb)).toEqual([]);
  });

  it('Developers is there for everyone, in the beta or not (Klang 0.0.26)', () => {
    expect(visibleSettingsSections(false)).toContain('developers');
    expect(visibleSettingsSections(true)).toContain('developers');
    expect(first('desarrolladores')).toMatchObject(
      result({ section: 'developers', setting: null, title: 'Desarrolladores' }),
    );
  });

  it('desktop things only show on desktop', () => {
    expect(searchSettings('bandeja', onWeb)).toEqual([]);
    expect(first('bandeja', onDesktop)?.section).toBe('desktop');
    expect(visibleSettingsSections(false)).not.toContain('desktop');
  });

  it('Notifications shows on the web, but what is desktop-only is not found there', () => {
    expect(visibleSettingsSections(false)).toContain('notifications');
    expect(first('campana')).toMatchObject(result({ section: 'notifications', setting: 'bell' }));
    // Since 18 October 2026 the notifications and the message sound also belong to the web.
    expect(first('notificaciones escritorio')).toMatchObject(
      result({ section: 'notifications', setting: 'desktop-notifications' }),
    );
    expect(first('navegador')).toMatchObject(
      result({ section: 'notifications', setting: 'desktop-notifications' }),
    );
    expect(first('sonido mensajes')).toMatchObject(
      result({ section: 'notifications', setting: 'message-sound' }),
    );
    expect(searchSettings('llamada frente', onWeb)).toEqual([]);
    expect(first('llamada frente', onDesktop)).toMatchObject(
      result({ section: 'notifications', setting: 'calls-to-front' }),
    );
  });

  it('the language is found by its name in any language', () => {
    expect(first('deutsch')).toMatchObject(result({ section: 'language', setting: 'language' }));
    expect(first('日本語')).toMatchObject(result({ section: 'language', setting: 'language' }));
    expect(first('turkce')).toMatchObject(result({ section: 'language', setting: 'language' }));
  });

  it('nothing typed, nothing to show', () => {
    expect(searchSettings('   ', onWeb)).toEqual([]);
    expect(searchSettings('zzz', onWeb)).toEqual([]);
  });
});
