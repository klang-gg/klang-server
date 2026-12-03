/**
 * Right click › Apps (Klang 0.0.26, U8; docs/08, "Clic derecho › Apps"; docs/12, 6.1): on a person,
 * the bots' user commands; on a message, their message commands. A submenu like Roles or
 * "Add reaction", with each command and its app's face. Only when there are any: in a server
 * without bots it doesn't even ask (lib/context-commands.ts). Picking one uses it on that person or
 * message, and the conversation shows its row as with a slash command.
 */
import {
  Avatar,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from '@klang/ui';
import { Blocks } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  useContextCommands,
  useRunContextCommand,
  type ContextCommand,
} from '../lib/context-commands.js';
import type { CommandPlace } from '../lib/interactions.js';

export function AppsSubmenu({
  place,
  type,
  targetId,
  separator = 'before',
}: {
  readonly place: CommandPlace | undefined;
  /** 2: a person's (user commands); 3: a message's. */
  readonly type: 2 | 3;
  /** The person or the message it's used on (internal id). */
  readonly targetId: string;
  /** Where its hairline goes, so it sits as a group of its own in the menu. */
  readonly separator?: 'before' | 'after' | 'none';
}) {
  const { t } = useTranslation('menus');
  const commands = useContextCommands(place, type);
  const run = useRunContextCommand();
  if (place === undefined || commands.length === 0) return null;
  // With several apps, each one's name on the right, as in the picker.
  const severalApps = new Set(commands.map((item) => item.command.applicationId)).size > 1;

  const row = (item: ContextCommand) => {
    const appName = item.application?.name ?? '';
    return (
      <MenuItem
        key={item.command.id}
        onSelect={() => {
          run(place, item, targetId);
        }}
      >
        <Avatar
          name={appName || item.command.displayName}
          src={item.application?.iconUrl}
          size="xs"
        />
        <span className="min-w-0 truncate">{item.command.displayName}</span>
        {severalApps ? (
          <span className="ml-auto max-w-24 shrink-0 truncate pl-3 text-xs text-muted">
            {appName}
          </span>
        ) : null}
      </MenuItem>
    );
  };

  return (
    <>
      {separator === 'before' ? <MenuSeparator /> : null}
      <MenuSub>
        <MenuSubTrigger>
          <Blocks aria-hidden="true" />
          {t('apps.label')}
        </MenuSubTrigger>
        <MenuSubContent className="max-h-80 w-64">{commands.map(row)}</MenuSubContent>
      </MenuSub>
      {separator === 'after' ? <MenuSeparator /> : null}
    </>
  );
}
