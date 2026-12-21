/**
 * Changing a nickname (docs/02, nicknames; docs/08): yours, from the server menu or your right
 * click, and someone else's, from theirs if the hierarchy lets you.
 *
 * A small dialog: the field with its counter, a preview of how the name will look in that
 * server (with its role's colour), "Remove nickname" if they have one, and save. What the server
 * doesn't allow (AutoMod, a permission you no longer have) is said under the field, with what
 * to do.
 */
import { selectUser, useGatewayStore, useProfile } from '@klang/client/gateway-store';
import {
  NICKNAME_MAX_LENGTH,
  ErrorCode,
  nicknameLength,
  parseAutomodBlock,
  nicknameTextSchema,
  type PublicUser,
  type Server,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, Input, cn } from '@klang/ui';
import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { useNickname, useChangeNickname } from '../lib/nicknames.js';
import { roleColor, hex } from '../lib/servers.js';

/** From how many characters the counter changes tone: far from the cap it says nothing. */
const WARN_FROM = NICKNAME_MAX_LENGTH - 4;
/** How long a menu takes to close and give focus back to its button (its exit is 140 ms). */
const MENU_FOCUS_MS = 400;

export function ChangeNicknameDialog({
  server,
  user: snapshot,
  onOpenChange,
}: {
  readonly server: Server;
  /** Whose it is: you, or someone below in the hierarchy. */
  readonly user: PublicUser;
  /** It mounts open; with `false`, whoever opened it unmounts it. */
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const user = useProfile(snapshot);
  const me = useGatewayStore(selectUser);
  const isMine = user.id === me?.id;
  const current = useNickname(server.id, user.id);
  const theirRoles = useGatewayStore((state) =>
    isMine ? server.me.roleIds : (state.members[server.id]?.[user.id]?.roleIds ?? null),
  );
  const change = useChangeNickname(server.id);
  const [value, setValue] = useState(current ?? '');
  const id = useId();
  const input = useRef<HTMLInputElement>(null);

  // It's opened from a menu, and the menu gives focus back to its button once it finishes
  // closing: the field asks for it on mount (with what's there already selected, to type over
  // it) and, if by then it's been taken outside the dialog, gets it back without touching
  // what's typed.
  useEffect(() => {
    const first = requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    const later = window.setTimeout(() => {
      const dialog = input.current?.closest('[role="dialog"]');
      if (dialog && !dialog.contains(document.activeElement)) input.current?.focus();
    }, MENU_FOCUS_MS);
    return () => {
      cancelAnimationFrame(first);
      window.clearTimeout(later);
    };
  }, []);

  const trimmed = value.trim();
  const length = nicknameLength(trimmed);
  const parsed = nicknameTextSchema.safeParse(value);
  const tooLong = length > NICKNAME_MAX_LENGTH;
  const next = trimmed === '' ? null : trimmed;
  const unchanged = next === current;
  const color = theirRoles === null ? null : roleColor(server.roles, theirRoles);

  // What to say under the field: what's already invalid while typing, or what the server
  // said on save.
  const error = !parsed.success
    ? tooLong
      ? t('nickname.tooLong', { max: NICKNAME_MAX_LENGTH })
      : t('nickname.oneLine')
    : whyNot(change.error, t);

  const save = (nick: string | null): void => {
    if (nick === current) {
      onOpenChange(false);
      return;
    }
    change.mutate(
      { userId: user.id, nick },
      {
        onSuccess: () => {
          onOpenChange(false);
        },
      },
    );
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!parsed.success || change.isPending) return;
    save(next);
  };

  const title = isMine
    ? t('nickname.titleOwn')
    : t('nickname.titleOther', { name: user.displayName });

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        title={title}
        description={
          isMine
            ? t('nickname.descriptionOwn', { server: server.name, name: user.displayName })
            : t('nickname.descriptionOther', { server: server.name, name: user.displayName })
        }
        size="sm"
        footer={
          <>
            {current === null ? null : (
              <Button
                variant="ghost"
                className="mr-auto"
                disabled={change.isPending}
                onClick={() => {
                  save(null);
                }}
              >
                {t('nickname.remove')}
              </Button>
            )}
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="submit"
              form={`${id}-form`}
              disabled={!parsed.success || unchanged || change.isPending}
            >
              {change.isPending ? t('common:actions.saving') : t('common:actions.save')}
            </Button>
          </>
        }
      >
        <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor={`${id}-input`} className="text-sm font-medium text-secondary">
                {t('nickname.label')}
              </label>
              <span
                data-tabular
                aria-hidden="true"
                className={cn(
                  'text-xs',
                  tooLong
                    ? 'text-danger-text'
                    : length >= WARN_FROM
                      ? 'text-secondary'
                      : 'text-muted',
                )}
              >
                {length}/{NICKNAME_MAX_LENGTH}
              </span>
            </div>
            <Input
              id={`${id}-input`}
              ref={input}
              value={value}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              placeholder={user.displayName}
              aria-invalid={error === null ? undefined : true}
              aria-describedby={`${id}-help`}
              data-nickname-input
              onChange={(event) => {
                setValue(event.target.value);
                if (change.isError) change.reset();
              }}
            />
            {error === null ? (
              <p id={`${id}-help`} className="text-sm text-muted">
                {isMine
                  ? t('nickname.helpOwn', { name: user.displayName })
                  : t('nickname.helpOther', { name: user.displayName })}
              </p>
            ) : (
              <p id={`${id}-help`} role="alert" className="text-sm text-danger-text">
                {error}
              </p>
            )}
          </div>

          {/* How it will look in that server: the name that wins, with its role's colour, and
              who they really are below. */}
          <div
            aria-label={t('nickname.preview')}
            role="group"
            data-animates-images
            className="flex min-w-0 items-center gap-3 rounded-card bg-surface-raised px-3 py-2.5"
          >
            <Avatar
              name={user.displayName}
              src={user.avatarUrl}
              accentColor={user.accentColor}
              size="md"
            />
            <div className="min-w-0 flex-1 leading-tight">
              <p
                className="truncate text-base font-semibold text-primary"
                style={color === null ? undefined : { color: hex(color) }}
              >
                {parsed.success && next !== null ? next : user.displayName}
              </p>
              {/* With a nickname, their usual name below; without one, their username, like
                  in their profile. */}
              {next === null || !parsed.success ? (
                // Yours is covered in streamer mode (docs/00), like in your profile.
                <p
                  data-private={isMine ? 'details' : undefined}
                  data-hidden-label={isMine ? t('common:streamer.hidden') : undefined}
                  className="truncate pt-0.5 text-sm text-muted"
                >
                  {user.username}
                </p>
              ) : (
                <p className="truncate pt-0.5 text-sm text-muted">{user.displayName}</p>
              )}
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Why it couldn't be saved, in the reader's language. */
function whyNot(
  error: unknown,
  t: (key: 'nickname.locked' | 'nickname.noPermission', v?: object) => string,
): string | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.code === ErrorCode.AUTOMOD_BLOCKED) {
    // The AutoMod text for messages says "Not sent": a nickname is set, not sent.
    const block = parseAutomodBlock(error.details);
    if (block) return t('nickname.locked', { rule: block.ruleName });
  }
  if (error.code === ErrorCode.MISSING_PERMISSIONS) return t('nickname.noPermission');
  return error.message;
}
