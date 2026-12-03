/**
 * The server menu's "Privacy" (Klang 0.0.28, R3): "Allow direct messages from server members",
 * yours in this server. In the rail's menu and in the name's dropdown, next to the notifications.
 */
import { MenuCheckboxItem, MenuSub, MenuSubContent, MenuSubTrigger } from '@klang/ui';
import { Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { setAllowDms, useAllowsDms } from '../lib/guild-privacy.js';

export function GuildPrivacyOptions({ guildId }: { readonly guildId: string }) {
  const { t } = useTranslation('menus');
  const allows = useAllowsDms(guildId);
  return (
    <MenuSub>
      <MenuSubTrigger>
        <Shield aria-hidden="true" />
        {t('privacy.title')}
      </MenuSubTrigger>
      <MenuSubContent className="w-72">
        <MenuCheckboxItem
          checked={allows}
          onCheckedChange={(checked) => {
            setAllowDms(guildId, checked);
          }}
        >
          <span className="min-w-0 flex-1">{t('privacy.allowDms')}</span>
        </MenuCheckboxItem>
      </MenuSubContent>
    </MenuSub>
  );
}
