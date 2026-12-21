/**
 * The web's gateway: the client of @klang/client (the connection, the store, the message cache)
 * with what the web does on top of each event (`GatewayEffects`): the sound and the system
 * notification, the caches of its screens (pins, saved messages, themes, notes, stats…), its
 * panels and dialogs. The client first, then this.
 *
 * The client **never** polls: what changes arrives through here.
 */
import {
  GatewayClient,
  type GatewayClientOptions,
  type GatewayEffects,
} from '@klang/client/gateway';
import { useGatewayStore } from '@klang/client/gateway-store';
import { withMachineVoiceDevices } from '@klang/client/voice-devices';
import {
  GatewayEvent,
  type UserGamesUpdatePayload,
  type UserGuildPositionsUpdatePayload,
  type UserConversationPinUpdatePayload,
  type UserMuteUpdatePayload,
  type UserNotificationLevelUpdatePayload,
  type UserNoteUpdatePayload,
  type UserSettingsUpdatePayload,
  type UserThemeDeletePayload,
  type UserThemeUpdatePayload,
  type ChannelPinsUpdatePayload,
  type MessageAckBulkPayload,
  type MessageAckPayload,
  type GifFavoriteRemovePayload,
  type SavedMessagePayload,
  type StatsDashboardsUpdatePayload,
  type WebhooksUpdatePayload,
  type GuildTierUpdatePayload,
  type GuildRaidAlertPayload,
  type NotificationsReadPayload,
  type PollEndPayload,
  type PollVoteUpdatePayload,
  type ReadyPayload,
  type SubscriptionUpdatePayload,
  type WarningAcknowledgedPayload,
  type DecisionNoticePayload,
  type FeatureLimitsUpdatePayload,
  type MessageDeleteBulkPayload,
  type PlatformBannersUpdatePayload,
  type ApplicationCommandsUpdatePayload,
  type EphemeralMessageDeletePayload,
  type InteractionAutocompleteResultPayload,
  type InteractionDeferredPayload,
  type InteractionFailurePayload,
  type InteractionModalPayload,
  type InteractionSuccessPayload,
} from '@klang/protocol';
import type {
  FavoriteGif,
  GuildMember,
  Message,
  Notification,
  SanctionNotice,
  DecisionNotice,
  ThreadDeletePayload,
} from '@klang/shared';
import type { QueryClient } from '@tanstack/react-query';

import './platform.js';
import { OPEN_SESSIONS_KEY } from './account.js';
import {
  applicationKey,
  developerStatusKey,
  onGuildBotCommandsChanged,
  onServerBotsChanged,
} from './applications.js';
import { onInteractionModal } from './bot-modals.js';
import { onPurchaseArrived } from './celebration.js';
import { notifyMessage, notifyFriendRequest, removeReadNotification } from './desktop.js';
import { FAVORITE_GIFS_KEY, onGifFavorited, onGifUnfavorited } from './gifs.js';
import { onInstance } from './instance.js';
import {
  onAutocompleteResult,
  onCommandsUpdate,
  onEphemeralMessage,
  onInteractionDeferred,
  onInteractionFailure,
  onInteractionMessage,
  onInteractionSuccess,
  removeEphemeral,
} from './interactions.js';
import { receiveMuteUpdate } from './mutes.js';
import { receiveNotificationLevelUpdate } from './notification-levels.js';
import {
  onNotificationsReady,
  onNotificationCreate,
  onNotificationsRead,
  onMessagesDeleted,
} from './notifications.js';
import { OVERTURE_KEY } from './overture.js';
import { receiveConversationPin } from './pinned-conversations.js';
import { updateInPins, applyPinsUpdate, removeFromPins } from './pins.js';
import {
  onWarningAcknowledged,
  markSanctioned,
  receiveWarning,
  receiveWarnings,
  receiveBanners,
  receiveFeatureLimits,
  showDecision,
  type PendingWarning,
} from './platform-moderation.js';
import { applyPollEnd, applyPollVote, invalidatePollVoters } from './polls.js';
import { notifyRaidAlert } from './raid-protection.js';
import { receiveRailOrder } from './rail-order.js';
import {
  onSavedMessageDeleted,
  onSavedMessageEdited,
  onSavedMessagesReady,
  onSavedMessageAdd,
  onSavedMessageRemove,
} from './saved-messages.js';
import { authSessionKey, settingsKey } from './session.js';
import { useBackfillDone } from './stats.js';
import { BILLING_KEY, onSubscriptionReady } from './subscription.js';
import { forgetTheme, receiveTheme } from './themes.js';
import { closeThreadIf } from './threads.js';
import { notifyOwnTimeout } from './timeout.js';
import { USER_NOTES_KEY, onUserNoteUpdate } from './user-notes.js';
import { noteMinWebVersion } from './web-reload.js';
import { onWebhooksUpdate } from './webhooks.js';

/** Your added games, in the query cache (lib/games.ts). They also arrive through here. */
export const MY_GAMES_KEY = ['users', '@me', 'games'] as const;
/**
 * What someone has played (lib/games.ts). Yours is emptied through here when deleted in
 * another session (`USER_RECENT_GAMES_DELETE`).
 */
export const recentGamesKey = (userId: string) => ['users', userId, 'recent-games'] as const;

/**
 * A `READY`, once the store has it (the client's part): what the web keeps apart is brought up
 * to date, or marked stale after a gap.
 */
function onReady(
  ready: ReadyPayload,
  {
    afterGap,
    queryClient,
  }: { readonly afterGap: boolean; readonly queryClient: QueryClient | null },
): void {
  // After a gap the open sessions too, whose `SESSIONS_UPDATE` may have been lost.
  if (afterGap) void queryClient?.invalidateQueries({ queryKey: OPEN_SESSIONS_KEY });
  onNotificationsReady(ready.unreadNotifications);
  // From 0.0.22 each one carries its whole `DecisionNotice` (docs/03): always a warning.
  receiveWarnings(ready.pendingWarnings as readonly PendingWarning[]);
  // Your feature limits and the global banners (docs/03, 0.0.22): the whole picture. An
  // older gateway doesn't send them: nothing limited, no banner.
  receiveFeatureLimits(ready.featureLimits ?? []);
  receiveBanners(ready.banners ?? []);
  onSubscriptionReady(ready.subscription);
  // The saved GIFs, as stale: what changed with the connection down didn't arrive.
  // They're requested again the next time the picker opens (docs/03).
  void queryClient?.invalidateQueries({ queryKey: FAVORITE_GIFS_KEY });
  // The saved messages, the same: the ids and the list (docs/03, saved messages).
  if (queryClient) onSavedMessagesReady(queryClient);
  // The themes, the same: your library and the one worn (if its owner edited it, it arrives here).
  void queryClient?.invalidateQueries({ queryKey: ['themes'] });
  // The personal notes, the same: the open profile requests it again, and the others when
  // opened (docs/03, `USER_NOTE_UPDATE`).
  void queryClient?.invalidateQueries({ queryKey: USER_NOTES_KEY });
}

/** Before the client applies an event: what has to be in place first. */
function beforeEvent(event: string, data: unknown): void {
  switch (event) {
    // Which instance this is, before painting anything: in a self install it sets the plans
    // everything is painted with (0.0.30, docs/14).
    case GatewayEvent.READY:
      onInstance((data as ReadyPayload).instance);
      return;

    // A bot's answer to a command used from this tab: its "thinking…" row goes (docs/03).
    case GatewayEvent.MESSAGE_CREATE:
      if ((data as Message).interactionMetadata) onInteractionMessage(data as Message);
      return;

    default:
      return;
  }
}

/** After the client has applied an event (the store, the message cache): the web's part. */
function onEvent(event: string, data: unknown, queryClient: QueryClient | null): void {
  const store = useGatewayStore.getState();

  switch (event) {
    // The "who am I" query is brought up to date by `useGatewayConnection`, which listens to this.
    case GatewayEvent.USER_UPDATE:
      // Two-step verification doesn't travel in the user: it comes from the Better Auth
      // session, which is taken as stale (it's only requested again if Security is in view).
      void queryClient?.invalidateQueries({ queryKey: authSessionKey });
      return;

    case GatewayEvent.USER_SETTINGS_UPDATE:
      queryClient?.setQueryData(
        settingsKey,
        withMachineVoiceDevices(data as UserSettingsUpdatePayload),
      );
      return;

    case GatewayEvent.USER_THEME_UPDATE:
      if (queryClient) receiveTheme(queryClient, (data as UserThemeUpdatePayload).theme);
      return;

    case GatewayEvent.USER_THEME_DELETE:
      if (queryClient) forgetTheme(queryClient, (data as UserThemeDeletePayload).themeId);
      return;

    case GatewayEvent.USER_NOTE_UPDATE:
      if (queryClient) onUserNoteUpdate(queryClient, data as UserNoteUpdatePayload);
      return;

    case GatewayEvent.USER_GAMES_UPDATE:
      queryClient?.setQueryData(MY_GAMES_KEY, (data as UserGamesUpdatePayload).games);
      return;

    case GatewayEvent.USER_RECENT_GAMES_DELETE: {
      // Your history, empty in the "Activity" tab of your profile if it was already loaded; if
      // not, it'll be requested when opened and come empty.
      const me = store.user?.id;
      if (me && queryClient?.getQueryData(recentGamesKey(me)) !== undefined) {
        queryClient.setQueryData(recentGamesKey(me), []);
      }
      return;
    }

    case GatewayEvent.USER_GUILD_POSITIONS_UPDATE:
      receiveRailOrder((data as UserGuildPositionsUpdatePayload).guildIds);
      return;

    case GatewayEvent.USER_MUTE_UPDATE:
      receiveMuteUpdate(data as UserMuteUpdatePayload);
      return;

    case GatewayEvent.USER_NOTIFICATION_LEVEL_UPDATE:
      receiveNotificationLevelUpdate(data as UserNotificationLevelUpdatePayload);
      return;

    case GatewayEvent.USER_CONVERSATION_PIN_UPDATE:
      receiveConversationPin(data as UserConversationPinUpdatePayload);
      return;

    case GatewayEvent.SANCTION_APPLIED: {
      // A warning is read and you carry on; the rest leaves you out (the gateway closes right after).
      const sanction = data as SanctionNotice;
      if (sanction.type === 'warning') receiveWarning(sanction);
      else markSanctioned();
      return;
    }

    case GatewayEvent.DECISION_NOTICE:
      // Removed content, a limit, your server's suspension, or one of them lifted: its notice
      // opens over what you're doing (docs/18, what the person sees).
      showDecision((data as DecisionNoticePayload).decision as DecisionNotice);
      return;

    case GatewayEvent.FEATURE_LIMITS_UPDATE:
      receiveFeatureLimits((data as FeatureLimitsUpdatePayload).limits);
      return;

    case GatewayEvent.PLATFORM_BANNERS_UPDATE:
      receiveBanners((data as PlatformBannersUpdatePayload).banners);
      return;

    case GatewayEvent.WARNING_ACKNOWLEDGED:
      onWarningAcknowledged((data as WarningAcknowledgedPayload).id);
      return;

    case GatewayEvent.NOTIFICATION_CREATE:
      onNotificationCreate(data as Notification);
      // Your request to join the bots beta was answered (U15): `/developers` asks again, so
      // an approval turns the closed screen into the portal right there.
      if ((data as Notification).type === 'bot_beta_request') {
        void queryClient?.invalidateQueries({ queryKey: developerStatusKey });
        // Or an application's verification was decided (0.0.28, D.10): the application and its
        // Verification tab ask again (its cap, its intents, its state).
        const verification = (data as Notification).data.verification;
        if (verification) {
          void queryClient?.invalidateQueries({
            queryKey: applicationKey(verification.applicationId),
          });
        }
      }
      return;

    case GatewayEvent.GIF_FAVORITE_ADD:
      if (queryClient) onGifFavorited(queryClient, data as FavoriteGif);
      return;

    case GatewayEvent.GIF_FAVORITE_REMOVE:
      if (queryClient) onGifUnfavorited(queryClient, (data as GifFavoriteRemovePayload).id);
      return;

    case GatewayEvent.SAVED_MESSAGE_ADD:
      if (queryClient) onSavedMessageAdd(queryClient, data as SavedMessagePayload);
      return;

    case GatewayEvent.SAVED_MESSAGE_REMOVE:
      if (queryClient) onSavedMessageRemove(queryClient, data as SavedMessagePayload);
      return;

    case GatewayEvent.MESSAGE_ACK: {
      // Read in another session of yours: the system notification of that conversation goes,
      // if it's still in view. Not when it was marked unread instead (`manual`): nothing was read.
      const ack = data as MessageAckPayload;
      if (ack.manual !== true) removeReadNotification(ack.channelId, ack.messageId);
      return;
    }

    case GatewayEvent.MESSAGE_ACK_BULK:
      for (const ack of (data as MessageAckBulkPayload).readStates) {
        removeReadNotification(ack.channelId, ack.messageId);
      }
      return;

    case GatewayEvent.NOTIFICATIONS_READ:
      onNotificationsRead((data as NotificationsReadPayload).ids);
      return;

    case GatewayEvent.SESSIONS_UPDATE:
      // A session closed or a new sign-in elsewhere: the list in Settings › Security, if it's
      // open, is fetched again (if not, it's fetched when it opens).
      void queryClient?.invalidateQueries({ queryKey: OPEN_SESSIONS_KEY });
      return;

    case GatewayEvent.GUILD_TIER_UPDATE: {
      const tier = data as GuildTierUpdatePayload;
      onPurchaseArrived({ kind: 'server', guildId: tier.guildId, tier: tier.tier });
      void queryClient?.invalidateQueries({ queryKey: BILLING_KEY });
      return;
    }

    case GatewayEvent.GUILD_RAID_ALERT: {
      // It only reaches whoever manages the server (docs/03). The pause has already reached
      // everyone with its GUILD_UPDATE; this is the warning.
      const alert = data as GuildRaidAlertPayload;
      const server = store.servers.find((s) => s.id === alert.guildId);
      if (server) notifyRaidAlert(alert, server.name);
      return;
    }

    case GatewayEvent.WEBHOOKS_UPDATE:
      // A channel's webhooks changed (docs/03, webhooks): the Integrations lists are asked
      // for again if they're open. Nothing secret travels: the URLs come with the list.
      if (queryClient) onWebhooksUpdate(queryClient, data as WebhooksUpdatePayload);
      return;

    case GatewayEvent.STATS_DASHBOARDS_UPDATE: {
      // Another admin (or you in another tab) changed the dashboards: the list is requested
      // again if it's open; if not, when opened (docs/03, stats).
      // With `refreshed`, the API has just backfilled the past: the numbers too.
      const { guildId, refreshed } = data as StatsDashboardsUpdatePayload;
      if (refreshed) useBackfillDone.getState().markDone(guildId);
      void queryClient?.invalidateQueries({
        queryKey: refreshed ? ['stats', guildId] : ['stats', guildId, 'dashboards'],
      });
      return;
    }

    case GatewayEvent.SUBSCRIPTION_UPDATE:
      onSubscriptionReady((data as SubscriptionUpdatePayload).subscription);
      // If it was just bought or redeemed here, the effect (lib/celebration.ts).
      onPurchaseArrived({ kind: 'subscription' });
      void queryClient?.invalidateQueries({ queryKey: BILLING_KEY });
      // The Overture Pass stuff (granted, changed, a code redeemed) arrives with this (docs/03).
      void queryClient?.invalidateQueries({ queryKey: OVERTURE_KEY });
      return;

    case GatewayEvent.GUILD_MEMBER_ADD:
      // A bot installed: its list in Integrations, if it's open (docs/07, 0.0.25).
      if ((data as GuildMember).user.bot === true && queryClient) {
        onServerBotsChanged(queryClient, (data as GuildMember).guildId);
      }
      return;

    case GatewayEvent.GUILD_MEMBER_UPDATE:
      // If it's your record and you've just been timed out (or released), you're told at once (docs/04).
      notifyOwnTimeout(data as GuildMember, store.user?.id, store.servers);
      return;

    case GatewayEvent.GUILD_MEMBER_REMOVE:
      // It may have been a bot: its list in Integrations, if it's open.
      if (queryClient) {
        onServerBotsChanged(queryClient, (data as { guildId: string; userId: string }).guildId);
      }
      return;

    case GatewayEvent.MESSAGE_UPDATE:
      if (queryClient) {
        updateInPins(queryClient, data as Message);
        onSavedMessageEdited(queryClient, data as Message);
      }
      return;

    case GatewayEvent.MESSAGE_DELETE: {
      const deleted = data as { id: string; channelId: string; purged?: boolean };
      if (queryClient) {
        removeFromPins(queryClient, deleted.channelId, deleted.id);
        onSavedMessageDeleted(queryClient, deleted.id);
      }
      onMessagesDeleted([deleted.id]);
      return;
    }

    case GatewayEvent.MESSAGE_DELETE_BULK: {
      const bulk = data as MessageDeleteBulkPayload;
      if (queryClient) {
        for (const id of bulk.ids) {
          removeFromPins(queryClient, bulk.channelId, id);
          onSavedMessageDeleted(queryClient, id);
        }
      }
      onMessagesDeleted(bulk.ids);
      return;
    }

    case GatewayEvent.CHANNEL_PINS_UPDATE:
      if (queryClient) applyPinsUpdate(queryClient, data as ChannelPinsUpdatePayload);
      return;

    case GatewayEvent.MESSAGE_POLL_VOTE_UPDATE: {
      const vote = data as PollVoteUpdatePayload;
      if (queryClient) {
        applyPollVote(queryClient, vote, store.user?.id);
        invalidatePollVoters(queryClient, vote.channelId, vote.messageId);
      }
      return;
    }

    case GatewayEvent.MESSAGE_POLL_END:
      if (queryClient) applyPollEnd(queryClient, data as PollEndPayload);
      return;

    case GatewayEvent.THREAD_DELETE:
      closeThreadIf((data as ThreadDeletePayload).id);
      return;

    // The bots' commands (Klang 0.0.26, docs/03): only to whoever used one, and in memory.
    case GatewayEvent.INTERACTION_SUCCESS:
      onInteractionSuccess(data as InteractionSuccessPayload);
      return;

    case GatewayEvent.INTERACTION_DEFERRED:
      onInteractionDeferred(data as InteractionDeferredPayload);
      return;

    case GatewayEvent.INTERACTION_FAILURE:
      onInteractionFailure(data as InteractionFailurePayload);
      return;

    // A bot's modal (0.0.27): only the tab whose nonce it carries opens it.
    case GatewayEvent.INTERACTION_MODAL:
      onInteractionModal(data as InteractionModalPayload);
      return;

    case GatewayEvent.INTERACTION_AUTOCOMPLETE_RESULT:
      onAutocompleteResult(data as InteractionAutocompleteResultPayload);
      return;

    case GatewayEvent.EPHEMERAL_MESSAGE_CREATE:
    case GatewayEvent.EPHEMERAL_MESSAGE_UPDATE:
      onEphemeralMessage(data as Message);
      return;

    case GatewayEvent.EPHEMERAL_MESSAGE_DELETE:
      removeEphemeral(data as EphemeralMessageDeletePayload);
      return;

    case GatewayEvent.APPLICATION_COMMANDS_UPDATE:
      if (queryClient) {
        onCommandsUpdate(queryClient, data as ApplicationCommandsUpdatePayload);
        onGuildBotCommandsChanged(queryClient, (data as ApplicationCommandsUpdatePayload).guildId);
      }
      return;

    default:
      return;
  }
}

/** What the web does with each event, beyond the client's store and message cache. */
export const webGatewayEffects: GatewayEffects = {
  // Too old for this gateway: it reloads when it's safe (web-reload.ts, docs/03, HELLO).
  onHello: ({ minWebVersion }) => {
    noteMinWebVersion(minWebVersion);
  },
  beforeEvent,
  onReady,
  // A new request (not the same one again): on desktop, a system notification.
  onNewRelationship: (relationship) => {
    notifyFriendRequest(relationship);
  },
  // The message sound and, with the window behind, the system notification (if you want them).
  onNotifiableMessage: (message, server, mine) => {
    notifyMessage(message, server, mine);
  },
  onEvent,
};

/** A gateway client with the web's effects (the tests give it their own ticket). */
export function createGateway(options: GatewayClientOptions = {}): GatewayClient {
  return new GatewayClient(webGatewayEffects, options);
}

export const gateway = createGateway();
