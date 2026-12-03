/**
 * Settings › Profile: how others see you. Avatar, banner, display name, bio and colour (and from
 * Klang 0.0.28 your pronouns, your custom status, the two-colour theme and your links), with
 * the card exactly as everyone else will see it next to them, changing as you type: what each
 * field does is understood without explaining it (docs/08).
 *
 * It used to be its own dialog opened from your card; now it's a settings section, because a
 * lot of people go into Settings looking for it. "Edit profile" on your card opens
 * Settings here.
 */
import {
  BIO_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  MAX_AVATAR_BYTES,
  MAX_BANNER_BYTES,
  PROFILE_LINKS_MAX,
  PROFILE_LINK_LABEL_MAX_LENGTH,
  PROFILE_LINK_URL_MAX_LENGTH,
  PRONOUNS_MAX_LENGTH,
  getEntitlements,
  profileLinkInputSchema,
  type ProfileColors,
} from '@klang/shared';
import { Button, IconButton, Input, TextAreaField, TextField, cn } from '@klang/ui';
import { Check, Lock, Plus, X } from '@klang/ui/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Gem, ImageUp, Pencil, SmilePlus } from 'lucide-react';
import { useState, type ChangeEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { removeBanner, uploadAvatar, uploadBanner } from '../lib/avatar.js';
import { useCustomStatus, usePresence } from '../lib/gateway-store.js';
import { hexOf, profileThemeOf } from '../lib/profile-theme.js';
import { currentUserKey, useCurrentUser, useUpdateProfile } from '../lib/session.js';
import { isPlanLimit, openSettings, usePlan } from '../lib/subscription.js';

import { CustomStatusDialog, CustomStatusLine, ProfileCustomStatus } from './custom-status.js';
import { OvertureBadge } from './overture.js';
import {
  ProfileBio,
  ProfileLinks,
  ProfileThemed,
  SubscriberBadge,
  ProfileHeader,
  toHex,
} from './profile-dialog.js';

/** The ones offered at one click. Any other one is still available by hand with the picker. */
const COLORS = [
  '#6d4aff',
  '#3b82f6',
  '#06b6d4',
  '#10b981',
  '#f59e0b',
  '#f97316',
  '#ef4444',
  '#ec4899',
];

/** The button that opens the file picker: a label that looks like a button. */
const UPLOAD_BUTTON =
  'relative inline-flex h-9 cursor-pointer items-center gap-2 self-start rounded-ui bg-surface-raised px-3.5 text-base font-medium shadow-raised transition-[background-color,transform] duration-150 ease-out hover:bg-surface-hover active:scale-[0.97] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50';

/**
 * What you've touched and haven't saved. What isn't here comes from the user as it arrives,
 * so a change made from elsewhere (another tab, the server) shows right away in the fields
 * you're not editing, and uploading an avatar doesn't erase what you've typed.
 */
interface ProfileDraft {
  readonly displayName?: string;
  readonly bio?: string;
  /** null is "not chosen": the strip and the avatar get the colour of their name. */
  readonly accentColor?: string | null;
  /** Klang 0.0.28: pronouns (P2), the two-colour theme (P4; null, none) and the links (P5). */
  readonly pronouns?: string;
  readonly profileColors?: ProfileColors | null;
  readonly profileLinks?: readonly LinkDraft[];
}

/** A link as it's being written: both fields free until it's saved. */
interface LinkDraft {
  readonly url: string;
  readonly label: string;
}

/** The pair a new theme starts with: the accent, darkened towards the bottom. */
const DEFAULT_THEME: ProfileColors = [0x6d4aff, 0x1b1035];

function sameColors(a: ProfileColors | null, b: ProfileColors | null): boolean {
  return a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1]);
}

/** What's sent for the links: the written ones, trimmed; an empty label is none. */
function linksToSave(links: readonly LinkDraft[]) {
  return links
    .filter((link) => link.url.trim() !== '' || link.label.trim() !== '')
    .map((link) => ({
      url: link.url.trim(),
      label: link.label.trim() === '' ? null : link.label.trim(),
    }));
}

export function ProfileSettings({ onGoToRegister }: { readonly onGoToRegister: () => void }) {
  const { t } = useTranslation(['settings', 'common']);
  const f = useFormatter();
  const { data: user } = useCurrentUser();
  const updateProfile = useUpdateProfile();
  const queryClient = useQueryClient();
  const presenceOf = usePresence();
  const [draft, setDraft] = useState<ProfileDraft>({});
  const [saved, setSaved] = useState(false);

  const plan = usePlan();
  const animated = getEntitlements(null, plan).animatedProfile;
  const canTheme = getEntitlements(null, plan).profileColors;
  const [editingStatus, setEditingStatus] = useState(false);
  const customStatus = useCustomStatus(user?.id);
  const avatar = useMutation({
    mutationFn: uploadAvatar,
    onSuccess: (updated) => {
      queryClient.setQueryData(currentUserKey, updated);
    },
  });
  // Setting and removing the banner: the preview changes as soon as the API accepts it.
  const banner = useMutation({
    mutationFn: (file: File | null) => (file === null ? removeBanner() : uploadBanner(file)),
    onSuccess: (updated) => {
      queryClient.setQueryData(currentUserKey, updated);
    },
  });

  if (!user) return null;

  const savedColor = user.accentColor === null ? null : toHex(user.accentColor);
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
  // Each link checked here with the API's rule, so the save button says it before the server.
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
  const shownName = displayName.trim() === '' ? user.displayName : displayName;
  const theme = profileThemeOf(profileColors);
  // Without Plus or Pro, a theme already there stays (docs/07, Q2) and can be removed, not changed.
  const themeLocked = !canTheme;
  const setLink = (index: number, change: Partial<LinkDraft>): void => {
    edit({
      profileLinks: links.map((link, i) => (i === index ? { ...link, ...change } : link)),
    });
  };

  const edit = (change: ProfileDraft): void => {
    setSaved(false);
    setDraft((previous) => ({ ...previous, ...change }));
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    updateProfile.mutate(
      {
        displayName,
        bio: bioToSave,
        accentColor: accentColor === null ? null : Number.parseInt(accentColor.slice(1), 16),
        // Only what changed: the colours, above all, are checked against the plan.
        ...(pronounsChanged ? { pronouns: pronounsToSave } : {}),
        ...(colorsChanged ? { profileColors } : {}),
        ...(linksChanged ? { profileLinks: savingLinks } : {}),
      },
      {
        onSuccess: () => {
          setDraft({});
          setSaved(true);
          // The notice goes away by itself: there's nothing left to save.
          setTimeout(() => {
            setSaved(false);
          }, 2500);
        },
      },
    );
  };

  const pickAvatar = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) avatar.mutate(file);
    event.target.value = '';
  };

  return (
    // An open profile: with "reduce motion", the preview's avatar and banner move with the
    // pointer anywhere on the section (docs/08, animated media).
    <div data-profile-media="" className="@container flex flex-col">
      <div className="grid gap-6 @[40rem]:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="@container/form flex min-w-0 flex-col gap-5">
          {/* The avatar and the banner, in one row of buttons: the preview beside them already
              shows both, so the form doesn't repeat them. One line with the formats for the
              two. */}
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <div data-setting="avatar" className="relative flex">
                <label htmlFor="avatar" className={UPLOAD_BUTTON}>
                  <ImageUp aria-hidden="true" className="size-4" />
                  {avatar.isPending ? t('profile.uploading') : t('profile.avatar.change')}
                </label>
                <input
                  id="avatar"
                  type="file"
                  accept={
                    animated
                      ? 'image/png,image/jpeg,image/webp,image/gif'
                      : 'image/png,image/jpeg,image/webp'
                  }
                  className="sr-only"
                  onChange={pickAvatar}
                  disabled={avatar.isPending}
                />
              </div>
              {user.isAnonymous ? null : (
                <div data-setting="banner" className="relative flex flex-wrap items-center gap-2">
                  <label htmlFor="banner" className={UPLOAD_BUTTON}>
                    <ImageUp aria-hidden="true" className="size-4" />
                    {banner.isPending && banner.variables !== null
                      ? t('profile.uploading')
                      : user.bannerUrl === null
                        ? t('profile.banner.add')
                        : t('profile.banner.change')}
                  </label>
                  <input
                    id="banner"
                    type="file"
                    accept={
                      animated
                        ? 'image/png,image/jpeg,image/webp,image/gif'
                        : 'image/png,image/jpeg,image/webp'
                    }
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) banner.mutate(file);
                      event.target.value = '';
                    }}
                    disabled={banner.isPending}
                  />
                  {user.bannerUrl === null ? null : (
                    <Button
                      variant="ghost"
                      disabled={banner.isPending}
                      onClick={() => {
                        banner.mutate(null);
                      }}
                    >
                      {banner.isPending && banner.variables === null
                        ? t('profile.banner.removing')
                        : t('common:actions.remove')}
                    </Button>
                  )}
                </div>
              )}
            </div>
            <p className="text-sm text-muted text-pretty">
              {t(animated ? 'profile.images.formatsWithAnimated' : 'profile.images.formats', {
                avatarSize: f.fileSize(MAX_AVATAR_BYTES),
                bannerSize: f.fileSize(MAX_BANNER_BYTES),
              })}
            </p>
            {user.isAnonymous ? (
              <p data-setting="banner" className="text-sm text-muted text-pretty">
                {t('profile.banner.guest')}
              </p>
            ) : null}
            {avatar.isError ? (
              <p role="alert" className="text-sm text-danger-text">
                {isPlanLimit(avatar.error)
                  ? t('profile.avatar.animatedIsPaid')
                  : avatar.error.message}
              </p>
            ) : null}
            {banner.isError ? (
              <p role="alert" className="text-sm text-danger-text">
                {isPlanLimit(banner.error)
                  ? t('profile.banner.animatedIsPaid')
                  : banner.error.message}
              </p>
            ) : null}
          </div>

          <form id="profile" onSubmit={submit} className="flex flex-col gap-5">
            {/* The name and the pronouns side by side: the pronouns go next to the username. */}
            <div className="grid gap-x-3 gap-y-5 @[22rem]/form:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <div data-setting="display-name">
                <TextField
                  label={t('profile.name')}
                  value={displayName}
                  onChange={(event) => {
                    edit({ displayName: event.target.value });
                  }}
                  maxLength={DISPLAY_NAME_MAX_LENGTH}
                  required
                />
              </div>
              <div data-setting="pronouns">
                <TextField
                  label={t('profile.pronouns.title')}
                  value={pronouns}
                  placeholder={t('profile.pronouns.placeholder')}
                  onChange={(event) => {
                    edit({ pronouns: event.target.value.replace(/[\r\n]+/g, ' ') });
                  }}
                  maxLength={PRONOUNS_MAX_LENGTH}
                />
              </div>
            </div>
            <div data-setting="bio">
              <TextAreaField
                label={t('profile.bio.title')}
                value={bio}
                onChange={(event) => {
                  edit({ bio: event.target.value });
                }}
                maxLength={BIO_MAX_LENGTH}
              />
            </div>

            {/* The custom status (P1) isn't saved with the form: it's presence, it goes at once
                from its dialog, the same one as your card's. One row: the status (and when it
                goes) and "Edit". */}
            <div data-setting="custom-status" className="flex flex-col gap-1.5">
              <p className="text-sm font-medium text-secondary">
                {t('profile.customStatus.title')}
              </p>
              <div className="flex min-w-0 items-center gap-3 rounded-ui bg-surface-raised py-1.5 pl-3 pr-1.5 shadow-raised">
                <div className="flex min-w-0 flex-1 flex-col">
                  {customStatus ? (
                    <CustomStatusLine
                      status={customStatus}
                      className="min-w-0 text-base text-primary"
                    />
                  ) : (
                    <span className="min-w-0 text-base text-muted">
                      {t('profile.customStatus.none')}
                    </span>
                  )}
                  {customStatus?.expiresAt ? (
                    <span className="truncate text-xs text-muted">
                      {t('profile.customStatus.clears', {
                        when: f.date(customStatus.expiresAt, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        }),
                      })}
                    </span>
                  ) : null}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setEditingStatus(true);
                  }}
                >
                  {customStatus ? <Pencil aria-hidden="true" /> : <SmilePlus aria-hidden="true" />}
                  {customStatus ? t('profile.customStatus.edit') : t('profile.customStatus.set')}
                </Button>
              </div>
            </div>

            <fieldset data-setting="links" className="flex flex-col gap-1.5">
              <legend className="pb-1.5 text-sm font-medium text-secondary">
                {t('profile.links.title')}
              </legend>
              {links.map((link, index) => {
                const number = index + 1;
                return (
                  <div key={index} className="flex flex-col gap-1">
                    <div className="flex items-start gap-1.5">
                      {/* Side by side when there's room; narrow (a phone), one under the other. */}
                      <div className="flex min-w-0 flex-1 flex-col gap-1.5 @[22rem]/form:flex-row">
                        <Input
                          type="url"
                          inputMode="url"
                          aria-label={t('profile.links.url', { number })}
                          aria-invalid={badLinks[index] === true}
                          placeholder="https://"
                          value={link.url}
                          maxLength={PROFILE_LINK_URL_MAX_LENGTH}
                          onChange={(event) => {
                            setLink(index, { url: event.target.value });
                          }}
                          className="min-w-0 @[22rem]/form:flex-[3]"
                        />
                        <Input
                          aria-label={t('profile.links.label', { number })}
                          placeholder={t('profile.links.labelPlaceholder')}
                          value={link.label}
                          maxLength={PROFILE_LINK_LABEL_MAX_LENGTH}
                          onChange={(event) => {
                            setLink(index, { label: event.target.value });
                          }}
                          className="min-w-0 @[22rem]/form:flex-[2]"
                        />
                      </div>
                      <IconButton
                        label={t('profile.links.remove', { number })}
                        tooltip="top"
                        size="sm"
                        className="mt-0.5"
                        onClick={() => {
                          edit({ profileLinks: links.filter((_, i) => i !== index) });
                        }}
                      >
                        <X aria-hidden="true" />
                      </IconButton>
                    </div>
                    {badLinks[index] === true ? (
                      <p role="alert" className="text-sm text-danger-text">
                        {t('profile.links.invalid')}
                      </p>
                    ) : null}
                  </div>
                );
              })}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {links.length < PROFILE_LINKS_MAX ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-2"
                    onClick={() => {
                      edit({ profileLinks: [...links, { url: '', label: '' }] });
                    }}
                  >
                    <Plus aria-hidden="true" />
                    {t('profile.links.add')}
                  </Button>
                ) : null}
                <p className="min-w-0 flex-1 text-sm text-muted text-pretty">
                  {t('profile.links.hint')}
                </p>
              </div>
            </fieldset>

            <fieldset data-setting="color" className="flex flex-col">
              <legend className="pb-2 text-sm font-medium text-secondary">
                {t('profile.color.title')}
              </legend>
              <div className="flex flex-wrap items-center gap-2">
                {COLORS.map((color) => {
                  const chosen = accentColor?.toLowerCase() === color;
                  return (
                    <button
                      key={color}
                      type="button"
                      aria-label={t('profile.color.swatch', { color })}
                      aria-pressed={chosen}
                      onClick={() => {
                        edit({ accentColor: color });
                      }}
                      style={{ backgroundColor: color }}
                      className={cn(
                        'flex size-7 items-center justify-center rounded-full text-white outline-none transition-transform duration-150 ease-out hover:scale-110 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
                        chosen && 'ring-2 ring-primary ring-offset-2 ring-offset-surface-overlay',
                      )}
                    >
                      {chosen ? (
                        <span data-still-icons className="contents">
                          <Check aria-hidden="true" className="size-4" />
                        </span>
                      ) : null}
                    </button>
                  );
                })}
                <label className="relative flex size-7 cursor-pointer items-center justify-center overflow-hidden rounded-full bg-[conic-gradient(from_0deg,#ef4444,#f59e0b,#10b981,#06b6d4,#6d4aff,#ec4899,#ef4444)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-hover">
                  <span className="sr-only">{t('profile.color.other')}</span>
                  <input
                    type="color"
                    value={accentColor ?? '#6d4aff'}
                    onChange={(event) => {
                      edit({ accentColor: event.target.value });
                    }}
                    className="absolute inset-0 cursor-pointer opacity-0"
                  />
                </label>
              </div>
            </fieldset>

            <fieldset data-setting="profile-theme" className="flex flex-col gap-2">
              <legend className="pb-2 text-sm font-medium text-secondary">
                {t('profile.theme.title')}
              </legend>
              {profileColors ? (
                <div className="flex flex-wrap items-center gap-3">
                  {([0, 1] as const).map((index) => (
                    <label
                      key={index}
                      className={cn(
                        'flex items-center gap-2 text-sm text-secondary',
                        themeLocked ? 'cursor-not-allowed' : 'cursor-pointer',
                      )}
                    >
                      <span
                        className="relative size-7 overflow-hidden rounded-full ring-1 ring-inset ring-line has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-hover"
                        style={{ backgroundColor: hexOf(profileColors[index]) }}
                      >
                        <input
                          type="color"
                          data-theme-color={index === 0 ? 'top' : 'bottom'}
                          disabled={themeLocked}
                          value={hexOf(profileColors[index])}
                          onChange={(event) => {
                            const value = Number.parseInt(event.target.value.slice(1), 16);
                            edit({
                              profileColors:
                                index === 0 ? [value, profileColors[1]] : [profileColors[0], value],
                            });
                          }}
                          className="absolute inset-0 cursor-[inherit] opacity-0"
                        />
                      </span>
                      {index === 0 ? t('profile.theme.top') : t('profile.theme.bottom')}
                    </label>
                  ))}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      edit({ profileColors: null });
                    }}
                  >
                    {t('profile.theme.remove')}
                  </Button>
                </div>
              ) : canTheme ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="self-start"
                  onClick={() => {
                    edit({ profileColors: DEFAULT_THEME });
                  }}
                >
                  <Plus aria-hidden="true" />
                  {t('profile.theme.add')}
                </Button>
              ) : null}
              {themeLocked ? (
                // The quiet card with the lock (docs/08): the theme is Plus and Pro's.
                <div
                  data-theme-locked=""
                  className="flex flex-wrap items-center gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
                >
                  <span data-still-icons className="contents">
                    <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  </span>
                  <p className="min-w-0 flex-1 text-sm text-secondary">
                    {savedColors ? t('profile.theme.keeps') : t('profile.theme.locked')}
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      openSettings('subscription');
                    }}
                  >
                    <Gem aria-hidden="true" />
                    {t('profile.theme.upgrade')}
                  </Button>
                </div>
              ) : null}
            </fieldset>
          </form>
        </div>

        {/* Beside the form when there's room, fixed while the fields scroll: it's what tells
            you what each one does. When narrow, first, so the avatar and the banner are seen
            right above their buttons. */}
        <aside className="order-first flex flex-col gap-3 self-start @[40rem]:sticky @[40rem]:top-0 @[40rem]:order-none">
          <p className="text-xs font-medium text-muted">{t('profile.preview')}</p>
          <ProfileThemed
            theme={theme}
            className="overflow-hidden rounded-card bg-surface-overlay shadow-raised"
          >
            <div data-profile-preview="">
              <ProfileHeader
                name={shownName}
                username={user.username}
                isOwn
                avatarUrl={user.avatarUrl}
                bannerUrl={user.bannerUrl}
                color={accentColor}
                status={presenceOf(user)}
                // Here the avatar **is** the content, not an ornament next to a name.
                alt={t('profile.avatar.alt')}
                pronouns={pronounsToSave}
                below={<ProfileCustomStatus userId={user.id} />}
                theme={theme}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <p className="truncate text-xl font-semibold">{shownName}</p>
                  <SubscriberBadge flags={user.flags} />
                  <OvertureBadge passNumber={user.overture} />
                </div>
              </ProfileHeader>
              {/* The box of the card, as others see it. */}
              {bioToSave === null && previewLinks.length === 0 ? null : (
                <div className="px-4 pb-4">
                  <div className="flex flex-col gap-2.5 rounded-card bg-surface-raised p-3 text-sm">
                    {bioToSave === null ? null : <ProfileBio bio={bio.trim()} clamp />}
                    <ProfileLinks links={previewLinks} />
                  </div>
                </div>
              )}
            </div>
          </ProfileThemed>

          {user.isAnonymous ? (
            // A notice about your account: the dissolved accent, and the button without
            // accent, since that one is for saving (docs/08).
            <div className="flex flex-col gap-3 rounded-card bg-accent-soft p-4">
              <p className="text-sm text-primary">{t('profile.guest.text')}</p>
              <Button asChild variant="secondary" size="sm" className="self-start">
                <Link to="/auth/register" onClick={onGoToRegister}>
                  {t('profile.guest.claim')}
                </Link>
              </Button>
            </div>
          ) : null}
        </aside>
        <CustomStatusDialog open={editingStatus} onOpenChange={setEditingStatus} userId={user.id} />
      </div>

      {/* What you've changed isn't lost when going to another section; and so it doesn't stay
          unsaved without you noticing, the save bar floats at the bottom while there's
          something pending, like in Discord. */}
      {hasChanges || saved ? (
        <div className="sticky bottom-0 z-10 mt-6 pt-2">
          <div className="flex animate-[message-in_200ms_var(--ease-out)] flex-wrap items-center justify-end gap-x-3 gap-y-1 rounded-card bg-surface-raised py-2.5 pl-4 pr-2.5 shadow-overlay">
            {hasChanges ? (
              <>
                {/* When narrow the notice goes on its own line and the buttons below, on the right. */}
                <p className="min-w-48 flex-1 text-sm text-secondary">
                  {updateProfile.isError ? (
                    <span role="alert" className="text-danger-text">
                      {isPlanLimit(updateProfile.error)
                        ? t('profile.theme.isPaid')
                        : updateProfile.error.message}
                    </span>
                  ) : (
                    t('profile.unsaved')
                  )}
                </p>
                <div className="flex shrink-0 gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setDraft({});
                      updateProfile.reset();
                    }}
                  >
                    {t('common:actions.undo')}
                  </Button>
                  <Button
                    type="submit"
                    form="profile"
                    size="sm"
                    disabled={updateProfile.isPending || displayName.trim() === '' || !linksValid}
                  >
                    {updateProfile.isPending
                      ? t('profile.saving')
                      : t('common:actions.saveChanges')}
                  </Button>
                </div>
              </>
            ) : (
              <output className="mr-auto flex h-8 items-center gap-1.5 text-sm text-success">
                <Check aria-hidden="true" className="size-4" />
                {t('profile.saved')}
              </output>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
