/**
 * Server settings › Discovery (docs/00): appearing in Discovery, with the description, the
 * category and the tags, and a real-size preview of the card.
 *
 * At the top it always says whether it's listed and, if not, why (too few members, removed by
 * staff, adult channels, suspended): a switch that's on and does nothing without saying why
 * is the worst thing that can happen to whoever turns it on. The API says it, since it's the
 * one that decides (`reason`); nothing is computed here.
 */
import {
  DISCOVERY_CATEGORIES,
  DISCOVERY_DESCRIPTION_MAX_LENGTH,
  DISCOVERY_MAX_TAGS,
  getEntitlements,
  type DiscoverySettings,
  type DiscoveryCategory,
  type DiscoveryHiddenReason,
  type Server,
} from '@klang/shared';
import { Button, Switch, TextAreaField, TextField } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { CircleAlert } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useDiscoverySettings, useSaveDiscoverySettings } from '../lib/discovery.js';

import { DiscoveryCard } from './discovery.js';
import { NativeSelect } from './server-dialogs.js';

/** "synth, Retro wave" → `['synth', 'retro-wave']`, the way the API normalises it. */
function tagsOf(text: string): string[] {
  const seen = new Set<string>();
  for (const piece of text.split(',')) {
    const tag = piece.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
    if (tag !== '') seen.add(tag);
  }
  return [...seen];
}

/** The `settings.status` i18n key for each reason. */
const STATUS_KEY = {
  off: 'off',
  tooFewMembers: 'tooFewMembers',
  hiddenByStaff: 'hiddenByStaff',
  nsfw: 'nsfw',
  suspended: 'suspended',
} as const satisfies Record<DiscoveryHiddenReason, string>;

function DiscoveryStatus({ settings }: { readonly settings: DiscoverySettings }) {
  const { t } = useTranslation('discovery');
  const text =
    settings.reason === null
      ? t('settings.status.visible')
      : settings.reason === 'tooFewMembers'
        ? t('settings.status.tooFewMembers', {
            count: settings.registeredMemberCount,
            min: settings.minMembers,
          })
        : t(`settings.status.${STATUS_KEY[settings.reason]}`);
  return (
    <p
      role="status"
      data-discovery-status={settings.reason ?? 'visible'}
      className="flex items-start gap-2.5 rounded-card bg-surface-raised px-4 py-3 text-sm text-secondary shadow-raised"
    >
      {settings.reason === null ? (
        <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-online" />
      ) : (
        <span data-still-icons className="contents">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
        </span>
      )}
      <span>{text}</span>
    </p>
  );
}

function DiscoveryForm({
  server,
  settings,
}: {
  readonly server: Server;
  readonly settings: DiscoverySettings;
}) {
  const { t } = useTranslation(['discovery', 'common']);
  const save = useSaveDiscoverySettings(server.id);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [description, setDescription] = useState(settings.description ?? '');
  const [category, setCategory] = useState<DiscoveryCategory | ''>(settings.category ?? '');
  const [tags, setTags] = useState(settings.tags.join(', '));
  const [saved, setSaved] = useState(false);

  const trimmed = description.trim();
  const complete = trimmed.length >= 10 && category !== '';
  const tagList = tagsOf(tags);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setSaved(false);
    save.mutate(
      {
        enabled,
        description: trimmed === '' ? null : trimmed,
        category: category === '' ? null : category,
        tags: tagList,
      },
      {
        onSuccess: () => {
          setSaved(true);
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-4 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
        <div className="flex flex-col gap-0.5">
          <p className="text-base font-medium">{t('settings.toggle')}</p>
          <p className="text-sm text-muted">{t('settings.explanation')}</p>
        </div>
        <Switch
          label={t('settings.toggle')}
          checked={enabled}
          onCheckedChange={(value) => {
            setEnabled(value);
            setSaved(false);
          }}
        />
      </div>

      <TextAreaField
        label={t('settings.description')}
        value={description}
        maxLength={DISCOVERY_DESCRIPTION_MAX_LENGTH}
        hint={t('settings.descriptionHint', { max: DISCOVERY_DESCRIPTION_MAX_LENGTH })}
        onChange={(event) => {
          setDescription(event.target.value);
          setSaved(false);
        }}
      />

      <NativeSelect
        label={t('settings.category')}
        value={category}
        onChange={(value) => {
          setCategory(DISCOVERY_CATEGORIES.find((c) => c === value) ?? '');
          setSaved(false);
        }}
      >
        <option value="">{t('settings.chooseOne')}</option>
        {DISCOVERY_CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {t(`categories.${c}`)}
          </option>
        ))}
      </NativeSelect>

      <TextField
        label={t('settings.tags')}
        value={tags}
        maxLength={140}
        placeholder="synth, retro"
        hint={t('settings.tagsHint', { max: DISCOVERY_MAX_TAGS })}
        onChange={(event) => {
          setTags(event.target.value);
          setSaved(false);
        }}
      />

      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-secondary">{t('settings.preview')}</p>
        {/* As wide as a card in the grid, and with no button that does anything. */}
        <div className="pointer-events-none w-full max-w-[300px]" inert>
          <DiscoveryCard
            server={{
              id: server.id,
              name: server.name,
              iconUrl: server.iconUrl,
              bannerUrl: getEntitlements(server).guildBanner ? server.bannerUrl : null,
              description: trimmed,
              category: category === '' ? 'community' : category,
              tags: tagList.slice(0, DISCOVERY_MAX_TAGS),
              memberCount: settings.memberCount,
              onlineCount: 0,
              featured: settings.featured,
            }}
            joined={false}
            joining={false}
            error={null}
            signedIn={false}
            onJoin={() => undefined}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={save.isPending || (enabled && !complete)}>
          {t('common:actions.saveChanges')}
        </Button>
        {enabled && !complete ? (
          <p className="text-sm text-muted">{t('settings.requirements')}</p>
        ) : null}
        {saved ? (
          <output className="flex items-center gap-1.5 text-sm text-success">
            <Check aria-hidden="true" className="size-4" />
            {t('settings.saved')}
          </output>
        ) : null}
        {save.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {t('settings.error')}
          </p>
        ) : null}
      </div>
    </form>
  );
}

export function ServerDiscoverySettings({ server }: { readonly server: Server }) {
  const { t } = useTranslation(['discovery', 'serverSettings']);
  const settings = useDiscoverySettings(server.id, true);

  return (
    <div className="flex flex-col">
      <h3 className="pb-6 text-2xl font-semibold">{t('settings.section')}</h3>
      {settings.isPending ? (
        <p className="text-sm text-muted">{t('serverSettings:status.loading')}</p>
      ) : settings.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {t('error.text')}
        </p>
      ) : (
        <div className="flex max-w-lg flex-col gap-6">
          <DiscoveryStatus settings={settings.data} />
          <DiscoveryForm server={server} settings={settings.data} />
        </div>
      )}
    </div>
  );
}
