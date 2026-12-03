import { describe, expect, it } from 'vitest';

import { newAddress } from './old-routes.js';

const at = (pathname: string, search = '', hash = '') => newAddress({ pathname, search, hash });

describe('the panel addresses in Spanish of 0.0.20', () => {
  it('lead to the English ones', () => {
    expect(at('/entrar')).toBe('/sign-in');
    expect(at('/verificacion')).toBe('/two-factor');
    expect(at('/reportes')).toBe('/reports');
    expect(at('/usuarios')).toBe('/users');
    expect(at('/servidores')).toBe('/servers');
    expect(at('/equipo')).toBe('/staff');
    expect(at('/negocio')).toBe('/business');
    expect(at('/registro')).toBe('/audit-log');
    expect(at('/juegos')).toBe('/games');
    expect(at('/suscripciones')).toBe('/subscriptions');
  });

  it('keep the id, with or without a trailing slash', () => {
    expect(at('/reportes/123')).toBe('/reports/123');
    expect(at('/usuarios/123/')).toBe('/users/123');
    expect(at('/servidores/123')).toBe('/servers/123');
    expect(at('/conversaciones/123')).toBe('/conversations/123');
    expect(at('/juegos/123')).toBe('/games/123');
    expect(at('/suscripciones/123')).toBe('/subscriptions/123');
  });

  it('rename the query parameters and their values, and keep the hash', () => {
    expect(at('/usuarios', '?filtro=conectados&q=ana')).toBe('/users?filter=online&q=ana');
    expect(at('/usuarios', '?filtro=modificados')).toBe('/users?filter=modified');
    expect(at('/usuarios/123', '?filtro=conectados')).toBe('/users/123?filter=online');
    expect(at('/suscripciones/9', '?tipo=servidor')).toBe('/subscriptions/9?type=server');
    expect(at('/juegos', '?filtro=sin-portada')).toBe('/games?filter=without-cover');
    expect(at('/reportes/7', '?estado=resolved', '#x')).toBe('/reports/7?status=resolved#x');
    expect(at('/servidores', '?descubrir=featured')).toBe('/servers?discovery=featured');
    expect(at('/suscripciones', '?tipo=servidor&producto=tier1&estado=active')).toBe(
      '/subscriptions?type=server&product=tier1&status=active',
    );
    expect(at('/suscripciones', '?vista=regalos&todos=true')).toBe(
      '/subscriptions?view=gifts&all=true',
    );
    expect(at('/conversaciones/9', '?usuario=1&reporte=2')).toBe(
      '/conversations/9?user=1&report=2',
    );
  });

  it('leave the new ones alone', () => {
    expect(at('/')).toBeNull();
    expect(at('/users', '?filter=online')).toBeNull();
    expect(at('/beta')).toBeNull();
    expect(at('/overture')).toBeNull();
  });
});
