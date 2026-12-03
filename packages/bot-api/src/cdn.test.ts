import { COMPAT_ID_OFFSET } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { DEFAULT_AVATAR_COUNT, imageHash, mediaObjectOf } from './cdn.js';
import { compatId } from './ids.js';
import {
  ANA_ID,
  BOT_ID,
  EMOJI_ID,
  GUILD_ID,
  STICKER_ID,
  WEBHOOK_ID,
  idAt,
} from './testing/fixtures.js';
import { toApiApplication, toApiUser, webhookApiUser } from './users.js';

const R2 = 'https://cdn.klangcdn.com';
const FILE = idAt(40);

/** What a library builds from an object's id and hash, as discord.js does by default. */
function path(route: string, id: string, hash: string, extension = 'webp'): string {
  return `/${route}/${id}/${hash}.${extension}`;
}

/** The storage key a path reaches, or `null`. */
function keyOf(pathname: string): string | null {
  const object = mediaObjectOf(pathname);
  return object?.kind === 'stored' ? object.key : null;
}

describe('imageHash', () => {
  it('a person’s avatar and banner, a server’s icon: the file, its extension in the hash', () => {
    expect(imageHash(`${R2}/avatars/${ANA_ID}/${FILE}.png`)).toBe(`${FILE}_png`);
    expect(imageHash(`${R2}/avatars/${ANA_ID}/a_${FILE}.gif?size=64#x`)).toBe(`a_${FILE}_gif`);
    expect(imageHash(`${R2}/banners/${ANA_ID}/${FILE}.jpg`)).toBe(`${FILE}_jpg`);
    // spanish-ok: R2 prefix of the objects already stored
    expect(imageHash(`${R2}/iconos/${GUILD_ID}/a_${FILE}.webp`)).toBe(`a_${FILE}_webp`);
  });

  it('a folder that isn’t the route’s own carries its mark, after `a_`', () => {
    expect(imageHash(`${R2}/app-icons/${BOT_ID}/${FILE}.png`)).toBe(`${FILE}_png_app`);
    expect(imageHash(`${R2}/webhooks/${WEBHOOK_ID}/${FILE}.webp`)).toBe(`${FILE}_webp_webhook`);
    // spanish-ok: R2 prefix of the objects already stored
    expect(imageHash(`${R2}/banners-de-servidor/${GUILD_ID}/a_${FILE}.gif`)).toBe(
      `a_${FILE}_gif_guild`,
    );
  });

  it('the same image, the same hash, whatever the host (development or production)', () => {
    const a = imageHash(`http://localhost:9000/klang-attachments/avatars/${ANA_ID}/${FILE}.png`);
    expect(a).toBe(imageHash(`${R2}/avatars/${ANA_ID}/${FILE}.png`));
  });

  it('nothing without an image, or for one the compatible CDN can’t serve', () => {
    expect(imageHash(null)).toBeNull();
    expect(imageHash(undefined)).toBeNull();
    expect(imageHash(`${R2}/avatars/${ANA_ID}/`)).toBeNull();
    // Another site's, through the image proxy (a webhook message's `avatar_url`).
    expect(imageHash('https://img.klangcdn.com/abc/aHR0cHM6Ly94LmNvbS9hLnBuZw')).toBeNull();
    // Attachments are never an object's image.
    expect(imageHash(`${R2}/adjuntos/${ANA_ID}/${FILE}-abc.png`)).toBeNull(); // spanish-ok: R2 prefix
    expect(imageHash(`${R2}/avatars/${ANA_ID}/${FILE}.svg`)).toBeNull();
    expect(imageHash(`${R2}/avatars/not-an-id/${FILE}.png`)).toBeNull();
    expect(imageHash(`${R2}/avatars/${ANA_ID}/b_${FILE}.png`)).toBeNull();
    expect(imageHash('noext')).toBeNull();
  });
});

describe('mediaObjectOf', () => {
  it('each kind of image, from the compatible id and its hash back to its key', () => {
    const cases: [string, string, string][] = [
      ['avatars', `avatars/${ANA_ID}/a_${FILE}.gif`, ANA_ID],
      ['avatars', `app-icons/${BOT_ID}/${FILE}.png`, BOT_ID],
      ['avatars', `webhooks/${WEBHOOK_ID}/${FILE}.webp`, WEBHOOK_ID],
      ['banners', `banners/${ANA_ID}/${FILE}.jpg`, ANA_ID],
      ['banners', `banners-de-servidor/${GUILD_ID}/a_${FILE}.webp`, GUILD_ID], // spanish-ok: R2 prefix
      ['icons', `iconos/${GUILD_ID}/${FILE}.png`, GUILD_ID], // spanish-ok: R2 prefix
      ['app-icons', `app-icons/${BOT_ID}/${FILE}.png`, BOT_ID],
    ];
    for (const [route, key, owner] of cases) {
      const hash = imageHash(`${R2}/${key}`);
      expect(hash).not.toBeNull();
      // The extension asked for doesn't matter: the stored file is served.
      for (const extension of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']) {
        expect(keyOf(path(route, compatId(owner), hash ?? '', extension))).toBe(key);
      }
      // The internal id works too, as everywhere on the bots' side (docs/12, 11.1).
      expect(keyOf(path(route, owner, hash ?? ''))).toBe(key);
    }
  });

  it('what the converters put in the objects loads where a library asks for it', () => {
    const user = toApiUser({
      id: ANA_ID,
      username: 'ana',
      displayName: 'Ana',
      avatarUrl: `${R2}/avatars/${ANA_ID}/a_${FILE}.webp`,
      bannerUrl: `${R2}/banners/${ANA_ID}/${FILE}.png`,
      accentColor: null,
      flags: '0',
      bot: false,
    });
    expect(keyOf(path('avatars', user.id, user.avatar ?? '', 'gif'))).toBe(
      `avatars/${ANA_ID}/a_${FILE}.webp`,
    );
    expect(keyOf(path('banners', user.id, user.banner ?? ''))).toBe(
      `banners/${ANA_ID}/${FILE}.png`,
    );
    const bot = {
      id: BOT_ID,
      username: 'bot',
      displayName: 'Bot',
      avatarUrl: `${R2}/app-icons/${BOT_ID}/${FILE}.png`,
      bannerUrl: null,
      accentColor: null,
      flags: '0',
      bot: true,
    };
    const application = toApiApplication({
      id: BOT_ID,
      name: 'Bot',
      description: '',
      iconUrl: bot.avatarUrl,
      flags: 0,
      bot,
      owner: bot,
    });
    expect(keyOf(path('avatars', application.bot?.id ?? '', application.bot?.avatar ?? ''))).toBe(
      `app-icons/${BOT_ID}/${FILE}.png`,
    );
    expect(keyOf(path('app-icons', application.id, application.icon ?? ''))).toBe(
      `app-icons/${BOT_ID}/${FILE}.png`,
    );
    const author = webhookApiUser({
      id: WEBHOOK_ID,
      name: 'GitHub',
      avatarUrl: `${R2}/webhooks/${WEBHOOK_ID}/${FILE}.png`,
    });
    expect(keyOf(path('avatars', author.id, author.avatar ?? ''))).toBe(
      `webhooks/${WEBHOOK_ID}/${FILE}.png`,
    );
  });

  it('emojis and stickers by their id, whatever the extension', () => {
    expect(keyOf(`/emojis/${compatId(EMOJI_ID)}.webp`)).toBe(`emojis/${EMOJI_ID}`);
    expect(keyOf(`/emojis/${compatId(EMOJI_ID)}.gif`)).toBe(`emojis/${EMOJI_ID}`);
    expect(keyOf(`/emojis/${EMOJI_ID}.png`)).toBe(`emojis/${EMOJI_ID}`);
    expect(keyOf(`/stickers/${compatId(STICKER_ID)}.png`)).toBe(`stickers/${STICKER_ID}`);
    expect(keyOf(`/stickers/${compatId(STICKER_ID)}.gif`)).toBe(`stickers/${STICKER_ID}`);
  });

  it('the default avatars, 0 to 5', () => {
    for (let index = 0; index < DEFAULT_AVATAR_COUNT; index++) {
      expect(mediaObjectOf(`/embed/avatars/${String(index)}.png`)).toEqual({
        kind: 'default-avatar',
        index,
      });
    }
    expect(mediaObjectOf('/embed/avatars/6.png')).toBeNull();
    expect(mediaObjectOf('/embed/avatars/10.png')).toBeNull();
    expect(mediaObjectOf('/embed/avatars/-1.png')).toBeNull();
    expect(mediaObjectOf('/embed/avatars/a.png')).toBeNull();
  });

  it('a mark a route doesn’t take: nothing (a server’s banner is never read as an icon)', () => {
    const id = compatId(GUILD_ID);
    expect(keyOf(path('icons', id, `${FILE}_png_guild`))).toBeNull();
    expect(keyOf(path('icons', id, `${FILE}_png_app`))).toBeNull();
    expect(keyOf(path('banners', id, `${FILE}_png_webhook`))).toBeNull();
    expect(keyOf(path('app-icons', id, `${FILE}_png`))).toBeNull();
    expect(keyOf(path('avatars', id, `${FILE}_png_guild`))).toBeNull();
  });

  it('unknown routes, never attachments nor anything private: nothing', () => {
    const id = compatId(ANA_ID);
    for (const pathname of [
      '/',
      '',
      `/adjuntos/${ANA_ID}/${FILE}-abcdefghijklmnopqrstuv.png`, // spanish-ok: R2 prefix
      `/attachments/${id}/${FILE}/a.png`,
      `/pending/avatars/${ANA_ID}/${FILE}.png`,
      `/temas/${ANA_ID}/${FILE}.png`, // spanish-ok: R2 prefix
      `/guilds/${id}/users/${id}/avatars/${FILE}_png.png`,
      `/role-icons/${id}/${FILE}_png.png`,
      `/channel-icons/${id}/${FILE}_png.png`,
      `/splashes/${id}/${FILE}_png.png`,
      `/emojis/${id}`,
      `/emojis/${id}.svg`,
      `/emojis/${id}.json`,
      `/stickers/${id}.json`,
      `/emojis/x${id}.png`,
      `/avatars/${id}/${FILE}.png`, // the hash of 0.0.26, without its extension
      `/avatars/${id}/${FILE}_png`,
      `/avatars/${id}/${FILE}_svg.png`,
      `/avatars/${id}/${FILE}_png.png/x`,
      `/avatars/${id}/${FILE}_PNG.png`,
      `/avatars/${id}/${FILE}_png.PNG`,
      `/avatars//${FILE}_png.png`,
      `//avatars/${id}/${FILE}_png.png`,
      `/avatars/${id}x/${FILE}_png.png`,
      `/avatars/${id}/x_${FILE}_png.png`,
      `/avatars/${id}/${FILE}_png_other.png`,
      `/avatars/123456789012345678901/${FILE}_png.png`,
      `/Avatars/${id}/${FILE}_png.png`,
      `/constructor/${id}/${FILE}_png.png`,
      `/__proto__/${id}/${FILE}_png.png`,
    ]) {
      expect(mediaObjectOf(pathname), pathname).toBeNull();
    }
  });

  it('`..` and its encodings never get out of a folder', () => {
    const id = compatId(ANA_ID);
    for (const raw of [
      `/avatars/${id}/../../adjuntos/${ANA_ID}/${FILE}.png`, // spanish-ok: R2 prefix
      `/avatars/%2e%2e/%2e%2e/adjuntos/${ANA_ID}/x.png`, // spanish-ok: R2 prefix
      `/avatars/${id}/%2e%2e%2fadjuntos%2fx.png`, // spanish-ok: R2 prefix
      `/avatars/${id}/..%2f..%2fpending%2fx_png.png`,
      `/emojis/..%2f${id}.png`,
      `/emojis/%2e%2e/${id}.png`,
      `/avatars/${id}%2f..%2f..%2fpending/${FILE}_png.png`,
      `/avatars/${id}/${FILE}_png.png%00.html`,
      `/avatars/${id}/${FILE}_png.png;.html`,
    ]) {
      // As the Worker gets it: the path a `URL` leaves.
      const pathname = new URL(`https://media.klangcdn.com${raw}`).pathname;
      expect(mediaObjectOf(pathname), raw).toBeNull();
      expect(mediaObjectOf(raw), raw).toBeNull();
    }
  });

  it('an id below the offset is internal; one past 63 bits isn’t an id', () => {
    expect(keyOf(`/emojis/${(COMPAT_ID_OFFSET + 5n).toString()}.png`)).toBe('emojis/5');
    expect(keyOf(`/emojis/${(1n << 63n).toString()}.png`)).toBeNull();
  });
});
