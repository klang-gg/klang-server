/**
 * A person painted with their current profile, not with whatever copy we hold of them.
 *
 * For rows mounted inside a `map` (members, friends, a group's panel) that can't call a
 * hook per person: each piece subscribes to its own person (`useProfile`), so when someone
 * changes their name or avatar their row repaints and not the whole list.
 */
import { useProfile } from '@klang/client/gateway-store';
import type { PublicProfile } from '@klang/shared';
import { Avatar, type AvatarProps } from '@klang/ui';

/**
 * Their avatar, with their current name and color. With `serverAvatar` (their own one in the server
 * this row belongs to, P3), that one wins.
 */
export function LiveAvatar({
  user,
  serverAvatar = null,
  ...rest
}: {
  readonly user: PublicProfile;
  readonly serverAvatar?: string | null | undefined;
} & Omit<AvatarProps, 'name' | 'src' | 'accentColor'>) {
  const live = useProfile(user);
  return (
    <Avatar
      {...rest}
      name={live.displayName}
      src={serverAvatar ?? live.avatarUrl}
      accentColor={live.accentColor}
    />
  );
}

/**
 * Their current name. With a server nickname, the nickname wins: it's what was chosen for
 * that place, and their global name doesn't cover it up.
 */
export function LiveName({
  user,
  nickname = null,
}: {
  readonly user: PublicProfile;
  readonly nickname?: string | null | undefined;
}) {
  const live = useProfile(user);
  return nickname ?? live.displayName;
}
