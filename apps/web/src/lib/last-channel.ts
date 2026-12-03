/**
 * The last channel you were reading in each server (a text one, or the chat of a voice
 * one): when you come back to it (from the rail, after a DM), you land there, as in
 * Discord, and not in the entry one.
 * Going back to the chat of a voice channel doesn't connect you to it.
 *
 * In memory and in this browser (survives a reload). If that channel no longer exists or
 * you no longer see it (it isn't in your view of the server), the usual entry one is used.
 */
import type { Server, ServerChannel } from '@klang/shared';

import { readItem } from './stored-item.js';

const KEY = 'klang:last-channel';

function read(): Record<string, string> {
  try {
    const stored = readItem(localStorage, KEY);
    const data: unknown = stored ? JSON.parse(stored) : {};
    return typeof data === 'object' && data !== null ? (data as Record<string, string>) : {};
  } catch {
    return {};
  }
}

let lastByGuild: Record<string, string> = read();

export function rememberChannel(guildId: string, channelId: string): void {
  if (lastByGuild[guildId] === channelId) return;
  lastByGuild = { ...lastByGuild, [guildId]: channelId };
  try {
    localStorage.setItem(KEY, JSON.stringify(lastByGuild));
  } catch {
    // No storage (private mode): it is remembered while the tab lasts.
  }
}

/** The last channel you were reading in this server, if it's still there. */
export function lastChannel(server: Server): ServerChannel | null {
  const id = lastByGuild[server.id];
  if (id === undefined) return null;
  return server.channels.find((c) => c.id === id && c.type !== 'category') ?? null;
}
