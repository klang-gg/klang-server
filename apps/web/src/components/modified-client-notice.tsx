/**
 * The notice that this copy of Klang is modified (lib/modified-client.ts; docs/08,
 * modified client): the thin strip at the top, the one used for connection notices, with
 * the shield, the text, "Download Klang" in semibold (to the downloads page of the landing,
 * in the app's language) and a dimmed "Dismiss". It blocks nothing; once closed, it doesn't
 * come back until the next page load.
 *
 * It only goes inside the app frame, with a session: that's why this is where the API is told
 * (once per page load).
 */
import { ShieldAlert } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { downloadsUrl } from '../lib/download-app.js';
import {
  dismissModifiedClientNotice,
  reportModifiedClient,
  useModifiedClient,
} from '../lib/modified-client.js';

const LINK =
  'rounded-ui px-1 font-semibold text-primary underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover';

export function ModifiedClientNotice() {
  const { t, i18n } = useTranslation('people');
  const signals = useModifiedClient((state) => state.signals);
  const closed = useModifiedClient((state) => state.dismissed);

  // An effect and not derived state: telling the API is something that happens outside.
  useEffect(() => {
    if (signals !== null) reportModifiedClient(signals);
  }, [signals]);

  if (signals === null || closed) return null;
  return (
    <div
      role="status"
      data-modified-client
      className="flex min-h-8 shrink-0 flex-wrap animate-[fade-in_200ms_var(--ease-out)] items-center justify-center gap-x-3 gap-y-1 bg-surface-raised px-4 py-1 text-sm text-secondary"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-danger-text" />
        <span className="text-pretty">{t('modifiedClient.text')}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <a
          href={downloadsUrl(i18n.resolvedLanguage ?? i18n.language)}
          target="_blank"
          rel="noreferrer"
          className={LINK}
        >
          {t('modifiedClient.download')}
        </a>
        <button
          type="button"
          onClick={dismissModifiedClientNotice}
          className="rounded-ui px-1 text-muted underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          {t('modifiedClient.close')}
        </button>
      </span>
    </div>
  );
}
