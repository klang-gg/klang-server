import { describe, expect, it } from 'vitest';

import {
  RUNTIME_CONFIG_ID,
  SELF_PLACEHOLDER_HOSTS,
  readRuntimeConfig,
  runtimeConfigTag,
  selfRuntimeConfig,
  type ElementLookup,
} from './self-runtime.js';

/** A document with only the block, as the browser parses it. */
function documentWith(tag: string | null): ElementLookup {
  const text = tag === null ? null : (/<script[^>]*>(.*)<\/script>/s.exec(tag)?.[1] ?? null);
  return {
    getElementById: (id: string) =>
      id === RUNTIME_CONFIG_ID && text !== null ? { textContent: text } : null,
  };
}

describe('the runtime config of a self build (0.0.30, docs/14)', () => {
  it('carries the placeholder hosts, which the kit swaps when the container starts', () => {
    const config = selfRuntimeConfig();
    expect(config).toEqual({
      api: `https://${SELF_PLACEHOLDER_HOSTS.app}`,
      web: `https://${SELF_PLACEHOLDER_HOSTS.app}`,
      cdn: `https://${SELF_PLACEHOLDER_HOSTS.files}/klang-attachments`,
      livekit: `wss://${SELF_PLACEHOLDER_HOSTS.voice}`,
    });
    // The swap is a plain text replace of each host: they can't overlap.
    const hosts = Object.values(SELF_PLACEHOLDER_HOSTS);
    for (const host of hosts) {
      expect(hosts.filter((other) => other.includes(host))).toEqual([host]);
      expect(host.endsWith('.invalid')).toBe(true);
    }
  });

  it('is read back from the tag, and the tag runs nothing', () => {
    const tag = runtimeConfigTag(selfRuntimeConfig());
    expect(tag).toMatch(/^<script type="application\/json" id="klang-config">/);
    expect(readRuntimeConfig(documentWith(tag))).toEqual(selfRuntimeConfig());
  });

  it('escapes < so a value cannot close the element', () => {
    const tag = runtimeConfigTag({ cdn: 'https://x/</script><script>alert(1)</script>' });
    expect(tag.match(/<\/script>/g)).toHaveLength(1);
  });

  it('without a block, or with a broken one, is empty; only https and wss values count', () => {
    expect(readRuntimeConfig(documentWith(null))).toEqual({});
    expect(readRuntimeConfig(undefined)).toEqual({});
    expect(
      readRuntimeConfig(documentWith('<script type="application/json">{nope</script>')),
    ).toEqual({});
    const mixed = runtimeConfigTag({
      api: 'javascript:alert(1)',
      cdn: 'https://files.example.org/klang-attachments',
      livekit: 'http://voice.example.org',
    });
    expect(readRuntimeConfig(documentWith(mixed))).toEqual({
      cdn: 'https://files.example.org/klang-attachments',
    });
  });
});
