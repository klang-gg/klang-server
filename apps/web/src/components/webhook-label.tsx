/**
 * The label next to a webhook message's name (docs/02, incoming webhooks): it says the message
 * was published by a service through a webhook, not by a person, so a webhook's name and avatar
 * never pass for someone's. Quiet and neutral: it doesn't call for you, so no accent (docs/08).
 * The hook icon says it as well as the word (shape, not only text).
 */
import { Badge, Tooltip, cn } from '@klang/ui';
import { Webhook } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function WebhookLabel({ className }: { readonly className?: string }) {
  const { t } = useTranslation('chat');
  return (
    <Tooltip label={t('webhook.explanation')} side="top">
      <Badge
        data-webhook-label=""
        data-still-icons
        className={cn('shrink-0 cursor-default self-center rounded-[5px]', className)}
      >
        <Webhook aria-hidden="true" className="size-3" />
        {t('webhook.label')}
      </Badge>
    </Tooltip>
  );
}
