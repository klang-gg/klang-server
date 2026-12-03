/**
 * The few texts the components put in on their own ("Close" in a dialog, the name of
 * each presence).
 *
 * The UI knows nothing about languages nor loads translations: each app gives it its own
 * with `UiTextsProvider` (the web and the staff panel, from the active language). Without a
 * provider they come out in English, the source and default language.
 */
import { createContext, useContext, type ReactNode } from 'react';

import type { PresenceStatus } from './components/presence.js';

export interface UiTexts {
  readonly close: string;
  readonly presence: Readonly<Record<PresenceStatus, string>>;
  /** What a field's counter says to a screen reader: "12 of 190 characters". */
  readonly characterCount: (written: number, max: number) => string;
}

export const ENGLISH_UI_TEXTS: UiTexts = {
  close: 'Close',
  characterCount: (written, max) =>
    `${String(written)} of ${String(max)} ${max === 1 ? 'character' : 'characters'}`,
  presence: {
    online: 'Online',
    idle: 'Idle',
    dnd: 'Do Not Disturb',
    invisible: 'Offline',
    offline: 'Offline',
  },
};

const UiTextsContext = createContext<UiTexts>(ENGLISH_UI_TEXTS);

export function UiTextsProvider({
  texts,
  children,
}: {
  readonly texts: UiTexts;
  readonly children: ReactNode;
}) {
  return <UiTextsContext.Provider value={texts}>{children}</UiTextsContext.Provider>;
}

export function useUiTexts(): UiTexts {
  return useContext(UiTextsContext);
}

/** The name of a presence ("Online"), in the app's language. */
export function PresenceName({ status }: { readonly status: PresenceStatus }) {
  return useUiTexts().presence[status];
}
