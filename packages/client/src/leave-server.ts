/**
 * Leaving a server (docs/02, members), shared by the web and the phone (docs/19). Nothing is
 * removed by hand: the server leaves your rail when `GUILD_DELETE` arrives, in every session.
 * The owner can't leave (the menus don't offer it; the API refuses it too).
 */
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';

/** `DELETE /guilds/:id/members/@me`. */
export async function leaveServer(guildId: string): Promise<void> {
  await api.delete(`/api/v1/guilds/${guildId}/members/@me`);
}

/** `leaveServer` with the mutation's state (pending) for a dialog. */
export function useLeaveServer() {
  return useMutation({ mutationFn: leaveServer });
}
