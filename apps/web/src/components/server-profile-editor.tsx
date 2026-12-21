/**
 * "Edit server profile" (Klang 0.0.28, P3): your own avatar, banner and bio in one server, with
 * the card exactly as that server will see it, changing as you go. Opened from the server's menu
 * and from your card inside it; one for the whole app (`ServerProfileEditor`, in the frame).
 *
 * The images apply as soon as the API accepts them, like in Settings › Profile; the bio, with
 * "Save". "Use my usual one" goes back to the global piece. Animated ones need Plus or Pro, as
 * the global ones (docs/06): without them, the picker doesn't offer GIF and the line under it
 * says where to get them. The server decides all of it (docs/15).
 */
import { selectUser, useGatewayStore, usePresence, useServer } from '@klang/client/gateway-store';
import {
  GUILD_BIO_MAX_LENGTH,
  MAX_AVATAR_BYTES,
  MAX_BANNER_BYTES,
  getEntitlements,
  withGuildProfile,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, TextAreaField } from '@klang/ui';
import { ImageUp } from 'lucide-react';
import { useId, useState, type ChangeEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  closeServerProfileEditor,
  useEditServerProfile,
  useServerProfileEditor,
} from '../lib/guild-profile.js';
import { useCurrentUser } from '../lib/session.js';
import { isPlanLimit, openSettings, usePlan } from '../lib/subscription.js';

import { ProfileCustomStatus } from './custom-status.js';
import { ProfileBio, ProfileHeader, toHex } from './profile-dialog.js';

/** The button that opens the file picker: a label that looks like a button (as in Settings › Profile). */
const UPLOAD_BUTTON =
  'relative inline-flex h-9 cursor-pointer items-center gap-2 rounded-ui bg-surface-raised px-3.5 text-base font-medium shadow-raised transition-[background-color,transform] duration-150 ease-out hover:bg-surface-hover active:scale-[0.97] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50';

const STILL = 'image/png,image/jpeg,image/webp';
const WITH_ANIMATED = `${STILL},image/gif`;

/** The editor of whichever server was asked for, if it still exists and you're in it. */
export function ServerProfileEditor() {
  const guildId = useServerProfileEditor((state) => state.guildId);
  const server = useServer(guildId);
  if (guildId === null || server === null) return null;
  return <Editor key={guildId} guildId={guildId} serverName={server.name} />;
}

function Editor({
  guildId,
  serverName,
}: {
  readonly guildId: string;
  readonly serverName: string;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const f = useFormatter();
  const id = useId();
  const me = useGatewayStore(selectUser);
  const { data: account } = useCurrentUser();
  // Yours in this server, from its view (`me`): it's there even before the member list loads.
  const own = useGatewayStore(
    (state) => state.servers.find((server) => server.id === guildId)?.me ?? null,
  );
  const presenceOf = usePresence();
  const { image, bio } = useEditServerProfile(guildId);
  const animated = getEntitlements(null, usePlan()).animatedProfile;
  const savedBio = own?.bio ?? null;
  // What you've typed and haven't saved; until you type, what's stored.
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  if (!me || !own) return null;

  const text = draft ?? savedBio ?? '';
  const bioToSave = text.trim() === '' ? null : text.trim();
  const bioChanged = bioToSave !== savedBio;
  const shown = withGuildProfile(me, {
    avatarUrl: own.avatarUrl,
    bannerUrl: own.bannerUrl,
    bio: bioToSave,
  });
  const name = own.nickname ?? me.displayName;
  const isGuest = account?.isAnonymous === true;

  const pick =
    (kind: 'avatar' | 'banner') =>
    (event: ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0];
      if (file) image.mutate({ kind, file });
      event.target.value = '';
    };
  const pending = (kind: 'avatar' | 'banner', removing: boolean): boolean =>
    image.isPending &&
    image.variables.kind === kind &&
    (image.variables.file === null) === removing;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!bioChanged || bio.isPending) return;
    bio.mutate(bioToSave, {
      onSuccess: () => {
        setDraft(null);
        setSaved(true);
      },
    });
  };

  const imageError = image.isError
    ? isPlanLimit(image.error)
      ? t('serverProfile.animatedIsPaid')
      : image.error.message
    : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeServerProfileEditor();
      }}
    >
      <DialogContent
        title={t('serverProfile.title')}
        description={t('serverProfile.description', { server: serverName })}
        size="lg"
        footer={
          <>
            {saved && !bioChanged ? (
              <output className="mr-auto text-sm text-success">{t('serverProfile.saved')}</output>
            ) : null}
            <Button variant="ghost" onClick={closeServerProfileEditor}>
              {t('common:actions.close')}
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={!bioChanged || bio.isPending}>
              {bio.isPending ? t('common:actions.saving') : t('common:actions.save')}
            </Button>
          </>
        }
      >
        <div
          data-server-profile-editor
          data-profile-media=""
          className="grid gap-6 md:grid-cols-[minmax(0,1fr)_15rem]"
        >
          <form id={`${id}-form`} onSubmit={submit} className="flex min-w-0 flex-col gap-5">
            <section aria-labelledby={`${id}-avatar`} className="flex flex-col gap-1.5">
              <p id={`${id}-avatar`} className="text-sm font-medium text-secondary">
                {t('serverProfile.avatar')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={`${id}-avatar-file`} className={UPLOAD_BUTTON}>
                  <ImageUp aria-hidden="true" className="size-4" />
                  {pending('avatar', false)
                    ? t('serverProfile.uploading')
                    : t('serverProfile.changeAvatar')}
                </label>
                <input
                  id={`${id}-avatar-file`}
                  type="file"
                  accept={animated ? WITH_ANIMATED : STILL}
                  className="sr-only"
                  disabled={image.isPending}
                  onChange={pick('avatar')}
                />
                {own.avatarUrl ? (
                  <Button
                    variant="ghost"
                    disabled={image.isPending}
                    onClick={() => {
                      image.mutate({ kind: 'avatar', file: null });
                    }}
                  >
                    {pending('avatar', true)
                      ? t('serverProfile.removing')
                      : t('serverProfile.useGlobal')}
                  </Button>
                ) : null}
              </div>
              <p className="text-sm text-muted">
                {t(animated ? 'serverProfile.formatsWithAnimated' : 'serverProfile.formats', {
                  size: f.fileSize(MAX_AVATAR_BYTES),
                })}
              </p>
            </section>

            <section aria-labelledby={`${id}-banner`} className="flex flex-col gap-1.5">
              <p id={`${id}-banner`} className="text-sm font-medium text-secondary">
                {t('serverProfile.banner')}
              </p>
              {isGuest ? (
                <p className="text-sm text-muted">{t('serverProfile.guestBanner')}</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor={`${id}-banner-file`} className={UPLOAD_BUTTON}>
                      <ImageUp aria-hidden="true" className="size-4" />
                      {pending('banner', false)
                        ? t('serverProfile.uploading')
                        : own.bannerUrl
                          ? t('serverProfile.changeBanner')
                          : t('serverProfile.addBanner')}
                    </label>
                    <input
                      id={`${id}-banner-file`}
                      type="file"
                      accept={animated ? WITH_ANIMATED : STILL}
                      className="sr-only"
                      disabled={image.isPending}
                      onChange={pick('banner')}
                    />
                    {own.bannerUrl ? (
                      <Button
                        variant="ghost"
                        disabled={image.isPending}
                        onClick={() => {
                          image.mutate({ kind: 'banner', file: null });
                        }}
                      >
                        {pending('banner', true)
                          ? t('serverProfile.removing')
                          : t('serverProfile.useGlobal')}
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-sm text-muted">
                    {t(animated ? 'serverProfile.formatsWithAnimated' : 'serverProfile.formats', {
                      size: f.fileSize(MAX_BANNER_BYTES),
                    })}
                  </p>
                </>
              )}
            </section>

            {imageError === null ? null : (
              <p role="alert" className="text-sm text-danger-text">
                {imageError}
              </p>
            )}

            {/* Without a plan, where animated ones come from: once, and without the accent (the
                accent is for saving). */}
            {animated ? null : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-card bg-surface-raised px-3 py-2.5">
                <p className="min-w-0 flex-1 text-sm text-secondary text-pretty">
                  {t('serverProfile.animatedUpsell')}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    closeServerProfileEditor();
                    openSettings('subscription');
                  }}
                >
                  {t('serverProfile.seePlans')}
                </Button>
              </div>
            )}

            <TextAreaField
              label={t('serverProfile.bio')}
              value={text}
              maxLength={GUILD_BIO_MAX_LENGTH}
              hint={t('serverProfile.bioHint')}
              error={bio.isError ? bio.error.message : undefined}
              onChange={(event) => {
                setSaved(false);
                setDraft(event.target.value);
                if (bio.isError) bio.reset();
              }}
            />
          </form>

          {/* How that server will see you: its own pieces where you have them, yours elsewhere. */}
          <aside className="flex flex-col gap-2 self-start">
            <p className="text-xs font-medium text-muted">
              {t('serverProfile.preview', { server: serverName })}
            </p>
            <div className="overflow-hidden rounded-card bg-surface-overlay shadow-raised">
              <ProfileHeader
                name={name}
                username={me.username}
                isOwn
                avatarUrl={shown.avatarUrl}
                bannerUrl={shown.bannerUrl}
                color={me.accentColor === null ? null : toHex(me.accentColor)}
                status={presenceOf(me)}
                // As that server sees you: the pronouns and the status are the same everywhere.
                pronouns={me.pronouns}
                below={<ProfileCustomStatus userId={me.id} />}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <p className="truncate text-xl font-semibold">{name}</p>
                </div>
                {own.nickname === null ? null : (
                  <p className="truncate text-base font-medium text-primary">{me.displayName}</p>
                )}
              </ProfileHeader>
              {/* The box of the card, as in Settings › Profile. */}
              {shown.bio === null ? null : (
                <div className="px-4 pb-4">
                  <div data-preview-bio className="rounded-card bg-surface-raised p-3 text-sm">
                    <ProfileBio bio={shown.bio} clamp />
                  </div>
                </div>
              )}
            </div>
            {/* Elsewhere, your usual face: so it's clear what changes where. */}
            <div className="flex items-center gap-2 pt-1 text-sm text-muted">
              <Avatar name={me.displayName} src={me.avatarUrl} size="xs" />
              <span className="min-w-0 truncate">{t('serverProfile.elsewhere')}</span>
            </div>
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}
