/**
 * What sounds from each received audio track (someone's voice or their screen's sound): its
 * `<audio>` and, if it's raised above 100 %, a Web Audio chain (docs/05, per-person volume).
 *
 * ```
 * <audio> (muted) ← the track, already decrypted
 *        └ srcObject → MediaStreamSource → gain → limiter → compensation
 *                                                    → safety net → output
 * ```
 *
 * - **Up to 100 %** there's no Web Audio: the `<audio>` with its `volume`, exactly as before
 *   this existed. Not a node, not a buffer, not a change in the sound.
 * - **Above**, the `<audio>` is muted (`muted` and volume 0: livekit-client removes its
 *   `muted` in `startAudio`) and the chain sounds, in the output context shared with the app's
 *   sounds (`audio-output.ts`), which goes to the chosen device. The `<audio>` has to keep
 *   playing: Chrome doesn't pass a WebRTC track's audio to Web Audio unless an element plays
 *   it too (livekit-client does the same with `webAudioMix`).
 * - **When going back to 100 % or less**, the chain is taken apart and the `<audio>` returns.
 */
import { limiterMakeupCompensation, safetyCurve, LIMITER, type VolumeOutput } from './volume.js';

/** How long it takes to reach the new gain: without steps that sound when dragging. */
const SMOOTHING_S = 0.015;

/** livekit-client's track: only what's needed from it. */
interface TrackWithVolume {
  setVolume(volume: number): void;
}

/** What the chain builds in a context: for the speaker and to measure it in tests. */
export interface BoostChain {
  readonly gain: GainNode;
  readonly limiter: DynamicsCompressorNode;
  setGain(gain: number): void;
  release(): void;
}

/**
 * The gain, the limiter, the compensation and the safety net, from `input` to `output`.
 * Exported separately so it can be tested with an `OfflineAudioContext`.
 */
export function buildBoostChain(
  context: BaseAudioContext,
  input: AudioNode,
  output: AudioNode,
  gain: number,
): BoostChain {
  const gainNode = new GainNode(context, { gain });
  const limiter = new DynamicsCompressorNode(context, {
    threshold: LIMITER.thresholdDb,
    knee: LIMITER.kneeDb,
    ratio: LIMITER.ratio,
    attack: LIMITER.attackS,
    release: LIMITER.releaseS,
  });
  const compensation = new GainNode(context, { gain: limiterMakeupCompensation() });
  // What slips past the limiter on a hit, bent before 1 (`safetyCurve`).
  const safety = new WaveShaperNode(context, {
    curve: safetyCurve(),
    oversample: 'none',
  });
  input.connect(gainNode).connect(limiter).connect(compensation).connect(safety).connect(output);
  return {
    gain: gainNode,
    limiter,
    setGain(next) {
      gainNode.gain.setTargetAtTime(next, context.currentTime, SMOOTHING_S);
    },
    release() {
      input.disconnect();
      gainNode.disconnect();
      limiter.disconnect();
      compensation.disconnect();
      safety.disconnect();
    },
  };
}

/**
 * Samples read for the speaker's level: ~85 ms at 48 kHz, what there is between two readings
 * (every 80 ms, voice.ts).
 */
const LEVEL_SAMPLES = 4096;

/** A track's `<audio>` and, when needed, its Web Audio chain. */
export class Speaker {
  private chain: BoostChain | null = null;
  /** What arrives, before the gain: to know whether they're talking (see `nivel`). */
  private meter: { analyser: AnalyserNode; samples: Float32Array<ArrayBuffer> } | null = null;

  constructor(
    readonly element: HTMLMediaElement,
    private readonly track: TrackWithVolume,
  ) {}

  /**
   * The level (linear RMS) of what arrives, if it sounds through Web Audio; `null` if it
   * sounds through its `<audio>`.
   *
   * Who's talking is measured with the energy the WebRTC receiver counts
   * (`totalAudioEnergy`), but Chrome counts it after the `<audio>`'s volume: with the element
   * silenced it doesn't advance and the green ring went off. While it sounds through Web
   * Audio, the level comes from here, before the gain: the same the receiver would give.
   */
  level(): number | null {
    if (!this.meter) return null;
    const { analyser, samples } = this.meter;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  }

  /**
   * Applies the volume. With `boost`, `context` has to be running: the caller checks it (if
   * not, it asks for `element` and sounds at 100 % instead of not sounding).
   */
  apply(output: VolumeOutput, context: AudioContext | null): void {
    if (output.route === 'boost' && context) {
      if (this.chain) {
        this.chain.setGain(output.gain);
      } else {
        const source = this.element.srcObject;
        if (!(source instanceof MediaStream) || source.getAudioTracks().length === 0) {
          // No track yet to take to Web Audio: it sounds through the element, at maximum.
          this.applyToElement(1);
          return;
        }
        const input = context.createMediaStreamSource(source);
        const analyser = new AnalyserNode(context, { fftSize: LEVEL_SAMPLES });
        input.connect(analyser);
        this.meter = { analyser, samples: new Float32Array(LEVEL_SAMPLES) };
        this.chain = buildBoostChain(context, input, context.destination, output.gain);
      }
      // First the chain sounds and then the element goes quiet: an instant of both at once is
      // heard less than a gap.
      this.track.setVolume(0);
      this.element.muted = true;
      return;
    }
    this.applyToElement(output.route === 'element' ? output.volume : 1);
  }

  private applyToElement(volume: number): void {
    this.track.setVolume(volume);
    this.element.muted = false;
    this.chain?.release();
    this.chain = null;
    this.meter = null;
  }

  /** When the track stops being received (or on leaving the room): out with the chain and the element. */
  release(): void {
    this.chain?.release();
    this.chain = null;
    this.meter = null;
    this.element.remove();
  }
}
