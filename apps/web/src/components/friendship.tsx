/**
 * Friendship from someone's profile (October 2026): in the profile
 * dialog and in the DM's right column. And what's said when you can't DM them, which is never
 * a silent failure.
 */
import type { PublicUser } from '@klang/shared';
import { Button } from '@klang/ui';
import { Check, Clock, UserRoundPlus } from '@klang/ui/icons';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import {
  dmClosedReason,
  useChangeFriendship,
  useFriendshipState,
  type DmClosedReason,
} from '../lib/friendship.js';
import { notifyFailure } from '../lib/menu-actions.js';
import { useCurrentUser } from '../lib/session.js';

type FriendshipUser = Pick<PublicUser, 'id' | 'username' | 'displayName'>;

function FriendshipError({ error }: { readonly error: Error | null }) {
  const { t } = useTranslation('people');
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-danger-text">
      {error instanceof ApiRequestError ? error.message : t('add.error')}
    </p>
  );
}

/**
 * What can be done with your friendship, as a profile row: add them; the request you sent,
 * with cancelling it; or theirs, with accepting it. If you're already friends, nothing:
 * "Friends since" in the profile says so, and removing them is in their "⋯" (October 2026).
 * With someone blocked, or with yourself, nothing either.
 */
export function FriendshipRow({ user }: { readonly user: FriendshipUser }) {
  const { t } = useTranslation('people');
  const { data: me } = useCurrentUser();
  const status = useFriendshipState(user.id);
  const change = useChangeFriendship(user);

  if (user.id === me?.id || status === 'blocked' || status === 'friends') return null;

  const row =
    'flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-card bg-surface-raised py-1 pl-3 pr-1 text-sm shadow-raised';

  return (
    <div className="flex flex-col gap-1.5">
      {status === 'none' ? (
        <Button
          variant="secondary"
          className="w-full"
          disabled={change.isPending}
          onClick={() => {
            change.mutate('add');
          }}
        >
          <UserRoundPlus aria-hidden="true" />
          {t('friendship.add')}
        </Button>
      ) : status === 'sent' ? (
        <div className={row}>
          <span className="flex items-center gap-1.5 text-secondary">
            <Clock aria-hidden="true" className="size-3.5 text-muted" />
            {t('friendship.sent')}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={change.isPending}
            onClick={() => {
              change.mutate('cancel');
            }}
          >
            {t('friendship.cancel')}
          </Button>
        </div>
      ) : (
        <div className={row}>
          <span className="text-secondary">
            {t('friendship.sentYouRequest', { name: user.displayName })}
          </span>
          <Button
            size="sm"
            disabled={change.isPending}
            onClick={() => {
              change.mutate('accept');
            }}
          >
            <Check aria-hidden="true" />
            {t('friendship.accept')}
          </Button>
        </div>
      )}
      <FriendshipError error={change.error} />
    </div>
  );
}

/**
 * The profile's friendship button, like in Discord (October 2026):
 * "Add friend" or "Accept" in the action colour, and "Friend request sent" dimmed (cancelling
 * it is in the "⋯"). Next to it, in the same row, the message one and the "⋯". If you're
 * already friends, or it's blocked, or it's you, nothing: then the message button leads. A
 * failure is reported in a toast: the button doesn't change and there's no room for one more
 * line.
 */
export function FriendshipButton({ user }: { readonly user: FriendshipUser }) {
  const { t } = useTranslation('people');
  const { data: me } = useCurrentUser();
  const status = useFriendshipState(user.id);
  const change = useChangeFriendship(user);
  const onFail = (error: Error): void => {
    notifyFailure(error, t('add.error'));
  };

  if (user.id === me?.id) return null;
  if (status === 'none') {
    return (
      <Button
        disabled={change.isPending}
        onClick={() => {
          change.mutate('add', { onError: onFail });
        }}
      >
        <UserRoundPlus aria-hidden="true" />
        {t('friendship.add')}
      </Button>
    );
  }
  if (status === 'received') {
    return (
      <Button
        disabled={change.isPending}
        onClick={() => {
          change.mutate('accept', { onError: onFail });
        }}
      >
        <Check aria-hidden="true" />
        {t('friendship.accept')}
      </Button>
    );
  }
  if (status === 'sent') {
    return (
      <Button variant="secondary" disabled>
        <Clock aria-hidden="true" />
        {t('friendship.sent')}
      </Button>
    );
  }
  return null;
}

/** The text explaining why you can't write to them: what's going on and what to do (docs/08). */
export function useClosedDmText(user: FriendshipUser | null) {
  const { t } = useTranslation('people');
  const status = useFriendshipState(user?.id ?? '');
  const name = user?.displayName ?? '';

  return (reason: DmClosedReason): string => {
    if (reason === 'blocked') return t('friendship.dmClosed.blocked', { name });
    // They accepted (or you did) while this was being read: now it's possible.
    if (status === 'friends') return t('friendship.dmClosed.alreadyFriends', { name });
    // If you've already sent them the request, what's left is waiting.
    if (status === 'sent') {
      return reason === 'friendsOnly'
        ? t('friendship.dmClosed.friendsOnlyPending', { name })
        : t('friendship.dmClosed.mutualServerPending', { name });
    }
    return reason === 'friendsOnly'
      ? t('friendship.dmClosed.friendsOnly', { name })
      : t('friendship.dmClosed.mutualServer', { name });
  };
}

/**
 * Inside a DM's composer, when a message doesn't go through because the other person doesn't
 * accept messages from you: why, and the button to add them or to accept their request.
 * Returns null if the error is a different one, and then its own is shown.
 */
export function ClosedDmNotice({
  error,
  user,
}: {
  readonly error: ApiRequestError;
  readonly user: FriendshipUser;
}) {
  const { t } = useTranslation('people');
  const reason = dmClosedReason(error);
  const textFor = useClosedDmText(user);
  const status = useFriendshipState(user.id);
  const change = useChangeFriendship(user);

  if (reason === null) return <>{error.message}</>;

  const action =
    reason === 'blocked' ? null : status === 'none' ? (
      <Button
        variant="secondary"
        size="sm"
        disabled={change.isPending}
        onClick={() => {
          change.mutate('add');
        }}
      >
        <UserRoundPlus aria-hidden="true" />
        {t('friendship.add')}
      </Button>
    ) : status === 'received' ? (
      <Button
        size="sm"
        disabled={change.isPending}
        onClick={() => {
          change.mutate('accept');
        }}
      >
        <Check aria-hidden="true" />
        {t('friendship.accept')}
      </Button>
    ) : null;

  return (
    <div className="flex flex-col items-start gap-2">
      <p>{textFor(reason)}</p>
      {action}
      <FriendshipError error={change.error} />
    </div>
  );
}
