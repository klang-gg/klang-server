import { useGatewayStore } from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';

import { translate } from '../i18n/index.js';

import { voiceInviteStep, type VoiceInviteStep } from './voice-invite.js';
import { joinVoice, useVoice } from './voice.js';

/** How long to wait for the newly joined server to arrive through the gateway. */
const WAIT_MS = 10_000;

/**
 * The server as the gateway has it, waiting for it to arrive if you've just joined
 * (`GUILD_CREATE`) or just created the account (`READY`). We need the gateway's one and not
 * the one the API returns on joining: joining voice means telling the gateway, and with the
 * connection not yet open that message would be lost.
 */
function serverFromGateway(guildId: string): Promise<Server | null> {
  const already = useGatewayStore.getState().servers.find((s) => s.id === guildId);
  if (already) return Promise.resolve(already);
  return new Promise((resolve) => {
    const unsubscribe = useGatewayStore.subscribe((state) => {
      const server = state.servers.find((s) => s.id === guildId);
      if (!server) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(server);
    });
    // The store always notifies later, never on subscribing: by then the timer exists.
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, WAIT_MS);
  });
}

/**
 * Joins the voice channel of an invite, already inside the server. If it can't, it says so
 * where voice notices are shown (above your card) and you stay in the server: not being let
 * into a channel doesn't mean the invite isn't valid. If you were in another call, you
 * switch (`join`).
 */
export async function joinVoiceFromInvite(
  guildId: string,
  channelId: string,
): Promise<VoiceInviteStep> {
  const server = await serverFromGateway(guildId);
  if (!server) return 'not-found';
  const step = voiceInviteStep(server.channels, channelId);
  if (step === 'join') void joinVoice(server.id, channelId, server.tier);
  else {
    useVoice.setState({
      error: translate('notices.noPermissionFromInvite', { ns: 'voice', server: server.name }),
    });
  }
  return step;
}
