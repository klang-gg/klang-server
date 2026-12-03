/**
 * The bar at the very top (docs/07, the top bar and the inbox; like Discord's since its
 * redesign): the same on the desktop and on the web. On the left, the logo, and no title in
 * the centre (the channel's header already says where you are). On the right, inside the app,
 * the inbox and, on the desktop with a new version downloaded, "Update".
 *
 * On the desktop it's also the window's title bar: a strip with the frame's background by
 * which the window is dragged (double click maximises). The minimise, maximise and close
 * buttons aren't ours: the system draws them on top, on the right on Windows and Linux, and
 * the macOS traffic lights on the left. Here we only leave room for them and pass them the
 * theme's colours, so they don't clash.
 *
 * In the browser it only exists inside the app, and from tablet width up: on a phone there's
 * no bar, and the inbox opens from the header of the conversation list.
 */
import { platform } from '@klang/shared';
import { Logo, Tooltip, cn } from '@klang/ui';
import { Download } from '@klang/ui/icons';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { installUpdate, useAppUpdate } from '../lib/desktop.js';
import { useInboxInBar } from '../lib/inbox.js';

import { InboxButton } from './inbox.js';

const desktop = platform.desktop();

/**
 * What the system buttons take up (3 × 46 px on Windows; the traffic lights, about 72) and
 * some air, so the inbox's counter doesn't touch them. Elsewhere the bar keeps the frame's
 * 8 px gutter: the logo lines up with your card's left edge and the inbox with the panel's
 * right edge.
 */
const CONTROLS_GAP = { right: 'pr-[152px] pl-2', left: 'pl-[80px] pr-2' } as const;

/** The height of the bar in the browser: the desktop's, so both read the same. */
const WEB_HEIGHT = 32;

export function TitleBar({ app = false }: { readonly app?: boolean }) {
  // The system buttons follow the theme: the page's colours are read when `data-theme` or a
  // theme's variables change (lib/appearance.ts puts them in the `style` of <html>) and
  // passed to the window. At most once per frame: in the theme editor, dragging a colour
  // changes the `style` many times in a row.
  useEffect(() => {
    if (!desktop) return;
    let frame = 0;
    let last = '';
    const paint = (): void => {
      frame = 0;
      const style = getComputedStyle(document.documentElement);
      const background = style.getPropertyValue('--surface-ground').trim();
      const symbols = style.getPropertyValue('--text-secondary').trim();
      if (`${background}${symbols}` === last) return;
      last = `${background}${symbols}`;
      desktop.setTitleBarColors(background, symbols);
    };
    paint();
    const observer = new MutationObserver(() => {
      if (frame === 0) frame = requestAnimationFrame(paint);
    });
    observer.observe(document.documentElement, { attributeFilter: ['data-theme', 'style'] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  const inboxInBar = useInboxInBar();

  if (!desktop && !(app && inboxInBar)) return null;
  const height = desktop?.titleBar.height ?? WEB_HEIGHT;

  return (
    <div
      data-title-bar
      style={{ height }}
      className={cn(
        'flex shrink-0 select-none items-center gap-2',
        desktop ? `[-webkit-app-region:drag] ${CONTROLS_GAP[desktop.titleBar.controls]}` : 'px-2',
      )}
    >
      <span className="flex items-center gap-2">
        <Logo className="size-3.5" />
        <span className="text-xs font-semibold tracking-wide text-muted">Klang</span>
      </span>
      {app ? (
        <span className="ml-auto flex items-center gap-2">
          {desktop ? <UpdateButton /> : null}
          {inboxInBar ? <InboxButton placement="bar" /> : null}
        </span>
      ) : null}
    </div>
  );
}

/**
 * A new version, downloaded: a green button that stands out (like Discord's), the visible way
 * in to what Settings › Desktop also says. Clicking it closes the app and opens the new
 * version.
 */
function UpdateButton() {
  const { t } = useTranslation('people');
  const status = useAppUpdate((s) => s.status);
  if (status?.status !== 'ready') return null;
  return (
    <Tooltip label={t('desktop.updateReady', { version: status.version })} side="bottom">
      <button
        type="button"
        onClick={installUpdate}
        className={cn(
          'inline-flex h-6 items-center gap-1.5 rounded-ui bg-success-fill pl-1.5 pr-2.5 text-sm font-semibold text-on-success shadow-highlight outline-none [-webkit-app-region:no-drag]',
          'animate-[pop-in_200ms_var(--ease-out)] transition-[filter,transform] duration-150 ease-out hover:brightness-110 active:scale-[0.97] active:duration-100',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover',
          '[&_svg]:size-4',
        )}
      >
        <Download aria-hidden="true" />
        {t('desktop.update')}
      </button>
    </Tooltip>
  );
}
