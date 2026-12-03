/**
 * The inbox (docs/07, the top bar and the inbox; like Discord since its redesign): one button
 * at the top right with what's for you, in two tabs. "Notifications" is what the bell held
 * (mentions, replies, friend requests, notices from the team) and "Saved" is your saved
 * messages. On the button, the unread notifications in red, like a mention anywhere else.
 *
 * It opens from the button, with Ctrl+I (⌘I on macOS) from anywhere, also from the composer,
 * and, on a phone, from the button in the header of the conversation list. Each tab mounts
 * only while it's shown: closed, a notification or a saved message that arrives repaints
 * nothing but the number on the button.
 */
import {
  CountBadge,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@klang/ui';
import { Inbox } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  closeInbox,
  inboxButtonVisible,
  inboxOnMac,
  inboxShortcutLabel,
  isInboxShortcut,
  openInbox,
  registerInboxButton,
  setInboxTab,
  useInbox,
  type InboxTab,
} from '../lib/inbox.js';
import { useNotificationBell } from '../lib/notifications.js';

import { NotificationsActions, NotificationsTab } from './notifications.js';
import { modalInFront } from './quick-switcher.js';
import { SavedMessageList } from './saved-messages.js';

/**
 * Where the focus was when the shortcut opened the inbox (the composer, usually): closing with
 * Escape gives it back there, not to the button, which the person never touched.
 */
let focusBeforeShortcut: HTMLElement | null = null;

/**
 * The shortcut, listened for once in the app's frame: Ctrl+I (⌘I) opens the inbox or, open,
 * closes it. Before the composer and the browser (Firefox's page info), in the capture phase.
 * With a dialog in front (Settings, the quick switcher) it does nothing.
 */
export function InboxShortcut() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isInboxShortcut(event, inboxOnMac())) return;
      const { open } = useInbox.getState();
      // With a dialog in front, or no inbox button on screen (a phone in a channel), nothing:
      // the browser's own shortcut goes ahead.
      if (!open && (modalInFront() || !inboxButtonVisible())) return;
      event.preventDefault();
      event.stopPropagation();
      if (open) {
        closeInbox();
        return;
      }
      focusBeforeShortcut =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      openInbox({ fromShortcut: true });
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, []);
  return null;
}

/**
 * The unread notifications, in red on the button's corner, like the rail's mention counter. In
 * the bar it reads "9+" at most, so it doesn't hide the 24 px icon; it grows to the left and
 * sticks out 4 px at most, inside the bar's 8 px gutter. The label keeps the whole count.
 */
function UnreadCount({ placement }: { readonly placement: 'bar' | 'header' }) {
  const { t } = useTranslation('notifications');
  const unread = useNotificationBell((s) => s.unread);
  if (unread <= 0) return null;
  return (
    <CountBadge
      role="status"
      size="sm"
      count={unread}
      {...(placement === 'bar' ? { max: 9 } : {})}
      aria-label={t('inbox.new', { count: unread })}
      className={cn(
        'pointer-events-none absolute -bottom-1 ring-[3px] ring-surface-ground',
        placement === 'bar' ? '-right-1' : '-right-1.5',
      )}
    />
  );
}

/**
 * The button and its panel. `bar`: in the top bar, small, out of the window's drag area.
 * `header`: on a phone, in the header of the conversation list, the size of the buttons there.
 */
export function InboxButton({ placement }: { readonly placement: 'bar' | 'header' }) {
  const { t } = useTranslation('notifications');
  const open = useInbox((s) => s.open);
  const shortcut = inboxShortcutLabel();
  // Leaving for a notification's or a saved message's place: the focus doesn't come back to
  // the button, so what you type next goes to the conversation you've reached.
  const leaving = useRef(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => (box.current ? registerInboxButton(box.current) : undefined), []);

  return (
    <Popover
      open={open}
      onOpenChange={(value: boolean) => {
        if (value) openInbox();
        else closeInbox();
      }}
    >
      <span ref={box} className="relative flex [-webkit-app-region:no-drag]">
        <PopoverTrigger asChild>
          <IconButton
            label={t('inbox.open', { shortcut })}
            aria-keyshortcuts={inboxOnMac() ? 'Meta+I' : 'Control+I'}
            size={placement === 'bar' ? 'xs' : 'sm'}
            active={open}
            tooltip={open ? false : placement === 'bar' ? 'bottom' : 'top'}
            className={cn(placement === 'bar' && 'size-6 [&_svg]:size-4')}
          >
            <Inbox aria-hidden="true" />
          </IconButton>
        </PopoverTrigger>
        <UnreadCount placement={placement} />
      </span>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={placement === 'bar' ? 6 : 8}
        label={t('inbox.title')}
        className="flex h-[min(40rem,calc(100dvh-4rem))] w-[min(26.5rem,calc(100vw-1rem))] flex-col"
        // The focus goes to the open tab, not to "Mark all as read": the arrows then switch
        // tabs, and Tab goes on to the actions and the list.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          document
            .querySelector<HTMLElement>('[data-inbox] [role="tab"][data-state="active"]')
            ?.focus();
        }}
        onCloseAutoFocus={(event) => {
          // After leaving for a message, nowhere; opened with the shortcut, back where it was;
          // otherwise, to the button (Radix's default).
          const before = useInbox.getState().fromShortcut ? focusBeforeShortcut : null;
          focusBeforeShortcut = null;
          if (leaving.current) {
            event.preventDefault();
          } else if (before?.isConnected) {
            event.preventDefault();
            before.focus({ preventScroll: true });
          }
          leaving.current = false;
        }}
      >
        <InboxPanel
          onNavigate={() => {
            leaving.current = true;
            closeInbox();
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function InboxPanel({ onNavigate }: { readonly onNavigate: () => void }) {
  const { t } = useTranslation('notifications');
  const tab = useInbox((s) => s.tab);

  return (
    <Tabs
      data-inbox
      value={tab}
      onValueChange={(value: string) => {
        setInboxTab(value as InboxTab);
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* The tabs go in the header (docs/08, screen tabs), the tab's actions on the right. */}
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-line pl-2 pr-2">
        <TabsList aria-label={t('inbox.title')} className="flex-1">
          <TabsTrigger value="notifications" className="h-8 px-2.5">
            {t('inbox.tabs.notifications')}
          </TabsTrigger>
          <TabsTrigger value="saved" className="h-8 px-2.5">
            {t('inbox.tabs.saved')}
          </TabsTrigger>
        </TabsList>
        {tab === 'notifications' ? <NotificationsActions onClose={closeInbox} /> : null}
      </header>
      <TabsContent value="notifications" className="flex min-h-0 flex-1 flex-col">
        <NotificationsTab onNavigate={onNavigate} />
      </TabsContent>
      <TabsContent value="saved" className="flex min-h-0 flex-1 flex-col">
        <SavedMessageList onNavigate={onNavigate} />
      </TabsContent>
    </Tabs>
  );
}
