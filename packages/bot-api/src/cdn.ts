/**
 * The bots' images (Klang 0.0.27; docs/12, 12.6): the hash Discord's objects carry, and the path
 * a library builds from it on the compatible CDN (`media.klangcdn.com`, `apps/media-cdn`) back to
 * the object in storage. Both directions live here, so they can't drift apart, and both are pure:
 * the Worker maps a path to a storage key **without a database**.
 *
 * Where each image is stored (apps/api/src/avatars.ts, emojis.ts, stickers.ts):
 *
 * | Image | Storage key | Path a library builds |
 * |---|---|---|
 * | A person's avatar | `avatars/<user>/<file>` | `avatars/{user}/{hash}.{ext}` |
 * | A bot's avatar (its application's icon) | `app-icons/<app>/<file>` | `avatars/{bot}/{hash}.{ext}` (the bot's id is the app's) |
 * | A webhook's avatar | `webhooks/<webhook>/<file>` | `avatars/{webhook}/{hash}.{ext}` |
 * | A person's banner | `banners/<user>/<file>` | `banners/{user}/{hash}.{ext}` |
 * | A server's banner | `banners-de-servidor/<guild>/<file>` | `banners/{guild}/{hash}.{ext}` |
 * | A server's icon | `iconos/<guild>/<file>` | `icons/{guild}/{hash}.{ext}` |
 * | An application's icon | `app-icons/<app>/<file>` | `app-icons/{app}/{hash}.{ext}` |
 * | A custom emoji | `emojis/<emoji>` | `emojis/{emoji}.{ext}` |
 * | A sticker | `stickers/<sticker>` | `stickers/{sticker}.{ext}` |
 *
 * `<file>` is always `<snowflake>.<ext>`, with `a_` in front if it moves. Its extension and its
 * folder aren't in the path a library builds, so **the hash carries them**:
 * `[a_]<snowflake>_<ext>[_<mark>]`, where the mark names a folder that isn't the route's own
 * (`app`, `webhook`, `guild`). For example `a_2918374650123_gif` (a person's animated avatar) or
 * `2918374650123_png_app` (a bot's). `a_` stays first, where Discord's libraries look for it.
 * The same image always gives the same hash, and a new image a new one.
 *
 * Ids in a path are compatible or internal (`fromAnyId`, docs/12, 11.1). The extension a library
 * asks for and its `?size=` are ignored: the Worker serves the stored file, as it is.
 */
import { fromAnyId } from '@klang/shared/snowflake';

/** The extensions stored images carry (`extensionOf` in `@klang/shared/images`). */
const STORED_EXTENSION = '(png|jpg|webp|gif)';

/** A folder that isn't a route's own, and its mark in the hash. */
const MARK_OF_FOLDER: ReadonlyMap<string, string> = new Map([
  ['avatars', ''],
  ['banners', ''],
  ['iconos', ''], // spanish-ok: R2 prefix of the objects already stored
  ['app-icons', 'app'],
  ['webhooks', 'webhook'],
  ['banners-de-servidor', 'guild'], // spanish-ok: R2 prefix of the objects already stored
]);

/** The CDN's routes with an owner and a hash: each mark they take → the folder it reaches. */
const ROUTES: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    'avatars',
    new Map([
      ['', 'avatars'],
      ['app', 'app-icons'],
      ['webhook', 'webhooks'],
    ]),
  ],
  [
    'banners',
    new Map([
      ['', 'banners'],
      ['guild', 'banners-de-servidor'], // spanish-ok: R2 prefix of the objects already stored
    ]),
  ],
  ['icons', new Map([['', 'iconos']])], // spanish-ok: R2 prefix of the objects already stored
  ['app-icons', new Map([['app', 'app-icons']])],
]);

/** The CDN's routes with only an id: the folder, where the object's name is the id. */
const BY_ID: ReadonlyMap<string, string> = new Map([
  ['emojis', 'emojis'],
  ['stickers', 'stickers'],
]);

/** How many default avatars there are (`embed/avatars/{0-5}.png`), as in Discord. */
export const DEFAULT_AVATAR_COUNT = 6;

const STORED_FILE = new RegExp(`^(a_)?(\\d{1,20})\\.${STORED_EXTENSION}$`);
const HASH = new RegExp(`^(a_)?(\\d{1,20})_${STORED_EXTENSION}(?:_(app|webhook|guild))?$`);
const ID = /^\d{1,20}$/;
/** What a library may ask for: Discord's image extensions. Any of them gets the stored file. */
const REQUESTED_FILE = /^([^.]+)\.(?:png|jpg|jpeg|webp|gif|avif)$/;

/**
 * An image's hash, as Discord's objects carry it (`avatar`, `icon`, `banner`): from its public
 * URL, the file's name with its extension and, if it isn't in the route's own folder, its mark
 * (above). `null` without an image, and also for an image the compatible CDN can't serve (one
 * from another site, such as a webhook message's `avatar_url`): a library then shows the default
 * avatar instead of an address that doesn't load.
 */
export function imageHash(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  const parts = url.replace(/[?#][\s\S]*$/, '').split('/');
  if (parts.length < 3) return null;
  const [folder = '', owner = '', file = ''] = parts.slice(-3);
  const mark = MARK_OF_FOLDER.get(folder);
  const match = STORED_FILE.exec(file);
  if (mark === undefined || !ID.test(owner) || match === null) return null;
  const [, animated = '', snowflake = '', extension = ''] = match;
  return `${animated}${snowflake}_${extension}${mark === '' ? '' : `_${mark}`}`;
}

/** What a path of the compatible CDN is: an object in storage, or a default avatar. */
export type MediaObject =
  | { readonly kind: 'stored'; readonly key: string }
  | { readonly kind: 'default-avatar'; readonly index: number };

function internal(raw: string): string | null {
  if (!ID.test(raw)) return null;
  return fromAnyId(BigInt(raw))?.toString() ?? null;
}

/** `{name}.{ext}` → the name, if the extension is an image's. */
function nameOf(file: string): string | null {
  return REQUESTED_FILE.exec(file)?.[1] ?? null;
}

/**
 * A path of the compatible CDN (`URL.pathname`, without the query) → what it serves, or `null`
 * (404): an unknown route, a hash that isn't ours, an id that isn't one. Strict on every segment,
 * so nothing but the folders above can be reached: never attachments (`adjuntos/`), never
 * `pending/`, never `..` (a `URL` has already resolved it, and what's left doesn't match).
 */
export function mediaObjectOf(pathname: string): MediaObject | null {
  const [root, route = '', ...rest] = pathname.split('/');
  if (root !== '') return null;

  if (rest.length === 1) {
    const folder = BY_ID.get(route);
    const name = nameOf(rest[0] ?? '');
    const id = name === null ? null : internal(name);
    return folder === undefined || id === null ? null : { kind: 'stored', key: `${folder}/${id}` };
  }

  if (rest.length !== 2) return null;
  const [second = '', file = ''] = rest;

  if (route === 'embed' && second === 'avatars') {
    const name = nameOf(file);
    const index = name !== null && /^\d$/.test(name) ? Number(name) : -1;
    return index >= 0 && index < DEFAULT_AVATAR_COUNT ? { kind: 'default-avatar', index } : null;
  }

  const marks = ROUTES.get(route);
  const owner = internal(second);
  const name = nameOf(file);
  const hash = name === null ? null : HASH.exec(name);
  if (marks === undefined || owner === null || hash === null) return null;
  const [, animated = '', snowflake = '', extension = '', mark = ''] = hash;
  const folder = marks.get(mark);
  if (folder === undefined) return null;
  return { kind: 'stored', key: `${folder}/${owner}/${animated}${snowflake}.${extension}` };
}
