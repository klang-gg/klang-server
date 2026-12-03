/**
 * Welcome messages (docs/02, welcome messages): when someone joins a server that
 * has them on, a `member_join` system message appears in its welcome channel with a random
 * phrase from this set.
 *
 * The message stores **which phrase number** it got (`welcome`), not the text: each person
 * reads it in their language (`chat.json › bienvenida.frases`), everyone sees the same one,
 * and adding phrases later doesn't change the ones already shown. If one were removed, the
 * old ones fall on another by the remainder (`welcomePhrase`).
 */

/** How many phrases there are. Each one has its text in the ten languages. */
export const WELCOME_PHRASE_COUNT = 12;

/** The phrase a message gets, always one that exists. */
export function welcomePhrase(num: number | null | undefined): number {
  const n = typeof num === 'number' && Number.isInteger(num) ? num : 0;
  return ((n % WELCOME_PHRASE_COUNT) + WELCOME_PHRASE_COUNT) % WELCOME_PHRASE_COUNT;
}
