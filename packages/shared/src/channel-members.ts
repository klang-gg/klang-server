/**
 * Who sees a channel: the member list on the right shows only those people, like Discord
 * (October 2026).
 *
 * It's computed on the client with the same `computePermissions` that decides on the
 * server, over what the client already has: the server's roles (with their permissions),
 * the roles of each loaded member and the `VIEW_CHANNEL` overwrites of the channel and its
 * category, which travel in the view of each visible channel (`viewOverwrites`). docs/04's
 * algorithm resolves each bit separately —deny and allow are masks— and `ADMINISTRATOR`
 * comes from the roles, not from the overwrites; that's why, with only the `VIEW_CHANNEL`
 * bit of each overwrite, the result is exactly the server's.
 */
import {
  Permission,
  computePermissions,
  has,
  type ChannelContext,
  type GuildContext,
  type Overwrite,
  type Role,
} from './permissions.js';
import { type Server, type ViewOverwrites } from './server.js';

/** A channel's overwrites reduced to the `VIEW_CHANNEL` bit, or nothing if they don't touch it. */
export function toViewOverwrites(
  overwrites: ReadonlyMap<string, Overwrite> | undefined,
): ViewOverwrites | undefined {
  if (overwrites === undefined) return undefined;

  const allow: string[] = [];
  const deny: string[] = [];
  for (const [target, ow] of overwrites) {
    if (has(ow.allow, Permission.VIEW_CHANNEL)) allow.push(target);
    if (has(ow.deny, Permission.VIEW_CHANNEL)) deny.push(target);
  }

  return allow.length === 0 && deny.length === 0 ? undefined : { allow, deny };
}

/** The opposite: the overwrite layer `computePermissions` understands. */
function viewLayer(view: ViewOverwrites | undefined): Map<string, Overwrite> {
  const layer = new Map<string, Overwrite>();
  if (view === undefined) return layer;

  const allowed = new Set(view.allow);
  const denied = new Set(view.deny);
  for (const target of new Set([...allowed, ...denied])) {
    layer.set(target, {
      allow: allowed.has(target) ? Permission.VIEW_CHANNEL : 0n,
      deny: denied.has(target) ? Permission.VIEW_CHANNEL : 0n,
    });
  }
  return layer;
}

/** Whether someone sees the channel, by their id and their role ids. */
export type SeesChannel = (userId: string, roleIds: readonly string[]) => boolean;

const EVERYONE_SEES: SeesChannel = () => true;

/**
 * The "does this person see this channel?" question, ready to be asked of each member.
 *
 * What's the same for everyone (the roles, the channel's and the category's layers) is
 * built once; per member a `computePermissions` over their roles is left, which takes
 * microseconds. If nobody touches `VIEW_CHANNEL` in the channel or its category and
 * `@everyone` has it, everyone sees it and nobody is even asked.
 *
 * A channel that isn't in the view (it hasn't arrived yet) doesn't filter: better to show
 * the usual list for an instant than to empty it.
 */
export function whoSeesChannel(
  server: Pick<Server, 'ownerId' | 'roles' | 'channels'>,
  channelId: string,
): SeesChannel {
  const target = server.channels.find((channel) => channel.id === channelId);
  const everyone = server.roles.find((role) => role.isEveryone);
  if (!target || !everyone) return EVERYONE_SEES;

  const parent =
    target.parentId === null
      ? undefined
      : server.channels.find((channel) => channel.id === target.parentId);

  const guild: GuildContext = {
    type: 'server',
    ownerId: server.ownerId,
    everyoneRole: { id: everyone.id, permissions: BigInt(everyone.permissions), position: 0 },
  };

  if (
    target.viewOverwrites === undefined &&
    parent?.viewOverwrites === undefined &&
    has(guild.everyoneRole.permissions, Permission.VIEW_CHANNEL)
  ) {
    return EVERYONE_SEES;
  }

  const roles = new Map<string, Role>(
    server.roles
      .filter((role) => !role.isEveryone)
      .map((role) => [
        role.id,
        { id: role.id, permissions: BigInt(role.permissions), position: role.position },
      ]),
  );
  const channel: ChannelContext = {
    overwrites: viewLayer(target.viewOverwrites),
    // A category has no parent; a loose channel neither.
    parentOverwrites:
      target.type === 'category' || target.parentId === null
        ? undefined
        : viewLayer(parent?.viewOverwrites),
  };

  return (userId, roleIds) => {
    const member = {
      userId,
      roles: roleIds.flatMap((id) => {
        const role = roles.get(id);
        return role ? [role] : [];
      }),
    };
    return has(computePermissions({ member, guild, channel }), Permission.VIEW_CHANNEL);
  };
}
