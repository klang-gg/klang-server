import { describe, expect, it } from 'vitest';

import { CLOUD_INSTANCE } from './edition.js';
import {
  apiEnvSchema,
  botGatewayEnvSchema,
  discoveryEnabled,
  gatewayEnvSchema,
  instanceInfoOf,
  webEnvSchema,
} from './env.js';

const MINIMAL = {
  GATEWAY_PUBLIC_URL: 'wss://gateway.klang.gg',
  DATABASE_URL: 'postgres://x@y/z',
  VALKEY_URL: 'redis://localhost:6379',
  LIVEKIT_URL: 'wss://livekit',
  LIVEKIT_API_KEY: 'clave',
  LIVEKIT_API_SECRET: 'secreto',
};

describe('gateway environment', () => {
  it('an empty optional is like not setting it (a reference to a missing variable)', () => {
    const env = gatewayEnvSchema.parse({
      ...MINIMAL,
      SENTRY_DSN: '',
      SENTRY_ENVIRONMENT: '',
      GATEWAY_METRICS_PORT: '',
    });
    expect(env.SENTRY_DSN).toBeUndefined();
    expect(env.SENTRY_ENVIRONMENT).toBeUndefined();
    expect(env.GATEWAY_METRICS_PORT).toBeUndefined();
  });

  it('but one that is set and wrong is still invalid', () => {
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, SENTRY_DSN: 'no-es-url' }).success).toBe(false);
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, GATEWAY_METRICS_PORT: '0' }).success).toBe(
      false,
    );
  });

  it('behind Cloudflare, off unless said otherwise', () => {
    expect(gatewayEnvSchema.parse(MINIMAL).BEHIND_CLOUDFLARE).toBe(false);
    expect(
      gatewayEnvSchema.parse({ ...MINIMAL, BEHIND_CLOUDFLARE: 'true' }).BEHIND_CLOUDFLARE,
    ).toBe(true);
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, BEHIND_CLOUDFLARE: 'si' }).success).toBe(false);
  });
});

describe('the names up to 0.0.19', () => {
  it('are not read: only the English name counts', () => {
    expect(
      gatewayEnvSchema.parse({ ...MINIMAL, DETRAS_DE_CLOUDFLARE: 'true' }).BEHIND_CLOUDFLARE,
    ).toBe(false);
  });
});

describe('the webhook token key (Klang 0.0.23)', () => {
  const base = {
    WEB_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3001',
    GATEWAY_PUBLIC_URL: 'ws://localhost:3002',
    LIVEKIT_URL: 'ws://localhost:7880',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'secret',
    R2_ENDPOINT: 'http://localhost:9000',
    R2_ACCOUNT_ID: 'dev',
    R2_ACCESS_KEY_ID: 'klangdev',
    R2_SECRET_ACCESS_KEY: 'klang-dev-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'http://localhost:9000/bucket',
  };

  it('is required, and must be 32 bytes in base64', () => {
    expect(apiEnvSchema.safeParse(base).success).toBe(false);
    expect(
      apiEnvSchema.safeParse({
        ...base,
        WEBHOOK_TOKEN_KEY: 'a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE=',
      }).success,
    ).toBe(true);
    for (const wrong of [
      'short',
      'AAAA',
      'a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE=AAAA',
      'not base64!!',
    ]) {
      expect(apiEnvSchema.safeParse({ ...base, WEBHOOK_TOKEN_KEY: wrong }).success, wrong).toBe(
        false,
      );
    }
  });
});

describe('development values in production (docs/09, the 0.0.22 review)', () => {
  const API = {
    WEB_ORIGIN: 'https://klang.gg',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'https://api.klang.gg',
    GATEWAY_PUBLIC_URL: 'wss://gateway.klang.gg',
    BOT_GATEWAY_PUBLIC_URL: 'wss://bot-gateway.klang.gg',
    LIVEKIT_URL: 'wss://livekit',
    LIVEKIT_API_KEY: 'APIrealkey',
    LIVEKIT_API_SECRET: 'a-real-livekit-secret',
    R2_ENDPOINT: 'https://r2.example.com',
    R2_ACCOUNT_ID: 'account',
    R2_ACCESS_KEY_ID: 'real-key',
    R2_SECRET_ACCESS_KEY: 'real-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'https://cdn.klang.gg',
    STRIPE_SECRET_KEY: 'sk_live_51RealKey',
    STRIPE_WEBHOOK_SECRET: 'whsec_RealSecret',
    WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
    APP_SIGNING_KEY_KEY: 'WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo=',
    KLANG_EDITION: 'cloud',
  };

  it('real values start in production', () => {
    expect(apiEnvSchema.safeParse({ ...API, NODE_ENV: 'production' }).success).toBe(true);
  });

  it('the .env.example ones don’t, in the API or the gateway', () => {
    for (const [name, value] of [
      ['BETTER_AUTH_SECRET', 'cambia-esto-por-un-secreto-de-al-menos-32-caracteres'],
      ['LIVEKIT_API_KEY', 'devkey'],
      ['LIVEKIT_API_SECRET', 'devsecretdevsecretdevsecretdevsecret'],
      ['STRIPE_SECRET_KEY', 'dev'],
      ['STRIPE_WEBHOOK_SECRET', 'dev'],
      ['R2_SECRET_ACCESS_KEY', 'klang-dev-secret'],
      ['WEBHOOK_TOKEN_KEY', 'a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE='],
      ['APP_SIGNING_KEY_KEY', 'a2xhbmctZGV2LWFwcC1zaWduaW5nLWtleS1rZXktMDE='],
    ] as const) {
      const result = apiEnvSchema.safeParse({ ...API, NODE_ENV: 'production', [name]: value });
      expect(result.success, name).toBe(false);
      // In development, as always.
      expect(apiEnvSchema.safeParse({ ...API, [name]: value }).success, name).toBe(true);
    }
    expect(
      gatewayEnvSchema.safeParse({
        ...MINIMAL,
        NODE_ENV: 'production',
        KLANG_EDITION: 'cloud',
        LIVEKIT_API_KEY: 'devkey',
      }).success,
    ).toBe(false);
  });

  it('the image proxy: both or neither, https and a real key in production (0.0.25)', () => {
    const proxy = {
      IMAGE_PROXY_URL: 'https://img.klangcdn.com',
      IMAGE_PROXY_KEY: 'a-real-image-proxy-key-of-at-least-32-chars',
    };
    expect(apiEnvSchema.safeParse({ ...API, ...proxy, NODE_ENV: 'production' }).success).toBe(true);
    // Without it, the images go out as before.
    expect(apiEnvSchema.parse(API).IMAGE_PROXY_URL).toBeUndefined();
    expect(apiEnvSchema.safeParse({ ...API, IMAGE_PROXY_URL: proxy.IMAGE_PROXY_URL }).success).toBe(
      false,
    );
    expect(apiEnvSchema.safeParse({ ...API, IMAGE_PROXY_KEY: proxy.IMAGE_PROXY_KEY }).success).toBe(
      false,
    );
    expect(apiEnvSchema.safeParse({ ...API, ...proxy, IMAGE_PROXY_KEY: 'short' }).success).toBe(
      false,
    );
    const local = { ...proxy, IMAGE_PROXY_URL: 'http://localhost:4420' };
    expect(apiEnvSchema.safeParse({ ...API, ...local }).success).toBe(true);
    expect(apiEnvSchema.safeParse({ ...API, ...local, NODE_ENV: 'production' }).success).toBe(
      false,
    );
    const development = {
      ...proxy,
      IMAGE_PROXY_KEY: 'klang-dev-image-proxy-key-0001-not-for-production',
    };
    expect(apiEnvSchema.safeParse({ ...API, ...development }).success).toBe(true);
    expect(apiEnvSchema.safeParse({ ...API, ...development, NODE_ENV: 'production' }).success).toBe(
      false,
    );
  });

  it('the API needs the public bot gateway in production, not the local default', () => {
    const { BOT_GATEWAY_PUBLIC_URL: _, ...withoutBots } = API;
    for (const value of [undefined, 'ws://localhost:3003', 'ws://127.0.0.1:3733', 'ws://[::1]']) {
      const env = value === undefined ? withoutBots : { ...API, BOT_GATEWAY_PUBLIC_URL: value };
      expect(apiEnvSchema.safeParse({ ...env, NODE_ENV: 'production' }).success, value).toBe(false);
      // In development, the default is what `pnpm dev` starts.
      expect(apiEnvSchema.safeParse(env).success, value).toBe(true);
    }
    expect(apiEnvSchema.parse(withoutBots).BOT_GATEWAY_PUBLIC_URL).toBe('ws://localhost:3003');
  });

  it('interactions URLs on the machine itself: only outside production (0.0.26)', () => {
    const local = { ...API, INTERACTIONS_ALLOW_LOCAL: 'true' };
    expect(apiEnvSchema.parse(local).INTERACTIONS_ALLOW_LOCAL).toBe(true);
    expect(apiEnvSchema.parse(API).INTERACTIONS_ALLOW_LOCAL).toBe(false);
    expect(apiEnvSchema.safeParse({ ...local, NODE_ENV: 'production' }).success).toBe(false);
  });
});

describe('the bot gateway (Klang 0.0.25)', () => {
  const BOT = { DATABASE_URL: 'postgres://x', VALKEY_URL: 'redis://x' };

  it('listens on 3003 by default, with bots on, and checks the port', () => {
    const env = botGatewayEnvSchema.parse(BOT);
    expect(env.BOT_GATEWAY_PORT).toBe(3003);
    expect(env.BOT_GATEWAY_HOST).toBe('0.0.0.0');
    expect(env.BOTS_ENABLED).toBe(true);
    expect(env.BOT_GATEWAY_PUBLIC_URL).toBeUndefined();
    expect(botGatewayEnvSchema.parse({ ...BOT, BOTS_ENABLED: 'false' }).BOTS_ENABLED).toBe(false);
    expect(botGatewayEnvSchema.parse({ ...BOT, BOT_GATEWAY_PORT: '3712' }).BOT_GATEWAY_PORT).toBe(
      3712,
    );
    expect(botGatewayEnvSchema.safeParse({ ...BOT, BOT_GATEWAY_PORT: '70000' }).success).toBe(
      false,
    );
  });

  it('needs the database and Valkey, and its public URL in production', () => {
    expect(botGatewayEnvSchema.safeParse({}).success).toBe(false);
    expect(botGatewayEnvSchema.safeParse({ ...BOT, NODE_ENV: 'production' }).success).toBe(false);
    expect(
      botGatewayEnvSchema.safeParse({
        ...BOT,
        NODE_ENV: 'production',
        KLANG_EDITION: 'cloud',
        BOT_GATEWAY_PUBLIC_URL: 'wss://bot-gateway.klang.gg',
      }).success,
    ).toBe(true);
  });
});

describe('APP_SIGNING_KEY_KEY (0.0.26, the applications’ signing keys)', () => {
  const base = {
    WEB_ORIGIN: 'https://klang.gg',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'https://api.klang.gg',
    GATEWAY_PUBLIC_URL: 'wss://gateway.klang.gg',
    LIVEKIT_URL: 'wss://livekit',
    LIVEKIT_API_KEY: 'APIrealkey',
    LIVEKIT_API_SECRET: 'a-real-livekit-secret',
    R2_ENDPOINT: 'https://r2.example.com',
    R2_ACCOUNT_ID: 'account',
    R2_ACCESS_KEY_ID: 'real-key',
    R2_SECRET_ACCESS_KEY: 'real-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'https://cdn.klang.gg',
    WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
  };

  it('defaults to the development value outside production, so an older .env still starts', () => {
    const result = apiEnvSchema.safeParse(base);
    expect(result.success).toBe(true);
    expect(result.data?.APP_SIGNING_KEY_KEY).toBe('a2xhbmctZGV2LWFwcC1zaWduaW5nLWtleS1rZXktMDE=');
  });

  it('has to be set in production: the default is the development value, refused there', () => {
    expect(apiEnvSchema.safeParse({ ...base, NODE_ENV: 'production' }).success).toBe(false);
  });

  it('must be 32 bytes in base64', () => {
    for (const wrong of ['short', 'AAAA', 'not base64!!']) {
      expect(apiEnvSchema.safeParse({ ...base, APP_SIGNING_KEY_KEY: wrong }).success, wrong).toBe(
        false,
      );
    }
  });
});

describe('Stripe (0.0.29)', () => {
  const base = {
    WEB_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3001',
    GATEWAY_PUBLIC_URL: 'ws://localhost:3002',
    LIVEKIT_URL: 'ws://localhost:7880',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'secret',
    R2_ENDPOINT: 'http://localhost:9000',
    R2_ACCOUNT_ID: 'dev',
    R2_ACCESS_KEY_ID: 'klangdev',
    R2_SECRET_ACCESS_KEY: 'klang-dev-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'http://localhost:9000/bucket',
    WEBHOOK_TOKEN_KEY: 'a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE=',
  };

  it('defaults to dev in development, so an older .env still starts (without billing)', () => {
    const env = apiEnvSchema.parse(base);
    expect(env.STRIPE_SECRET_KEY).toBe('dev');
    expect(env.STRIPE_WEBHOOK_SECRET).toBe('dev');
  });

  it('ignores the Polar variables an older environment still has (Polar left in 0.0.29)', () => {
    const old = {
      ...base,
      NODE_ENV: 'production',
      BETTER_AUTH_URL: 'https://api.klang.gg',
      BOT_GATEWAY_PUBLIC_URL: 'wss://bot-gateway.klang.gg',
      STRIPE_SECRET_KEY: 'sk_live_51RealKey',
      STRIPE_WEBHOOK_SECRET: 'whsec_RealSecret',
      LIVEKIT_API_KEY: 'APIrealkey',
      LIVEKIT_API_SECRET: 'a-real-livekit-secret',
      R2_ACCESS_KEY_ID: 'real-key',
      R2_SECRET_ACCESS_KEY: 'real-secret',
      WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
      APP_SIGNING_KEY_KEY: 'WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo=',
      POLAR_ACCESS_TOKEN: 'dev',
      POLAR_WEBHOOK_SECRET: 'dev',
      POLAR_SERVER: 'production',
      KLANG_EDITION: 'cloud',
    };
    const parsed = apiEnvSchema.safeParse(old);
    expect(parsed.error?.issues).toBeUndefined();
    expect(parsed.data).not.toHaveProperty('POLAR_ACCESS_TOKEN');
  });

  it('takes test, live and restricted keys and refuses what isn’t one', () => {
    for (const key of ['sk_test_51Abc', 'sk_live_51Abc', 'rk_live_51Abc', 'rk_test_51Abc']) {
      expect(apiEnvSchema.safeParse({ ...base, STRIPE_SECRET_KEY: key }).success, key).toBe(true);
    }
    // A publishable key in the secret's place, a typo, an empty one.
    for (const key of ['pk_test_51Abc', 'sk_51Abc', 'sk_test_', '']) {
      expect(apiEnvSchema.safeParse({ ...base, STRIPE_SECRET_KEY: key }).success, key).toBe(false);
    }
    expect(apiEnvSchema.safeParse({ ...base, STRIPE_WEBHOOK_SECRET: 'whsec_Abc1' }).success).toBe(
      true,
    );
    expect(apiEnvSchema.safeParse({ ...base, STRIPE_WEBHOOK_SECRET: 'secret' }).success).toBe(
      false,
    );
  });

  it('the web’s publishable key is optional, and only a publishable key', () => {
    const web = { VITE_API_URL: 'http://localhost:3001', VITE_GATEWAY_URL: 'ws://localhost:3002' };
    expect(webEnvSchema.safeParse(web).success).toBe(true);
    expect(
      webEnvSchema.safeParse({ ...web, VITE_STRIPE_PUBLISHABLE_KEY: 'pk_test_51Abc' }).success,
    ).toBe(true);
    // Never the secret one: it would end up in the bundle.
    expect(
      webEnvSchema.safeParse({ ...web, VITE_STRIPE_PUBLISHABLE_KEY: 'sk_test_51Abc' }).success,
    ).toBe(false);
  });
});

describe('the edition (Klang 0.0.30, docs/14)', () => {
  const API = {
    WEB_ORIGIN: 'https://chat.example.org',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'https://chat.example.org',
    GATEWAY_PUBLIC_URL: 'wss://chat.example.org/gateway',
    BOT_GATEWAY_PUBLIC_URL: 'wss://chat.example.org/bot-gateway',
    LIVEKIT_URL: 'wss://livekit.example.org',
    LIVEKIT_API_KEY: 'APIrealkey',
    LIVEKIT_API_SECRET: 'a-real-livekit-secret',
    R2_ENDPOINT: 'https://files.example.org',
    R2_ACCOUNT_ID: 'account',
    R2_ACCESS_KEY_ID: 'real-key',
    R2_SECRET_ACCESS_KEY: 'real-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'https://files.example.org/klang',
    WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
    APP_SIGNING_KEY_KEY: 'WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo=',
  };
  const CLOUD = {
    ...API,
    STRIPE_SECRET_KEY: 'sk_live_51RealKey',
    STRIPE_WEBHOOK_SECRET: 'whsec_RealSecret',
  };
  const PRODUCTION = { NODE_ENV: 'production' };
  const BOTS = { DATABASE_URL: 'postgres://x', VALKEY_URL: 'redis://x' };

  it('is required in production by the three processes, with no default', () => {
    const api = apiEnvSchema.safeParse({ ...CLOUD, ...PRODUCTION });
    expect(api.error?.issues.map((issue) => issue.path[0])).toEqual(['KLANG_EDITION']);
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, ...PRODUCTION }).success).toBe(false);
    const botGateway = {
      ...BOTS,
      ...PRODUCTION,
      BOT_GATEWAY_PUBLIC_URL: 'wss://bot-gateway.klang.gg',
    };
    expect(botGatewayEnvSchema.safeParse(botGateway).success).toBe(false);
    expect(botGatewayEnvSchema.parse({ ...botGateway, KLANG_EDITION: 'cloud' }).KLANG_EDITION).toBe(
      'cloud',
    );
    expect(
      gatewayEnvSchema.parse({ ...MINIMAL, ...PRODUCTION, KLANG_EDITION: 'self' }).KLANG_EDITION,
    ).toBe('self');
    expect(
      apiEnvSchema.parse({ ...CLOUD, ...PRODUCTION, KLANG_EDITION: 'cloud' }).KLANG_EDITION,
    ).toBe('cloud');
    // An unknown one, never.
    expect(apiEnvSchema.safeParse({ ...CLOUD, KLANG_EDITION: 'free' }).success).toBe(false);
  });

  it('is cloud by default in development and the tests, as the stacks always were', () => {
    expect(apiEnvSchema.parse(CLOUD).KLANG_EDITION).toBe('cloud');
    expect(gatewayEnvSchema.parse(MINIMAL).KLANG_EDITION).toBe('cloud');
    expect(botGatewayEnvSchema.parse(BOTS).KLANG_EDITION).toBe('cloud');
    // Empty, like a reference to a variable that does not exist: not set.
    expect(apiEnvSchema.parse({ ...CLOUD, KLANG_EDITION: '' }).KLANG_EDITION).toBe('cloud');
  });

  it('self starts in production without Stripe, and refuses Stripe and the Overture Pass', () => {
    const self = { ...API, ...PRODUCTION, KLANG_EDITION: 'self' };
    const parsed = apiEnvSchema.safeParse(self);
    expect(parsed.error?.issues).toBeUndefined();
    expect(parsed.data?.STRIPE_SECRET_KEY).toBe('dev');
    // The same without Stripe in Cloud: no.
    expect(apiEnvSchema.safeParse({ ...API, ...PRODUCTION, KLANG_EDITION: 'cloud' }).success).toBe(
      false,
    );
    for (const [name, value] of [
      ['STRIPE_SECRET_KEY', 'sk_live_51RealKey'],
      ['STRIPE_WEBHOOK_SECRET', 'whsec_RealSecret'],
      ['OVERTURE_SERVER_ID', '123'],
    ] as const) {
      const result = apiEnvSchema.safeParse({ ...self, [name]: value });
      expect(
        result.error?.issues.map((issue) => issue.path[0]),
        name,
      ).toEqual([name]);
    }
  });

  it('the self-only variables stop a Cloud process', () => {
    for (const [name, value] of [
      ['DISCOVERY_ENABLED', 'true'],
      ['TERMS_URL', 'https://example.org/terms'],
      ['PRIVACY_URL', 'https://example.org/privacy'],
      ['LIMIT_UPLOAD_MB', '10'],
      ['LIMIT_SCREEN_SHARE', '720p30'],
      ['BOTS_BETA', 'true'],
    ] as const) {
      expect(apiEnvSchema.safeParse({ ...CLOUD, [name]: value }).success, name).toBe(false);
      expect(
        apiEnvSchema.safeParse({ ...API, KLANG_EDITION: 'self', [name]: value }).success,
        name,
      ).toBe(true);
    }
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, LIMIT_CAMERA: '720p30' }).success).toBe(false);
  });

  it('the limits only lower: within Pro’s and the best tier’s', () => {
    const self = { ...API, KLANG_EDITION: 'self' };
    for (const [name, value] of [
      ['LIMIT_UPLOAD_MB', '501'],
      ['LIMIT_STORAGE_GB', '101'],
      ['LIMIT_CAMERA', '1080p60'],
      ['LIMIT_SCREEN_SHARE', '4k'],
      ['LIMIT_VOICE_KBPS', '320'],
      ['LIMIT_STREAMS_PER_CHANNEL', '0'],
    ] as const) {
      expect(apiEnvSchema.safeParse({ ...self, [name]: value }).success, name).toBe(false);
    }
  });

  it('what the web is told: Cloud’s, always the same; a self install’s, from its variables', () => {
    expect(instanceInfoOf(apiEnvSchema.parse(CLOUD), {})).toEqual(CLOUD_INSTANCE);
    const bare = apiEnvSchema.parse({ ...API, KLANG_EDITION: 'self' });
    expect(instanceInfoOf(bare, {})).toEqual({
      edition: 'self',
      billing: false,
      discovery: false,
      email: false,
      termsUrl: null,
      privacyUrl: null,
      contactEmail: null,
      limits: {},
      bots: false,
    });
    const configured = gatewayEnvSchema.parse({
      ...MINIMAL,
      KLANG_EDITION: 'self',
      DISCOVERY_ENABLED: 'true',
      TERMS_URL: 'https://example.org/terms',
      PRIVACY_URL: 'https://example.org/privacy',
      LIMIT_UPLOAD_MB: '50',
      LIMIT_STORAGE_GB: '5',
      LIMIT_SCREEN_SHARE: '1080p30',
      LIMIT_CAMERA: '720p30',
      LIMIT_VOICE_KBPS: '128',
      LIMIT_STREAMS_PER_CHANNEL: '3',
    });
    expect(instanceInfoOf(configured, { SMTP_URL: 'smtp://mail.example.org' })).toEqual({
      edition: 'self',
      billing: false,
      discovery: true,
      email: true,
      termsUrl: 'https://example.org/terms',
      privacyUrl: 'https://example.org/privacy',
      contactEmail: null,
      limits: {
        maxUploadBytes: 50 * 1024 * 1024,
        maxStorageBytes: 5 * 1024 * 1024 * 1024,
        maxScreenShareQuality: { width: 1920, height: 1080, fps: 30 },
        maxCameraQuality: { width: 1280, height: 720, fps: 30 },
        maxVoiceBitrate: 128_000,
        maxSimultaneousStreams: 3,
      },
      bots: false,
    });
    expect(instanceInfoOf(configured, { RESEND_API_KEY: 're_x' }).email).toBe(true);
    // Where to write: any edition, from the environment, never from the code.
    const contact = { CONTACT_EMAIL: 'contact@example.test' };
    expect(instanceInfoOf(apiEnvSchema.parse({ ...CLOUD, ...contact }), {}).contactEmail).toBe(
      'contact@example.test',
    );
    expect(apiEnvSchema.safeParse({ ...CLOUD, CONTACT_EMAIL: 'not an address' }).success).toBe(
      false,
    );
    expect(discoveryEnabled(apiEnvSchema.parse(CLOUD))).toBe(true);
    expect(discoveryEnabled(bare)).toBe(false);
  });

  it('bots: on in Cloud and off in a self install unless set, in the API and the bot gateway (0.0.31)', () => {
    const botGateway = { ...BOTS, BOT_GATEWAY_PUBLIC_URL: 'wss://chat.example.org/bot-gateway' };
    // Unset, or empty as the kit's compose passes it: each edition's default.
    for (const unset of [{}, { BOTS_ENABLED: '' }]) {
      expect(apiEnvSchema.parse({ ...CLOUD, ...unset }).BOTS_ENABLED).toBe(true);
      expect(apiEnvSchema.parse({ ...API, KLANG_EDITION: 'self', ...unset }).BOTS_ENABLED).toBe(
        false,
      );
      expect(botGatewayEnvSchema.parse({ ...botGateway, ...unset }).BOTS_ENABLED).toBe(true);
      expect(
        botGatewayEnvSchema.parse({ ...botGateway, KLANG_EDITION: 'self', ...unset }).BOTS_ENABLED,
      ).toBe(false);
    }
    // Set, it wins in both editions.
    expect(apiEnvSchema.parse({ ...CLOUD, BOTS_ENABLED: 'false' }).BOTS_ENABLED).toBe(false);
    expect(
      apiEnvSchema.parse({ ...API, KLANG_EDITION: 'self', BOTS_ENABLED: 'true' }).BOTS_ENABLED,
    ).toBe(true);
    expect(
      botGatewayEnvSchema.parse({ ...botGateway, KLANG_EDITION: 'self', BOTS_ENABLED: 'true' })
        .BOTS_ENABLED,
    ).toBe(true);
    expect(apiEnvSchema.safeParse({ ...CLOUD, BOTS_ENABLED: 'yes' }).success).toBe(false);
  });

  it('the web is told whether bots exist, from the same switch in the API and the gateway (0.0.31)', () => {
    const selfApi = { ...API, KLANG_EDITION: 'self' };
    const selfGateway = { ...MINIMAL, KLANG_EDITION: 'self' };
    // Unset (or empty, as the kit's compose passes it): on in Cloud, off in a self install.
    for (const unset of [{}, { BOTS_ENABLED: '' }]) {
      expect(instanceInfoOf(apiEnvSchema.parse({ ...CLOUD, ...unset }), {}).bots).toBe(true);
      expect(instanceInfoOf(gatewayEnvSchema.parse({ ...MINIMAL, ...unset }), {}).bots).toBe(true);
      expect(instanceInfoOf(apiEnvSchema.parse({ ...selfApi, ...unset }), {}).bots).toBe(false);
      expect(instanceInfoOf(gatewayEnvSchema.parse({ ...selfGateway, ...unset }), {}).bots).toBe(
        false,
      );
    }
    // Set, it wins in both editions, and the API and the gateway say the same.
    for (const [value, expected] of [
      ['true', true],
      ['false', false],
    ] as const) {
      const set = { BOTS_ENABLED: value };
      expect(instanceInfoOf(apiEnvSchema.parse({ ...selfApi, ...set }), {}).bots).toBe(expected);
      expect(instanceInfoOf(gatewayEnvSchema.parse({ ...selfGateway, ...set }), {}).bots).toBe(
        expected,
      );
      expect(instanceInfoOf(apiEnvSchema.parse({ ...CLOUD, ...set }), {}).bots).toBe(expected);
      expect(instanceInfoOf(gatewayEnvSchema.parse({ ...MINIMAL, ...set }), {}).bots).toBe(
        expected,
      );
    }
    expect(gatewayEnvSchema.safeParse({ ...MINIMAL, BOTS_ENABLED: 'yes' }).success).toBe(false);
  });

  it('gateway connections per IP: 10 in Cloud and 60 in a self install unless set (0.0.31)', () => {
    for (const unset of [{}, { GATEWAY_CONNECTIONS_PER_5_MIN: '' }]) {
      expect(gatewayEnvSchema.parse({ ...MINIMAL, ...unset }).GATEWAY_CONNECTIONS_PER_5_MIN).toBe(
        10,
      );
      expect(
        gatewayEnvSchema.parse({ ...MINIMAL, KLANG_EDITION: 'self', ...unset })
          .GATEWAY_CONNECTIONS_PER_5_MIN,
      ).toBe(60);
    }
    for (const edition of ['cloud', 'self'] as const) {
      expect(
        gatewayEnvSchema.parse({
          ...MINIMAL,
          KLANG_EDITION: edition,
          GATEWAY_CONNECTIONS_PER_5_MIN: '25',
        }).GATEWAY_CONNECTIONS_PER_5_MIN,
      ).toBe(25);
    }
    expect(
      gatewayEnvSchema.safeParse({ ...MINIMAL, GATEWAY_CONNECTIONS_PER_5_MIN: '0' }).success,
    ).toBe(false);
  });
});

describe('email over SMTP (Klang 0.0.30, docs/14)', () => {
  const base = {
    WEB_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3001',
    GATEWAY_PUBLIC_URL: 'ws://localhost:3002',
    LIVEKIT_URL: 'ws://localhost:7880',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'secret',
    R2_ENDPOINT: 'http://localhost:9000',
    R2_ACCOUNT_ID: 'dev',
    R2_ACCESS_KEY_ID: 'klangdev',
    R2_SECRET_ACCESS_KEY: 'klang-dev-secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'http://localhost:9000/bucket',
    WEBHOOK_TOKEN_KEY: 'a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE=',
  };

  it('takes smtp:// and smtps:// URLs, with EMAIL_FROM', () => {
    for (const url of ['smtp://user:pass@mail.example.org:587', 'smtps://mail.example.org']) {
      const env = apiEnvSchema.parse({
        ...base,
        SMTP_URL: url,
        EMAIL_FROM: 'Klang <hi@example.org>',
      });
      expect(env.SMTP_URL).toBe(url);
    }
  });

  it('refuses anything else, and SMTP without a sender', () => {
    for (const url of ['https://mail.example.org', 'mail.example.org:587', 'smtp://']) {
      const result = apiEnvSchema.safeParse({ ...base, SMTP_URL: url, EMAIL_FROM: 'x <a@b.c>' });
      expect(result.success).toBe(false);
    }
    const noSender = apiEnvSchema.safeParse({ ...base, SMTP_URL: 'smtp://mail.example.org' });
    expect(noSender.error?.issues.map((issue) => issue.path[0])).toEqual(['EMAIL_FROM']);
  });

  it('empty is unset, like any optional', () => {
    expect(apiEnvSchema.parse({ ...base, SMTP_URL: '' }).SMTP_URL).toBeUndefined();
  });
});

describe('the self-hosting pass (Klang 0.0.30, docs/09)', () => {
  const SELF = {
    NODE_ENV: 'production',
    KLANG_EDITION: 'self',
    WEB_ORIGIN: 'https://chat.example.org',
    DATABASE_URL: 'postgres://klang:0f3a9c@postgres:5432/klang',
    VALKEY_URL: 'redis://valkey:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'https://chat.example.org',
    GATEWAY_PUBLIC_URL: 'wss://chat.example.org/gateway',
    BOT_GATEWAY_PUBLIC_URL: 'wss://chat.example.org/bot-gateway',
    LIVEKIT_URL: 'wss://voice.example.org',
    LIVEKIT_API_KEY: 'APIrealkey',
    LIVEKIT_API_SECRET: 'a-real-livekit-secret',
    R2_ENDPOINT: 'https://files.example.org',
    R2_ACCOUNT_ID: 'self',
    R2_ACCESS_KEY_ID: 'klang0123',
    R2_SECRET_ACCESS_KEY: 'real-secret',
    R2_BUCKET: 'klang-attachments',
    R2_PUBLIC_BASE_URL: 'https://files.example.org/klang-attachments',
    WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
    APP_SIGNING_KEY_KEY: 'WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo=',
  };

  it('a production process refuses a change-me left from the kit’s .env.example', () => {
    expect(apiEnvSchema.safeParse(SELF).success).toBe(true);
    for (const [name, value] of [
      ['LIVEKIT_API_KEY', 'change-me'],
      ['LIVEKIT_API_SECRET', 'change-me'],
      ['R2_ACCESS_KEY_ID', 'change-me'],
      ['R2_SECRET_ACCESS_KEY', ' change-me'],
      // POSTGRES_PASSWORD travels inside the URL.
      ['DATABASE_URL', 'postgres://klang:change-me@postgres:5432/klang'],
    ] as const) {
      const result = apiEnvSchema.safeParse({ ...SELF, [name]: value });
      expect(result.success, name).toBe(false);
      expect(
        result.error?.issues.some((issue) => issue.path[0] === name),
        name,
      ).toBe(true);
      // Outside production, as any development value.
      expect(
        apiEnvSchema.safeParse({ ...SELF, NODE_ENV: 'development', [name]: value }).success,
        name,
      ).toBe(true);
    }
    expect(
      gatewayEnvSchema.safeParse({
        ...MINIMAL,
        NODE_ENV: 'production',
        KLANG_EDITION: 'self',
        LIVEKIT_API_SECRET: 'change-me',
      }).success,
    ).toBe(false);
    const bots = {
      NODE_ENV: 'production',
      KLANG_EDITION: 'self',
      VALKEY_URL: 'redis://valkey:6379',
      BOT_GATEWAY_PUBLIC_URL: 'wss://chat.example.org/bot-gateway',
    };
    expect(
      botGatewayEnvSchema.safeParse({ ...bots, DATABASE_URL: SELF.DATABASE_URL }).success,
    ).toBe(true);
    expect(
      botGatewayEnvSchema.safeParse({
        ...bots,
        DATABASE_URL: 'postgres://klang:change-me@postgres:5432/klang',
      }).success,
    ).toBe(false);
    // A value that only contains the word is someone's real secret.
    expect(
      apiEnvSchema.safeParse({ ...SELF, LIVEKIT_API_SECRET: 'please-change-me-x' }).success,
    ).toBe(true);
  });

  it('Valkey’s password travels in its URL, and a change-me there stops all three (0.0.31)', () => {
    // The kit's form: an empty user, the password, the service's name.
    const withPassword = 'redis://:0f3a9c@valkey:6379';
    const left = 'redis://:change-me@valkey:6379';
    expect(apiEnvSchema.safeParse({ ...SELF, VALKEY_URL: withPassword }).success).toBe(true);
    const refused = apiEnvSchema.safeParse({ ...SELF, VALKEY_URL: left });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((issue) => issue.path[0])).toEqual(['VALKEY_URL']);
    // The message names the variable, never its value (it carries the password).
    expect(JSON.stringify(refused.error?.issues)).not.toContain('redis://');
    const gateway = {
      ...MINIMAL,
      NODE_ENV: 'production',
      KLANG_EDITION: 'self',
      DATABASE_URL: SELF.DATABASE_URL,
    };
    expect(gatewayEnvSchema.safeParse({ ...gateway, VALKEY_URL: withPassword }).success).toBe(true);
    expect(gatewayEnvSchema.safeParse({ ...gateway, VALKEY_URL: left }).success).toBe(false);
    const bots = {
      NODE_ENV: 'production',
      KLANG_EDITION: 'self',
      DATABASE_URL: SELF.DATABASE_URL,
      BOT_GATEWAY_PUBLIC_URL: 'wss://chat.example.org/bot-gateway',
    };
    expect(botGatewayEnvSchema.safeParse({ ...bots, VALKEY_URL: withPassword }).success).toBe(true);
    expect(botGatewayEnvSchema.safeParse({ ...bots, VALKEY_URL: left }).success).toBe(false);
  });

  it('the shared-IP rule of the sign-up blocks defaults to Klang Cloud’s values', () => {
    const env = apiEnvSchema.parse({
      ...SELF,
      KLANG_EDITION: 'cloud',
      STRIPE_SECRET_KEY: 'sk_live_51RealKey',
      STRIPE_WEBHOOK_SECRET: 'whsec_RealSecret',
    });
    expect(env.SIGNUP_SHARED_IP_MIN_DEVICES).toBe(3);
    expect(env.SIGNUP_SHARED_IP_WINDOW_DAYS).toBe(30);
    const own = apiEnvSchema.parse({
      ...SELF,
      SIGNUP_SHARED_IP_MIN_DEVICES: '8',
      SIGNUP_SHARED_IP_WINDOW_DAYS: '14',
    });
    expect(own.SIGNUP_SHARED_IP_MIN_DEVICES).toBe(8);
    expect(own.SIGNUP_SHARED_IP_WINDOW_DAYS).toBe(14);
    expect(apiEnvSchema.safeParse({ ...SELF, SIGNUP_SHARED_IP_MIN_DEVICES: '0' }).success).toBe(
      false,
    );
    expect(apiEnvSchema.safeParse({ ...SELF, SIGNUP_SHARED_IP_WINDOW_DAYS: '400' }).success).toBe(
      false,
    );
  });
});

describe('the phone app’s notifications (Klang 0.0.32, docs/19 M2)', () => {
  const API = {
    WEB_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://x@y/z',
    VALKEY_URL: 'redis://localhost:6379',
    BETTER_AUTH_SECRET: 'a-real-secret-of-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3001',
    GATEWAY_PUBLIC_URL: 'ws://localhost:3002',
    LIVEKIT_URL: 'ws://localhost:7880',
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'secret',
    R2_ENDPOINT: 'http://localhost:9000',
    R2_ACCOUNT_ID: 'account',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_BASE_URL: 'http://localhost:9000/bucket',
    WEBHOOK_TOKEN_KEY: 'q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=',
  };
  // A stand-in with a key's shape and no key in it, built when the test runs: written whole, the
  // public export's secret checks (gitleaks) would take it for one (docs/14).
  const KIND = ['PRIVATE', 'KEY'].join(' ');
  const P8 = `-----BEGIN ${KIND}-----\nMIGT\n-----END ${KIND}-----`;

  it('off without them; APNs’ three go together, and the key keeps its line breaks', () => {
    expect(apiEnvSchema.parse(API).APNS_KEY_ID).toBeUndefined();
    const apns = { APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456', APNS_PRIVATE_KEY: P8 };
    const parsed = apiEnvSchema.parse({ ...API, ...apns });
    expect(parsed.APNS_PRIVATE_KEY).toBe(P8);
    expect(parsed.APNS_ENVIRONMENT).toBe('production');
    expect(apiEnvSchema.safeParse({ ...API, APNS_KEY_ID: 'ABC123DEFG' }).success).toBe(false);
    expect(apiEnvSchema.safeParse({ ...API, ...apns, APNS_PRIVATE_KEY: 'not a key' }).success).toBe(
      false,
    );
  });

  it('FCM’s service account, read from its JSON', () => {
    const account = JSON.stringify({
      type: 'service_account',
      project_id: 'klang-test',
      client_email: 'push@klang-test.iam.gserviceaccount.com',
      private_key: P8,
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    expect(
      apiEnvSchema.parse({ ...API, FCM_SERVICE_ACCOUNT: account }).FCM_SERVICE_ACCOUNT,
    ).toEqual({
      projectId: 'klang-test',
      clientEmail: 'push@klang-test.iam.gserviceaccount.com',
      privateKey: P8,
      tokenUri: 'https://oauth2.googleapis.com/token',
    });
    expect(apiEnvSchema.safeParse({ ...API, FCM_SERVICE_ACCOUNT: '{"nope":1}' }).success).toBe(
      false,
    );
  });
});
