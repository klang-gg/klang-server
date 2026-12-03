/**
 * Removing what someone shows in public (docs/09, moderating public content): a profile's
 * avatar, banner, bio or name, and a server's icon or banner.
 *
 * A "Remove" menu with what's really there and, from 0.0.22, the decision dialog (docs/18):
 * what's going to be removed and what's left in its place, a reason from the catalog, the
 * notes and the notice the person (or the server's owner) will get. Removing always notifies.
 *
 * Klang 0.0.28: the pronouns and the links of a profile, and someone's avatar, banner and bio in
 * one server (`member`), whose notice names the server.
 */
import type { AdminGuildProfile, AdminProfileLink, RemovablePiece } from '@klang/shared';
import { Avatar, Button, Menu, MenuContent, MenuItem, MenuTrigger, cn } from '@klang/ui';
import { ChevronDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { DecisionDialog } from './decision-dialog.js';

/**
 * Whose it is: a person (`user`) or a server (`server`), with what it shows now.
 */
export type ContentOwner =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly displayName: string;
      readonly username: string;
      readonly avatarUrl: string | null;
      readonly bannerUrl: string | null;
      readonly bio: string | null;
      /** Klang 0.0.28: optional, an older API doesn't send them. */
      readonly pronouns?: string | null | undefined;
      readonly profileLinks?: readonly AdminProfileLink[] | undefined;
    }
  | {
      /** Someone's profile in one server (Klang 0.0.28, P3). */
      readonly kind: 'member';
      /** The person's id. */
      readonly id: string;
      readonly displayName: string;
      readonly guildId: string;
      readonly guildName: string;
      readonly avatarUrl: string | null;
      readonly bannerUrl: string | null;
      readonly bio: string | null;
    }
  | {
      readonly kind: 'server';
      readonly id: string;
      readonly name: string;
      readonly iconUrl: string | null;
      readonly bannerUrl: string | null;
    };

/** What can be removed; its texts are `reports:remove.pieces.<piece>`. */
type Piece =
  | 'avatar'
  | 'banner'
  | 'bio'
  | 'name'
  | 'pronouns'
  | 'links'
  | 'icon'
  | 'serverBanner'
  | 'memberAvatar'
  | 'memberBanner'
  | 'memberBio';

interface PieceInfo {
  /** Its route, under the panel's API (a member's takes the server too). */
  readonly path: (id: string, guildId: string) => string;
  /** What the notice's preview calls it (docs/09). */
  readonly kind: RemovablePiece;
}

const PIECES: Record<Piece, PieceInfo> = {
  avatar: { path: (id) => `/users/${id}/avatar/remove`, kind: 'avatar' },
  banner: { path: (id) => `/users/${id}/banner/remove`, kind: 'banner' },
  bio: { path: (id) => `/users/${id}/bio/remove`, kind: 'bio' },
  name: { path: (id) => `/users/${id}/display-name/remove`, kind: 'display_name' },
  pronouns: { path: (id) => `/users/${id}/pronouns/remove`, kind: 'pronouns' },
  links: { path: (id) => `/users/${id}/links/remove`, kind: 'links' },
  memberAvatar: {
    path: (id, guildId) => `/guilds/${guildId}/members/${id}/avatar/remove`,
    kind: 'member_avatar',
  },
  memberBanner: {
    path: (id, guildId) => `/guilds/${guildId}/members/${id}/banner/remove`,
    kind: 'member_banner',
  },
  memberBio: {
    path: (id, guildId) => `/guilds/${guildId}/members/${id}/bio/remove`,
    kind: 'member_bio',
  },
  icon: { path: (id) => `/guilds/${id}/icon/remove`, kind: 'guild_icon' },
  serverBanner: { path: (id) => `/guilds/${id}/banner/remove`, kind: 'guild_banner' },
};

/** What it really has, in the order it's seen. */
function removable(owner: ContentOwner): Piece[] {
  if (owner.kind === 'server') {
    return [
      ...(owner.iconUrl ? (['icon'] as const) : []),
      ...(owner.bannerUrl ? (['serverBanner'] as const) : []),
    ];
  }
  if (owner.kind === 'member') {
    return [
      ...(owner.avatarUrl ? (['memberAvatar'] as const) : []),
      ...(owner.bannerUrl ? (['memberBanner'] as const) : []),
      ...(owner.bio ? (['memberBio'] as const) : []),
    ];
  }
  return [
    ...(owner.avatarUrl ? (['avatar'] as const) : []),
    ...(owner.bannerUrl ? (['banner'] as const) : []),
    ...(owner.displayName !== owner.username ? (['name'] as const) : []),
    ...(owner.bio ? (['bio'] as const) : []),
    ...(owner.pronouns ? (['pronouns'] as const) : []),
    ...((owner.profileLinks?.length ?? 0) > 0 ? (['links'] as const) : []),
  ];
}

/** What's going to be removed, as it's seen, and what's left in its place. */
function Preview({ piece, owner }: { readonly piece: Piece; readonly owner: ContentOwner }) {
  const { t } = useTranslation('reports');
  let sample: ReactNode = null;
  let after = '';
  if (owner.kind === 'user') {
    if (piece === 'avatar') {
      sample = <Avatar size="xl" name={owner.displayName} src={owner.avatarUrl} />;
      after = t('remove.pieces.avatar.after');
    } else if (piece === 'banner') {
      sample = <Image src={owner.bannerUrl} aspect="aspect-[5/2]" />;
      after = t('remove.pieces.banner.after');
    } else if (piece === 'bio') {
      sample = <Quote>{owner.bio}</Quote>;
      after = t('remove.pieces.bio.after');
    } else if (piece === 'pronouns') {
      sample = <Quote>{owner.pronouns ?? ''}</Quote>;
      after = t('remove.pieces.pronouns.after');
    } else if (piece === 'links') {
      sample = (
        <ul className="flex w-full flex-col gap-1 text-sm">
          {(owner.profileLinks ?? []).map((link) => (
            <li key={link.url} className="break-all">
              {link.label ? <span className="font-medium">{link.label} · </span> : null}
              <span className="text-secondary">{link.url}</span>
            </li>
          ))}
        </ul>
      );
      after = t('remove.pieces.links.after');
    } else {
      sample = <Quote>{owner.displayName}</Quote>;
      after = t('remove.pieces.name.after', { username: owner.username });
    }
  } else if (owner.kind === 'member') {
    if (piece === 'memberAvatar') {
      sample = <Avatar size="xl" name={owner.displayName} src={owner.avatarUrl} />;
    } else if (piece === 'memberBanner') {
      sample = <Image src={owner.bannerUrl} aspect="aspect-[5/2]" />;
    } else {
      sample = <Quote>{owner.bio}</Quote>;
    }
    after = t('remove.pieces.memberAfter', { server: owner.guildName });
  } else if (piece === 'icon') {
    sample = <Avatar size="xl" shape="square" name={owner.name} src={owner.iconUrl} />;
    after = t('remove.pieces.icon.after');
  } else {
    sample = <Image src={owner.bannerUrl} aspect="aspect-video" />;
    after = t('remove.pieces.serverBanner.after');
  }
  return (
    <figure className="flex flex-col gap-2">
      <div className="flex justify-center rounded-ui bg-surface-ground p-3 ring-1 ring-inset ring-line">
        {sample}
      </div>
      <figcaption className="text-sm text-secondary">{after}</figcaption>
    </figure>
  );
}

function Image({ src, aspect }: { readonly src: string | null; readonly aspect: string }) {
  const { t } = useTranslation('reports');
  if (src === null) return null;
  return (
    <img
      src={src}
      alt={t('remove.bannerAlt')}
      className={cn('w-full rounded-[6px] object-cover', aspect)}
      draggable={false}
    />
  );
}

function Quote({ children }: { readonly children: string | null }) {
  const { t } = useTranslation();
  return (
    <p className="w-full whitespace-pre-wrap break-words text-base text-primary">
      {t('quoted', { text: children ?? '' })}
    </p>
  );
}

function RemoveDialog({
  piece,
  owner,
  reportId,
  reportReason,
  onClose,
  onDone,
}: {
  readonly piece: Piece;
  readonly owner: ContentOwner;
  readonly reportId?: string | undefined;
  readonly reportReason?: string | undefined;
  readonly onClose: () => void;
  readonly onDone?: ((done: string) => void) | undefined;
}) {
  const { t } = useTranslation('reports');
  const info = PIECES[piece];
  const name = owner.kind === 'server' ? owner.name : owner.displayName;
  return (
    <DecisionDialog
      open
      mode="remove_piece"
      onClose={onClose}
      subject={
        owner.kind === 'server'
          ? { kind: 'server', id: owner.id, name: owner.name }
          : { kind: 'user', id: owner.id, name: owner.displayName }
      }
      {...(reportId ? { reportId } : {})}
      {...(reportReason ? { reportReason } : {})}
      piece={{
        kind: info.kind,
        endpoint: info.path(owner.id, owner.kind === 'member' ? owner.guildId : ''),
        ...(owner.kind === 'member' ? { guildId: owner.guildId } : {}),
        title: t(`remove.pieces.${piece}.title`, {
          name,
          server: owner.kind === 'member' ? owner.guildName : '',
        }),
        action: t(`remove.pieces.${piece}.action`),
        view: <Preview piece={piece} owner={owner} />,
      }}
      onDone={() => {
        onDone?.(t(`remove.pieces.${piece}.done`));
      }}
    />
  );
}

/**
 * The "Remove" button with its menu. If there's nothing to remove it isn't painted: an
 * empty menu is a button that does nothing.
 */
export function RemoveMenu({
  owner,
  reportId,
  reportReason,
  onDone,
  size = 'md',
}: {
  readonly owner: ContentOwner;
  readonly reportId?: string;
  /** The report's reason: it suggests one from the catalog. */
  readonly reportReason?: string;
  /** Done: what (the report uses it to propose the resolution). */
  readonly onDone?: (done: string) => void;
  readonly size?: 'sm' | 'md';
}) {
  const { t } = useTranslation('reports');
  const [removing, setRemoving] = useState<Piece | null>(null);
  const options = removable(owner);
  if (options.length === 0 && removing === null) return null;

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          {/* It shows "Remove", but the name says from where: on the same screen there may be
              another "Remove" (a gifted plan's, on the detail page). */}
          <Button
            variant="secondary"
            size={size}
            aria-label={
              owner.kind === 'user'
                ? t('remove.menu.fromProfile')
                : owner.kind === 'member'
                  ? t('remove.menu.fromServerProfile', { server: owner.guildName })
                  : t('remove.menu.fromServer')
            }
          >
            {t('remove.menu.button')}
            <ChevronDown aria-hidden="true" />
          </Button>
        </MenuTrigger>
        <MenuContent align="end">
          {options.map((piece) => (
            <MenuItem
              key={piece}
              onSelect={() => {
                setRemoving(piece);
              }}
            >
              {t(`remove.pieces.${piece}.item`)}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      {removing ? (
        <RemoveDialog
          piece={removing}
          owner={owner}
          reportId={reportId}
          reportReason={reportReason}
          onDone={onDone}
          onClose={() => {
            setRemoving(null);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Someone's profiles in each server where they have something of their own (Klang 0.0.28, P3):
 * the server, what it shows, and its own "Remove" menu. Nothing if they have none.
 */
export function GuildProfiles({
  person,
  profiles,
  reportId,
  reportReason,
  onDone,
}: {
  readonly person: { readonly id: string; readonly displayName: string };
  readonly profiles: readonly AdminGuildProfile[] | undefined;
  readonly reportId?: string;
  readonly reportReason?: string;
  readonly onDone?: (done: string) => void;
}) {
  const { t } = useTranslation('reports');
  if (!profiles || profiles.length === 0) return null;
  return (
    <section data-guild-profiles className="flex flex-col gap-2">
      <h2 className="text-xs font-medium text-muted">{t('remove.guildProfiles')}</h2>
      <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
        {profiles.map((profile) => (
          <li
            key={profile.guildId}
            data-guild-profile={profile.guildId}
            className="flex flex-wrap items-center gap-3 px-4 py-2.5"
          >
            <Avatar size="md" name={person.displayName} src={profile.avatarUrl} />
            <div className="min-w-0 flex-1 basis-40">
              <p className="truncate text-sm font-medium">{profile.guildName}</p>
              <p className="truncate text-xs text-muted">
                {profile.bio ??
                  (profile.bannerUrl ? t('remove.onlyBanner') : t('remove.onlyAvatar'))}
              </p>
            </div>
            {profile.bannerUrl ? (
              <img
                src={profile.bannerUrl}
                alt={t('remove.bannerAlt')}
                className="h-10 w-24 rounded-[6px] object-cover"
                draggable={false}
              />
            ) : null}
            <RemoveMenu
              size="sm"
              owner={{
                kind: 'member',
                id: person.id,
                displayName: person.displayName,
                guildId: profile.guildId,
                guildName: profile.guildName,
                avatarUrl: profile.avatarUrl,
                bannerUrl: profile.bannerUrl,
                bio: profile.bio,
              }}
              {...(reportId === undefined ? {} : { reportId })}
              {...(reportReason === undefined ? {} : { reportReason })}
              {...(onDone === undefined ? {} : { onDone })}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
