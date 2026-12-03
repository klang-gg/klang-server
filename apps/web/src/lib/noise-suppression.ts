/**
 * Which noise suppression the microphone has (docs/05). Without side effects, so it can be
 * tested.
 *
 * - **RNNoise**, for everyone and on every plan, unless it's turned off in Settings › Voice.
 * - The **browser**'s, only if RNNoise couldn't load.
 */

export type Suppression = 'rnnoise' | 'browser' | 'none';

export interface SuppressionConditions {
  /** The account setting (Settings › Voice). */
  readonly enabled: boolean;
  /** RNNoise couldn't load in this browser. */
  readonly rnnoiseUnavailable: boolean;
}

export function pickSuppression(c: SuppressionConditions): Suppression {
  if (!c.enabled) return 'none';
  if (!c.rnnoiseUnavailable) return 'rnnoise';
  return 'browser';
}

/** The filter that's really on the published track. */
export type AppliedFilter = 'rnnoise' | null;
