/**
 * The tag next to a bot's name (Klang 0.0.25; docs/08, "The BOT tag"; docs/12, 1.4): this
 * account is an application's program, not a person, and it says so **everywhere** its name
 * shows (a message, the member list, the profile card and dialog, a mention, the DMs list).
 *
 * The same quiet pill as the webhook's (`WebhookLabel`): both say "this isn't a person", so
 * they look alike. No accent: it doesn't call for you (docs/08). The robot says it as well as
 * the word (shape, not only text), and the word is in sentence case like every label: no
 * spaced capitals (docs/08, "What's forbidden").
 *
 * A bot the Klang team verified (Klang 0.0.28, D.10) carries a check instead of the robot, as
 * Discord's verified apps do, and its tooltip says so. It travels as the bot's own badge
 * (`UserFlag.VERIFIED_BOT` in `user.flags`), so every copy of the bot can show it without asking.
 *
 * It reads `user.bot === true`: a copy from a gateway before 0.0.25 lacks the mark, and then
 * there's no tag until the next copy brings it (docs/03, "The BOT tag").
 */
import { UserFlag, hasUserFlag } from '@klang/shared';
import { Badge, Tooltip, cn } from '@klang/ui';
import { Bot, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function BotTag({
  className,
  tooltip = true,
  verified = false,
}: {
  readonly className?: string | undefined;
  /** Without its tooltip where the row already says it, or inside something that's a button. */
  readonly tooltip?: boolean | undefined;
  /** Verified by the Klang team (0.0.28): a check instead of the robot. */
  readonly verified?: boolean | undefined;
}) {
  const { t } = useTranslation('people');
  const tag = (
    <Badge
      data-bot-tag=""
      {...(verified ? { 'data-verified-bot': '' } : {})}
      data-still-icons
      className={cn('shrink-0 cursor-default self-center rounded-[5px]', className)}
    >
      {verified ? (
        <Check aria-hidden="true" strokeWidth={3} className="size-3" />
      ) : (
        <Bot aria-hidden="true" className="size-3" />
      )}
      {t('bot.label')}
      {/* Said, not only drawn: the check alone wouldn't reach a screen reader. */}
      {verified ? <span className="sr-only">{` · ${t('bot.verified')}`}</span> : null}
    </Badge>
  );
  if (!tooltip) return tag;
  return (
    <Tooltip label={verified ? t('bot.verifiedExplanation') : t('bot.explanation')} side="top">
      {tag}
    </Tooltip>
  );
}

/** Whether a copy of a user is a bot the Klang team verified (0.0.28). */
export function isVerifiedBot(
  user:
    { readonly bot?: boolean | undefined; readonly flags?: string | undefined } | null | undefined,
): boolean {
  return (
    user?.bot === true && user.flags !== undefined && hasUserFlag(user.flags, UserFlag.VERIFIED_BOT)
  );
}

/** The tag only if it's a bot: what every name that can be a bot's puts next to it. */
export function BotTagFor({
  user,
  className,
  tooltip,
}: {
  readonly user:
    { readonly bot?: boolean | undefined; readonly flags?: string | undefined } | null | undefined;
  readonly className?: string | undefined;
  readonly tooltip?: boolean | undefined;
}) {
  if (user?.bot !== true) return null;
  return <BotTag className={className} tooltip={tooltip} verified={isVerifiedBot(user)} />;
}
