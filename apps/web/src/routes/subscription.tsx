import { Navigate } from '@tanstack/react-router';
import { useEffect } from 'react';

import { CheckoutComplete } from '../components/subscription.js';
import { openSettings } from '../lib/subscription.js';
import { subscriptionRoute } from '../router.js';

/**
 * Stripe's return after a payment that had to leave the page (docs/06): `?session_id=…`, with
 * `server` or `overture` for what it was. Without a payment (an old link to `/suscripcion`, the
 * portal's return), it leads to Settings › Subscription.
 */
export function Subscription() {
  const {
    session_id: sessionId,
    checkout_id: checkoutId,
    server,
    overture,
  } = subscriptionRoute.useSearch();
  const wentBack = sessionId === undefined && checkoutId === undefined;

  // Opening a dialog is a real effect (outside React), not derived state.
  useEffect(() => {
    if (wentBack) openSettings('subscription');
  }, [wentBack]);

  if (wentBack) return <Navigate to="/messages" replace />;
  return <CheckoutComplete serverId={server ?? null} pass={overture === true} />;
}
