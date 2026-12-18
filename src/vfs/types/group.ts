import { GroupId } from '../../lib/mode/mod.ts';
import { Node, NodeAttrs, NodeType } from '../node.ts';

export type GroupAttrs = NodeAttrs & {
  gid: GroupId;
  title?: string;
  description?: string;
  /**
   * A private group: off in every sign-in until a member turns it on (`group-use`), with their
   * password. What it holds at mode `0070`, its owner's private media, is seen only while it is on.
   * The administrator sets it; never on a group made at boot or anyone's primary group (EIN-2040).
   */
  private?: boolean;
};

/** Whether the group node is a private group (`GroupAttrs.private`). */
export const isPrivateGroup = (node: Node<GroupAttrs>): boolean => node.attrs.private === true;

export const NODE_TYPE_GROUP: NodeType = 'group';

/**
 * Whether a node is a group: a `group` node with a numeric gid. Membership at sign-in and the
 * commands that list groups count these alone, so another node under the groups directory with a
 * `gid` attr makes nobody a member.
 */
export const isGroupNode = (node: Node): node is Node<GroupAttrs> => node.type === NODE_TYPE_GROUP && typeof node.attrs.gid === 'number';
