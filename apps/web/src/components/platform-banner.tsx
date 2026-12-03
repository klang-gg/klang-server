/**
 * The global banner (docs/02, `platform_banners`; docs/09, the panel in 0.0.22): the staff's
 * notice to everyone —a maintenance, an incident— in the frame's thin strip at the top, the one
 * of streamer mode and the modified client, under the top bar on the web and on desktop.
 *
 * - **The text in the app's language**, or the English one if the staff didn't write it.
 *   Escaped (React) and with no Markdown; the link, if there's one, opens outside with its
 *   domain written, so it's clear where it goes (`noopener noreferrer`).
 * - **When**: between its start and its end, with a clock of its own every 30 s and no request
 *   (it arrives in the READY and with `PLATFORM_BANNERS_UPDATE`).
 * - **The X** closes it in this browser for good (by its id). No accent: it's information,
 *   like the other strips; the megaphone and the place set it apart.
 * - On mobile the text and the link share two lines if they need them.
 */
import { X } from '@klang/ui/icons';
import { ExternalLink, Megaphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useNow } from '../lib/games.js';
import { dismissBanner, usePlatformModeration } from '../lib/platform-moderation.js';

const LINK =
  'inline-flex shrink-0 items-center gap-1 rounded-ui px-1 font-semibold text-primary underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover';

export function PlatformBannerStrip() {
  const { t, i18n } = useTranslation('decisions');
  // The lists, not the live one: the store's selector would compare with the last render's
  // clock, and one just published (its start later than that) wouldn't repaint anything. The
  // clock only wakes the strip up for a start or an end.
  const banners = usePlatformModeration((s) => s.banners);
  const dismissed = usePlatformModeration((s) => s.dismissedBanners);
  useNow(30_000);
  const now = Date.now();
  const banner = banners.find(
    (b) => Date.parse(b.startsAt) <= now && Date.parse(b.endsAt) > now && !dismissed.includes(b.id),
  );
  if (!banner) return null;
  const language = i18n.resolvedLanguage ?? i18n.language;
  const text = banner.text[language] ?? banner.text['en'] ?? '';
  let domain: string | null = null;
  try {
    domain = banner.linkUrl ? new URL(banner.linkUrl).hostname : null;
  } catch {
    domain = null;
  }

  return (
    <div
      role="status"
      data-platform-banner={banner.id}
      className="relative flex min-h-8 shrink-0 animate-[fade-in_200ms_var(--ease-out)] flex-wrap items-center justify-center gap-x-3 gap-y-0.5 bg-surface-raised py-1 pl-4 pr-10 text-sm text-secondary"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Megaphone aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <span className="text-pretty text-primary">{text}</span>
      </span>
      {banner.linkUrl && domain ? (
        <a
          href={banner.linkUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK}
          aria-label={t('banner.opens', { domain })}
        >
          {domain}
          <ExternalLink aria-hidden="true" className="size-3" />
        </a>
      ) : null}
      <button
        type="button"
        aria-label={t('banner.close')}
        title={t('banner.close')}
        onClick={() => {
          dismissBanner(banner.id);
        }}
        className="absolute right-2 top-1 flex size-6 items-center justify-center rounded-full text-muted outline-none hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
