import type { Notification } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./api.js', () => ({ api: { post: vi.fn(() => Promise.resolve()), get: vi.fn() } }));

const {
  onNotificationsReady,
  markNotificationsRead,
  onNotificationCreate,
  onNotificationsRead,
  onMessagesDeleted,
  useNotificationBell,
} = await import('./notifications.js');

function notification(id: string, read = false): Notification {
  return {
    id,
    type: 'mention',
    actor: null,
    guildId: null,
    channelId: '1',
    messageId: id,
    sanctionId: null,
    reportId: null,
    data: {},
    read,
    createdAt: new Date().toISOString(),
  };
}

const unread = () => useNotificationBell.getState().unread;

describe('the bell count', () => {
  beforeEach(() => {
    onNotificationsReady(0);
  });

  it('adds the new unread ones and subtracts the ones that are read', () => {
    onNotificationCreate(notification('10'));
    onNotificationCreate(notification('11'));
    onNotificationCreate(notification('12', true));
    expect(unread()).toBe(2);
    onNotificationsRead(['10']);
    expect(unread()).toBe(1);
  });

  it('subtracts the READY ones that are not in the list', () => {
    onNotificationsReady(3);
    onNotificationsRead(['1', '2']);
    expect(unread()).toBe(1);
  });

  it('if "read" arrives before the notification, the count ends up the same', () => {
    onNotificationsReady(1);
    // Reading the channel gets ahead of the mention that was being written.
    onNotificationsRead(['20']);
    onNotificationCreate(notification('20'));
    expect(unread()).toBe(1);
    expect(useNotificationBell.getState().items).toEqual([]);
  });

  it('with the list loaded, the early one enters already read', () => {
    useNotificationBell.setState({ loaded: true });
    onNotificationsRead(['30']);
    onNotificationCreate(notification('30'));
    expect(unread()).toBe(0);
    expect(useNotificationBell.getState().items.map((n) => n.read)).toEqual([true]);
  });

  it('"Mark all as read" sets the count to zero at once and does not subtract twice', () => {
    useNotificationBell.setState({ loaded: true });
    onNotificationCreate(notification('40'));
    onNotificationCreate(notification('41'));
    markNotificationsRead();
    expect(unread()).toBe(0);
    // The notice of reading the channel, already on its way, doesn't take it below zero.
    onNotificationsRead(['40']);
    expect(unread()).toBe(0);
    onNotificationsRead(null);
    expect(unread()).toBe(0);
  });

  it('a deleted message takes its excerpt out of the open bell, and nothing else', () => {
    useNotificationBell.setState({ loaded: true });
    onNotificationCreate({
      ...notification('50'),
      data: { excerpt: 'secret', channel: 'general' },
    });
    onNotificationCreate({ ...notification('51'), data: { excerpt: 'stays' } });
    onMessagesDeleted(['50']);
    const items = useNotificationBell.getState().items;
    expect(items.find((n) => n.id === '50')?.data).toEqual({ channel: 'general' });
    expect(items.find((n) => n.id === '51')?.data).toEqual({ excerpt: 'stays' });
  });
});
