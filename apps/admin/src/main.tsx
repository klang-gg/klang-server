// First of all, before any module that validates something on load.
import './no-eval.js';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// Before the screens: it starts downloading the language at once (i18n/index.ts).
import { languageReady } from './i18n/index.js';
import { LocalizedUiTexts } from './i18n/react.js';
import { rewriteOldAddress } from './lib/old-routes.js';
import { initSentry, reportError } from './lib/sentry.js';
import { router } from './router.js';
import './index.css';

// An old address, in Spanish (a bookmark from 0.0.20), is swapped for the new one before the
// router reads it.
rewriteOldAddress();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // The panel has no gateway: each screen asks for its data when it opens and when the
      // tab comes back. No polling.
      staleTime: 0,
      refetchOnWindowFocus: true,
      retry: 1,
    },
  },
});

const container = document.getElementById('root');
if (!container) {
  throw new Error('There is no #root element in index.html');
}
const root = container;

// Nothing is painted until the language is there: no frame with keys or in another language.
// Without any (not even English could be downloaded), it paints anyway.
void languageReady
  .catch(() => undefined)
  .then(() => {
    createRoot(root, {
      // What breaks a component reaches Sentry, if it's set up (lib/sentry.ts).
      onUncaughtError: (error) => {
        reportError(error);
      },
      onCaughtError: (error) => {
        reportError(error);
      },
    }).render(
      <StrictMode>
        <LocalizedUiTexts>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </LocalizedUiTexts>
      </StrictMode>,
    );

    initSentry();
  });
