/**
 * Editing your profile (the web's Settings › Profile, the phone's You › Profile; docs/19, M1-O):
 * what you've touched and haven't saved, what it means against your user as it is now, and the
 * request that saves it. The forms are each client's.
 *
 * The draft holds only what you touched: what isn't in it comes from the user as it arrives, so a
 * change made elsewhere (another device, the server) shows at once in the fields you're not
 * editing, and uploading an avatar doesn't erase what you've typed.
 */
import {
  profileLinkInputSchema,
  type ProfileColors,
  type PublicUser,
  type UpdateMyUserInput,
} from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/** A link as it's being written: both fields free until it's saved. */
export interface LinkDraft {
  readonly url: string;
  readonly label: string;
}

export interface ProfileDraft {
  readonly displayName?: string;
  readonly bio?: string;
  /** `#rrggbb`; null is "not chosen": the strip and the avatar get the colour of their name. */
  readonly accentColor?: string | null;
  /** Klang 0.0.28: pronouns (P2), the two-colour theme (P4; null, none) and the links (P5). */
  readonly pronouns?: string;
  readonly profileColors?: ProfileColors | null;
  readonly profileLinks?: readonly LinkDraft[];
}

/** What the form needs of you. */
export type EditedUser = Pick<
  PublicUser,
  'displayName' | 'bio' | 'accentColor' | 'pronouns' | 'profileColors' | 'profileLinks'
>;

/** `#rrggbb` of a colour as the API keeps it (a number), the accent's when there's none. */
export function colorHex(color: number | null): string {
  return `#${(color ?? 0x6d4aff).toString(16).padStart(6, '0')}`;
}

function sameColors(a: ProfileColors | null, b: ProfileColors | null): boolean {
  return a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1]);
}

/** What's sent for the links: the written ones, trimmed; an empty label is none. */
export function linksToSave(links: readonly LinkDraft[]) {
  return links
    .filter((link) => link.url.trim() !== '' || link.label.trim() !== '')
    .map((link) => ({
      url: link.url.trim(),
      label: link.label.trim() === '' ? null : link.label.trim(),
    }));
}

/** What's typed as pronouns: one line (a pasted line break becomes a space). */
export function pronounsLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/**
 * The form against your user: each field's value (the draft's or yours), what would be saved,
 * which links are wrong (checked with the API's rule, so the save button says it before the
 * server), whether anything changed and the patch that saves it.
 */
export function profileForm(user: EditedUser, draft: ProfileDraft) {
  const savedColor = user.accentColor === null ? null : colorHex(user.accentColor);
  const displayName = draft.displayName ?? user.displayName;
  const bio = draft.bio ?? user.bio ?? '';
  const accentColor = draft.accentColor === undefined ? savedColor : draft.accentColor;
  const bioToSave = bio.trim() === '' ? null : bio;
  const pronouns = draft.pronouns ?? user.pronouns ?? '';
  const pronounsToSave = pronouns.trim() === '' ? null : pronouns.trim();
  const savedColors = user.profileColors ?? null;
  const profileColors = draft.profileColors === undefined ? savedColors : draft.profileColors;
  const savedLinks: readonly LinkDraft[] = (user.profileLinks ?? []).map((link) => ({
    url: link.url,
    label: link.label ?? '',
  }));
  const links = draft.profileLinks ?? savedLinks;
  const savingLinks = linksToSave(links);
  const badLinks = links.map((link) =>
    link.url.trim() === '' && link.label.trim() === ''
      ? false
      : !profileLinkInputSchema.safeParse({ url: link.url.trim(), label: link.label }).success,
  );
  const linksValid = !badLinks.some(Boolean);
  // The preview, only with the ones that would be saved: what everyone else will see.
  const previewLinks = linksToSave(links.filter((_, index) => badLinks[index] !== true));
  const linksChanged = JSON.stringify(savingLinks) !== JSON.stringify(linksToSave(savedLinks));
  const pronounsChanged = pronounsToSave !== (user.pronouns ?? null);
  const colorsChanged = !sameColors(profileColors, savedColors);
  const hasChanges =
    displayName !== user.displayName ||
    bioToSave !== (user.bio ?? null) ||
    accentColor?.toLowerCase() !== savedColor?.toLowerCase() ||
    pronounsChanged ||
    colorsChanged ||
    linksChanged;

  const patch: Omit<UpdateMyUserInput, 'customStatus'> = {
    displayName,
    bio: bioToSave,
    accentColor: accentColor === null ? null : Number.parseInt(accentColor.slice(1), 16),
    // Only what changed: the colours, above all, are checked against the plan.
    ...(pronounsChanged ? { pronouns: pronounsToSave } : {}),
    ...(colorsChanged ? { profileColors } : {}),
    ...(linksChanged ? { profileLinks: savingLinks } : {}),
  };

  return {
    displayName,
    bio,
    bioToSave,
    accentColor,
    savedColors,
    profileColors,
    pronouns,
    pronounsToSave,
    links,
    badLinks,
    linksValid,
    previewLinks,
    hasChanges,
    /** It can be saved: something changed, the name isn't empty and every link is right. */
    canSave: hasChanges && displayName.trim() !== '' && linksValid,
    patch,
  };
}

/**
 * Saves your profile and paints it at once: the `USER_UPDATE` arrives through the gateway in a
 * moment, and this device doesn't wait for it. `onSaved` is the client's own (the web keeps its
 * copy of you in its query cache), before the store's.
 */
export function useUpdateProfile(onSaved?: (user: PublicUser) => void) {
  return useMutation({
    mutationFn: (patch: Omit<UpdateMyUserInput, 'customStatus'>) =>
      api.patch<PublicUser>('/api/v1/users/@me', patch),
    onSuccess: (user) => {
      onSaved?.(user);
      useGatewayStore.getState().onUserUpdate(user);
    },
  });
}
