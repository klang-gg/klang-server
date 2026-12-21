/**
 * Voice settings: devices, volume, noise suppression, push to talk and the mute and deafen
 * shortcuts.
 *
 * The volume, noise suppression and whether push to talk is on are saved in the account
 * (user_settings). The microphone, the speakers and the talk key belong to this machine since
 * 0.0.30 (@klang/client/voice-devices): a device id only exists on the computer that listed it, and the
 * key depends on its keyboard and mouse. If the chosen device isn't plugged in, the default is
 * used. The shortcuts also belong to this device (lib/voice-shortcuts.ts).
 */
import {
  SHORTCUT_ACTIONS,
  shortcutFromButton,
  shortcutFromKey,
  buttonFromKeybind,
  clashesWithPushToTalk,
  shortcutsClash,
  parseShortcut,
  platform,
  keybindFromButton,
  type ShortcutAction,
  type VoiceShortcuts,
} from '@klang/shared';
import { Button, IconButton, Switch, cn } from '@klang/ui';
import { Bluetooth, Keyboard, Mic } from '@klang/ui/icons';
import { Ear, Mouse, Square, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { appShortcutOf } from '../lib/inbox.js';
import { keyLabel, useKeyboardLayout } from '../lib/keyboard-layout.js';
import type { ShortcutPress } from '../lib/quick-switcher.js';
import { useSaveVoiceDevices, useSettings, useUpdateSettings } from '../lib/session.js';
import {
  setSoundGroupEnabled,
  isSoundGroupEnabled,
  previewTone,
  playSound,
} from '../lib/sounds.js';
import {
  setCapturingShortcut,
  setVoiceShortcut,
  useVoiceShortcuts,
} from '../lib/voice-shortcuts.js';
import {
  audioCaptureOptions,
  isHandsFree,
  setProcessing,
  usesRnnoise,
  useVoice,
} from '../lib/voice.js';

/**
 * The keys that are read by name, each with its key (namespace `settings`, `voice.keys.*`):
 * each language calls them its own way (`Espacio`, "Space", `Leertaste`).
 */
const KEY_NAMES = {
  Space: 'space',
  Backquote: 'backquote',
  CapsLock: 'capsLock',
  ShiftLeft: 'shiftLeft',
  ShiftRight: 'shiftRight',
  ControlLeft: 'controlLeft',
  ControlRight: 'controlRight',
  AltLeft: 'alt',
  AltRight: 'altGr',
} as const;

type KeyName = (typeof KEY_NAMES)[keyof typeof KEY_NAMES];

/**
 * `KeyV` → "V", `Space` → "Space", `Mouse4` → "Mouse button 4": the `code` of the key
 * or the button (push-to-talk.ts), to read it.
 */
export function useKeyName(): (code: string | null) => string {
  const { t } = useTranslation('settings');
  const map = useKeyboardLayout((state) => state.map);
  return (code) => {
    if (!code) return t('voice.keys.noKey');
    const button = buttonFromKeybind(code);
    if (button === 3) return t('voice.keys.middleButton');
    if (button !== null) return t('voice.keys.mouseButton', { number: button });
    // What's printed on the key with your layout: "`" and not `BracketLeft`.
    const label = keyLabel(map, code);
    if (label) return label;
    if (code.startsWith('Key')) return code.slice(3);
    if (code.startsWith('Digit')) return code.slice(5);
    const name = (KEY_NAMES as Partial<Record<string, KeyName>>)[code];
    return name ? t(`voice.keys.${name}`) : code;
  };
}

const ON_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

/** `Control+Shift+KeyM` → "Ctrl + Shift + M", as each language and each system writes it. */
function useShortcutName(): (shortcut: string | null) => string {
  const { t } = useTranslation('settings');
  const keyName = useKeyName();
  return (text) => {
    const shortcut = parseShortcut(text);
    if (!shortcut) return t('voice.keybinds.noKeybind');
    const parts: string[] = [];
    if (shortcut.control) parts.push(t('voice.keys.ctrl'));
    if (shortcut.alt) parts.push(ON_MAC ? '⌥' : t('voice.keys.alt'));
    if (shortcut.shift) parts.push(t('voice.keys.shift'));
    if (shortcut.meta) parts.push(ON_MAC ? '⌘' : t('voice.keys.windows'));
    parts.push(keyName(shortcut.key));
    return parts.join(' + ');
  };
}

/** What a key or a shortcut clashes with: the notice's key (namespace `settings`), or null. */
type Clash =
  | 'voice.keybinds.clashesWithMute'
  | 'voice.keybinds.clashesWithDeafen'
  | 'voice.keybinds.clashesWithPushToTalk'
  | 'voice.keybinds.clashesWithSwitcher'
  | 'voice.keybinds.clashesWithInbox';

/**
 * The quick switcher's (docs/08, quick switcher) and the inbox's (docs/07, the top bar and the
 * inbox) shortcuts aren't for the voice ones. Checked on the press itself, as those shortcuts
 * match it (`appShortcutOf`: the layout's letter), not by comparing physical keys.
 */
function appShortcutClash(press: ShortcutPress | null): Clash | null {
  const shortcut = press === null ? null : appShortcutOf(press, ON_MAC);
  if (shortcut === 'switcher') return 'voice.keybinds.clashesWithSwitcher';
  if (shortcut === 'inbox') return 'voice.keybinds.clashesWithInbox';
  return null;
}

const CLASHES_WITH: Readonly<Record<ShortcutAction, Clash>> = {
  mute: 'voice.keybinds.clashesWithMute',
  deafen: 'voice.keybinds.clashesWithDeafen',
};

/** What the new talk key clashes with: one of the shortcuts, or nothing. */
function talkKeyClash(code: string, shortcuts: VoiceShortcuts): Clash | null {
  const action = SHORTCUT_ACTIONS.find((a) => clashesWithPushToTalk(shortcuts[a], code));
  return action === undefined ? null : CLASHES_WITH[action];
}

/**
 * Mute and deafen shortcuts (docs/05): one row per shortcut with its "press a combination"
 * button, like the talk key's, and its bin. What clashes with the other shortcut or with the
 * talk key isn't saved: it says which one.
 */
function VoiceShortcuts({ talkKey }: { readonly talkKey: string | null }) {
  const { t } = useTranslation('settings');
  const shortcutName = useShortcutName();
  const shortcuts = useVoiceShortcuts((state) => state.shortcuts);
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  const [clash, setClash] = useState<{ action: ShortcutAction; key: Clash } | null>(null);

  // While waiting, the next combination (or button) is the shortcut. Modifiers alone don't
  // count: it waits for the key. Escape, with nothing else, cancels.
  useEffect(() => {
    if (capturing === null) return;
    setCapturingShortcut(true);
    const action = capturing;
    const choose = (shortcut: string, press: ShortcutPress | null): void => {
      setCapturing(null);
      const other = SHORTCUT_ACTIONS.find(
        (a) => a !== action && shortcutsClash(shortcuts[a], shortcut),
      );
      const key =
        other !== undefined
          ? CLASHES_WITH[other]
          : clashesWithPushToTalk(shortcut, talkKey)
            ? 'voice.keybinds.clashesWithPushToTalk'
            : appShortcutClash(press);
      if (key !== null) {
        setClash({ action, key });
        return;
      }
      setClash(null);
      setVoiceShortcut(action, shortcut);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        setCapturing(null);
        return;
      }
      const shortcut = shortcutFromKey(event);
      if (shortcut !== null) choose(shortcut, event);
    };
    // What the button would do on release ("back" navigates) doesn't count either: it's the assignment.
    const withoutItsEffect = (event: MouseEvent): void => {
      event.preventDefault();
    };
    const onMouseDown = (event: MouseEvent): void => {
      const shortcut = shortcutFromButton(event);
      if (shortcut === null) return;
      event.preventDefault();
      event.stopPropagation();
      window.addEventListener('mouseup', withoutItsEffect, { capture: true, once: true });
      window.addEventListener('auxclick', withoutItsEffect, { capture: true, once: true });
      choose(shortcut, null);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('mousedown', onMouseDown, { capture: true });
    return () => {
      setCapturingShortcut(false);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('mousedown', onMouseDown, { capture: true });
    };
  }, [capturing, shortcuts, talkKey]);

  const row = (action: ShortcutAction, title: string, remove: string) => {
    const shortcut = shortcuts[action];
    const waiting = capturing === action;
    const itsClash = clash?.action === action ? clash.key : null;
    return (
      <div data-shortcut={action} className="flex flex-col gap-1 py-3">
        <div className="flex items-center justify-between gap-6">
          <p className="min-w-0 text-base text-primary">{title}</p>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              aria-live="polite"
              aria-label={`${title}: ${waiting ? t('voice.keybinds.pressCombination') : shortcutName(shortcut)}`}
              onClick={() => {
                setClash(null);
                setCapturing(action);
              }}
              className={cn('min-w-36', waiting && 'outline-2 outline-accent-hover')}
            >
              {!waiting && buttonFromKeybind(parseShortcut(shortcut)?.key) !== null ? (
                <Mouse aria-hidden="true" />
              ) : (
                <Keyboard aria-hidden="true" />
              )}
              {waiting ? t('voice.keybinds.pressCombination') : shortcutName(shortcut)}
            </Button>
            {shortcut !== null && !waiting ? (
              <IconButton
                label={remove}
                size="sm"
                onClick={() => {
                  setClash(null);
                  setVoiceShortcut(action, null);
                }}
              >
                <Trash2 aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
        </div>
        {itsClash ? (
          <p role="alert" className="text-sm text-danger-text">
            {t(itsClash)}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div data-setting="shortcuts" className="flex flex-col pt-3">
      <p className="text-base text-primary">{t('voice.keybinds.title')}</p>
      <p className="text-sm text-muted">
        {platform.hasGlobalVoiceShortcuts()
          ? t('voice.keybinds.descriptionGlobal')
          : t('voice.keybinds.descriptionBrowser')}
      </p>
      <div className="divide-y divide-line">
        {row('mute', t('voice.keybinds.mute'), t('voice.keybinds.removeMute'))}
        {row('deafen', t('voice.keybinds.deafen'), t('voice.keybinds.removeDeafen'))}
      </div>
    </div>
  );
}

function Row({
  title,
  description,
  setting,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  /** Its key in the Settings search index, to point at it on arrival. */
  readonly setting?: string;
  readonly children: ReactNode;
}) {
  return (
    <div data-setting={setting} className="flex items-center justify-between gap-6 py-3">
      <div className="min-w-0">
        <p className="text-base text-primary">{title}</p>
        {description ? <p className="text-sm text-muted">{description}</p> : null}
      </div>
      {children}
    </div>
  );
}

const SELECT =
  'h-10 w-full rounded-ui border border-line bg-surface-raised px-3 text-base text-primary outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover';

/**
 * The microphones and outputs of this machine. Until permission is given for the
 * microphone, the browser doesn't tell their names: it offers to ask for it.
 */
function useDevices() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    // In an object and not in a `let`: it's changed from the cleanup, outside this function.
    const life = { alive: true };
    const list = (): void => {
      void navigator.mediaDevices.enumerateDevices().then((found) => {
        if (life.alive) setDevices(found);
      });
    };
    list();
    navigator.mediaDevices.addEventListener('devicechange', list);
    return () => {
      life.alive = false;
      navigator.mediaDevices.removeEventListener('devicechange', list);
    };
  }, [version]);

  const requestPermission = async (): Promise<void> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } finally {
      setVersion((v) => v + 1);
    }
  };

  return {
    inputs: devices.filter((d) => d.kind === 'audioinput'),
    outputs: devices.filter((d) => d.kind === 'audiooutput'),
    withoutNames: devices.length > 0 && devices.every((d) => d.label === ''),
    requestPermission,
  };
}

/**
 * Test the microphone with the same processing as in a call: a level meter and, if you
 * want, hearing yourself. It's the way to know how the others hear you without setting up a
 * call between two tabs (which in the same browser is misleading: Chrome's echo cancellation
 * takes what plays in the other tab for your echo and cuts you).
 *
 * Here the audio is analysed with Web Audio: it's only while you test, not in a call.
 */
function MicrophoneTest() {
  const { t } = useTranslation('settings');
  const [testing, setTesting] = useState(false);
  const [listen, setListen] = useState(false);
  const [error, setError] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const output = useRef<GainNode | null>(null);
  const echo = useVoice((state) => state.echoCancellation);
  const gain = useVoice((state) => state.autoGain);
  const { data: settings } = useSettings(true);

  // It's rebuilt when the microphone or the processing changes: what's tested is what's current.
  useEffect(() => {
    if (!testing) return;
    // In an object and not in a `let`: it's changed from the cleanup, outside this function.
    const life = { alive: true };
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let frame = 0;

    void (async () => {
      try {
        const { deviceId, ...processing } = audioCaptureOptions();
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { ...processing, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
        });
        if (!life.alive) return;
        // At 48 kHz, like the call: it's what RNNoise works at.
        context = new AudioContext({ sampleRate: 48_000 });
        const microphone = context.createMediaStreamSource(stream);
        // With noise suppression, through RNNoise and the leveller, the same as in the call.
        let source: AudioNode = microphone;
        if (usesRnnoise()) {
          const { createVoiceChain: createChain } = await import('../lib/noise.js');
          source = (await createChain(context, microphone)).output;
        }
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const volume = context.createGain();
        volume.gain.value = 0;
        source.connect(volume).connect(context.destination);
        output.current = volume;

        const samples = new Float32Array(analyser.fftSize);
        const paint = (): void => {
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const s of samples) sum += s * s;
          // From RMS to a scale that reads well: -60 dB empty, 0 dB full.
          const db = 20 * Math.log10(Math.sqrt(sum / samples.length) || 1e-6);
          const level = Math.max(0, Math.min(1, (db + 60) / 60));
          if (bar.current) bar.current.style.transform = `scaleX(${String(level)})`;
          frame = requestAnimationFrame(paint);
        };
        paint();
      } catch {
        setError(true);
        setTesting(false);
      }
    })();

    return () => {
      life.alive = false;
      cancelAnimationFrame(frame);
      output.current = null;
      for (const track of stream?.getTracks() ?? []) track.stop();
      void context?.close();
    };
  }, [testing, echo, gain, settings?.inputDeviceId, settings?.noiseSuppression]);

  useEffect(() => {
    if (output.current) output.current.gain.value = listen ? 1 : 0;
  });

  return (
    <div data-setting="mic-test" className="flex flex-col gap-3 rounded-card bg-surface-raised p-4">
      <div className="flex items-center gap-3">
        <Button
          variant={testing ? 'secondary' : 'primary'}
          size="sm"
          onClick={() => {
            setError(false);
            setTesting(!testing);
            setListen(false);
          }}
        >
          {testing ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}
          {testing ? t('voice.micTest.stop') : t('voice.micTest.test')}
        </Button>
        {testing ? (
          <Button
            variant={listen ? 'primary' : 'ghost'}
            size="sm"
            aria-pressed={listen}
            onClick={() => {
              setListen(!listen);
            }}
          >
            <Ear aria-hidden="true" />
            {listen ? t('voice.micTest.hearingYourself') : t('voice.micTest.hearMyself')}
          </Button>
        ) : null}
      </div>
      <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-surface-hover">
        <div
          ref={bar}
          data-testid="nivel-del-microfono"
          style={{ transform: 'scaleX(0)' }}
          className="h-full origin-left rounded-full bg-online transition-transform duration-75"
        />
      </div>
      <p className="text-sm text-muted">
        {error
          ? t('voice.micTest.couldNotOpen')
          : listen
            ? t('voice.micTest.hearingYourselfHint')
            : t('voice.micTest.explanation')}
      </p>
    </div>
  );
}

export function VoiceSettings() {
  const { t } = useTranslation('settings');
  const keyName = useKeyName();
  const { data: settings } = useSettings(true);
  const save = useUpdateSettings();
  const saveDevices = useSaveVoiceDevices();
  const { inputs, outputs, withoutNames, requestPermission } = useDevices();
  // The microphone that will be used: the chosen one or, if there's none, the system default.
  const microphone =
    inputs.find((d) => d.deviceId === (settings?.inputDeviceId ?? 'default')) ?? inputs[0];
  const handsFreeMicrophone = microphone !== undefined && isHandsFree(microphone.label);
  const [capturing, setCapturing] = useState(false);
  const [sounds, setSounds] = useState(() => isSoundGroupEnabled('voice'));
  const [screenSounds, setScreenSounds] = useState(() => isSoundGroupEnabled('screen'));
  const [ringtones, setRingtones] = useState(() => isSoundGroupEnabled('calls'));
  const echo = useVoice((state) => state.echoCancellation);
  const gain = useVoice((state) => state.autoGain);

  // While waiting for the key, the next one pressed is the talk key. Or a mouse button: the
  // middle or a side one. Left and right are still clicks (push-to-talk.ts): they aren't
  // assigned, nor do they cut the wait.
  // A key that clashes with a voice shortcut isn't saved: it says which one (docs/05).
  const shortcuts = useVoiceShortcuts((state) => state.shortcuts);
  const [talkClash, setTalkClash] = useState<Clash | null>(null);
  useEffect(() => {
    if (!capturing) return;
    // Meanwhile, the shortcuts do nothing: the key pressed is for this.
    setCapturingShortcut(true);
    const choose = (code: string): void => {
      const clash = talkKeyClash(code, shortcuts);
      setTalkClash(clash);
      if (clash === null) saveDevices({ pttKeybind: code });
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      setCapturing(false);
      if (event.code !== 'Escape') choose(event.code);
    };
    // What the button would do on release ("back" navigates) doesn't count either: it's the assignment.
    const withoutItsEffect = (event: MouseEvent): void => {
      event.preventDefault();
    };
    const onMouseDown = (event: MouseEvent): void => {
      const button = keybindFromButton(event.button);
      if (button === null) return;
      event.preventDefault();
      event.stopPropagation();
      window.addEventListener('mouseup', withoutItsEffect, { capture: true, once: true });
      window.addEventListener('auxclick', withoutItsEffect, { capture: true, once: true });
      setCapturing(false);
      choose(button);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true, once: true });
    window.addEventListener('mousedown', onMouseDown, { capture: true });
    return () => {
      setCapturingShortcut(false);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('mousedown', onMouseDown, { capture: true });
    };
  }, [capturing, saveDevices, shortcuts]);

  if (!settings) return null;

  return (
    <div className="flex max-w-xl flex-col">
      {withoutNames ? (
        <div className="mb-4 flex items-center gap-3 rounded-card bg-surface-raised p-4">
          <Mic aria-hidden="true" className="size-5 shrink-0 text-muted" />
          <p className="flex-1 text-sm text-secondary">{t('voice.permission.text')}</p>
          <Button size="sm" onClick={() => void requestPermission()}>
            {t('voice.permission.button')}
          </Button>
        </div>
      ) : null}

      <div data-setting="devices" className="grid grid-cols-2 gap-4 pb-3 max-sm:grid-cols-1">
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">{t('voice.devices.microphone')}</span>
          <select
            className={SELECT}
            value={settings.inputDeviceId ?? ''}
            onChange={(event) => {
              saveDevices({ inputDeviceId: event.target.value || null });
            }}
          >
            <option value="">{t('voice.devices.default')}</option>
            {inputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || t('voice.devices.microphone')}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted">{t('voice.devices.output')}</span>
          <select
            className={SELECT}
            value={settings.outputDeviceId ?? ''}
            onChange={(event) => {
              saveDevices({ outputDeviceId: event.target.value || null });
            }}
          >
            <option value="">{t('voice.devices.defaultOutput')}</option>
            {outputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || t('voice.devices.speaker')}
              </option>
            ))}
          </select>
        </label>
      </div>

      {handsFreeMicrophone ? (
        <div className="mb-3 flex gap-3 rounded-card bg-surface-raised p-4">
          <Bluetooth aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-accent-text" />
          <p className="text-sm text-secondary">{t('voice.handsFree')}</p>
        </div>
      ) : null}

      <MicrophoneTest />
      <label data-setting="volume" className="flex flex-col gap-1.5 py-3">
        <span className="flex justify-between text-xs font-medium text-muted">
          <span>{t('voice.volume.title')}</span>
          <span data-tabular>{t('voice.volume.value', { value: settings.outputVolume })}</span>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={Math.min(100, settings.outputVolume)}
          onChange={(event) => {
            save.mutate({ outputVolume: Number(event.target.value) });
          }}
          className="w-full accent-(--accent)"
        />
      </label>

      <div className="divide-y divide-line">
        <Row
          title={t('voice.noiseSuppression.title')}
          setting="noise"
          description={t('voice.noiseSuppression.rnnoise')}
        >
          <Switch
            label={t('voice.noiseSuppression.title')}
            checked={settings.noiseSuppression}
            onCheckedChange={(noiseSuppression) => {
              save.mutate({ noiseSuppression });
            }}
          />
        </Row>

        <Row
          title={t('voice.echoCancellation.title')}
          setting="echo"
          description={t('voice.echoCancellation.description')}
        >
          <Switch
            label={t('voice.echoCancellation.title')}
            checked={echo}
            onCheckedChange={(value) => {
              setProcessing({ echoCancellation: value });
            }}
          />
        </Row>

        <Row
          title={t('voice.autoGain.title')}
          setting="auto-gain"
          description={t('voice.autoGain.description')}
        >
          <Switch
            label={t('voice.autoGain.title')}
            checked={gain}
            onCheckedChange={(value) => {
              setProcessing({ autoGain: value });
            }}
          />
        </Row>

        <Row
          title={t('voice.sounds.title')}
          setting="sounds"
          description={t('voice.sounds.description')}
        >
          <Switch
            label={t('voice.sounds.title')}
            checked={sounds}
            onCheckedChange={(value) => {
              setSounds(value);
              setSoundGroupEnabled('voice', value);
              if (value) playSound('join');
            }}
          />
        </Row>

        <Row
          title={t('voice.screenSounds.title')}
          setting="screen-sounds"
          description={t('voice.screenSounds.description')}
        >
          <Switch
            label={t('voice.screenSounds.title')}
            checked={screenSounds}
            onCheckedChange={(value) => {
              setScreenSounds(value);
              setSoundGroupEnabled('screen', value);
              if (value) playSound('share');
            }}
          />
        </Row>

        <Row
          title={t('voice.ringtones.title')}
          setting="ringtones"
          description={t('voice.ringtones.description')}
        >
          <Switch
            label={t('voice.ringtones.title')}
            checked={ringtones}
            onCheckedChange={(value) => {
              setRingtones(value);
              setSoundGroupEnabled('calls', value);
              if (value) previewTone('incoming');
            }}
          />
        </Row>

        <Row
          title={t('voice.ptt.title')}
          setting="ptt"
          description={
            platform.hasGlobalPushToTalk()
              ? t('voice.ptt.descriptionGlobal')
              : t('voice.ptt.descriptionBrowser')
          }
        >
          <Switch
            label={t('voice.ptt.title')}
            checked={settings.pttEnabled}
            onCheckedChange={(pttEnabled) => {
              // Turning it on without a key would be useless: one is suggested.
              if (pttEnabled && !settings.pttKeybind) saveDevices({ pttKeybind: 'KeyV' });
              save.mutate({ pttEnabled });
            }}
          />
        </Row>

        {settings.pttEnabled ? (
          <div>
            <Row title={t('voice.ptt.key')}>
              <Button
                variant="secondary"
                size="sm"
                aria-live="polite"
                onClick={() => {
                  setTalkClash(null);
                  setCapturing(true);
                }}
                className={cn('min-w-36', capturing && 'outline-2 outline-accent-hover')}
              >
                {!capturing && buttonFromKeybind(settings.pttKeybind) !== null ? (
                  <Mouse aria-hidden="true" />
                ) : (
                  <Keyboard aria-hidden="true" />
                )}
                {capturing ? t('voice.ptt.pressKey') : keyName(settings.pttKeybind)}
              </Button>
            </Row>
            {talkClash ? (
              <p role="alert" className="-mt-2 pb-3 text-sm text-danger-text">
                {t(talkClash)}
              </p>
            ) : null}
          </div>
        ) : null}

        <VoiceShortcuts talkKey={settings.pttEnabled ? settings.pttKeybind : null} />
      </div>
    </div>
  );
}
