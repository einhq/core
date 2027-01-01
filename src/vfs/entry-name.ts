import { basename } from '@std/path';
import { NodeInvalidOperationError } from './errors.ts';

/** A name one entry of a folder can have: not empty, not `.` or `..`, and holding no `/`. */
export const isEntryName = (name: unknown): name is string => typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !name.includes('/');

/**
 * Assert that a node may be given `name`. Joined to its folder's path, any other name leads to
 * another place than where the node lies, and that path is what events and the audit trail say.
 * `folder` is where the node lies that has the name already, for the message.
 */
export const assertEntryName = (name: unknown, folder?: string): void => {
  if (!isEntryName(name)) throw new NodeInvalidOperationError(`not a name a node can have: '${name}'${folder === undefined ? '' : ` in '${folder}'`}`);
};

/** What a link to `path` is called: the name of what it leads to, and `root` for the root, which has none. */
export const linkNameFor = (path: string): string => path === '/' ? 'root' : basename(path);
