import { COMPAT_ID_OFFSET, MAX_ID, toCompatId } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { shownPresence } from './bots.js';
import { copyableId, copyableRoleId, internalIdOf, resolveIdAddress } from './compat-ids.js';

const SERVER = '250000000000000001';
const CHANNEL = '250000000000000002';
const MESSAGE = '250000000000000003';
const compat = (id: string) => toCompatId(BigInt(id)).toString();

describe('copyableId', () => {
  it('"Copy ID" copies the compatible id, which comes back to the same one', () => {
    expect(copyableId(SERVER)).toBe(compat(SERVER));
    expect(internalIdOf(copyableId(SERVER))).toBe(SERVER);
  });

  it('a role copies its compatible id, and @everyone the server’s, as bots know it', () => {
    const ROLE = '250000000000000004';
    expect(copyableRoleId({ id: ROLE, isEveryone: false }, SERVER)).toBe(compat(ROLE));
    expect(copyableRoleId({ id: ROLE, isEveryone: true }, SERVER)).toBe(compat(SERVER));
  });
});

describe('internalIdOf', () => {
  it('takes both ids', () => {
    expect(internalIdOf(SERVER)).toBe(SERVER);
    expect(internalIdOf(compat(SERVER))).toBe(SERVER);
  });

  it('at the edges of the range', () => {
    expect(internalIdOf('0')).toBe('0');
    expect(internalIdOf((COMPAT_ID_OFFSET - 1n).toString())).toBe(
      (COMPAT_ID_OFFSET - 1n).toString(),
    );
    expect(internalIdOf(COMPAT_ID_OFFSET.toString())).toBe('0');
    expect(internalIdOf(MAX_ID.toString())).toBe((MAX_ID - COMPAT_ID_OFFSET).toString());
  });

  it('what isn’t an id stays out', () => {
    expect(internalIdOf('stats')).toBeNull();
    expect(internalIdOf('@me')).toBeNull();
    expect(internalIdOf('-1')).toBeNull();
    expect(internalIdOf('1e9')).toBeNull();
    expect(internalIdOf('')).toBeNull();
    // Past a bigint.
    expect(internalIdOf((MAX_ID + 1n).toString())).toBeNull();
    expect(internalIdOf('123456789012345678901')).toBeNull();
  });
});

describe('resolveIdAddress', () => {
  it('internal ids and routes without ids stay as they are', () => {
    expect(resolveIdAddress(`/servers/${SERVER}/${CHANNEL}`)).toBeNull();
    expect(resolveIdAddress(`/servers/${SERVER}`)).toBeNull();
    expect(resolveIdAddress(`/servers/${SERVER}/stats`)).toBeNull();
    expect(resolveIdAddress(`/messages/${CHANNEL}`)).toBeNull();
    expect(resolveIdAddress('/messages')).toBeNull();
    expect(resolveIdAddress('/settings/profile')).toBeNull();
    expect(resolveIdAddress('/invite/abcd2345')).toBeNull();
  });

  it('a compatible id in our routes becomes the internal one', () => {
    expect(resolveIdAddress(`/servers/${compat(SERVER)}/${compat(CHANNEL)}`)).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
    });
    // Mixed: whoever pastes one of each.
    expect(resolveIdAddress(`/servers/${SERVER}/${compat(CHANNEL)}`)).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
    });
    expect(resolveIdAddress(`/servers/${compat(SERVER)}`)).toEqual({
      pathname: `/servers/${SERVER}`,
    });
    expect(resolveIdAddress(`/servers/${compat(SERVER)}/stats`)).toEqual({
      pathname: `/servers/${SERVER}/stats`,
    });
    expect(resolveIdAddress(`/messages/${compat(CHANNEL)}`)).toEqual({
      pathname: `/messages/${CHANNEL}`,
    });
  });

  it('a Discord-shaped link leads to the same place in ours, with its message', () => {
    expect(resolveIdAddress(`/channels/${compat(SERVER)}/${compat(CHANNEL)}`)).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
    });
    expect(
      resolveIdAddress(`/channels/${compat(SERVER)}/${compat(CHANNEL)}/${compat(MESSAGE)}`),
    ).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
      jumpTo: { channelId: CHANNEL, messageId: MESSAGE },
    });
    expect(resolveIdAddress(`/channels/@me/${compat(CHANNEL)}/${MESSAGE}`)).toEqual({
      pathname: `/messages/${CHANNEL}`,
      jumpTo: { channelId: CHANNEL, messageId: MESSAGE },
    });
    // With internal ids too, and a trailing slash.
    expect(resolveIdAddress(`/channels/${SERVER}/${CHANNEL}/`)).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
    });
  });

  it('a `/channels/…` link without ids leads nowhere', () => {
    expect(resolveIdAddress('/channels/abc/def')).toBeNull();
    expect(resolveIdAddress(`/channels/${SERVER}`)).toBeNull();
    expect(resolveIdAddress(`/channels/${SERVER}/${CHANNEL}/x`)).toEqual({
      pathname: `/servers/${SERVER}/${CHANNEL}`,
    });
  });
});

describe('shownPresence', () => {
  const presenceOf = () => 'idle' as const;
  it('a person’s presence, as it is; a bot, none', () => {
    expect(shownPresence({ id: '1', status: 'online' }, presenceOf)).toBe('idle');
    expect(shownPresence({ id: '2', status: 'online', bot: true }, presenceOf)).toBeUndefined();
    expect(shownPresence({ id: '3', status: 'online', bot: false }, presenceOf)).toBe('idle');
  });
});
