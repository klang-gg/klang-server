/**
 * What of the platform's moderation lives on the client (phase 6): what's being reported,
 * whether your account is sanctioned, and the unacknowledged staff warnings. From 0.0.22 also
 * your feature limits in force, the global banners and the decision notice being read (docs/18,
 * what the person sees).
 *
 * It's a store separate from the gateway's: none of this changes with every message, and
 * that way opening the report dialog touches nobody else.
 */
import type {
  DecisionNotice,
  FeatureLimit,
  FeatureLimitKind,
  PlatformBanner,
  SanctionNotice,
} from '@klang/shared';
import { create } from 'zustand';

import { readItem } from './stored-item.js';

/** What's being reported, with the name of who or what for the dialog's texts. */
export type ReportTarget =
  | {
      readonly targetType: 'message';
      readonly messageId: string;
      readonly author: { readonly id: string; readonly displayName: string } | null;
    }
  | { readonly targetType: 'user'; readonly userId: string; readonly displayName: string }
  | { readonly targetType: 'guild'; readonly guildId: string; readonly name: string }
  /** A bot's application (Klang 0.0.28): its id is its bot's user id. */
  | {
      readonly targetType: 'application';
      readonly applicationId: string;
      readonly displayName: string;
    };

/** A warning as it arrives: from 0.0.22 with its composed notice (docs/03, `DecisionNotice`). */
export type PendingWarning = SanctionNotice & Partial<DecisionNotice>;

interface PlatformState {
  readonly reporting: ReportTarget | null;
  /** The API or the gateway have said the account has a sanction that prevents signing in. */
  readonly sanctioned: boolean;
  /**
   * Unacknowledged staff warnings, from oldest to newest. While there's any, it takes over the
   * app (docs/00): they arrive in the READY and with `SANCTION_APPLIED`.
   */
  readonly warnings: readonly PendingWarning[];
  /**
   * The feature limits in force (`READY.featureLimits`, `FEATURE_LIMITS_UPDATE`): the whole
   * list each time. They're for explaining in place why something can't be done; the API
   * decides anyway (docs/02, limiting features).
   */
  readonly featureLimits: readonly FeatureLimit[];
  /** The live and upcoming global banners (`READY.banners`, `PLATFORM_BANNERS_UPDATE`). */
  readonly banners: readonly PlatformBanner[];
  /** The ones closed in this browser, by id (docs/02, `platform_banners`). */
  readonly dismissedBanners: readonly string[];
  /**
   * The decision whose notice is open in its dialog (`DECISION_NOTICE`, the inbox, Settings),
   * or its id while it's being fetched.
   */
  readonly openDecision: DecisionNotice | string | null;
}

const DISMISSED_KEY = 'klang:dismissed-banners';

function readDismissed(): string[] {
  try {
    const raw = readItem(typeof localStorage === 'undefined' ? null : localStorage, DISMISSED_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export const usePlatformModeration = create<PlatformState>(() => ({
  reporting: null,
  sanctioned: false,
  warnings: [],
  featureLimits: [],
  banners: [],
  dismissedBanners: readDismissed(),
  openDecision: null,
}));

export const startReport = (target: ReportTarget): void => {
  usePlatformModeration.setState({ reporting: target });
};
export const stopReport = (): void => {
  usePlatformModeration.setState({ reporting: null });
};
export const markSanctioned = (): void => {
  if (!usePlatformModeration.getState().sanctioned)
    usePlatformModeration.setState({ sanctioned: true });
};

/** The READY's: the complete picture of the pending ones. */
export const receiveWarnings = (warnings: readonly PendingWarning[]): void => {
  usePlatformModeration.setState({ warnings });
};
export const receiveWarning = (warning: PendingWarning): void => {
  const { warnings } = usePlatformModeration.getState();
  if (warnings.some((a) => a.id === warning.id)) return;
  usePlatformModeration.setState({ warnings: [...warnings, warning] });
};
/** Acknowledged here or in another tab (`WARNING_ACKNOWLEDGED`). */
export const onWarningAcknowledged = (id: string): void => {
  const { warnings } = usePlatformModeration.getState();
  usePlatformModeration.setState({ warnings: warnings.filter((a) => a.id !== id) });
};

/** The READY's and `FEATURE_LIMITS_UPDATE`'s: always the whole list. */
export const receiveFeatureLimits = (featureLimits: readonly FeatureLimit[]): void => {
  usePlatformModeration.setState({ featureLimits });
};

/**
 * The limit in force on one thing, or null. It expires by its date, seen from `now` (the
 * caller's clock: there's no event for the end, docs/03).
 */
export function useFeatureLimit(kind: FeatureLimitKind, now: number): FeatureLimit | null {
  return usePlatformModeration(
    (s) => s.featureLimits.find((l) => l.kind === kind && Date.parse(l.until) > now) ?? null,
  );
}

/** The READY's and `PLATFORM_BANNERS_UPDATE`'s: the whole list of live and upcoming ones. */
export const receiveBanners = (banners: readonly PlatformBanner[]): void => {
  usePlatformModeration.setState({ banners });
};
/** Closed: it doesn't come back in this browser. */
export const dismissBanner = (id: string): void => {
  const dismissedBanners = [...usePlatformModeration.getState().dismissedBanners, id];
  usePlatformModeration.setState({ dismissedBanners });
  try {
    // Only the last ones: an old banner's id is no use once it's over.
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissedBanners.slice(-20)));
  } catch {
    // Private mode or blocked storage: it's closed until the next load.
  }
};

/** Opens a decision's notice: the whole one, or its id (it's fetched). */
export const showDecision = (decision: DecisionNotice | string): void => {
  usePlatformModeration.setState({ openDecision: decision });
};
export const closeDecision = (): void => {
  usePlatformModeration.setState({ openDecision: null });
};
