import { describe, expect, it } from 'vitest';

import { newAddress } from './old-routes.js';
import { SETTINGS_SECTION_IN_URL, settingsSectionFromUrl } from './settings-index.js';

const from = (pathname: string, search = '', hash = '') => newAddress({ pathname, search, hash });

describe('newAddress', () => {
  it('takes each fixed address to its own', () => {
    expect(from('/entrar')).toBe('/auth/login');
    expect(from('/registro')).toBe('/auth/register');
    expect(from('/recuperar')).toBe('/auth/forgot-password');
    expect(from('/restablecer')).toBe('/auth/reset-password');
    expect(from('/mensajes')).toBe('/messages');
    expect(from('/ajustes')).toBe('/settings');
    expect(from('/perfil')).toBe('/settings/profile');
    expect(from('/suscripcion')).toBe('/subscription');
    expect(from('/privacidad')).toBe('/legal/privacy');
    expect(from('/terminos')).toBe('/legal/terms');
  });

  it('changes the prefix and keeps the parameters', () => {
    expect(from('/mensajes/123')).toBe('/messages/123');
    expect(from('/servidores/9')).toBe('/servers/9');
    expect(from('/servidores/9/456')).toBe('/servers/9/456');
    expect(from('/invitacion/ab3k9xyz')).toBe('/invite/ab3k9xyz');
  });

  it('keeps the query and the hash', () => {
    // The reset email's token travels in the query.
    expect(from('/restablecer', '?token=abc')).toBe('/auth/reset-password?token=abc');
    expect(from('/mensajes/1', '?x=2', '#y')).toBe('/messages/1?x=2#y');
    expect(from('/invitacion/ab3k9xyz', '', '#hola')).toBe('/invite/ab3k9xyz#hola');
  });

  it('the trailing slash does not matter', () => {
    expect(from('/entrar/')).toBe('/auth/login');
    expect(from('/servidores/9/456/')).toBe('/servers/9/456');
  });

  it('renames the query of the return from Polar', () => {
    expect(from('/suscripcion', '?servidor=123456789012345678&hecho=chk_1')).toBe(
      '/subscription?server=123456789012345678&checkout_id=chk_1',
    );
    // What it doesn't know it leaves as is.
    expect(from('/suscripcion', '?otro=1')).toBe('/subscription?otro=1');
  });

  it('does not touch what is not an old address', () => {
    expect(from('/')).toBeNull();
    expect(from('/messages/123')).toBeNull();
    expect(from('/auth/login')).toBeNull();
    expect(from('/invite/ab3k9xyz')).toBeNull();
    expect(from('/mensajes/1/2')).toBeNull();
    expect(from('/invitacion')).toBeNull();
    expect(from('/servidores/9/456/extra')).toBeNull();
  });
});

describe('the Settings sections in the URL', () => {
  it('go and come back without losing any', () => {
    for (const [section, inUrl] of Object.entries(SETTINGS_SECTION_IN_URL)) {
      expect(settingsSectionFromUrl(inUrl)).toBe(section);
    }
    expect(new Set(Object.values(SETTINGS_SECTION_IN_URL)).size).toBe(
      Object.keys(SETTINGS_SECTION_IN_URL).length,
    );
  });

  it('one that does not exist is none', () => {
    expect(settingsSectionFromUrl('perfil')).toBeNull();
    expect(settingsSectionFromUrl('')).toBeNull();
  });
});
