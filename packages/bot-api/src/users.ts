/**
 * Users, members and applications in the bots' shape (docs/12, 11.1 and 11.2): snake_case,
 * compatible ids, images as hashes. Written from Klang's own objects (`PublicUser`,
 * `GuildMember`), field by field: never a generic `toSnake`.
 */
import {
  ERROR_MESSAGES,
  ErrorCode,
  INTERACTIONS_ENDPOINT_URL_MAX_LENGTH,
  type InteractionsUrlCheck,
  type MessageWebhook,
  type PublicUser,
} from '@klang/shared';
import type { APIApplication, APIGuildMember, APIUser, UserFlags } from 'discord-api-types/v10';
import { z } from 'zod';

import { imageHash } from './cdn.js';
import { ApiJsonError, type ApiErrorResponse } from './errors.js';
import { compatId, roleIdToApi, type GuildIdContext } from './ids.js';
import { toApiMemberFlags, toApiUserFlags } from './types.js';

/** What a user is made from: Klang's public user (its email and status never go out). */
export type UserSource = Pick<
  PublicUser,
  'id' | 'username' | 'displayName' | 'avatarUrl' | 'bannerUrl' | 'accentColor' | 'flags' | 'bot'
>;

export interface ApiUserOptions {
  /**
   * `GET /users/@me` and the `READY`: the bot itself, with the fields only its owner reads
   * (`verified`, `mfa_enabled`, `flags`, `email: null`, `locale`).
   */
  readonly self?: boolean | undefined;
  /** Its application is verified by the team (after 0.0.25): the `VERIFIED_BOT` flag. */
  readonly verifiedBot?: boolean | undefined;
}

/**
 * A user as bots read it. Klang has no discriminator (`"0"`, as Discord's new usernames) and
 * its display name is always set (`global_name`). `bot` only when it is one.
 */
export function toApiUser(user: UserSource, options: ApiUserOptions = {}): APIUser {
  const flags = toApiUserFlags(user.flags, { verifiedBot: options.verifiedBot });
  const out: APIUser = {
    id: compatId(user.id),
    username: user.username,
    discriminator: '0',
    global_name: user.displayName,
    avatar: imageHash(user.avatarUrl),
    banner: imageHash(user.bannerUrl),
    accent_color: user.accentColor,
    public_flags: flags,
  };
  if (user.bot === true) out.bot = true;
  if (options.self === true) {
    out.flags = flags;
    out.verified = true;
    out.mfa_enabled = false;
    out.email = null;
    out.locale = 'en-US';
  }
  return out;
}

/**
 * The author of a message whose account was deleted (Klang keeps the message with no author).
 * Bots need someone: a fixed "deleted user", with the compatible id of 0 (Klang's epoch, which
 * no account has).
 */
export function deletedApiUser(): APIUser {
  return {
    id: compatId(0n),
    username: 'deleted_user',
    discriminator: '0',
    global_name: 'Deleted user',
    avatar: null,
    public_flags: 0 as UserFlags,
  };
}

/**
 * The author of a webhook message: the name and avatar it was published with, the webhook's
 * id, and `bot: true` with the old `"0000"` discriminator, as Discord's webhook authors.
 */
export function webhookApiUser(webhook: MessageWebhook): APIUser {
  return {
    id: compatId(webhook.id),
    username: webhook.name,
    discriminator: '0000',
    global_name: null,
    avatar: imageHash(webhook.avatarUrl),
    bot: true,
    public_flags: 0 as UserFlags,
  };
}

// --- Members ------------------------------------------------------------------------------

/** What a member is made from: Klang's `GuildMember`, with the server mute if known. */
export interface MemberSource {
  readonly user: UserSource;
  /** Without `@everyone`, as in Klang. */
  readonly roleIds: readonly string[];
  readonly nickname: string | null;
  readonly joinedAt: string;
  readonly communicationDisabledUntil?: string | null | undefined;
  /** Server mute and deafen (voice moderation), if the caller has them. */
  readonly mute?: boolean | undefined;
  readonly deaf?: boolean | undefined;
}

/** A member without its user: what goes in `MESSAGE_CREATE.member` and in mentions. */
export type ApiMemberWithoutUser = Omit<APIGuildMember, 'user'>;

export function toApiMemberWithoutUser(
  context: GuildIdContext,
  member: MemberSource,
): ApiMemberWithoutUser {
  return {
    nick: member.nickname,
    avatar: null,
    banner: null,
    roles: member.roleIds
      .filter((id) => id !== context.everyoneRoleId)
      .map((id) => roleIdToApi(context, id)),
    joined_at: member.joinedAt,
    premium_since: null,
    deaf: member.deaf === true,
    mute: member.mute === true,
    flags: toApiMemberFlags({ bot: member.user.bot === true }),
    pending: false,
    communication_disabled_until: member.communicationDisabledUntil ?? null,
  };
}

/** A member as bots read it (`GET /guilds/{id}/members/{user}`, `GUILD_CREATE`, `GUILD_MEMBER_*`). */
export function toApiMember(context: GuildIdContext, member: MemberSource): APIGuildMember {
  return { ...toApiMemberWithoutUser(context, member), user: toApiUser(member.user) };
}

// --- Applications -------------------------------------------------------------------------

/** What an application is made from (`applications`, docs/02), with its bot and its owner. */
export interface ApplicationSource {
  /** The application's id, which is its bot's. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly iconUrl: string | null;
  /** `applications.flags`: the privileged intents, with Discord's bits (`ApiApplicationFlag`). */
  readonly flags: number;
  readonly bot: UserSource;
  readonly owner: UserSource;
  /** How many servers it's in, if the caller counted them. */
  readonly guildCount?: number | undefined;
  /** The Ed25519 public key in hex (0.0.26, `applications.verify_key`); `''` if it has none yet. */
  readonly verifyKey?: string | null | undefined;
  /** Where its interactions go by HTTP (0.0.26); `null`: its gateway. */
  readonly interactionsEndpointUrl?: string | null | undefined;
}

/**
 * An application as bots read it (`GET /applications/@me`, `GET /oauth2/applications/@me`): it
 * isn't public (the closed beta), there's no team and no OAuth2 code grant. `verify_key` is the
 * public key a bot with an interactions URL checks our requests with (0.0.26), and
 * `interactions_endpoint_url` that URL.
 */
export function toApiApplication(application: ApplicationSource): APIApplication {
  const out: APIApplication = {
    id: compatId(application.id),
    name: application.name,
    icon: imageHash(application.iconUrl),
    description: application.description,
    summary: '',
    bot_public: false,
    bot_require_code_grant: false,
    bot: toApiUser(application.bot),
    owner: toApiUser(application.owner),
    verify_key: application.verifyKey ?? '',
    team: null,
    flags: application.flags,
    flags_new: String(application.flags),
    redirect_uris: [],
    interactions_endpoint_url: application.interactionsEndpointUrl ?? null,
  };
  if (application.guildCount !== undefined) out.approximate_guild_count = application.guildCount;
  return out;
}

/** The `application` of the `READY`: its id and its flags (discord.js reads the intents' here). */
export function toApiReadyApplication(application: Pick<ApplicationSource, 'id' | 'flags'>): {
  id: string;
  flags: number;
} {
  return { id: compatId(application.id), flags: application.flags };
}

// --- Editing the application (0.0.26, U5) ---------------------------------------------------

/** The field `PATCH /applications/@me` takes in Klang. */
const EDITABLE = 'interactions_endpoint_url';

/**
 * `PATCH /applications/@me` (Discord's "edit current application"): only
 * `interactions_endpoint_url` (a URL, `''` or `null` to go back to the gateway), checked like
 * in the portal. Discord's other fields (the description, the icon, the flags…) are a `50035` on
 * each one, never ignored in silence: the bot would think they changed.
 */
export const apiEditApplicationSchema = z
  .looseObject({
    interactions_endpoint_url: z
      .string()
      .trim()
      .max(INTERACTIONS_ENDPOINT_URL_MAX_LENGTH)
      .nullable()
      .optional(),
  })
  .superRefine((body, context) => {
    for (const key of Object.keys(body)) {
      if (key === EDITABLE) continue;
      context.addIssue({
        code: 'custom',
        path: [key],
        message: 'Klang doesn’t change this field from the API yet: use the developer portal.',
      });
    }
  });

/** Why an interactions URL wasn't saved, in our words, for a bot. */
const URL_CHECK_MESSAGES: Record<InteractionsUrlCheck, string> = {
  invalid_url:
    'The interactions endpoint URL must be https, without a user or password, on the usual port.',
  closed_address: 'The interactions endpoint URL points to an address that isn’t on the Internet.',
  unreachable: 'The interactions endpoint URL could not be reached.',
  timeout: 'The interactions endpoint URL took too long to answer.',
  ping: 'The interactions endpoint URL must answer a signed PING with 200 and {"type":1}.',
  bad_signature:
    'The interactions endpoint URL must answer a request with a bad signature with 401.',
};

/**
 * The URL didn't pass the check: `50035` on `interactions_endpoint_url`, with the inner code
 * libraries know for it and a message that says which part failed.
 */
export function interactionsUrlInvalid(check: InteractionsUrlCheck): ApiErrorResponse {
  return {
    status: 400,
    body: {
      code: ApiJsonError.INVALID_FORM_BODY,
      message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
      errors: {
        [EDITABLE]: {
          _errors: [
            {
              code: 'APPLICATION_INTERACTIONS_ENDPOINT_URL_INVALID',
              message: URL_CHECK_MESSAGES[check],
            },
          ],
        },
      },
    },
  };
}
