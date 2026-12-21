/**
 * A role panel inside its message (docs/08, role panels): a card with its title, its
 * description and one button per role. Clicking one gives you that role or takes it away.
 *
 * The one you already have is marked as yours (the dissolved accent and a check, like your
 * reaction) and it comes from your roles (`server.me.roleIds`), not from a counter: there
 * are no counters. What the panel can no longer give shows dimmed, with the padlock, and
 * clicking it says why; the API decides, and it checks everything again on every click.
 *
 * While the API answers, the button already looks as it will end up (in "one" mode, the
 * others too): the response brings your roles, and if it fails it goes back to how it was
 * with a toast.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { isPending } from '@klang/client/messages';
import {
  ErrorCode,
  grantsDangerousPermissions,
  unavailableOptionReasonSchema,
  type GuildRole,
  type Message,
  type UnavailableOptionReason,
  type RolePanel,
} from '@klang/shared';
import { Tooltip, showToast, cn } from '@klang/ui';
import { Check, Lock } from '@klang/ui/icons';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { serverModerationCeiling, usePressRolePanel } from '../lib/role-panels.js';
import { hex } from '../lib/servers.js';

import { PollAnswerEmoji } from './poll-answer-emoji.js';

/** A button already resolved: its text, whether you have it and whether the panel can give it. */
export interface RolePanelButton {
  readonly roleId: string;
  readonly label: string;
  readonly emoji: string | null;
  /** The role's color (0, no color). */
  readonly color: number;
  readonly hasRole: boolean;
  readonly available: boolean;
  /** Why it's not available, if known (the API says so, or it's seen here). */
  readonly reason: UnavailableOptionReason | null;
}

/**
 * The `rolePanel.reasons` i18n key for each reason. The reasons are the API's
 * (`details.reason`), so they're mapped explicitly.
 */
const REASON_KEY = {
  role_deleted: 'roleDeleted',
  everyone: 'everyone',
  dangerous: 'dangerous',
  above_moderation: 'aboveModeration',
  no_manager: 'noOwner',
  manager_lacks_permission: 'noPermission',
  above_manager: 'aboveYou',
} as const satisfies Record<UnavailableOptionReason, string>;

/** No life of its own: the message and the Settings preview use it, and they look the same. */
export function RolePanelCard({
  title,
  description,
  mode,
  buttons,
  onPress,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly mode: RolePanel['mode'];
  readonly buttons: readonly RolePanelButton[];
  /** Without it (the preview), the buttons do nothing. */
  readonly onPress?: ((button: RolePanelButton) => void) | undefined;
}) {
  const { t } = useTranslation('chat');
  const id = useId();
  const reasonText = (reason: UnavailableOptionReason | null): string =>
    reason === null ? t('rolePanel.noLongerCan') : t(`rolePanel.reasons.${REASON_KEY[reason]}`);
  const renderButton = (button: RolePanelButton) => (
    <button
      type="button"
      aria-pressed={button.hasRole}
      // Dimmed but focusable and clickable: clicking it says why it does nothing.
      aria-disabled={!button.available || onPress === undefined}
      aria-describedby={button.available ? undefined : `${id}-unavailable`}
      data-role-option={button.label}
      onClick={() => {
        onPress?.(button);
      }}
      className={cn(
        'flex min-h-9 max-w-full items-center gap-2 rounded-ui px-3 py-1.5 text-left text-base font-medium pointer-coarse:min-h-11',
        'ring-1 ring-inset outline-none transition-[background-color,box-shadow,color,transform] duration-150 ease-out',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
        !button.available
          ? 'cursor-not-allowed bg-surface-base text-muted opacity-60 ring-line'
          : button.hasRole
            ? 'bg-accent-soft text-accent-text ring-accent/60 active:scale-[0.97]'
            : 'bg-surface-base text-secondary ring-line hover:bg-surface-hover hover:text-primary hover:ring-line-strong/60 active:scale-[0.97]',
        onPress === undefined && 'cursor-default active:scale-100',
      )}
    >
      {button.emoji !== null ? (
        <PollAnswerEmoji emoji={button.emoji} />
      ) : button.color !== 0 ? (
        <span
          aria-hidden="true"
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: hex(button.color) }}
        />
      ) : null}
      <span className="min-w-0 break-words">{button.label}</span>
      {/* They say how the button is, they're not an action: still (docs/08). */}
      {button.hasRole || !button.available ? (
        <span data-still-icons className="contents">
          {button.available ? (
            <Check aria-hidden="true" className="size-4 shrink-0" strokeWidth={2.5} />
          ) : (
            <Lock aria-hidden="true" className="size-3.5 shrink-0" />
          )}
        </span>
      ) : null}
    </button>
  );

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-role-panel={title}
      className="mt-1 w-full max-w-[440px] rounded-card bg-surface-raised p-3 shadow-raised sm:p-4"
    >
      <h3
        id={`${id}-title`}
        className="text-balance break-words text-lg font-semibold text-primary"
      >
        {title}
      </h3>
      {description === null ? null : (
        <div className="whitespace-pre-wrap break-words pt-1 text-base text-secondary">
          {description}
        </div>
      )}
      <p id={`${id}-mode`} className="pt-1 text-sm text-muted">
        {mode === 'single' ? t('rolePanel.chooseOne') : t('rolePanel.chooseMany')}
      </p>

      <ul
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-mode`}
        className="flex flex-wrap gap-1.5 pt-3"
      >
        {buttons.map((button) => (
          <li key={button.roleId}>
            {button.available ? (
              renderButton(button)
            ) : (
              // The reason, in its tooltip: the same as the toast says when clicking it.
              <Tooltip label={reasonText(button.reason)} side="top">
                {renderButton(button)}
              </Tooltip>
            )}
          </li>
        ))}
      </ul>
      {buttons.some((button) => !button.available) ? (
        <p id={`${id}-unavailable`} className="pt-2 text-sm text-muted">
          {t('rolePanel.someCannot')}
        </p>
      ) : null}
    </section>
  );
}

/** A panel's buttons, with what's in the server now and the viewer's roles. */
export function rolePanelButtons(
  panel: RolePanel,
  roles: readonly GuildRole[],
  myRoles: readonly string[],
  deletedRoleText: string,
): RolePanelButton[] {
  const ceiling = serverModerationCeiling(roles);
  return panel.options.map((option): RolePanelButton => {
    const role = roles.find((r) => r.id === option.roleId);
    // What the API said when reading it, and what's already known here without asking: the
    // role has been deleted, it's been given something dangerous or it has moved above the
    // moderating ones (the server view arrives at once).
    const reason: UnavailableOptionReason | null =
      role === undefined
        ? 'role_deleted'
        : role.isEveryone
          ? 'everyone'
          : grantsDangerousPermissions(BigInt(role.permissions))
            ? 'dangerous'
            : role.position >= ceiling
              ? 'above_moderation'
              : option.available
                ? null
                : (option.reason ?? null);
    return {
      roleId: option.roleId,
      label: option.label ?? role?.name ?? deletedRoleText,
      emoji: option.emoji,
      color: role?.color ?? 0,
      hasRole: myRoles.includes(option.roleId),
      available: option.available && reason === null,
      reason,
    };
  });
}

/** The reason of the `4041` (`details.reason`), if it’s a known one. */
function reasonFromDetails(details: unknown): UnavailableOptionReason | null {
  const parsed = unavailableOptionReasonSchema.safeParse(
    (details as { reason?: unknown } | null)?.reason,
  );
  return parsed.success ? parsed.data : null;
}

const NO_ROLES: readonly GuildRole[] = [];
const NONE: readonly string[] = [];

export function MessageRolePanel({
  message,
  panel,
  description,
}: {
  readonly message: Message;
  readonly panel: RolePanel;
  readonly description: ReactNode;
}) {
  const { t } = useTranslation('chat');
  // Only this server's: a new message somewhere else doesn't repaint the panel.
  const roles = useGatewayStore(
    (state) => state.servers.find((s) => s.id === message.guildId)?.roles ?? NO_ROLES,
  );
  const myRoles = useGatewayStore(
    (state) => state.servers.find((s) => s.id === message.guildId)?.me.roleIds ?? NONE,
  );
  const press = usePressRolePanel(message.guildId, message.channelId, message.id);
  /** The ones the API said it can no longer give, even if it could when read, with their reason. */
  const [unavailable, setUnavailable] = useState<
    ReadonlyMap<string, UnavailableOptionReason | null>
  >(() => new Map());

  const base = rolePanelButtons(panel, roles, myRoles, t('rolePanel.deletedRole')).map(
    (button): RolePanelButton =>
      unavailable.has(button.roleId)
        ? {
            ...button,
            available: false,
            reason: unavailable.get(button.roleId) ?? button.reason,
          }
        : button,
  );

  // While it answers, as it will end up: the clicked one stays as wanted when clicking and,
  // in "one" mode, if it was added, the others turn off. What's wanted is fixed on click and
  // not computed over what's there now: the `GUILD_MEMBER_UPDATE` usually arrives before the
  // response, and flipping again what had already changed made the button flicker.
  const pressed = press.isPending ? press.variables : undefined;
  const buttons =
    pressed === undefined
      ? base
      : base.map((button): RolePanelButton => {
          if (button.roleId === pressed.roleId) return { ...button, hasRole: pressed.wants };
          if (panel.mode === 'single' && pressed.wants && button.available) {
            return { ...button, hasRole: false };
          }
          return button;
        });

  const reasonText = (reason: UnavailableOptionReason | null): string =>
    reason === null ? t('rolePanel.noLongerCan') : t(`rolePanel.reasons.${REASON_KEY[reason]}`);

  const onPress = (button: RolePanelButton): void => {
    if (!button.available) {
      showToast(reasonText(button.reason), { kind: 'error' });
      return;
    }
    if (press.isPending) return;
    press.mutate(
      { roleId: button.roleId, wants: !button.hasRole },
      {
        onError: (error) => {
          if (
            error instanceof ApiRequestError &&
            error.code === ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE
          ) {
            const reason = reasonFromDetails(error.details);
            setUnavailable((before) => new Map([...before, [button.roleId, reason]]));
            showToast(reasonText(reason), { kind: 'error' });
            return;
          }
          showToast(error instanceof ApiRequestError ? error.message : t('rolePanel.failed'), {
            kind: 'error',
          });
        },
      },
    );
  };

  return (
    <RolePanelCard
      title={panel.title}
      description={description}
      mode={panel.mode}
      buttons={buttons}
      // Just published (unconfirmed) it looks as it will, but it can't be clicked yet.
      onPress={isPending(message) ? undefined : onPress}
    />
  );
}
