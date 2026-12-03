import { describe, expect, it, vi } from 'vitest';

import {
  fromLegacyDesktopBridge,
  updateStatusFromLegacy,
  type LegacyDesktopBridge,
  type LegacyScreenPickerRequest,
  type LegacyUpdateStatus,
} from './legacy-desktop-bridge.js';
import type { UpdateStatus } from './platform.js';

/** The 0.0.17 bridge, with spies, as the installed app exposes it. */
function oldBridge() {
  const listeners: {
    screen?: (r: LegacyScreenPickerRequest) => void;
    update?: (s: LegacyUpdateStatus) => void;
    shortcut?: (a: 'silenciar' | 'ensordecer') => void;
  } = {};
  const bridge = {
    version: '0.0.17',
    sistema: 'macos',
    barraDeTitulo: { alto: 30, controles: 'izquierda' },
    colorearBarra: vi.fn(),
    alPedirPantalla: (listener: (r: LegacyScreenPickerRequest) => void) => {
      listeners.screen = listener;
      return () => undefined;
    },
    elegirPantalla: vi.fn(),
    abrirPermisoDePantalla: vi.fn(),
    teclaDeHablar: vi.fn(),
    alTeclaDeHablar: () => () => undefined,
    contador: vi.fn(),
    enfocar: vi.fn(),
    ventanaEnfocada: () => true,
    arranqueConElSistema: () => Promise.resolve(true),
    ponerArranqueConElSistema: vi.fn(() => Promise.resolve()),
    alActualizacion: (listener: (s: LegacyUpdateStatus) => void) => {
      listeners.update = listener;
      return () => undefined;
    },
    instalarActualizacion: vi.fn(),
    juegos: {
      activar: vi.fn(),
      desactivar: vi.fn(),
      propios: vi.fn(),
      actual: () =>
        Promise.resolve({ nombre: 'Doom', gameId: '1', ejecutable: 'doom.exe', desde: 5 }),
      alCambiar: () => () => undefined,
      programas: () => Promise.resolve([{ ejecutable: 'a.exe', nombre: 'A' }]),
    },
    atajosDeVoz: {
      poner: vi.fn(),
      alPulsar: (listener: (a: 'silenciar' | 'ensordecer') => void) => {
        listeners.shortcut = listener;
        return () => undefined;
      },
    },
  } satisfies LegacyDesktopBridge;
  return { bridge, listeners };
}

describe('the 0.0.17 desktop bridge, read in English', () => {
  it('translates names and values', async () => {
    const { bridge: old, listeners } = oldBridge();
    const bridge = fromLegacyDesktopBridge(old);
    expect(bridge.os).toBe('macos');
    expect(bridge.titleBar).toEqual({ height: 30, controls: 'left' });
    expect('retryScreenAudio' in bridge).toBe(false);
    expect(bridge.streaming).toBeUndefined();

    bridge.setTitleBarColors('#000', '#fff');
    expect(old.colorearBarra).toHaveBeenCalledWith('#000', '#fff');
    bridge.chooseScreen({ id: 's', withAudio: true });
    expect(old.elegirPantalla).toHaveBeenCalledWith({ id: 's', conSonido: true });

    const requests: unknown[] = [];
    bridge.onScreenPickerRequest((r) => requests.push(r));
    listeners.screen?.({
      fuentes: [{ id: 'a', nombre: 'Pantalla 1', tipo: 'pantalla', miniatura: 'x', icono: null }],
      sonidoPosible: false,
      permiso: 'denegado',
    });
    expect(requests).toEqual([
      {
        sources: [{ id: 'a', name: 'Pantalla 1', type: 'screen', thumbnail: 'x', icon: null }],
        audioAvailable: false,
        permission: 'denied',
      },
    ]);

    const updates: UpdateStatus[] = [];
    bridge.onUpdate((s) => updates.push(s));
    listeners.update?.({ estado: 'descargando', version: '0.0.20', porcentaje: 40 });
    expect(updates).toEqual([{ status: 'downloading', version: '0.0.20', percent: 40 }]);

    bridge.games?.enable({ apiUrl: 'u', ownGames: [] });
    expect(old.juegos.activar).toHaveBeenCalledWith({ apiUrl: 'u', propios: [] });
    await expect(bridge.games?.current()).resolves.toEqual({
      name: 'Doom',
      gameId: '1',
      executable: 'doom.exe',
      since: 5,
    });
    await expect(bridge.games?.openPrograms()).resolves.toEqual([
      { executable: 'a.exe', name: 'A' },
    ]);

    bridge.voiceShortcuts?.set({ mute: 'F1', deafen: null });
    expect(old.atajosDeVoz.poner).toHaveBeenCalledWith({ silenciar: 'F1', ensordecer: null });
    const pressed: string[] = [];
    bridge.voiceShortcuts?.onPress((a) => pressed.push(a));
    listeners.shortcut?.('ensordecer');
    expect(pressed).toEqual(['deafen']);
  });
});

describe('the 0.0.17 update statuses', () => {
  it('every one, in English', () => {
    const all: [LegacyUpdateStatus, UpdateStatus][] = [
      [{ estado: 'buscando' }, { status: 'checking' }],
      [{ estado: 'al-dia' }, { status: 'up-to-date' }],
      [{ estado: 'fallo' }, { status: 'error' }],
      [
        { estado: 'descargando', version: '1', porcentaje: 3 },
        { status: 'downloading', version: '1', percent: 3 },
      ],
      [
        { estado: 'lista', version: '1' },
        { status: 'ready', version: '1' },
      ],
    ];
    for (const [old, status] of all) expect(updateStatusFromLegacy(old)).toEqual(status);
  });
});
