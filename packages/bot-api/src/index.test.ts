import { APIVersion, GatewayVersion } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import { API_VERSION, SUPPORTED_API_VERSIONS } from './index.js';

describe('@klang/bot-api', () => {
  it('speaks the version the shapes come from (discord-api-types, v10)', () => {
    expect(String(API_VERSION)).toBe(APIVersion);
    expect(String(API_VERSION)).toBe(GatewayVersion);
    expect(SUPPORTED_API_VERSIONS).toContain(API_VERSION);
  });
});
