/**
 * The emoji picker ready to go inside a Popover, without weighing on the initial load:
 * the component (and frimousse with it) arrives in its own chunk.
 *
 * `preloadEmojiPicker` is called when the pointer gets close to the button that
 * opens it: by the time it's clicked, it's ready.
 */
import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';

import type { PickedEmoji } from '../lib/emojis.js';

const load = () => import('./emoji-picker-loaded.js');
const Loaded = lazy(load);

export function preloadEmojiPicker(): void {
  void load();
}

export function EmojiPicker({
  onSelect,
  unicodeOnly = false,
}: {
  /** A Unicode emoji or one from your servers (docs/02, server emojis). */
  readonly onSelect: (emoji: PickedEmoji, keepOpen: boolean) => void;
  /** Only the standard ones, without your servers' ones: a sticker's emoji (docs/02). */
  readonly unicodeOnly?: boolean;
}) {
  const { t } = useTranslation('chat');
  return (
    <Suspense
      fallback={
        <div className="flex h-[min(380px,60dvh)] w-[340px] max-w-[calc(100vw-16px)] items-center justify-center text-sm text-muted">
          {t('emojis.loading')}
        </div>
      }
    >
      <Loaded onSelect={onSelect} unicodeOnly={unicodeOnly} />
    </Suspense>
  );
}
