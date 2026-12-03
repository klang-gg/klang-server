import type { PublicUser, Relationship } from '@klang/shared';
import {
  Avatar,
  Button,
  CountBadge,
  IconButton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TextField,
  Tooltip,
  onRightClick,
  cn,
} from '@klang/ui';
import { Ban, Check, Clock, MessageCircle, UserRoundPlus, Users, X } from '@klang/ui/icons';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Inbox } from 'lucide-react';
import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { ActiveNow } from '../components/active-now.js';
import { GameOrStatus } from '../components/activity.js';
import { FeatureLimitNotice, useLimitDate } from '../components/decision-notice.js';
import { LiveAvatar, LiveName } from '../components/live-profile.js';
import { EmptyState, Pane } from '../components/pane.js';
import { ProfileDialog } from '../components/profile-dialog.js';
import { useUserMenu } from '../components/user-menu.js';
import { ApiRequestError, api } from '../lib/api.js';
import { useCreateGroup, useOpenDirectMessage } from '../lib/conversations.js';
import { useNow } from '../lib/games.js';
import {
  selectRelationships,
  useGatewayStore,
  useProfile,
  usePresence,
} from '../lib/gateway-store.js';
import { useFeatureLimit } from '../lib/platform-moderation.js';

/** The right-click menu for the people on this page: one for all the lists. */
const UserMenuContext = createContext<((person: PublicUser, x: number, y: number) => void) | null>(
  null,
);

/**
 * A person in the list.
 *
 * Below the name goes their status and not their username: the username only matters
 * for adding someone, and knowing who's around is what you come here to check.
 */
function PersonRow({
  relationship,
  onViewProfile,
  children,
}: {
  relationship: Relationship;
  onViewProfile?: ((person: PublicUser) => void) | undefined;
  children: ReactNode;
}) {
  // With their current profile: the relationship's copy is from when it was loaded.
  const { t } = useTranslation('common');
  const user = useProfile(relationship.user);
  const presenceOf = usePresence();
  const status = presenceOf(user);
  const openMenu = use(UserMenuContext);

  return (
    <li
      className="group/user"
      {...onRightClick((x, y) => {
        openMenu?.(user, x, y);
      })}
    >
      <div
        data-animates-images
        className="-mx-3 flex h-16 items-center gap-3 rounded-card px-3 transition-colors duration-150 ease-out hover:bg-surface-raised group-data-menu-open/user:bg-surface-raised"
      >
        <button
          type="button"
          disabled={!onViewProfile}
          onClick={() => {
            onViewProfile?.(user);
          }}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-ui text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover disabled:cursor-default"
        >
          <Avatar
            name={user.displayName}
            src={user.avatarUrl}
            accentColor={user.accentColor}
            size="lg"
            status={status}
          />

          <span className="min-w-0 flex-1 leading-tight">
            <span className="block truncate text-base font-semibold text-primary">
              {user.displayName}
            </span>
            {/* If they're playing something, that; if not, their status. */}
            <GameOrStatus userId={user.id} status={t(`presence.${status}`)} />
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-2">{children}</div>
      </div>
    </li>
  );
}

/** Round button on people rows: it lights up when hovering the row. */
function RowAction({
  label,
  onClick,
  disabled,
  tone = 'neutral',
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'neutral' | 'accept' | 'reject';
  children: ReactNode;
}) {
  return (
    <IconButton
      label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded-full bg-surface-raised shadow-raised group-hover/user:bg-surface-hover',
        tone === 'accept' && 'hover:text-success',
        tone === 'reject' && 'hover:text-danger-text',
      )}
    >
      {children}
    </IconButton>
  );
}

function IncomingRequest({ relationship }: { relationship: Relationship }) {
  const { t } = useTranslation('people');
  const accept = useMutation({
    mutationFn: () =>
      api.put(`/api/v1/users/@me/relationships/${relationship.user.id}`, { type: 'friend' }),
  });
  const reject = useMutation({
    mutationFn: () => api.delete(`/api/v1/users/@me/relationships/${relationship.user.id}`),
  });

  return (
    <PersonRow relationship={relationship}>
      <RowAction
        label={t('friends.requests.acceptUser', { name: relationship.user.displayName })}
        tone="accept"
        disabled={accept.isPending}
        onClick={() => {
          accept.mutate();
        }}
      >
        <Check aria-hidden="true" />
      </RowAction>
      <RowAction
        label={t('friends.requests.declineUser', { name: relationship.user.displayName })}
        tone="reject"
        disabled={reject.isPending}
        onClick={() => {
          reject.mutate();
        }}
      >
        <X aria-hidden="true" />
      </RowAction>
    </PersonRow>
  );
}

function Friend({
  relationship,
  onViewProfile,
}: {
  relationship: Relationship;
  onViewProfile: (person: PublicUser) => void;
}) {
  const { t } = useTranslation('people');
  const openDm = useOpenDirectMessage();
  const navigate = useNavigate();

  return (
    <PersonRow relationship={relationship} onViewProfile={onViewProfile}>
      <RowAction
        label={t('friends.messageTo', { name: relationship.user.displayName })}
        disabled={openDm.isPending}
        onClick={() => {
          openDm.mutate(relationship.user.id, {
            onSuccess: (channel) => {
              void navigate({
                to: '/messages/$channelId',
                params: { channelId: channel.channelId },
              });
            },
          });
        }}
      >
        <MessageCircle aria-hidden="true" />
      </RowAction>
    </PersonRow>
  );
}

/** Someone you've blocked: unblocking takes them back to zero, with no friendship. */
function BlockedUser({ relationship }: { relationship: Relationship }) {
  const { t } = useTranslation('people');
  const unblock = useMutation({
    mutationFn: () => api.delete(`/api/v1/users/@me/relationships/${relationship.user.id}`),
  });

  return (
    <PersonRow relationship={relationship}>
      <Button
        variant="ghost"
        size="sm"
        disabled={unblock.isPending}
        onClick={() => {
          unblock.mutate();
        }}
      >
        {t('friends.blocked.unblock')}
      </Button>
    </PersonRow>
  );
}

/** A list section's heading, with its count. */
function SectionLabel({ children, count }: { children: ReactNode; count: number }) {
  return (
    <h2 className="pb-2 text-xs font-medium text-muted">
      {children} <span data-tabular>— {count}</span>
    </h2>
  );
}

/**
 * Adding someone.
 *
 * The field and the button are a single piece, like a search box: typing and pressing
 * Enter is all there is to do, and having it on one line says so without explaining it.
 */
function AddFriend() {
  const { t } = useTranslation('people');
  const { t: tDecisions } = useTranslation('decisions');
  const now = useNow();
  // A limit on friend requests (docs/02, limiting features): instead of the field, why and until when.
  const limit = useFeatureLimit('friend_requests', now);
  const limitDate = useLimitDate();
  const [username, setUsername] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);

  const request = useMutation({
    mutationFn: (value: string) => api.post('/api/v1/users/@me/relationships', { username: value }),
    onSuccess: (_response, value) => {
      setSentTo(value);
      setUsername('');
    },
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setSentTo(null);
    request.mutate(username.trim());
  };

  const error =
    request.error instanceof ApiRequestError
      ? request.error.message
      : request.isError
        ? t('add.error')
        : undefined;

  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold">{t('add.title')}</h2>
        <p className="text-base text-secondary">{t('add.explanation')}</p>
      </div>

      {limit ? (
        <FeatureLimitNotice
          limit={limit}
          text={tDecisions('limits.friend_requests.add', { date: limitDate(limit.until) })}
        />
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-2">
          <label htmlFor="add-friend-username" className="sr-only">
            {t('add.label')}
          </label>
          <div
            className={cn(
              'flex h-12 items-center gap-2 rounded-card bg-surface-ground pl-4 pr-1.5 ring-1 ring-inset transition-[box-shadow] duration-150 ease-out focus-within:ring-2',
              error ? 'ring-danger' : 'ring-line focus-within:ring-accent-hover',
            )}
          >
            <input
              id="add-friend-username"
              value={username}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('add.placeholder')}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'add-friend-error' : undefined}
              onChange={(event) => {
                setUsername(event.target.value);
              }}
              className="min-w-0 flex-1 bg-transparent text-lg text-primary outline-none placeholder:text-muted sm:text-base"
            />
            <Button type="submit" size="sm" disabled={request.isPending || username.trim() === ''}>
              {request.isPending ? t('add.sending') : t('add.send')}
            </Button>
          </div>

          {error ? (
            <p id="add-friend-error" role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          ) : sentTo ? (
            <output className="flex items-center gap-1.5 text-sm text-success">
              <Check aria-hidden="true" className="size-4" />
              {t('add.sent', { username: sentTo })}
            </output>
          ) : null}
        </form>
      )}
    </section>
  );
}

/**
 * Creating a group by picking from the friends list.
 *
 * The name is optional except with a single person; without a name, the group is named
 * after the names of who's inside, which is what's expected before bothering to give
 * it one.
 */
function NewGroup({ friends }: { friends: readonly Relationship[] }) {
  const { t } = useTranslation('people');
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [name, setName] = useState('');

  const createGroup = useCreateGroup();
  const navigate = useNavigate();

  const reset = (): void => {
    setSelected([]);
    setName('');
  };

  // With a single person and no name, this would be a direct message and not a group:
  // that's what the API would do, so the form says so instead of springing a surprise.
  const needsName = selected.length === 1 && name.trim() === '';
  const canCreate = selected.length >= 1 && !needsName;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!canCreate) return;

    // With the promise and not with mutate's onSuccess: that one doesn't fire if the screen
    // is remounted in the meantime (it happened in CI), and whoever created the group was
    // left on Friends with the group already made.
    createGroup
      .mutateAsync({
        recipientIds: [...selected],
        ...(name.trim() === '' ? {} : { name: name.trim() }),
      })
      .then((channel) => {
        reset();
        void navigate({ to: '/messages/$channelId', params: { channelId: channel.channelId } });
      })
      .catch(() => {
        // The form already shows the error (createGroup.error).
      });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-6" aria-label={t('newGroup.title')}>
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold">{t('newGroup.title')}</h2>
        <p className="text-base text-secondary">{t('newGroup.explanation')}</p>
      </div>

      <fieldset className="flex flex-col gap-1">
        <legend className="flex w-full items-center pb-2 text-xs font-medium text-muted">
          {t('newGroup.whoIsIn')}
          <span data-tabular className="ml-auto">
            {selected.length === 0 ? null : t('newGroup.selected', { count: selected.length })}
          </span>
        </legend>
        {friends.map((relationship) => {
          const checked = selected.includes(relationship.user.id);

          return (
            <label
              key={relationship.user.id}
              className={cn(
                '-mx-3 flex h-12 cursor-pointer items-center gap-3 rounded-card px-3 transition-colors duration-150 ease-out',
                checked ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              <LiveAvatar user={relationship.user} />
              <span className="min-w-0 flex-1 truncate text-base font-medium">
                <LiveName user={relationship.user} />
              </span>
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => {
                  setSelected((current) =>
                    event.target.checked
                      ? [...current, relationship.user.id]
                      : current.filter((id) => id !== relationship.user.id),
                  );
                }}
                className="size-4 shrink-0 cursor-pointer accent-accent"
              />
            </label>
          );
        })}
      </fieldset>

      <TextField
        label={selected.length === 1 ? t('newGroup.name') : t('newGroup.optionalName')}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
        }}
        {...(needsName ? { hint: t('newGroup.nameRequired') } : {})}
      />

      <div className="flex items-center gap-2">
        <Button type="submit" disabled={createGroup.isPending || !canCreate}>
          {createGroup.isPending ? t('newGroup.creating') : t('newGroup.create')}
        </Button>
        <Button variant="ghost" onClick={reset} disabled={selected.length === 0}>
          {t('newGroup.startOver')}
        </Button>
        {createGroup.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {t('newGroup.error')}
          </p>
        ) : null}
      </div>
    </form>
  );
}

/** "Add friend" with its label: the trigger's padding (12 + 12), its icon (16) and the gap (8). */
const ADD_LABEL_CHROME = 48;
/** Between the filters and "Add friend": the list's gap (4) and the trigger's margin (4). */
const ADD_OFFSET = 8;
/** "Add friend" without its label: a 32 px square, like an icon button. */
const ADD_ICON_ONLY = 32;

/**
 * How the Friends header fits (docs/08: the tabs are checked in German and Russian, which
 * run long). Measured, not guessed per language or width: at 1280 px the "Active now"
 * column takes 320 px and the header has to make do with what's left.
 *
 * First "Add friend" drops its label (it stays as an icon, with its name in the tooltip
 * and for screen readers); if the filters still don't fit, they scroll sideways, faded at
 * the edge. The label is always in the DOM (out of the flow when it doesn't fit), so its
 * width is known either way and the answer doesn't flip back and forth.
 */
function useHeaderFit() {
  const list = useRef<HTMLDivElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState({ withLabel: true, scrolls: false });

  useLayoutEffect(() => {
    const listBox = list.current;
    const filtersBox = filters.current;
    const labelBox = label.current;
    if (!listBox || !filtersBox || !labelBox) return;
    const measure = (): void => {
      const room = listBox.clientWidth;
      const tabs = filtersBox.offsetWidth;
      const withLabel = tabs + ADD_OFFSET + ADD_LABEL_CHROME + labelBox.offsetWidth <= room;
      const scrolls = !withLabel && tabs + ADD_OFFSET + ADD_ICON_ONLY > room;
      setFit((current) =>
        current.withLabel === withLabel && current.scrolls === scrolls
          ? current
          : { withLabel, scrolls },
      );
    };
    // The room (the window), the filters' natural width (a request's badge, the language)
    // and the label's (the language).
    const observer = new ResizeObserver(measure);
    for (const box of [listBox, filtersBox, labelBox]) observer.observe(box);
    measure();
    return () => {
      observer.disconnect();
    };
  }, []);

  return { list, filters, label, ...fit };
}

/**
 * Friends, by tabs.
 *
 * The tabs live in the header, next to the title, and "Add friend" goes apart and with
 * the accent: it's the screen's only action, the rest are filters.
 */
export function Messages() {
  const { t } = useTranslation('people');
  const relationships = useGatewayStore(selectRelationships);

  const incoming = relationships.filter((item) => item.type === 'pending_incoming');
  const outgoing = relationships.filter((item) => item.type === 'pending_outgoing');
  const friends = relationships.filter((item) => item.type === 'friend');
  const blocked = relationships.filter((item) => item.type === 'blocked');

  // If someone's waiting for an answer, it opens there: that's what needs attention.
  const [tab, setTab] = useState(incoming.length > 0 ? 'requests' : 'friends');
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const { open: openMenu, menu } = useUserMenu({ onViewProfile: setProfile });
  const header = useHeaderFit();
  const addFriend = t('friends.tabs.addFriend');

  return (
    <UserMenuContext value={openMenu}>
      <Tabs value={tab} onValueChange={setTab} className="flex min-w-0 flex-1">
        <Pane
          title={t('friends.title')}
          icon={Users}
          toolbar={
            <TabsList
              ref={header.list}
              aria-label={t('friends.tabs.whatToShow')}
              className="min-w-0 flex-1"
            >
              {/* The filters scroll sideways only if, even with "Add friend" as an icon,
                  they don't fit, faded at the edge: there's more. */}
              <div
                className={cn(
                  'min-w-0 overflow-x-auto [scrollbar-width:none]',
                  header.scrolls &&
                    '[mask-image:linear-gradient(to_right,black_calc(100%-24px),transparent)]',
                )}
              >
                <div ref={header.filters} className="flex w-max items-center gap-1">
                  <TabsTrigger value="friends">{t('friends.tabs.everyone')}</TabsTrigger>
                  <TabsTrigger value="requests">
                    {t('friends.tabs.requests')}
                    {incoming.length > 0 ? <CountBadge count={incoming.length} /> : null}
                  </TabsTrigger>
                  <TabsTrigger value="group">{t('friends.tabs.newGroup')}</TabsTrigger>
                  <TabsTrigger value="blocked">{t('friends.tabs.blocked')}</TabsTrigger>
                </div>
              </div>
              <Tooltip label={addFriend} side="bottom" hidden={header.withLabel}>
                <TabsTrigger
                  value="add"
                  aria-label={header.withLabel ? undefined : addFriend}
                  className={cn(
                    'relative ml-1 shrink-0 bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text data-[state=active]:bg-transparent data-[state=active]:text-accent-text',
                    !header.withLabel && 'w-8 justify-center px-0',
                  )}
                >
                  <UserRoundPlus aria-hidden="true" />
                  <span
                    ref={header.label}
                    className={cn(!header.withLabel && 'pointer-events-none invisible absolute')}
                  >
                    {addFriend}
                  </span>
                </TabsTrigger>
              </Tooltip>
            </TabsList>
          }
        >
          <TabsContent value="friends">
            {friends.length === 0 ? (
              <EmptyState title={t('friends.empty.title')} icon={Users}>
                <p className="max-w-sm text-base text-secondary">{t('friends.empty.text')}</p>
                <Button
                  className="mt-2"
                  onClick={() => {
                    setTab('add');
                  }}
                >
                  <UserRoundPlus aria-hidden="true" />
                  {t('friends.tabs.addFriend')}
                </Button>
              </EmptyState>
            ) : (
              <>
                <SectionLabel count={friends.length}>{t('friends.allFriends')}</SectionLabel>
                <ul className="flex flex-col gap-0.5">
                  {friends.map((relationship) => (
                    <Friend
                      key={relationship.user.id}
                      relationship={relationship}
                      onViewProfile={setProfile}
                    />
                  ))}
                </ul>
              </>
            )}
          </TabsContent>

          <TabsContent value="requests">
            {incoming.length === 0 && outgoing.length === 0 ? (
              <EmptyState title={t('friends.requests.emptyTitle')} icon={Inbox}>
                <p className="max-w-sm text-base text-secondary">
                  {t('friends.requests.emptyText')}
                </p>
              </EmptyState>
            ) : (
              <div className="flex flex-col gap-8">
                {incoming.length > 0 ? (
                  <section>
                    <SectionLabel count={incoming.length}>
                      {t('friends.requests.incoming')}
                    </SectionLabel>
                    <ul className="flex flex-col gap-0.5">
                      {incoming.map((relationship) => (
                        <IncomingRequest key={relationship.user.id} relationship={relationship} />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {outgoing.length > 0 ? (
                  <section>
                    <SectionLabel count={outgoing.length}>
                      {t('friends.requests.outgoing')}
                    </SectionLabel>
                    <ul className="flex flex-col gap-0.5">
                      {outgoing.map((relationship) => (
                        <PersonRow key={relationship.user.id} relationship={relationship}>
                          <span className="flex items-center gap-1.5 text-sm text-muted">
                            <Clock aria-hidden="true" className="size-3.5" />
                            {t('friends.requests.pending')}
                          </span>
                        </PersonRow>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </div>
            )}
          </TabsContent>

          <TabsContent value="group">
            {friends.length === 0 ? (
              <EmptyState title={t('friends.groupWithoutFriends.title')} icon={Users}>
                <p className="max-w-sm text-base text-secondary">
                  {t('friends.groupWithoutFriends.text')}
                </p>
              </EmptyState>
            ) : (
              <NewGroup friends={friends} />
            )}
          </TabsContent>

          <TabsContent value="blocked">
            {blocked.length === 0 ? (
              <EmptyState title={t('friends.blocked.emptyTitle')} icon={Ban}>
                <p className="max-w-sm text-base text-secondary">
                  {t('friends.blocked.emptyText')}
                </p>
              </EmptyState>
            ) : (
              <>
                <SectionLabel count={blocked.length}>{t('friends.tabs.blocked')}</SectionLabel>
                <ul className="flex flex-col gap-0.5">
                  {blocked.map((relationship) => (
                    <BlockedUser key={relationship.user.id} relationship={relationship} />
                  ))}
                </ul>
              </>
            )}
          </TabsContent>

          <TabsContent value="add">
            <AddFriend />
          </TabsContent>
        </Pane>

        {/* What your friends are doing now, on the right (hidden when narrow). */}
        <ActiveNow
          onViewProfile={setProfile}
          onMenu={openMenu}
          onAddFriend={() => {
            setTab('add');
          }}
        />

        <ProfileDialog
          user={profile}
          onClose={() => {
            setProfile(null);
          }}
        />
        {menu}
      </Tabs>
    </UserMenuContext>
  );
}
