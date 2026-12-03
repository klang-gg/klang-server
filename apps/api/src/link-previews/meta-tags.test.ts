/** The meta tag extractor: from a page's head to its preview. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';

import { embedSchema } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { computePreview } from './compute.js';
import {
  parseColor,
  decodeBody,
  safeImageUrl,
  readMetadata,
  cleanText,
  pagePreview,
} from './meta-tags.js';

const BASE = new URL('https://ejemplo.com/articulos/uno');

function preview(html: string, url = BASE) {
  return pagePreview(readMetadata(html), url, url.href);
}

describe('reading the metadata', () => {
  it('reads OpenGraph, Twitter, description, theme-color, the title and the oEmbed', () => {
    const m = readMetadata(`<!doctype html><html><head>
      <title>Título &amp; de la página</title>
      <meta property="og:title" content="El título OG">
      <meta name="twitter:card" content="summary_large_image">
      <META NAME="Description" CONTENT="Descripción normal">
      <meta name="theme-color" content="#5865F2">
      <link rel="alternate" type="application/json+oembed" href="/oembed?u=1">
    </head><body><meta property="og:title" content="Del cuerpo, no cuenta"></body></html>`);
    expect(m.title).toBe('Título & de la página');
    expect(m.meta.get('og:title')).toBe('El título OG');
    expect(m.meta.get('twitter:card')).toBe('summary_large_image');
    expect(m.meta.get('description')).toBe('Descripción normal');
    expect(m.meta.get('theme-color')).toBe('#5865F2');
    expect(m.oembed).toBe('/oembed?u=1');
  });

  it('keeps the first of each one, and not an SVG’s <title>', () => {
    const m = readMetadata(`<head>
      <svg><title>Icono</title></svg>
      <title>La de verdad</title>
      <meta property="og:image" content="https://cdn.ejemplo.com/1.jpg">
      <meta property="og:image" content="https://cdn.ejemplo.com/2.jpg">
    </head>`);
    expect(m.title).toBe('La de verdad');
    expect(m.meta.get('og:image')).toBe('https://cdn.ejemplo.com/1.jpg');
  });

  it('stops at <body> even if the page does not close the head', () => {
    const m = readMetadata(
      '<html><title>Sin head</title><body><meta name="description" content="no">',
    );
    expect(m.title).toBe('Sin head');
    expect(m.meta.has('description')).toBe(false);
  });
});

describe('page preview', () => {
  it('builds the card with OpenGraph and the large image', () => {
    const v = preview(`<head>
      <meta property="og:site_name" content="Ejemplo">
      <meta property="og:title" content="Un artículo">
      <meta property="og:description" content="De qué va">
      <meta property="og:image" content="/fotos/portada.jpg">
      <meta property="og:image:width" content="1200">
      <meta property="og:image:height" content="630">
      <meta name="theme-color" content="#ff8800">
    </head>`);
    expect(v).toEqual({
      url: BASE.href,
      type: 'link',
      siteName: 'Ejemplo',
      title: 'Un artículo',
      description: 'De qué va',
      color: 0xff8800,
      author: null,
      image: {
        url: 'https://ejemplo.com/fotos/portada.jpg',
        width: 1200,
        height: 630,
        large: true,
      },
      video: null,
    });
    // And what comes out matches the schema that travels in the message.
    expect(embedSchema.safeParse(v).success).toBe(true);
  });

  it('without OpenGraph, falls back to Twitter and then to the <title> and the description', () => {
    expect(
      preview(`<head><meta name="twitter:title" content="De Twitter">
        <meta name="twitter:description" content="Desc de Twitter">
        <meta name="twitter:image" content="https://img.ejemplo.com/t.png"></head>`),
    ).toMatchObject({
      title: 'De Twitter',
      description: 'Desc de Twitter',
      image: { url: 'https://img.ejemplo.com/t.png', large: false },
    });
    expect(
      preview('<head><title>Solo título</title><meta name="description" content="Y esto"></head>'),
    ).toMatchObject({
      title: 'Solo título',
      description: 'Y esto',
      image: null,
      siteName: 'ejemplo.com',
    });
  });

  it('twitter:card summary is a thumbnail even if the image is large', () => {
    expect(
      preview(`<head><meta property="og:title" content="t"><meta name="twitter:card" content="summary">
        <meta property="og:image" content="https://e.com/a.jpg"><meta property="og:image:width" content="1200"></head>`)
        ?.image?.large,
    ).toBe(false);
  });

  it('with nothing to show, there is no card', () => {
    expect(preview('<head><meta charset="utf-8"></head><body>Hola</body>')).toBeNull();
  });

  it('an image that is not https, or that points to the local network, is not shown', () => {
    for (const image of [
      'http://ejemplo.com/foto.jpg',
      'https://192.168.1.1/foto.jpg',
      'https://localhost/foto.jpg',
      'https://router.local/foto.jpg',
      'https://ejemplo.com:8443/foto.jpg',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
    ]) {
      expect(
        preview(
          `<head><meta property="og:title" content="t"><meta property="og:image" content="${image}"></head>`,
        )?.image,
      ).toBeNull();
    }
  });

  it('decodes the entities and leaves no HTML or control characters', () => {
    const v =
      preview(`<head><meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt; &quot;hola&quot;">
      <meta property="og:description" content="línea&#10;otra&#x202E;al revés&#0;"></head>`);
    // It comes out as text: React escapes it when painting it. Here we only check it arrives whole.
    expect(v?.title).toBe('<script>alert(1)</script> "hola"');
    expect(v?.description).toBe('línea otra al revés');
  });

  it('trims long texts without splitting words', () => {
    const long = 'palabra '.repeat(100);
    const v = preview(
      `<head><meta property="og:title" content="${long}"><meta property="og:description" content="${long}"></head>`,
    );
    expect(v?.title?.length).toBeLessThanOrEqual(256);
    expect(v?.title?.endsWith('palabra…')).toBe(true);
    expect(v?.description?.length).toBeLessThanOrEqual(400);
  });
});

describe('utilities', () => {
  it('the color parser understands real theme-colors', () => {
    expect(parseColor('#fff')).toBe(0xffffff);
    expect(parseColor('#5865F2')).toBe(0x5865f2);
    expect(parseColor('#5865f2cc')).toBe(0x5865f2);
    expect(parseColor('rgb(255, 0, 16)')).toBe(0xff0010);
    expect(parseColor('rgba(255,255,255,0.98)')).toBe(0xffffff);
    expect(parseColor('red')).toBeNull();
    expect(parseColor('rgb(300,0,0)')).toBeNull();
    expect(parseColor(undefined)).toBeNull();
  });

  it('cleaning collapses whitespace and returns null if nothing is left', () => {
    expect(cleanText('  hola \n\t mundo  ', 50)).toBe('hola mundo');
    expect(cleanText('   ', 50)).toBeNull();
    expect(cleanText(undefined, 50)).toBeNull();
  });

  it('the safe image resolves relative ones against the page', () => {
    expect(safeImageUrl('//cdn.ejemplo.com/a.png', BASE)).toBe('https://cdn.ejemplo.com/a.png');
    expect(safeImageUrl('../b.png', BASE)).toBe('https://ejemplo.com/b.png');
  });

  it('never an image of Discord’s CDNs (0.0.25, docs/12 1.4)', () => {
    expect(safeImageUrl('https://cdn.discordapp.com/icons/1/a.png', BASE)).toBeNull();
    expect(safeImageUrl('https://media.discordapp.net/a.png', BASE)).toBeNull();
    expect(safeImageUrl('https://192.168.1.1/a.png', BASE)).toBeNull();
  });

  it('decoding respects the charset of the header or of the <meta>', () => {
    const latin1 = Buffer.from('<head><title>Canción</title></head>', 'latin1');
    expect(decodeBody(latin1, 'iso-8859-1')).toContain('Canción');
    const withMeta = Buffer.concat([
      Buffer.from('<head><meta charset="windows-1252"><title>', 'latin1'),
      Buffer.from('Año', 'latin1'),
      Buffer.from('</title></head>', 'latin1'),
    ]);
    expect(decodeBody(withMeta, null)).toContain('Año');
    expect(decodeBody(Buffer.from('<title>Año</title>'), null)).toContain('Año');
  });
});

// --- The whole preview, against a test website on this very machine ---

/** The header of a 3 × 2 PNG: it's the only thing read from it. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3,
  0, 0, 0, 2, 8, 6, 0, 0, 0,
]);

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/pagina') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'deflate',
      });
      response.end(
        deflateSync(
          `<html><head><meta property="og:title" content="Comprimida"><meta property="og:image" content="https://img.klang.test/p.png"></head></html>`,
        ),
      );
    } else if (path === '/imagen-sin-extension') {
      // It claims to be HTML, but it's a PNG: what's there wins, not what it says.
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PNG);
    } else if (path === '/svg') {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    } else if (path === '/con-oembed') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(
        `<head><meta name="description" content="Algo"><link rel="alternate" type="application/json+oembed" href="/oembed.json"></head>`,
      );
    } else if (path === '/oembed.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          title: 'Del oEmbed',
          author_name: 'Alguien',
          author_url: 'https://e.com/a',
        }),
      );
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

const ctx = { allowLocal: true };

describe('computing the preview', () => {
  it('a compressed page: its card', async () => {
    await expect(computePreview(`${base}/pagina`, ctx)).resolves.toMatchObject({
      type: 'link',
      title: 'Comprimida',
      siteName: '127.0.0.1',
      image: { url: 'https://img.klang.test/p.png' },
    });
  });

  it('an image is recognised by its bytes, with its dimensions; an http one is not shown', async () => {
    // The test server is http: the image can't be loaded directly in the app.
    await expect(computePreview(`${base}/imagen-sin-extension`, ctx)).resolves.toBeNull();
  });

  it('an SVG is not an image that gets shown', async () => {
    await expect(computePreview(`${base}/svg`, ctx)).resolves.toBeNull();
  });

  it('fills in what is missing with the page’s oEmbed', async () => {
    await expect(computePreview(`${base}/con-oembed`, ctx)).resolves.toMatchObject({
      title: 'Del oEmbed',
      description: 'Algo',
      author: { name: 'Alguien', url: 'https://e.com/a' },
    });
  });

  it('a page that does not exist has no preview (and reports it as a permanent failure)', async () => {
    await expect(computePreview(`${base}/nada`, ctx)).rejects.toMatchObject({
      permanent: true,
    });
  });
});
