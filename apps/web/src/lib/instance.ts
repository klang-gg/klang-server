/**
 * Which instance the web talks to (Klang 0.0.30, docs/14): Klang Cloud or a self-hosted install,
 * and what it has. It arrives in the `READY` (`instance`) once signed in, and before that in
 * `GET /api/v1/beta` (lib/beta.ts), which the sign-in screens already ask: no request of its own.
 * Until one of them answers, the build's edition (`KLANG_EDITION` when building, vite.config.ts).
 *
 * In a self install it also sets the plans this tab paints with (`applySelfEntitlements`): the
 * same ones the API enforces, so nothing offers what the server would refuse.
 */
import { CLOUD_INSTANCE, applySelfEntitlements, type InstanceInfo } from '@klang/shared';
import { create } from 'zustand';

/** The edition this bundle was built for: `cloud` unless the build said `self`. */
export const BUILD_EDITION: 'cloud' | 'self' =
  typeof __KLANG_EDITION__ === 'string' && __KLANG_EDITION__ === 'self' ? 'self' : 'cloud';

/**
 * A self build before the API answers: nothing of Cloud, nothing optional. What the instance
 * really has comes a moment later and only adds.
 */
const SELF_UNTIL_TOLD: InstanceInfo = {
  edition: 'self',
  billing: false,
  discovery: false,
  email: false,
  termsUrl: null,
  privacyUrl: null,
  limits: {},
  bots: false,
};

export const useInstance = create<{ readonly instance: InstanceInfo }>(() => ({
  instance: BUILD_EDITION === 'self' ? SELF_UNTIL_TOLD : CLOUD_INSTANCE,
}));

/**
 * What the `READY` or `GET /api/v1/beta` said. Missing (a gateway or an API from before 0.0.30):
 * Klang Cloud, which is the only thing that existed.
 */
export function onInstance(instance: InstanceInfo | undefined): void {
  const known = instance ?? CLOUD_INSTANCE;
  applySelfEntitlements(known.edition === 'self' ? (known.limits ?? {}) : null);
  useInstance.setState({ instance: known });
}

/** Whether plans are sold here (Klang Cloud): the subscription, the upsells, the Overture Pass. */
export function useSellsPlans(): boolean {
  return useInstance((s) => s.instance.billing);
}

/** The same outside React (a handler, a module that opens a dialog). */
export function sellsPlans(): boolean {
  return useInstance.getState().instance.billing;
}

export function useDiscoveryOn(): boolean {
  return useInstance((s) => s.instance.discovery);
}

/**
 * Whether this instance sends email (a self install may have no provider, docs/14): without it,
 * nobody can verify an address or reset a password, so the web doesn't offer either.
 */
export function useEmailOn(): boolean {
  return useInstance((s) => s.instance.email);
}

/**
 * Whether bots exist here (`BOTS_ENABLED`, 0.0.31): off, nothing offers them (Settings ›
 * Developers says so in one sentence, no portal, no Integrations › Bots, `/` is text). Not said
 * (a gateway or an API from before 0.0.31): on, as it always was.
 */
export function botsOnIn(instance: InstanceInfo): boolean {
  return instance.bots ?? true;
}

export function useBotsOn(): boolean {
  return useInstance((s) => botsOnIn(s.instance));
}

export function useSelfHosted(): boolean {
  return useInstance((s) => s.instance.edition === 'self');
}

/**
 * Where the terms and the privacy policy are: Klang Cloud's own pages (`/legal/*`, internal
 * links), or the operator's addresses in a self install, or none (then no link shows).
 */
export type LegalLink =
  | { readonly kind: 'cloud'; readonly to: '/legal/terms' | '/legal/privacy' }
  | { readonly kind: 'external'; readonly href: string };

export function legalLinkOf(
  instance: InstanceInfo,
  document: 'terms' | 'privacy',
): LegalLink | null {
  if (instance.edition === 'cloud') {
    return { kind: 'cloud', to: document === 'terms' ? '/legal/terms' : '/legal/privacy' };
  }
  const href = document === 'terms' ? instance.termsUrl : instance.privacyUrl;
  return href === null ? null : { kind: 'external', href };
}

export function useLegalLinks(): {
  readonly terms: LegalLink | null;
  readonly privacy: LegalLink | null;
} {
  const instance = useInstance((s) => s.instance);
  return { terms: legalLinkOf(instance, 'terms'), privacy: legalLinkOf(instance, 'privacy') };
}
