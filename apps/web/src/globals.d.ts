/** What `vite.config.ts` defines at build time (`define`). See lib/env.ts. */
declare const __KLANG_CDN__: string | undefined;
/** `LIVEKIT_URL`, the voice server's: to prewarm the connection (lib/voice.ts). */
declare const __KLANG_LIVEKIT__: string | undefined;
/** Klang's version (the root package.json, docs/13, versions). */
declare const __KLANG_VERSION__: string | undefined;
/** The landing (`LANDING_ORIGIN`; in production, https://klang.gg): download the app. */
declare const __KLANG_LANDING__: string | undefined;
/** `KLANG_EDITION` when building (docs/14): `self` for a self-hosted install, `cloud` otherwise. */
declare const __KLANG_EDITION__: string | undefined;
/** A self build for any domain (0.0.30, docs/14): the API is the page's origin. See lib/env.ts. */
declare const __KLANG_ANY_DOMAIN__: boolean | undefined;
