/**
 * Server stickers to send (docs/02, server stickers), shared by the web's picker and the
 * phone's (docs/19, M1-S).
 *
 * The picker offers the stickers of **your** servers, which arrive with each server in the
 * `READY` and are kept up to date with `GUILD_STICKERS_UPDATE`. Any of them can be sent
 * anywhere, with no plan (docs/06): the API only checks you're in the sticker's server
 * (`UNKNOWN_STICKER` otherwise). Painting one only needs its id (`stickerUrl` in @klang/shared).
 */
import {
  searchStickers,
  type MessageSticker,
  type Server,
  type ServerSticker,
} from '@klang/shared';
import { useMemo } from 'react';

import { useGatewayStore } from './gateway-store.js';

/** A server with its stickers, for the picker. */
export interface ServerStickers {
  readonly server: Server;
  readonly stickers: readonly ServerSticker[];
}

/** The servers that have stickers, in the rail's order. */
export function serversWithStickers(servers: readonly Server[]): ServerStickers[] {
  return servers.flatMap((server) =>
    server.stickers.length > 0 ? [{ server, stickers: server.stickers }] : [],
  );
}

/**
 * The stickers of all your servers. It subscribes to the whole server list, which only
 * changes when a server changes (not with every message): use it in what opens on demand.
 */
export function useMyServersStickers(): readonly ServerStickers[] {
  const servers = useGatewayStore((state) => state.servers);
  return useMemo(() => serversWithStickers(servers), [servers]);
}

/** A sticker with its server, for saying where it's from and for searching across all. */
export interface StickerWithServer extends ServerSticker {
  readonly server: Server;
}

/** A section of the picker: a server and the stickers of it that match. */
export interface StickerSection {
  readonly server: Server;
  readonly stickers: readonly StickerWithServer[];
}

/**
 * What the picker shows: the open tab's server (`tab`, its id) or all of them (`null`), each
 * with the stickers that match the search (by name or by the related emoji, `searchStickers`).
 * A server with none that match isn't there; an unknown tab shows all.
 */
export function stickerSections(
  servers: readonly ServerStickers[],
  tab: string | null,
  query: string,
): StickerSection[] {
  const open = tab === null ? undefined : servers.find((s) => s.server.id === tab);
  const fromTab = open ? [open] : servers;
  return fromTab.flatMap(({ server, stickers }) => {
    const matches = searchStickers(
      stickers.map((sticker) => ({ ...sticker, server })),
      query,
    );
    return matches.length === 0 ? [] : [{ server, stickers: matches }];
  });
}

/**
 * The sticker a message carries when it's sent: its id travels (`stickerId`) and the rest
 * paints the optimistic row at once, with the image already on the CDN. The description is
 * filled in by the API when reading.
 */
export function stickerToSend(sticker: ServerSticker): MessageSticker {
  return { id: sticker.id, name: sticker.name, description: null, animated: sticker.animated };
}
