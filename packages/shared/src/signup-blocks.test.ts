import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  abbreviateDeviceId,
  signupBlockExpiry,
  isDeviceId,
  deviceIdFromBytes,
  ipBlockValue,
  isSharedIp,
  sessionIpOfBlockValue,
  signupAttemptSearch,
  SHARED_IP_MIN_OTHER_DEVICES,
} from './signup-blocks.js';

const DAY = 86_400_000;

describe('the device mark', () => {
  it('16 bytes give 22 base64url characters, the same as Buffer', () => {
    for (let i = 0; i < 200; i++) {
      const bytes = randomBytes(16);
      const id = deviceIdFromBytes(bytes);
      expect(id).toBe(bytes.toString('base64url'));
      expect(id).toHaveLength(22);
      expect(isDeviceId(id)).toBe(true);
    }
  });

  it('the edges: all zeros and all ones', () => {
    expect(deviceIdFromBytes(new Uint8Array(16))).toBe('AAAAAAAAAAAAAAAAAAAAAA');
    expect(deviceIdFromBytes(new Uint8Array(16).fill(255))).toBe('_____________________w');
  });

  it('with another number of bytes, no', () => {
    expect(() => deviceIdFromBytes(new Uint8Array(15))).toThrow(RangeError);
  });

  it('validation is strict: what does not have the exact shape is not valid', () => {
    const valid = deviceIdFromBytes(new Uint8Array(16).fill(7));
    expect(isDeviceId(valid)).toBe(true);
    for (const invalid of [
      '',
      valid.slice(0, 21),
      `${valid}A`,
      `${valid.slice(0, 21)}B`, // the last character only carries two bits
      `${valid.slice(0, 20)}+/`,
      `${valid.slice(0, 21)}=`,
      ` ${valid.slice(1)}`,
      'ñññññññññññññññññññññA',
      null,
      undefined,
      12345,
    ]) {
      expect(isDeviceId(invalid), String(invalid)).toBe(false);
    }
  });

  it('is abbreviated for the panel', () => {
    expect(abbreviateDeviceId('Xk3p9QabcdefghijklmnoA')).toBe('Xk3p9Q…');
  });
});

describe('what is blocked of an IP', () => {
  it('a public IPv4, as is', () => {
    expect(ipBlockValue('203.0.113.9')).toBe('203.0.113.9');
    expect(ipBlockValue(' 198.51.100.7 ')).toBe('198.51.100.7');
  });

  it('an IPv6, its /64, however it is written', () => {
    const expected = '2001:db8:aa:1::/64';
    for (const ip of [
      '2001:db8:aa:1::1',
      '2001:0db8:00aa:0001:ffff:ffff:ffff:ffff',
      '2001:DB8:AA:1:0:0:0:9',
      '2001:db8:aa:1:1234::',
      '2001:db8:aa:1::203.0.113.9',
      '2001:db8:aa:1::5%eth0',
    ]) {
      expect(ipBlockValue(ip), ip).toBe(expected);
    }
    expect(ipBlockValue('2001:db8::1')).toBe('2001:db8:0:0::/64');
    // Another /64 is another value.
    expect(ipBlockValue('2001:db8:aa:2::1')).not.toBe(expected);
  });

  it('an IPv4 inside an IPv6 counts as IPv4', () => {
    expect(ipBlockValue('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipBlockValue('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(ipBlockValue('::ffff:127.0.0.1')).toBeNull();
  });

  it('loopback, private, CGNAT and link-local are never blocked', () => {
    for (const ip of [
      '127.0.0.1',
      '127.8.9.10',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.20',
      '100.64.0.2',
      '100.127.255.255',
      '169.254.10.10',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
    ]) {
      expect(ipBlockValue(ip), ip).toBeNull();
    }
    // The neighbouring ones, yes.
    expect(ipBlockValue('172.32.0.1')).toBe('172.32.0.1');
    expect(ipBlockValue('100.128.0.1')).toBe('100.128.0.1');
  });

  it('what is not an IP, neither', () => {
    for (const ip of [
      null,
      undefined,
      '',
      'localhost',
      '256.1.1.1',
      '1.2.3',
      '1.2.3.4.5',
      '01234.1.1.1',
      '2001:db8::1::2',
      '2001:db8:1:2:3:4:5:6:7',
      '2001:db8:1:2:3:4:5',
      'gggg::1',
      '12345::1',
      '::ffff:1.2.3',
    ]) {
      expect(ipBlockValue(ip), String(ip)).toBeNull();
    }
  });
});

describe('until when a sanction blocks', () => {
  const now = new Date('2026-10-21T12:00:00Z');

  it('a ban, 30 days', () => {
    expect(signupBlockExpiry({ type: 'ban', expiresAt: null }, now)).toEqual(
      new Date(now.getTime() + 30 * DAY),
    );
  });

  it('a suspension, as long as it lasts, up to 30 days', () => {
    const twoDays = new Date(now.getTime() + 2 * DAY);
    expect(signupBlockExpiry({ type: 'suspension', expiresAt: twoDays }, now)).toEqual(twoDays);
    const ninetyDays = new Date(now.getTime() + 90 * DAY);
    expect(signupBlockExpiry({ type: 'suspension', expiresAt: ninetyDays }, now)).toEqual(
      new Date(now.getTime() + 30 * DAY),
    );
  });

  it('a served suspension, a warning or a server one, nothing', () => {
    const yesterday = new Date(now.getTime() - DAY);
    expect(signupBlockExpiry({ type: 'suspension', expiresAt: yesterday }, now)).toBeNull();
    expect(signupBlockExpiry({ type: 'warning', expiresAt: null }, now)).toBeNull();
    expect(signupBlockExpiry({ type: 'guild_suspension', expiresAt: null }, now)).toBeNull();
  });
});

describe('shared IPs (0.0.26)', () => {
  it('from 3 other devices on, an IP counts as shared', () => {
    expect(SHARED_IP_MIN_OTHER_DEVICES).toBe(3);
    expect([0, 1, 2, 3, 4, 200].map((n) => isSharedIp(n))).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
    // An install's own threshold (SIGNUP_SHARED_IP_MIN_DEVICES).
    expect([2, 3, 7, 8].map((n) => isSharedIp(n, 8))).toEqual([false, false, false, true]);
  });

  it('a block’s IP as Better Auth keeps it in the sessions', () => {
    expect(sessionIpOfBlockValue('203.0.113.9')).toBe('203.0.113.9');
    expect(sessionIpOfBlockValue('2001:db8:0:1::/64')).toBe(
      '2001:0db8:0000:0001:0000:0000:0000:0000',
    );
    expect(sessionIpOfBlockValue('2a02:a:bc:de::/64')).toBe(
      '2a02:000a:00bc:00de:0000:0000:0000:0000',
    );
    // What ipBlockValue gives is read back.
    const value = ipBlockValue('2001:db8:aa:bb:1:2:3:4');
    expect(value).toBe('2001:db8:aa:bb::/64');
    expect(sessionIpOfBlockValue(value ?? '')).toBe('2001:0db8:00aa:00bb:0000:0000:0000:0000');
    for (const invalid of ['', 'abc', '10.0.0.1', '2001:db8::/64', '2001:db8:0:1:2::/64']) {
      expect(sessionIpOfBlockValue(invalid), invalid).toBeNull();
    }
  });
});

describe('the refused sign-ups search', () => {
  it('an email, in lower case', () => {
    expect(signupAttemptSearch('  Ana@Ejemplo.COM ')).toEqual({
      by: 'email',
      value: 'ana@ejemplo.com',
    });
  });

  it('an IP, grouped like the stored one: an IPv6 by its /64', () => {
    expect(signupAttemptSearch('203.0.113.9')).toEqual({ by: 'ip', value: '203.0.113.9' });
    expect(signupAttemptSearch('2001:db8:0:1:aaaa::1')).toEqual({
      by: 'ip',
      value: '2001:db8:0:1::/64',
    });
    // As the panel shows a block.
    expect(signupAttemptSearch('2001:db8:0:1::/64')).toEqual({
      by: 'ip',
      value: '2001:db8:0:1::/64',
    });
    // A private one is searched as written (that's how it's stored).
    expect(signupAttemptSearch('127.0.0.1')).toEqual({ by: 'ip', value: '127.0.0.1' });
  });

  it('anything else, null', () => {
    for (const q of ['', '   ', 'juan', '12345', 'drop table']) {
      expect(signupAttemptSearch(q), q).toBeNull();
    }
  });
});
