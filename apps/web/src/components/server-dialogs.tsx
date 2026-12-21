import { useGatewayStore } from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';
import { Button, Dialog, DialogContent, TextField, cn } from '@klang/ui';
import type { Icon } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { Hash, Volume2 } from 'lucide-react';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useCreateChannel } from '../lib/servers.js';

/** A native dropdown that looks like the fields: the keyboard already knows how to use it. */
export function NativeSelect({
  label,
  value,
  onChange,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly children: ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-secondary">{label}</span>
      <select
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="h-10 rounded-ui bg-surface-ground px-3 text-lg text-primary outline-none ring-1 ring-inset ring-line focus-visible:ring-2 focus-visible:ring-accent-hover sm:text-base"
      >
        {children}
      </select>
    </label>
  );
}

/** Create a channel or a category. */
export function CreateChannelDialog({
  server,
  open,
  onOpenChange,
  isCategory = false,
  parentId = null,
}: {
  readonly server: Server;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly isCategory?: boolean;
  readonly parentId?: string | null;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const create = useCreateChannel(server.id);
  const navigate = useNavigate();
  const [type, setType] = useState<'text' | 'voice'>('text');
  const [name, setName] = useState('');
  const [parent, setParent] = useState<string>(parentId ?? '');

  const categories = server.channels.filter((c) => c.type === 'category');

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    create.mutate(
      {
        type: isCategory ? 'category' : type,
        name: name.trim(),
        ...(isCategory || parent === '' ? {} : { parentId: parent }),
      },
      {
        onSuccess: (created) => {
          onOpenChange(false);
          setName('');
          // Painted right away: the gateway's rebuilt view arrives behind and confirms it.
          if (created) useGatewayStore.getState().onChannelAdded(created);
          if (created?.type === 'text') {
            void navigate({
              to: '/servers/$guildId/$channelId',
              params: { guildId: server.id, channelId: created.id },
            });
          }
        },
      },
    );
  };

  const option = (value: 'text' | 'voice', title: string, text: string, Icon: Icon) => (
    <label
      className={cn(
        'relative flex cursor-pointer items-center gap-3 rounded-card px-3 py-2.5 ring-1 ring-inset transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
        type === value ? 'bg-surface-selected ring-accent' : 'ring-line hover:bg-surface-raised',
      )}
    >
      <input
        type="radio"
        name="type"
        className="sr-only"
        checked={type === value}
        onChange={() => {
          setType(value);
        }}
      />
      <Icon aria-hidden="true" className="size-5 text-secondary" />
      <span className="flex-1 leading-tight">
        <span className="block text-base font-medium">{title}</span>
        <span className="block pt-0.5 text-sm text-muted">{text}</span>
      </span>
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={isCategory ? t('createChannel.categoryTitle') : t('createChannel.channelTitle')}
        size="sm"
      >
        <form onSubmit={submit} className="flex flex-col gap-5">
          {isCategory ? null : (
            <fieldset className="flex flex-col gap-2">
              <legend className="pb-1.5 text-sm font-medium text-secondary">
                {t('createChannel.type')}
              </legend>
              {option('text', t('createChannel.text'), t('createChannel.textDetail'), Hash)}
              {option('voice', t('createChannel.voice'), t('createChannel.voiceDetail'), Volume2)}
            </fieldset>
          )}

          <TextField
            label={isCategory ? t('createChannel.categoryName') : t('createChannel.channelName')}
            value={name}
            required
            maxLength={100}
            placeholder={
              isCategory ? t('createChannel.categoryExample') : t('createChannel.channelExample')
            }
            onChange={(event) => {
              setName(event.target.value);
            }}
            hint={isCategory ? undefined : t('createChannel.nameHint')}
          />

          {isCategory || categories.length === 0 ? null : (
            <NativeSelect label={t('createChannel.inCategory')} value={parent} onChange={setParent}>
              <option value="">{t('createChannel.noCategory')}</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </NativeSelect>
          )}

          {create.isError ? (
            <p role="alert" className="text-sm text-danger-text">
              {t('createChannel.error')}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" disabled={create.isPending || name.trim() === ''}>
              {create.isPending
                ? t('status.creating')
                : isCategory
                  ? t('createChannel.categoryTitle')
                  : t('createChannel.channelTitle')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
