/**
 * The Overture Pass on the client (docs/06): the public state (phase and counter), yours,
 * buying it and what its owner does. Yours is requested again with every `SUBSCRIPTION_UPDATE`
 * (lib/gateway.ts): it arrives when the pass is given, when something of it changes and when
 * someone redeems one of your codes.
 */
import {
  isOvertureOnSale,
  type PassCheckoutStarted,
  type UpdateMyPass,
  type OvertureStatus,
  type MyOverture,
  type Server,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';
import { expectCelebration, cancelCelebration } from './celebration.js';
import { payWithStripe, type PaymentDialog } from './subscription.js';

export const OVERTURE_KEY = ['overture'] as const;
const STATE_KEY = [...OVERTURE_KEY, 'state'] as const;
const MINE_KEY = [...OVERTURE_KEY, 'mine'] as const;

/** The phase, what's sold and what's left: the real thing, from the API, every time it's looked at. */
export function useOvertureState(enabled = true) {
  return useQuery({
    queryKey: STATE_KEY,
    queryFn: () => api.get<OvertureStatus>('/api/v1/overture'),
    enabled,
    staleTime: 30_000,
  });
}

export function useMyOverture(enabled = true) {
  return useQuery({
    queryKey: MINE_KEY,
    queryFn: () => api.get<MyOverture>('/api/v1/overture/me'),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * Whether you can buy the pass now: on sale and `canBuy` (the same rule as the card that
 * sells it, `OverturePurchaseCard`). While it is, "Get your pass" is the screen's violet and
 * the plans' upgrade buttons step back (docs/08, Settings › Subscription).
 */
export function useCanBuyOverture(enabled = true): boolean {
  const status = useOvertureState(enabled);
  const mine = useMyOverture(enabled);
  return (
    enabled &&
    status.data !== undefined &&
    isOvertureOnSale(status.data.phase) &&
    mine.data?.canBuy === true
  );
}

/** The number you'd get when starting the payment ("You'll be #N"), until it ends. */
export const usePassInProgress = create<{ readonly nextNumber: number | null }>(() => ({
  nextNumber: null,
}));

/** The pass payment, inside the app, like the plans' one (`payWithStripe`). */
export function payForPass(dialog: PaymentDialog): Promise<void> {
  return payWithStripe(
    async () => {
      const started = await api.post<PassCheckoutStarted>('/api/v1/overture/checkout', {});
      usePassInProgress.setState({ nextNumber: started.nextNumber });
      return started;
    },
    dialog,
    { kind: 'pass' },
  );
}

function useSaveMine<Input>(request: (input: Input) => Promise<MyOverture>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (mine) => {
      queryClient.setQueryData(MINE_KEY, mine);
      // The founders page (and the counter) may have changed.
      void queryClient.invalidateQueries({ queryKey: STATE_KEY });
    },
  });
}

export function useEditMyPass() {
  return useSaveMine((changes: UpdateMyPass) =>
    api.patch<MyOverture>('/api/v1/overture/me', changes),
  );
}

export function useChoosePassServer() {
  return useSaveMine((guildId: string | null) =>
    api.put<MyOverture>('/api/v1/overture/me/server', { guildId }),
  );
}

/** Joining the private server: it arrives through the gateway (`GUILD_CREATE`) like any other. */
export function useJoinOvertureServer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<Server>('/api/v1/overture/me/server/join'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: MINE_KEY }),
  });
}

/**
 * Redeeming a gift code: the plan arrives through the gateway (`SUBSCRIPTION_UPDATE`),
 * sometimes before the response, and it's celebrated like a paid one (lib/celebration.ts).
 */
export function useRedeemGiftCode() {
  return useMutation({
    mutationFn: (code: string) =>
      api.post<{ plan: 'plus' | 'pro'; until: string }>('/api/v1/gift-codes/redeem', {
        code,
      }),
    onMutate: () => {
      expectCelebration({ kind: 'plan' }, true);
    },
    onError: cancelCelebration,
  });
}

/**
 * A code that arrives by link (`/gift/:code`): it's left here and Settings › Subscription puts
 * it in the field, to redeem it with one click.
 */
export const usePendingGiftCode = create<{ readonly code: string | null }>(() => ({
  code: null,
}));
