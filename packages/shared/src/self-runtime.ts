/**
 * A self-hosted install's web and panel, built once for everyone (0.0.30, docs/14).
 *
 * Klang Cloud's builds carry their origins inside (`VITE_API_URL`, `LIVEKIT_URL`,
 * `R2_PUBLIC_BASE_URL`…): the bundle and the content security policy are made for one
 * deployment. The images of the self-hosting kit (`selfhost/`) can't be: whoever runs them
 * picks the domains. So a self build without `VITE_API_URL` is made **for any domain**:
 *
 * - The API and the gateway are the page's own origin (`/api`, `/gateway`): nothing to know.
 * - What lives elsewhere (the files and the voice server, on their own names) goes in
 *   `index.html` with these placeholder hosts, in the CSP `<meta>` and in a JSON block the app
 *   reads before it starts (`<script type="application/json" id="klang-config">`, which runs
 *   nothing, so the CSP doesn't apply to it). The kit's web and panel containers swap the
 *   placeholders for the real hosts when they start (`selfhost/web/render-config.sh`, which
 *   has the same three names): no request more, and the first byte is already right.
 *
 * `.invalid` is reserved (RFC 2606): a placeholder left by mistake resolves nowhere.
 */
export const SELF_PLACEHOLDER_HOSTS = {
  /** The app: the web, the API and the gateways (`KLANG_DOMAIN`). */
  app: 'app.klang-self.invalid',
  /** The files: the S3 store's public reads and signed uploads (`KLANG_FILES_DOMAIN`). */
  files: 'files.klang-self.invalid',
  /** LiveKit (`KLANG_VOICE_DOMAIN`). */
  voice: 'voice.klang-self.invalid',
} as const;

/** The kit's bucket (selfhost/docker-compose.yml): the files' public base is `/<bucket>`. */
export const SELF_BUCKET = 'klang-attachments';

/** The id of the JSON block in `index.html`. */
export const RUNTIME_CONFIG_ID = 'klang-config';

/** What the block carries: the web reads `cdn` and `livekit`, the panel `api` and `web`. */
export interface RuntimeConfig {
  readonly api?: string;
  readonly web?: string;
  readonly cdn?: string;
  readonly livekit?: string;
}

/** The block's contents for a self build, with the placeholders still in. */
export function selfRuntimeConfig(): Required<RuntimeConfig> {
  const app = `https://${SELF_PLACEHOLDER_HOSTS.app}`;
  return {
    api: app,
    web: app,
    cdn: `https://${SELF_PLACEHOLDER_HOSTS.files}/${SELF_BUCKET}`,
    livekit: `wss://${SELF_PLACEHOLDER_HOSTS.voice}`,
  };
}

/** The `<script>` that goes in `index.html`. JSON can't close the element: `<` is escaped. */
export function runtimeConfigTag(config: RuntimeConfig): string {
  const json = JSON.stringify(config).replace(/</g, '\\u003c');
  return `<script type="application/json" id="${RUNTIME_CONFIG_ID}">${json}</script>`;
}

/** What `readRuntimeConfig` needs from `document` (this package has no DOM types). */
export interface ElementLookup {
  getElementById(id: string): { readonly textContent: string | null } | null;
}

/**
 * Reads the block, once, when the bundle loads. Empty without one (Klang Cloud's builds,
 * development, the unit tests) or if it can't be read.
 */
export function readRuntimeConfig(
  doc: ElementLookup | undefined = (globalThis as { document?: ElementLookup }).document,
): RuntimeConfig {
  const text = doc?.getElementById(RUNTIME_CONFIG_ID)?.textContent;
  if (!text) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== 'object' || value === null) return {};
    const config: Record<string, string> = {};
    for (const key of ['api', 'web', 'cdn', 'livekit'] as const) {
      const entry = (value as Record<string, unknown>)[key];
      if (typeof entry === 'string' && /^(https|wss):\/\//.test(entry)) config[key] = entry;
    }
    return config;
  } catch {
    return {};
  }
}
