/**
 * Noise suppression with RNNoise (a neural network, in WebAssembly, in an AudioWorklet).
 *
 * The browser's only removes constant noise; this one removes keyboard, fans and a good part
 * of what isn't voice. It runs on each person's computer, so it costs us nothing and it's the
 * same for everyone, on every plan (lib/voice.ts, docs/05).
 *
 * Behind RNNoise go two things of ours (docs/05): a bit of the unfiltered signal (the
 * attenuation limit) and the leveler (gentle gain and limiter, leveler.ts).
 *
 * This module is only downloaded if suppression is on (about 100 KB of wasm).
 */
import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import wasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import simdUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import workletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';

import levelerUrl from './leveler.worklet.ts?worker&url';

let binary: Promise<ArrayBuffer> | null = null;
const withWorklet = new WeakMap<BaseAudioContext, Promise<void>>();

/**
 * Downloads the wasm (once per page) without creating anything: to prewarm when going through
 * a voice channel, before it's needed. If it fails, it's tried again when used.
 */
export function preloadRnnoise(): Promise<ArrayBuffer> {
  binary ??= loadRnnoise({ url: wasmUrl, simdUrl }).catch((error: unknown) => {
    binary = null;
    throw error;
  });
  return binary;
}

/** The wasm downloaded and the worklet loaded in that context: the expensive part, done beforehand. */
export async function prepareRnnoise(context: AudioContext): Promise<ArrayBuffer> {
  const wasmBinary = await preloadRnnoise();
  let module = withWorklet.get(context);
  if (!module) {
    module = Promise.all([
      context.audioWorklet.addModule(workletUrl),
      context.audioWorklet.addModule(levelerUrl),
    ]).then(() => undefined);
    withWorklet.set(context, module);
    module.catch(() => withWorklet.delete(context));
  }
  await module;
  return wasmBinary;
}

/**
 * What's kept of the unfiltered signal: −25 dB. RNNoise, when in doubt, shuts off completely,
 * and that's where the "robotic" sound comes from (bitten syllables, cut tails). With a bit of
 * the original underneath, the noise ends up 25 dB lower instead of disappearing, and what
 * RNNoise eats of the voice isn't noticed. It's other filters' "attenuation limit".
 */
const UNFILTERED = 10 ** (-25 / 20);
/** RNNoise's delay (640 samples at 48 kHz): the unfiltered signal goes just as late. */
const RNNOISE_DELAY_S = 640 / 48_000;

/** The voice chain's output and how to take it apart. */
interface VoiceChain {
  readonly output: AudioNode;
  readonly destroy: () => void;
}

/**
 * The voice chain, from input to output: RNNoise with its attenuation limit and the leveler.
 * The call (`noiseFilter`) and the microphone test in Settings use it, so that what's heard
 * when testing is what the others hear.
 */
export async function createVoiceChain(
  context: AudioContext,
  input: AudioNode,
): Promise<VoiceChain> {
  const rnnoise = await createRnnoiseNode(context);
  const delay = context.createDelay(0.05);
  delay.delayTime.value = RNNOISE_DELAY_S;
  const dry = context.createGain();
  dry.gain.value = UNFILTERED;
  dry.channelCount = 1;
  dry.channelCountMode = 'explicit';
  const leveler = new AudioWorkletNode(context, 'klang-leveler', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  input.connect(rnnoise).connect(leveler);
  input.connect(delay).connect(dry).connect(leveler);
  return {
    output: leveler,
    destroy: () => {
      input.disconnect();
      rnnoise.destroy();
      rnnoise.disconnect();
      delay.disconnect();
      dry.disconnect();
      leveler.disconnect();
    },
  };
}

/**
 * An RNNoise node ready to connect. RNNoise works at 48 kHz (the context is created at 48 kHz:
 * no resampling inside) and in frames of 480 samples, 10 ms, which the worklet gathers from
 * the browser's 128-sample blocks.
 *
 * Mono and explicit: a stereo microphone (there are many, especially USB) can arrive with its
 * two channels (without browser processing, Chrome doesn't downmix it); RNNoise only cleans
 * the first one, the other comes out silent and when publishing in mono the voice loses 6 dB.
 * This way the browser mixes both before filtering.
 */
export async function createRnnoiseNode(context: AudioContext): Promise<RnnoiseWorkletNode> {
  const wasmBinary = await prepareRnnoise(context);
  const node = new RnnoiseWorkletNode(context, { wasmBinary, maxChannels: 1 });
  node.channelCount = 1;
  node.channelCountMode = 'explicit';
  node.channelInterpretation = 'speakers';
  return node;
}

/**
 * The filter as a LiveKit processor: the microphone track goes in, another one already clean
 * comes out, and that's what's published. It can be put on and taken off mid-call.
 */
export function noiseFilter(): TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  let chain: VoiceChain | null = null;

  const destroy = async (): Promise<void> => {
    chain?.destroy();
    chain = null;
    await Promise.resolve();
  };

  const filter: TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> = {
    name: 'rnnoise',
    async init({ track, audioContext }) {
      const source = audioContext.createMediaStreamSource(new MediaStream([track]));
      const created = await createVoiceChain(audioContext, source);
      chain = created;
      // Mono at the output too: it's voice, and it's published in mono.
      const destination = audioContext.createMediaStreamDestination();
      destination.channelCount = 1;
      created.output.connect(destination);
      const clean = destination.stream.getAudioTracks()[0];
      if (!clean) throw new Error('RNNoise returned no track.');
      filter.processedTrack = clean;
    },
    async restart(options) {
      await destroy();
      await filter.init(options);
    },
    destroy,
  };
  return filter;
}
