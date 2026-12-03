/**
 * The permissions a bot asks for, as ticks (Klang 0.0.25; docs/07, points 1 and 2): the portal's
 * link generator and the install screen use the same list, in the role editor's words, grouped
 * like it (general, text and voice). A tick is marked with light, not with the accent (docs/08):
 * twenty violet ticks would say nothing. A real checkbox underneath, so the keyboard and the
 * screen reader understand it as it is.
 */
import { cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BotPermissionGroup, BotPermissionOption } from '../lib/bots.js';

/** One tick with its name and, below, what it lets the bot do. */
function PermissionTick({
  option,
  checked,
  disabled,
  note,
  onChange,
}: {
  readonly option: BotPermissionOption;
  readonly checked: boolean;
  readonly disabled: boolean;
  /** Why it can't be ticked, said below the explanation. */
  readonly note: string | null;
  readonly onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation(['serverSettings', 'developers']);
  const name =
    option.key === 'stream'
      ? t('developers:permissions.stream.name')
      : t(`permissions.${option.key}.name` as const);
  const explanation =
    option.key === 'stream'
      ? t('developers:permissions.stream.explanation')
      : t(`permissions.${option.key}.explanation` as const);

  return (
    <label
      data-permission={option.key}
      className={cn(
        'group/tick flex items-start gap-3 rounded-ui px-3 py-2.5 transition-colors duration-150 ease-out',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-surface-hover',
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        data-still-icons
        className={cn(
          'mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-[5px] ring-1 ring-inset transition-[background-color,box-shadow] duration-150 ease-out',
          'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-hover',
          checked
            ? 'bg-surface-selected text-primary ring-line-strong'
            : 'bg-surface-ground ring-line group-hover/tick:ring-line-strong',
        )}
      >
        {checked ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-base font-medium">
          {option.key === 'administrator' ? (
            <Shield aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          ) : null}
          {name}
        </span>
        <span className="block text-sm text-muted text-pretty">{explanation}</span>
        {note === null ? null : <span className="block text-sm text-secondary">{note}</span>}
      </span>
    </label>
  );
}

/**
 * The groups, each with its quiet label. `isDisabled` and `noteFor` say which can't be ticked
 * and why (on the install screen, what the installer doesn't have in that server).
 */
export function BotPermissionTicks({
  groups,
  value,
  onChange,
  isDisabled = () => false,
  noteFor = () => null,
  columns = false,
}: {
  readonly groups: readonly BotPermissionGroup[];
  readonly value: bigint;
  readonly onChange: (value: bigint) => void;
  readonly isDisabled?: (option: BotPermissionOption) => boolean;
  readonly noteFor?: (option: BotPermissionOption) => string | null;
  /** In two columns from 640 px (the portal; the install screen is narrow). */
  readonly columns?: boolean;
}) {
  const { t } = useTranslation('serverSettings');
  return (
    <div className="flex flex-col gap-4">
      {groups.map((group) => (
        <fieldset key={group.title} className="flex flex-col">
          <legend className="px-3 pb-1 text-xs font-medium text-muted">
            {t(`permissions.groups.${group.title}` as const)}
          </legend>
          <div className={cn('grid gap-0.5', columns && 'sm:grid-cols-2')}>
            {group.options.map((option) => {
              const disabled = isDisabled(option);
              return (
                <PermissionTick
                  key={option.key}
                  option={option}
                  checked={!disabled && (value & option.bit) !== 0n}
                  disabled={disabled}
                  note={noteFor(option)}
                  onChange={(on) => {
                    onChange(on ? value | option.bit : value & ~option.bit);
                  }}
                />
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
