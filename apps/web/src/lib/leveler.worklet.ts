/**
 * The voice leveler (leveler.ts) as an AudioWorklet: it runs on the audio thread, in blocks
 * of 128 samples, behind RNNoise. Vite bundles it separately (`?worker&url` in noise.ts) and
 * it's loaded with `audioWorklet.addModule`, from our origin, like RNNoise's: the CSP doesn't
 * change.
 */
import { Leveler } from './leveler.js';

// What an AudioWorklet's scope provides, which isn't in the DOM types.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new () => AudioWorkletProcessor & {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  },
): void;

class LevelerProcessor extends AudioWorkletProcessor {
  private readonly leveler = new Leveler({ sampleRate });

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!input || !output) return true;
    output.set(input);
    this.leveler.process(output);
    return true;
  }
}

registerProcessor('klang-leveler', LevelerProcessor);
