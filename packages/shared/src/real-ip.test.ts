import { describe, expect, it } from 'vitest';

import {
  CLOUDFLARE_RANGES,
  isCloudflareIp,
  realIp,
  ipBehindCloudflare,
  type ProxyTrust,
} from './real-ip.js';

/** A Cloudflare IP (104.16.0.0/13) and another one that isn't. */
const CLOUDFLARE = '104.16.1.1';
const CLOUDFLARE_V6 = '2606:4700::6810:1';
const OTHER = '198.51.100.7';
const CLIENT = '203.0.113.9';

describe('isCloudflareIp', () => {
  it('recognises the IPv4 and IPv6 ranges', () => {
    expect(isCloudflareIp(CLOUDFLARE)).toBe(true);
    expect(isCloudflareIp('172.64.0.1')).toBe(true);
    expect(isCloudflareIp('131.0.75.255')).toBe(true);
    expect(isCloudflareIp(CLOUDFLARE_V6)).toBe(true);
    expect(isCloudflareIp('2a06:98c7:ffff::1')).toBe(true);
  });

  it('and IPv4 written as IPv6, which is how a dual-stack socket sees them', () => {
    expect(isCloudflareIp('::ffff:104.16.1.1')).toBe(true);
    expect(isCloudflareIp('::ffff:198.51.100.7')).toBe(false);
  });

  it('what is just outside, or is not an IP, is not Cloudflare', () => {
    expect(isCloudflareIp('104.15.255.255')).toBe(false);
    expect(isCloudflareIp('131.0.76.0')).toBe(false);
    expect(isCloudflareIp(OTHER)).toBe(false);
    expect(isCloudflareIp('10.0.0.1')).toBe(false);
    expect(isCloudflareIp('2001:db8::1')).toBe(false);
    expect(isCloudflareIp('')).toBe(false);
    expect(isCloudflareIp('104.16.1.1, 1.2.3.4')).toBe(false);
    expect(isCloudflareIp('no-es-una-ip')).toBe(false);
  });

  it('the list was reviewed less than a year ago', () => {
    // Cloudflare changes its ranges very rarely, but it does change them. If this fails,
    // compare with https://www.cloudflare.com/ips-v4 and ips-v6 and update the date.
    const days = (Date.now() - Date.parse(CLOUDFLARE_RANGES.reviewedAt)) / 86_400_000;
    expect(days).toBeLessThan(365);
  });
});

describe('ipBehindCloudflare', () => {
  it('from Cloudflare and with the header, the client one', () => {
    expect(ipBehindCloudflare(CLOUDFLARE, CLIENT, true)).toBe(CLIENT);
    expect(ipBehindCloudflare(CLOUDFLARE_V6, ` ${CLIENT} `, true)).toBe(CLIENT);
    expect(ipBehindCloudflare(CLOUDFLARE, '2001:db8::5', true)).toBe('2001:db8::5');
  });

  it('from another IP, the header does not count: anyone could write it', () => {
    expect(ipBehindCloudflare(OTHER, CLIENT, true)).toBe(OTHER);
    expect(ipBehindCloudflare('10.0.0.1', CLIENT, true)).toBe('10.0.0.1');
  });

  it('from Cloudflare without a header, or with one that is not an IP, the Cloudflare one', () => {
    expect(ipBehindCloudflare(CLOUDFLARE, undefined, true)).toBe(CLOUDFLARE);
    expect(ipBehindCloudflare(CLOUDFLARE, '', true)).toBe(CLOUDFLARE);
    expect(ipBehindCloudflare(CLOUDFLARE, `${CLIENT}, 1.2.3.4`, true)).toBe(CLOUDFLARE);
    expect(ipBehindCloudflare(CLOUDFLARE, 'localhost', true)).toBe(CLOUDFLARE);
  });

  it('turned off (development), it is never looked at', () => {
    expect(ipBehindCloudflare(CLOUDFLARE, CLIENT, false)).toBe(CLOUDFLARE);
  });
});

describe('ipReal (client → Cloudflare → platform proxy → process)', () => {
  const platform: ProxyTrust = { hops: 1, behindCloudflare: true };

  it('through Cloudflare: the proxy appends the Cloudflare IP and CF-Connecting-IP wins', () => {
    expect(
      realIp(
        {
          forwardedFor: `${CLIENT}, ${CLOUDFLARE}`,
          remote: '100.64.0.2',
          cfConnectingIp: CLIENT,
        },
        platform,
      ),
    ).toBe(CLIENT);
  });

  it('a made-up X-Forwarded-For in front changes nothing', () => {
    expect(
      realIp(
        {
          forwardedFor: `6.6.6.6, ${CLIENT}, ${CLOUDFLARE}`,
          remote: '100.64.0.2',
          cfConnectingIp: CLIENT,
        },
        platform,
      ),
    ).toBe(CLIENT);
  });

  it('straight to the platform, skipping Cloudflare, with a made-up header: its IP', () => {
    expect(
      realIp({ forwardedFor: OTHER, remote: '100.64.0.2', cfConnectingIp: '1.1.1.1' }, platform),
    ).toBe(OTHER);
    // And also pretending the chain carries a Cloudflare IP: the proxy appends its own.
    expect(
      realIp(
        {
          forwardedFor: `${CLOUDFLARE}, ${OTHER}`,
          remote: '100.64.0.2',
          cfConnectingIp: '1.1.1.1',
        },
        platform,
      ),
    ).toBe(OTHER);
  });

  it('if the proxy already resolved the client IP (the one it sets), that one', () => {
    expect(
      realIp({ forwardedFor: CLIENT, remote: '100.64.0.2', cfConnectingIp: CLIENT }, platform),
    ).toBe(CLIENT);
  });

  it('without headers (the healthcheck), the socket one', () => {
    expect(
      realIp(
        { forwardedFor: undefined, remote: '100.64.0.2', cfConnectingIp: undefined },
        platform,
      ),
    ).toBe('100.64.0.2');
  });

  it('in development, without a proxy or Cloudflare, the socket', () => {
    expect(
      realIp(
        { forwardedFor: CLOUDFLARE, remote: '127.0.0.1', cfConnectingIp: CLIENT },
        { hops: 0, behindCloudflare: false },
      ),
    ).toBe('127.0.0.1');
  });
});
