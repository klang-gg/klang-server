/**
 * The desktop bridge as it was up to 0.0.19: `window.klangEscritorio`, with its names and its
 * values in Spanish (docs/17, the English renaming, rule 5). The installed apps load the web
 * from klang.gg and don't update at the same time: an app of 0.0.17 to 0.0.19 still exposes
 * only this one, and `fromLegacyDesktopBridge` turns it into the English one, so the rest of
 * the web only knows that. That's how those apps reach "Klang needs to update"
 * (`MIN_DESKTOP_VERSION`, docs/01, forced update).
 *
 * The desktop app stopped exposing this one in 0.0.21 (its preload). It stays (checked for
 * 0.0.23 against the `v0.0.19` tag, docs/17) because a 0.0.19 app doesn't update itself on
 * opening without it:
 *
 * - Its main process (`actualizaciones.ts`) checks GitHub on startup and downloads by itself,
 *   but only **installs on quitting** (`autoInstallOnAppQuit`). Closing the window hides it to
 *   the tray (`bandeja.ts`): the app quits only from the tray, with Cmd+Q, from the tray's
 *   "Restart to update" or when the system shuts down. Until then it runs whatever web it gets.
 * - Without this bridge, that's the current web as if it were a browser: no forced update screen
 *   with its restart button, no title bar (its window has none of its own: `titleBarStyle:
 *   'hidden'`, so nothing to drag), and no way out by hand ("download it again") if its
 *   updater fails or never moves it.
 *
 * Nothing on the server records which desktop versions connect, so there's no way to tell when
 * none is left. It's cheap to keep: only read when `window.klangDesktop` is missing.
 */
import type { Language } from './languages.js';
import type {
  CaptureSource,
  DesktopBridge,
  DesktopOwnGame,
  DetectedGame,
  OpenProgram,
  OperatingSystem,
  ScreenPickerRequest,
  UpdateStatus,
} from './platform.js';
import type { ShortcutAction, VoiceShortcuts } from './voice-shortcuts.js';

/** The old shortcut actions, which were also the keys of the shortcuts. */
export type LegacyShortcutAction = 'silenciar' | 'ensordecer';

export interface LegacyCaptureSource {
  readonly id: string;
  readonly nombre: string;
  readonly tipo: 'pantalla' | 'ventana';
  readonly miniatura: string;
  readonly icono: string | null;
}

export interface LegacyScreenPickerRequest {
  readonly fuentes: readonly LegacyCaptureSource[];
  readonly sonidoPosible: boolean;
  readonly permiso: 'concedido' | 'denegado' | 'desconocido';
  readonly ventanaDelJuego?: string | null;
}

export interface LegacyDetectedGame {
  readonly nombre: string;
  readonly gameId: string | null;
  readonly ejecutable: string;
  readonly desde: number;
  readonly cover?: string | null;
}

export interface LegacyOpenProgram {
  readonly ejecutable: string;
  readonly nombre: string;
}

export type LegacyUpdateStatus =
  | { readonly estado: 'buscando' }
  | { readonly estado: 'al-dia' }
  | { readonly estado: 'fallo' }
  | { readonly estado: 'descargando'; readonly version: string; readonly porcentaje: number }
  | { readonly estado: 'lista'; readonly version: string };

/** `window.klangEscritorio` (0.0.17 to 0.0.19). */
export interface LegacyDesktopBridge {
  readonly version: string;
  readonly sistema: OperatingSystem;
  readonly barraDeTitulo: { readonly alto: number; readonly controles: 'izquierda' | 'derecha' };
  colorearBarra(fondo: string, simbolos: string): void;
  cargada?(): void;
  readonly idiomaDelSistema?: string;
  ponerIdioma?(idioma: Language): void;
  alPedirPantalla(oyente: (peticion: LegacyScreenPickerRequest) => void): () => void;
  elegirPantalla(eleccion: { readonly id: string; readonly conSonido: boolean } | null): void;
  abrirPermisoDePantalla(): void;
  reintentarSonidoDePantalla?(): void;
  teclaDeHablar(code: string | null): void;
  alTeclaDeHablar(oyente: (pulsada: boolean) => void): () => void;
  contador(total: number): void;
  enfocar(): void;
  traerAlFrente?(): void;
  ventanaEnfocada(): boolean;
  arranqueConElSistema(): Promise<boolean>;
  ponerArranqueConElSistema(activo: boolean): Promise<void>;
  alActualizacion(oyente: (estado: LegacyUpdateStatus) => void): () => void;
  instalarActualizacion(): void;
  buscarActualizacion?(): void;
  alAbrirRuta?(oyente: (ruta: string) => void): () => void;
  readonly juegos?: {
    activar(opciones: {
      readonly apiUrl: string;
      readonly propios: readonly DesktopOwnGame[];
    }): void;
    desactivar(): void;
    propios(lista: readonly DesktopOwnGame[]): void;
    actual(): Promise<LegacyDetectedGame | null>;
    alCambiar(oyente: (juego: LegacyDetectedGame | null) => void): () => void;
    programas(): Promise<readonly LegacyOpenProgram[]>;
  };
  readonly atajosDeVoz?: {
    poner(atajos: Readonly<Record<LegacyShortcutAction, string | null>>): void;
    alPulsar(oyente: (accion: LegacyShortcutAction) => void): () => void;
  };
  readonly retransmision?: {
    activar(): void;
    desactivar(): void;
    actual(): Promise<string | null>;
    alCambiar(oyente: (programa: string | null) => void): () => void;
  };
}

// --- The values, into English ------------------------------------------------------------

export function shortcutActionFromLegacy(action: string): ShortcutAction | null {
  if (action === 'silenciar' || action === 'mute') return 'mute';
  if (action === 'ensordecer' || action === 'deafen') return 'deafen';
  return null;
}

export function captureSourceFromLegacy(source: LegacyCaptureSource): CaptureSource {
  return {
    id: source.id,
    name: source.nombre,
    type: source.tipo === 'pantalla' ? 'screen' : 'window',
    thumbnail: source.miniatura,
    icon: source.icono,
  };
}

const PERMISSIONS = {
  concedido: 'granted',
  denegado: 'denied',
  desconocido: 'unknown',
} as const satisfies Record<
  LegacyScreenPickerRequest['permiso'],
  ScreenPickerRequest['permission']
>;

export function screenPickerRequestFromLegacy(
  request: LegacyScreenPickerRequest,
): ScreenPickerRequest {
  return {
    sources: request.fuentes.map(captureSourceFromLegacy),
    audioAvailable: request.sonidoPosible,
    permission: PERMISSIONS[request.permiso],
    ...(request.ventanaDelJuego === undefined ? {} : { gameWindowId: request.ventanaDelJuego }),
  };
}

export function detectedGameFromLegacy(game: LegacyDetectedGame): DetectedGame {
  return {
    name: game.nombre,
    gameId: game.gameId,
    executable: game.ejecutable,
    since: game.desde,
    ...(game.cover === undefined ? {} : { cover: game.cover }),
  };
}

export function updateStatusFromLegacy(status: LegacyUpdateStatus): UpdateStatus {
  switch (status.estado) {
    case 'buscando':
      return { status: 'checking' };
    case 'al-dia':
      return { status: 'up-to-date' };
    case 'fallo':
      return { status: 'error' };
    case 'descargando':
      return { status: 'downloading', version: status.version, percent: status.porcentaje };
    case 'lista':
      return { status: 'ready', version: status.version };
  }
}

function programFromLegacy(program: LegacyOpenProgram): OpenProgram {
  return { executable: program.ejecutable, name: program.nombre };
}

/** The old bridge with the English names and values (what the web uses). */
export function fromLegacyDesktopBridge(old: LegacyDesktopBridge): DesktopBridge {
  const games = old.juegos;
  const shortcuts = old.atajosDeVoz;
  const streaming = old.retransmision;
  return {
    version: old.version,
    os: old.sistema,
    titleBar: {
      height: old.barraDeTitulo.alto,
      controls: old.barraDeTitulo.controles === 'izquierda' ? 'left' : 'right',
    },
    setTitleBarColors: (background, symbols) => {
      old.colorearBarra(background, symbols);
    },
    ...(old.cargada
      ? {
          loaded: () => {
            old.cargada?.();
          },
        }
      : {}),
    ...(old.idiomaDelSistema === undefined ? {} : { systemLanguage: old.idiomaDelSistema }),
    ...(old.ponerIdioma
      ? {
          setLanguage: (language: Language) => {
            old.ponerIdioma?.(language);
          },
        }
      : {}),
    onScreenPickerRequest: (listener) =>
      old.alPedirPantalla((request) => {
        listener(screenPickerRequestFromLegacy(request));
      }),
    chooseScreen: (choice) => {
      old.elegirPantalla(choice === null ? null : { id: choice.id, conSonido: choice.withAudio });
    },
    openScreenPermission: () => {
      old.abrirPermisoDePantalla();
    },
    ...(old.reintentarSonidoDePantalla
      ? {
          retryScreenAudio: () => {
            old.reintentarSonidoDePantalla?.();
          },
        }
      : {}),
    setPushToTalkKey: (code) => {
      old.teclaDeHablar(code);
    },
    onPushToTalk: (listener) => old.alTeclaDeHablar(listener),
    setBadgeCount: (total) => {
      old.contador(total);
    },
    focus: () => {
      old.enfocar();
    },
    ...(old.traerAlFrente
      ? {
          bringToFront: () => {
            old.traerAlFrente?.();
          },
        }
      : {}),
    isWindowFocused: () => old.ventanaEnfocada(),
    getLaunchAtLogin: () => old.arranqueConElSistema(),
    setLaunchAtLogin: (enabled) => old.ponerArranqueConElSistema(enabled),
    onUpdate: (listener) =>
      old.alActualizacion((status) => {
        listener(updateStatusFromLegacy(status));
      }),
    installUpdate: () => {
      old.instalarActualizacion();
    },
    ...(old.buscarActualizacion
      ? {
          checkForUpdate: () => {
            old.buscarActualizacion?.();
          },
        }
      : {}),
    ...(old.alAbrirRuta
      ? {
          onOpenRoute: (listener: (route: string) => void) => old.alAbrirRuta?.(listener) ?? noop,
        }
      : {}),
    ...(games
      ? {
          games: {
            enable: ({ apiUrl, ownGames }) => {
              games.activar({ apiUrl, propios: ownGames });
            },
            disable: () => {
              games.desactivar();
            },
            setOwnGames: (list) => {
              games.propios(list);
            },
            current: async () => {
              const game = await games.actual();
              return game === null ? null : detectedGameFromLegacy(game);
            },
            onChange: (listener) =>
              games.alCambiar((game) => {
                listener(game === null ? null : detectedGameFromLegacy(game));
              }),
            openPrograms: async () => (await games.programas()).map(programFromLegacy),
          },
        }
      : {}),
    ...(shortcuts
      ? {
          voiceShortcuts: {
            set: (value: VoiceShortcuts) => {
              shortcuts.poner({ silenciar: value.mute, ensordecer: value.deafen });
            },
            onPress: (listener: (action: ShortcutAction) => void) =>
              shortcuts.alPulsar((action) => {
                const known = shortcutActionFromLegacy(action);
                if (known) listener(known);
              }),
          },
        }
      : {}),
    ...(streaming
      ? {
          streaming: {
            enable: () => {
              streaming.activar();
            },
            disable: () => {
              streaming.desactivar();
            },
            current: () => streaming.actual(),
            onChange: (listener: (program: string | null) => void) => streaming.alCambiar(listener),
          },
        }
      : {}),
  };
}

function noop(): void {
  // Nothing to unsubscribe.
}
