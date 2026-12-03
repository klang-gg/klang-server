// First of all, before any module that validates something when it loads.
import './no-eval.js';
// Second, the language: its chunk goes out as soon as this is evaluated, before the rest of the app.
// Evaluation order is import order, so it goes here and not with the locales.
// eslint-disable-next-line import-x/order
import { loadFallbackLanguage, languageReady } from './i18n/index.js';

import { Toasts } from '@klang/ui';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { Celebration } from './components/celebration.js';
import { CheckoutDialog } from './components/checkout-dialog.js';
import { ForcedUpdateScreen } from './components/forced-update.js';
import { LocalizedUiTexts } from './i18n/react.js';
import { prefetchFirstScreen } from './lib/first-screen.js';
import { updateRequired } from './lib/forced-update.js';
import { watchModifiedClient } from './lib/modified-client.js';
import { newAddress } from './lib/old-routes.js';
import { queryClient } from './lib/query-client.js';
import { reportError, initSentry } from './lib/sentry.js';
import { prepareTabLeader } from './lib/tab-leader.js';
import { followTabTitle } from './lib/tab-title.js';
import { router } from './router.js';
import './index.css';

// An old address, in Spanish (an old email or invite), is swapped for the new one before
// anyone reads it: the router and what's requested for the first screen.
const newUrl = newAddress(window.location);
if (newUrl !== null) window.history.replaceState(window.history.state, '', newUrl);

// Before React paints anything: who you are and, if a conversation is opening, its messages.
// It goes out at the same time as the language, which is already downloading: neither waits for the other.
// Not in a desktop app too old to run the web (lib/forced-update.ts): there's nothing to show.
if (!updateRequired) prefetchFirstScreen(queryClient, window.location.pathname);

const container = document.getElementById('root');
if (!container) {
  throw new Error('Element #root not found in index.html');
}
const root = container;

function render(): void {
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
      <QueryClientProvider client={queryClient}>
        <LocalizedUiTexts>
          {updateRequired ? (
            // A desktop app below the minimum gets only this, instead of the router: no
            // session, no gateway, nothing of the app behind it (docs/01, forced
            // update).
            <ForcedUpdateScreen />
          ) : (
            <>
              <RouterProvider router={router} />
              {/* The floating toasts ("ID copied"): one for the whole app (docs/08). */}
              <Toasts />
              {/* The effect when a purchase arrives (docs/08, purchase celebration). */}
              <Celebration />
              {/* Stripe's payment form, while someone pays (docs/08, the payment). */}
              <CheckoutDialog />
            </>
          )}
        </LocalizedUiTexts>
      </QueryClientProvider>
    </StrictMode>,
  );

  // After painting: neither the SDK nor the fallback language may delay the first
  // frame.
  initSentry();
  loadFallbackLanguage();
  if (updateRequired) return;
  // What's pending in the tab title, and agreeing with Klang's other tabs on which one
  // plays sounds and notifies (lib/tab-leader.ts).
  followTabTitle();
  prepareTabLeader();
  // Whether this copy of Klang is modified: it watches for a few minutes and, if it sees
  // it, warns (lib/modified-client.ts).
  watchModifiedClient();
}

// Without the language nothing is painted: a frame with the keys, or in another language,
// is worse than waiting the few milliseconds it takes (it arrives with the session).
void languageReady.then(render, render);
