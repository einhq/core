import { parseArgs } from '../../../../lib/args/mod.ts';
import { isUserNode, UserAttrs } from '../../../../vfs/types/user.ts';
import { type GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { GROUPS_PATH } from '../../../../lib/paths.ts';
import { ADMIN_ACCESS, ADMIN_UID, GUEST_UID, isAdmin, isVisitor, SUDO_GROUPNAME } from '../../../../lib/access/mod.ts';
import { isMemberOf } from '../../../../lib/auth/member-gids.ts';
import { guestMayBrowse, publicUrl } from '../../../../lib/config/mod.ts';
import { createLogger } from '../../../logger/mod.ts';
import type { Command } from '../../command.ts';
import { CmdReturn } from '../../types.ts';
import type { Whoami } from '../../../../lib/api/mod.ts';
import { heldShareLinks } from '../node/access/links.ts';

const logger = createLogger('user-whoami');

/** What `read` answers, or undefined when the settings cannot be read: who someone is does not hang on them. */
const settingOrNothing = async <T>(read: Promise<T>): Promise<T | undefined> => {
  try {
    return await read;
  } catch (error) {
    logger.error('answers without the settings, which cannot be read', { error: (error as Error).message });
    return undefined;
  }
};

export const userWhoami = async (cmd: Command): CmdReturn => {
  parseArgs(cmd.args);
  const uid = cmd.access.uid;

  try {
    // Read as the administrator: the users directory is for those signed in, and the guest and a
    // share link read their own record all the same — the only one answered.
    const users = (await cmd.sys.vfs.children<UserAttrs>(ADMIN_ACCESS, cmd.env.USERS_PATH)).filter((entry) => isUserNode(entry.node));
    // A share link's principal has no account of its own: it answers as the guest, with its link.
    const userEntry = users.find((entry) => entry.node.attrs.uid === (cmd.access.link ? GUEST_UID : uid));

    if (!userEntry) {
      await cmd.writeError(`user whoami: uid ${uid} not found\n`);
      return 1;
    }

    // A user's optional `person` softlink is their identity in the archive. Read the
    // link itself, which may point at a person not imported yet.
    const personLink = await cmd.sys.vfs.get(ADMIN_ACCESS, `${cmd.env.USERS_PATH}/${userEntry.name}/person`, { follow: false }).catch(() => undefined);
    const personPath = personLink?.props.softlink || undefined;

    // What the session's share links open, so the Web UI lets a visitor without an account there.
    const links = await heldShareLinks(cmd);

    // Read as the administrator: someone added to `sudo` since signing in may not list it yet.
    // A sign-in that shows things as a group is not elevated until it shows everything again.
    const mayElevate = !isVisitor(cmd.access) && uid !== ADMIN_UID && !cmd.access.admin && cmd.access.showAs === undefined &&
      await isMemberOf(cmd.sys.vfs, ADMIN_ACCESS, SUDO_GROUPNAME, userEntry.name, userEntry.node);

    // The group the sign-in shows things as, so the Web UI says so and keeps nothing of it with the account's.
    const groups = cmd.access.showAs === undefined ? [] : await cmd.sys.vfs.children<GroupAttrs>(ADMIN_ACCESS, GROUPS_PATH);
    const shownAs = groups.find((entry) => isGroupNode(entry.node) && entry.node.attrs.gid === cmd.access.showAs);
    const shownAt = await settingOrNothing(publicUrl(cmd.sys.vfs));
    if (cmd.json) {
      await cmd.write(
        JSON.stringify(
          {
            id: userEntry.node.id,
            username: userEntry.name,
            ...userEntry.node.attrs,
            ...(personPath ? { personPath } : {}),
            // Administrator is a property of this authenticated access context,
            // not a file mode bit or necessarily a persisted user attribute. Each is
            // set whatever its value, over any attr of that name the user gave their node.
            admin: isAdmin(cmd.access),
            gids: cmd.access.gids,
            adminGids: cmd.access.adminGids ?? [],
            seesHidden: cmd.access.seesHidden === true,
            elevated: cmd.access.elevated === true,
            mayElevate,
            ...(shownAs ? { showAs: { groupname: shownAs.name, gid: shownAs.node.attrs.gid, ...(shownAs.node.attrs.title ? { title: shownAs.node.attrs.title } : {}) } } : {}),
            // Whether visitors who have not signed in browse: the Web UI lets the guest in on it, and
            // tells a signed-in reader whether what visitors are granted is public.
            guestBrowsing: await settingOrNothing(guestMayBrowse(cmd.sys.vfs)) ?? false,
            // Where links handed to others are made, when the administrator says.
            ...(shownAt ? { publicUrl: shownAt } : {}),
            ...(links.length > 0 ? { links } : {}),
          } satisfies Whoami,
        ),
      );
    } else {
      await cmd.write(`${userEntry.name}\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`user whoami: ${message}\n`);
    return 1;
  }
};

userWhoami.spec = {
  name: 'user-whoami',
  guest: true,
  effect: 'read' as const,
  description: 'Print the current username',
};
