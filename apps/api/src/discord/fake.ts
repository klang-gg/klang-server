/**
 * A fake Discord, for the tests and the e2e of "Import from Discord": a local HTTP server
 * that answers `GET /api/v10/guilds/templates/{code}` like the real one (the stored templates,
 * invented with the shape of Discord's responses, in packages/shared/fixtures), and some codes
 * that misbehave on purpose to test the failures.
 *
 * It's not application code: nothing imports it outside the tests and its CLI.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

/** How each special code misbehaves. */
export const ODD_CODES = {
  /** Takes longer than the API's timeout. */
  slow: 'LentoLento01',
  /** Answers something that isn't JSON. */
  broken: 'RotoRoto0001',
  /** JSON, but not a template. */
  badShape: 'FormaRara001',
  /** More than 1 MB. */
  huge: 'Enorme000001',
  /** 429, like when Discord limits us. */
  rateLimited: 'Limitado0001',
  /** 500. */
  down: 'Caido0000001',
  /** A redirect to another site (which the API must not follow). */
  redirect: 'Redirige0001',
} as const;

/** The stored templates, by the code each one carries. */
export function storedTemplates(): Map<string, unknown> {
  const folder = fileURLToPath(
    new URL('../../../../packages/shared/fixtures/discord/', import.meta.url),
  );
  const templates = new Map<string, unknown>();
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.json'))) {
    const json = JSON.parse(readFileSync(`${folder}${file}`, 'utf8')) as { code: string };
    templates.set(json.code, json);
  }
  return templates;
}

export interface FakeDiscord {
  /** The base for `DISCORD_API_URL`. */
  readonly apiUrl: string;
  /** How many times each code has been asked for. */
  readonly requested: Map<string, number>;
  /** Adds or changes a template on the fly. */
  readonly setTemplate: (code: string, template: unknown) => void;
  readonly close: () => Promise<void>;
}

export async function startFakeDiscord(
  options: { port?: number; templates?: Map<string, unknown> } = {},
): Promise<FakeDiscord> {
  const templates = options.templates ?? storedTemplates();
  const requested = new Map<string, number>();
  const server: Server = createServer((request, response) => {
    const route = /^\/api\/v10\/guilds\/templates\/([^/?]+)$/.exec(request.url ?? '');
    if (request.method !== 'GET' || !route?.[1]) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"message": "404: Not Found", "code": 0}');
      return;
    }
    const code = decodeURIComponent(route[1]);
    requested.set(code, (requested.get(code) ?? 0) + 1);
    const json = (status: number, body: string): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    };

    switch (code) {
      case ODD_CODES.slow:
        setTimeout(() => {
          json(200, JSON.stringify(templates.values().next().value ?? {}));
        }, 8000);
        return;
      case ODD_CODES.broken:
        json(200, '{"code": "RotoRoto0001", "serialized_source_guild": ');
        return;
      case ODD_CODES.badShape:
        json(200, JSON.stringify({ code, name: 'x', serialized_source_guild: 'nada' }));
        return;
      case ODD_CODES.huge:
        json(200, JSON.stringify({ code, padding: 'x'.repeat(1_200_000) }));
        return;
      case ODD_CODES.rateLimited:
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
        response.end(
          '{"message": "You are being rate limited.", "retry_after": 5, "global": false}',
        );
        return;
      case ODD_CODES.down:
        json(500, '{"message": "500: Internal Server Error", "code": 0}');
        return;
      case ODD_CODES.redirect:
        response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
        response.end();
        return;
    }

    const template = templates.get(code);
    if (template === undefined) {
      json(404, '{"message": "Unknown server template", "code": 10057}');
      return;
    }
    json(200, JSON.stringify(template));
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    apiUrl: `http://127.0.0.1:${String(port)}/api/v10`,
    requested,
    setTemplate: (code, template) => templates.set(code, template),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
