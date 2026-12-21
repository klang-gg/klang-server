/**
 * The audio context of what's heard through Web Audio: the app's sounds (sounds.ts) and the
 * voices boosted above 100 % (volume-boost.ts). One for everything, which goes out
 * through the device chosen in Settings › Voice if the browser lets it be chosen
 * (`AudioContext.setSinkId`: Chrome and Edge since 110, and the desktop app). It's created the
 * first time it's needed and isn't suspended: the voice one (RNNoise) goes in its own, which
 * does stop on leaving.
 */
import { useGatewayStore } from '@klang/client/gateway-store';

type ContextWithOutput = AudioContext & { setSinkId?: (id: string) => Promise<void> };

let context: ContextWithOutput | null = null;
let appliedOutput: string | null = null;
const changeListeners = new Set<() => void>();

/** Whether this browser lets choose where a Web Audio context goes out. */
export function contextCanChooseOutput(): boolean {
  return typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
}

/** The output device chosen in Settings › Voice; `null`, the system's. */
export function chosenOutput(): string | null {
  const chosen = useGatewayStore.getState().settings?.outputDeviceId ?? null;
  return chosen === '' || chosen === 'default' ? null : chosen;
}

function applyOutput(ctx: ContextWithOutput): void {
  const chosen = chosenOutput();
  if (chosen === appliedOutput) return;
  appliedOutput = chosen;
  if (typeof ctx.setSinkId === 'function') {
    void ctx.setSinkId(chosen ?? '').catch(() => undefined);
  }
}

/**
 * The output context, created if it isn't yet and told to resume if the browser has it
 * paused (without a click on the page it doesn't let it sound). `null` without Web Audio.
 */
export function outputContext(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  if (!context) {
    // `interactive`, the lowest-latency one: the voice can't arrive later through here.
    context = new AudioContext({ latencyHint: 'interactive' });
    context.addEventListener('statechange', () => {
      for (const notify of changeListeners) notify();
    });
  }
  if (context.state === 'suspended') void context.resume().catch(() => undefined);
  applyOutput(context);
  return context;
}

/** Notifies when the context starts or stops (the browser lets it sound, or not). */
export function onOutputChange(notify: () => void): () => void {
  changeListeners.add(notify);
  return () => {
    changeListeners.delete(notify);
  };
}

// Changing the output in Settings (here or in another tab: it's this machine's,
// @klang/client/voice-devices) applies at once, also to what's already sounding through here.
useGatewayStore.subscribe((state, previous) => {
  if (context && state.settings?.outputDeviceId !== previous.settings?.outputDeviceId) {
    applyOutput(context);
  }
});
