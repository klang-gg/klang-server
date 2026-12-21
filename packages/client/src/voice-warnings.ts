/**
 * The amber warnings of the voice bar (docs/08, voice bar): your screen or your camera above
 * your plan, before it's withdrawn. One per source, so the camera's doesn't wipe or overwrite
 * the screen's, and each goes when its own share stops or is withdrawn (voice.ts).
 */
export type WarningSource = 'screen' | 'camera';
export type VoiceWarnings = Readonly<Record<WarningSource, string | null>>;

export const NO_WARNINGS: VoiceWarnings = { screen: null, camera: null };

/** The warnings with `source`'s set to `text` (null clears it), the other one as it was. */
export function withWarning(
  warnings: VoiceWarnings,
  source: WarningSource,
  text: string | null,
): VoiceWarnings {
  return warnings[source] === text ? warnings : { ...warnings, [source]: text };
}
