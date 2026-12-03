import { Avatar, Badge, LiveBadge, cn } from '@klang/ui';
import { Check, Mic, PhoneOff } from '@klang/ui/icons';
import { Headphones, MonitorUp, Volume2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useSellsPlans } from '../lib/instance.js';

/**
 * The right-hand panel of the sign-in screens (welcome, sign in, create the account): little
 * pieces of the app, like the landing's pieces, with a headline and a line that tell
 * something about Klang. They advance by themselves every few seconds, starting with the
 * screen's own, and each one moves inside: messages arrive, the green ring goes from whoever
 * is speaking to whoever is speaking, the shared screen plays.
 *
 * It's the first thing someone who doesn't know us sees, so it behaves like the landing: the
 * measured exception to motion you don't trigger yourself (docs/08, sign-in screens). With
 * the mouse over it, it doesn't advance; with "reduce motion", it neither
 * advances nor moves.
 *
 * The mock-ups are decorative (`aria-hidden`): what they say is in the headline and the line.
 * Only on wide screens; on mobile, the form takes everything.
 */
// The values are slide keys, also used in the i18n keys under `illustration`.
export type AuthIllustrationSlide = 'invite' | 'voice' | 'free';

const ORDER = ['invite', 'messages', 'voice', 'screen', 'free'] as const;
type Slide = (typeof ORDER)[number];
/**
 * Where no plans are sold (a self-hosted install, docs/14), the free plan's slide isn't shown: it
 * talks about paying for more.
 */
const WITHOUT_PLANS = ORDER.filter((slide) => slide !== 'free');

const INTERVAL_MS = 6500;

const reducedMotion = (): boolean =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function AuthIllustration({
  initialSlide: which,
}: {
  readonly initialSlide: AuthIllustrationSlide;
}) {
  const { t } = useTranslation('auth');
  const order: readonly Slide[] = useSellsPlans() ? ORDER : WITHOUT_PLANS;
  const [chosen, setCurrent] = useState<Slide>(which);
  // Derived, not an effect: if the instance turns out to sell nothing, the plan's slide is skipped.
  const current = order.includes(chosen) ? chosen : 'invite';
  const [hovered, setHovered] = useState(false);

  // Advancing to the next one is a real timer, with its cleanup; it restarts when the slide
  // changes, so jumping with the dots doesn't make it advance right away.
  useEffect(() => {
    if (hovered || reducedMotion()) return;
    const id = window.setTimeout(() => {
      setCurrent(order[(order.indexOf(current) + 1) % order.length] ?? 'invite');
    }, INTERVAL_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [current, hovered, order]);

  return (
    <div
      className="flex h-full flex-col justify-center gap-10 rounded-[28px] bg-surface-base px-12 py-14 shadow-panel ring-1 ring-inset ring-line"
      onPointerEnter={() => {
        setHovered(true);
      }}
      onPointerLeave={() => {
        setHovered(false);
      }}
    >
      <div
        aria-hidden="true"
        className="relative flex min-h-[380px] items-center justify-center overflow-hidden rounded-[22px] bg-surface-ground p-8 [mask-image:linear-gradient(to_bottom,black_82%,transparent)]"
      >
        {/* A glow of the accent behind the mock-up, like in the landing's pieces. */}
        <span className="absolute left-1/2 top-1/2 h-64 w-96 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent opacity-[0.16] blur-[80px]" />
        <div key={current} className="auth-slide relative">
          {current === 'invite' ? (
            <InviteSlide />
          ) : current === 'messages' ? (
            <MessagesSlide />
          ) : current === 'voice' ? (
            <VoiceSlide />
          ) : current === 'screen' ? (
            <ScreenShareSlide />
          ) : (
            <FreeSlide />
          )}
        </div>
      </div>
      <div key={current} className="auth-slide flex min-h-[112px] max-w-md flex-col gap-2">
        <h2 className="text-2xl font-semibold text-balance">
          {t(`illustration.${current}.title`)}
        </h2>
        <p className="text-lg text-secondary text-pretty">{t(`illustration.${current}.text`)}</p>
      </div>
      <div className="flex gap-2">
        {order.map((s) => (
          <button
            key={s}
            type="button"
            aria-label={t(`illustration.${s}.title`)}
            aria-current={s === current ? 'true' : undefined}
            onClick={() => {
              setCurrent(s);
            }}
            className={cn(
              'h-1.5 rounded-full transition-[width,background-color] duration-200 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
              s === current ? 'w-6 bg-accent' : 'w-1.5 bg-line-strong hover:bg-muted',
            )}
          />
        ))}
      </div>
    </div>
  );
}

/** A message with an invite inside, as it arrives in a direct message. */
function InviteSlide() {
  const { t } = useTranslation('auth');
  return (
    <div className="flex w-[360px] flex-col gap-3 rounded-panel bg-surface-base p-4 shadow-raised ring-1 ring-line">
      <div className="auth-appear flex gap-3">
        <span className="flex shrink-0 self-start">
          <Avatar name="Ana" size="lg" status="online" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="flex items-baseline gap-2">
            <span className="text-base font-semibold">Ana</span>
            <span className="text-xs text-muted">21:54</span>
          </p>
          <p className="text-base text-primary">{t('illustration.invite.message')}</p>
          <div className="auth-appear mt-2 flex flex-col gap-3 rounded-card bg-surface-raised p-3 shadow-raised [animation-delay:700ms]">
            <p className="text-xs font-medium text-muted">{t('illustration.invite.invited')}</p>
            <div className="flex items-center gap-3">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-card bg-accent text-base font-semibold text-white">
                {t('illustration.invite.server').slice(0, 1)}
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-base font-semibold">
                  {t('illustration.invite.server')}
                </span>
                <span className="flex items-center gap-3 text-xs text-muted">
                  <span className="flex items-center gap-1">
                    <span className="size-2 rounded-full bg-online" />
                    {t('illustration.invite.online')}
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="size-2 rounded-full bg-muted" />
                    {t('illustration.invite.members')}
                  </span>
                </span>
              </span>
            </div>
            <span className="auth-pulse flex h-9 items-center justify-center rounded-ui bg-online text-sm font-semibold text-white">
              {t('illustration.invite.join')}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Messages arriving one after another, and someone typing. */
function MessagesSlide() {
  const { t } = useTranslation('auth');
  const messages = [
    { name: 'Lucas', text: t('illustration.messages.one'), delay: '[animation-delay:0ms]' },
    { name: 'Iker', text: t('illustration.messages.two'), delay: '[animation-delay:900ms]' },
    { name: 'Ana', text: t('illustration.messages.three'), delay: '[animation-delay:1800ms]' },
  ];
  return (
    <div className="flex w-[360px] flex-col gap-4 rounded-panel bg-surface-base p-4 shadow-raised ring-1 ring-line">
      <p className="text-sm font-semibold text-secondary"># general</p>
      {messages.map((m) => (
        <div key={m.name} className={cn('auth-appear flex gap-3', m.delay)}>
          <span className="flex shrink-0 self-start">
            <Avatar name={m.name} size="md" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="text-sm font-semibold">{m.name}</span>
            <span className="text-base text-primary">{m.text}</span>
          </span>
        </div>
      ))}
      <p className="auth-appear flex items-center gap-2 text-xs text-muted [animation-delay:2600ms]">
        <span className="flex gap-0.5">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className={cn(
                'auth-dot size-1.5 rounded-full bg-muted',
                i === 1 && '[animation-delay:150ms]',
                i === 2 && '[animation-delay:300ms]',
              )}
            />
          ))}
        </span>
        {t('illustration.messages.typing')}
      </p>
    </div>
  );
}

const IN_VOICE = ['Ana', 'Lucas', 'Iker', 'Marta'];
const TURN_DELAYS = [
  '[animation-delay:0ms]',
  '[animation-delay:1500ms]',
  '[animation-delay:3000ms]',
  '[animation-delay:4500ms]',
];

/** A voice channel in which the green ring (voice.tsx) goes from whoever speaks to whoever speaks. */
function VoiceSlide() {
  const { t } = useTranslation('auth');
  return (
    <div className="flex w-[340px] flex-col gap-1 rounded-panel bg-surface-base p-3 shadow-raised ring-1 ring-line">
      <p className="flex h-9 items-center gap-2 px-2 text-base font-semibold">
        <Volume2 aria-hidden="true" className="size-4 text-muted" />
        {t('illustration.voice.channel')}
      </p>
      {IN_VOICE.map((name, i) => (
        <span key={name} className="flex h-11 items-center gap-3 rounded-ui px-2">
          <span className="relative flex">
            <span
              className={cn(
                'ring-in-turns absolute -inset-[3px] rounded-full ring-2 ring-online',
                TURN_DELAYS[i],
                i === 0 && 'ring-first',
              )}
            />
            <Avatar name={name} size="md" className="relative" />
          </span>
          <span className="text-base text-secondary">{name}</span>
        </span>
      ))}
      <div className="mt-2 flex items-center justify-center gap-2 border-t border-line pt-3">
        {[Mic, Headphones, MonitorUp].map((Icon, i) => (
          <span
            key={i}
            className="flex size-9 items-center justify-center rounded-full bg-surface-raised text-secondary"
          >
            <Icon aria-hidden="true" className="size-4" />
          </span>
        ))}
        <span className="flex size-9 items-center justify-center rounded-full bg-danger text-white">
          <PhoneOff aria-hidden="true" className="size-4" />
        </span>
      </div>
    </div>
  );
}

const BAR_DELAYS = [
  '[animation-delay:0ms]',
  '[animation-delay:120ms]',
  '[animation-delay:240ms]',
  '[animation-delay:360ms]',
  '[animation-delay:480ms]',
  '[animation-delay:200ms]',
  '[animation-delay:80ms]',
];

/** A live shared screen, with its sound moving. */
function ScreenShareSlide() {
  const { t } = useTranslation('auth');
  return (
    <div className="flex w-[380px] flex-col gap-3 rounded-panel bg-surface-base p-3 shadow-raised ring-1 ring-line">
      <div className="relative aspect-video overflow-hidden rounded-card bg-[linear-gradient(160deg,#2a1f5c,#120f2b_55%,#0b1a24)]">
        {/* The game, made up: a horizon and a sun that moves slowly. */}
        <span className="auth-sun absolute left-[18%] top-[22%] size-10 rounded-full bg-[#ffcf6b] opacity-90 blur-[1px]" />
        <span className="absolute inset-x-0 bottom-0 h-[42%] bg-[linear-gradient(to_top,#0b2a2f,#16404a)] [clip-path:polygon(0_40%,18%_10%,34%_45%,52%_5%,70%_38%,86%_14%,100%_35%,100%_100%,0_100%)]" />
        <LiveBadge tone="video" className="absolute left-2 top-2">
          {t('illustration.screen.live')}
        </LiveBadge>
        <span className="absolute bottom-2 right-2 flex h-6 items-end gap-0.5 rounded-ui bg-black/50 px-1.5 py-1">
          {BAR_DELAYS.map((delay, i) => (
            <span key={i} className={cn('auth-bar h-full w-1 rounded-full bg-white', delay)} />
          ))}
        </span>
      </div>
      <p className="flex items-center gap-2 px-1 text-sm text-secondary">
        <Avatar name="Lucas" size="xs" />
        {t('illustration.screen.who')}
      </p>
    </div>
  );
}

/** What's free, like the plan card in Settings › Subscription. */
function FreeSlide() {
  const { t } = useTranslation('auth');
  const items = (['messages', 'emojis', 'noiseSuppression', 'screen', 'stats'] as const).map(
    (key) => t(`illustration.free.list.${key}`),
  );
  const delays = [
    '[animation-delay:0ms]',
    '[animation-delay:250ms]',
    '[animation-delay:500ms]',
    '[animation-delay:750ms]',
    '[animation-delay:1000ms]',
  ];
  return (
    <div className="flex w-[340px] flex-col gap-4 rounded-panel bg-surface-base p-5 shadow-raised ring-1 ring-line">
      <p className="flex items-center gap-2">
        <span className="text-lg font-semibold">{t('illustration.free.plan')}</span>
        <Badge variant="outline">{t('illustration.free.yourPlan')}</Badge>
      </p>
      <ul className="flex flex-col gap-2.5">
        {items.map((line, i) => (
          <li
            key={line}
            className={cn('auth-appear flex items-start gap-2 text-sm text-secondary', delays[i])}
          >
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent-text" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
